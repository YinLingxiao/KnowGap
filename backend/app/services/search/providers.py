"""HTTP adapters for the supported search services."""

import asyncio
from typing import Literal
from urllib.parse import urlsplit
from uuid import UUID

import httpx

from app.agents.llm import shared_ssl_context
from app.services.search.core import (
    BLOCK_HOSTS, PROVIDER_TIMEOUT, ProviderConfig, SearchFailure, SearchHit, SearchResponse, safe_url, search_score,
)


def _ssl_verify():
    # On Windows loading the CA certificates takes time. Reuse the app's SSL context.
    try:
        return shared_ssl_context()
    except Exception:
        return True


async def request_json(provider: str, method: str, url: str, *, transport, timeout: float,
                       headers: dict | None = None, **kwargs) -> dict:
    try:
        async with httpx.AsyncClient(timeout=timeout, transport=transport, verify=_ssl_verify()) as client:
            response = await client.request(method, url, headers={"Accept": "application/json", **(headers or {})},
                                            **kwargs)
    except (httpx.TimeoutException, TimeoutError):
        raise SearchFailure("timeout", provider) from None
    except (httpx.RequestError, httpx.InvalidURL, UnicodeEncodeError, ImportError):
        raise SearchFailure("network", provider) from None
    status = response.status_code
    if status in (401, 403):
        raise SearchFailure("auth", provider, status)
    if status in (402, 429):
        raise SearchFailure("quota", provider, status)
    if provider == "deepseek" and status in (408, 504):
        raise SearchFailure("timeout", provider, status)
    if not response.is_success:
        raise SearchFailure("http", provider, status)
    try:
        body = response.json()
    except ValueError:
        raise SearchFailure("format", provider) from None
    if not isinstance(body, dict):
        raise SearchFailure("format", provider)
    return body


def _text(value) -> str:
    if isinstance(value, str):
        return value
    if isinstance(value, (int, float)) and not isinstance(value, bool):
        return str(value)
    return ""


class SearchProvider:
    name: str
    URL: str
    auth_header = "Authorization"
    auth_prefix = "Bearer "

    def __init__(self, api_key: str = "", transport: httpx.AsyncBaseTransport | None = None,
                 timeout: float = PROVIDER_TIMEOUT):
        self.api_key = api_key
        self.transport = transport
        self.timeout = timeout

    async def search(self, query: str, k: int) -> list[SearchHit]:
        raise NotImplementedError

    async def request(self, method: str, **kwargs) -> dict:
        headers = {self.auth_header: self.auth_prefix + self.api_key} if self.api_key else {}
        return await request_json(self.name, method, self.URL, transport=self.transport, timeout=self.timeout,
                                  headers=headers, **kwargs)

    def hits(self, rows, k: int, *, title: str = "title", url: str = "url", snippet: str = "snippet",
             alternate_snippet: str = "", content: str = "", site: str = "",
             strict: bool = False, scored: bool = False) -> list[SearchHit]:
        if not isinstance(rows, list):
            raise SearchFailure("format", self.name)
        hits = []
        seen = set()
        for row in rows:
            if not isinstance(row, dict):
                if strict:
                    raise SearchFailure("format", self.name)
                continue
            address = safe_url(row.get(url) or row.get("url"), 4096 if strict else 2048)
            if not address or (strict and address in seen):
                continue
            headline = row.get(title, "")
            description = row.get(snippet) or row.get(alternate_snippet) or ""
            if strict and (not isinstance(headline, str) or not isinstance(description, str)):
                raise SearchFailure("format", self.name)
            host = urlsplit(address).hostname.lower()
            hits.append(SearchHit(
                url=address, title=_text(headline).strip()[:200] or host,
                site=_text(row.get(site)).strip()[:60] or host,
                snippet=_text(description)[:1800 if strict else 1000], content=_text(row.get(content)),
                provider=self.name,
                authority=search_score(row.get("authority")) if scored else None,
                rerank_score=search_score(row.get("rerank_score")) if scored else None,
            ))
            seen.add(address)
            if len(hits) >= k:
                break
        return hits


_ROW_KEYS = ("Result", "result", "WebResults", "Results", "results", "SearchResults", "Items", "items", "Data", "data")


def _find_volcengine_rows(body, depth: int = 0):
    # Older response envelopes nest the same result rows under different keys.
    if depth > 3:
        return None
    if isinstance(body, list):
        if not body or any(isinstance(row, dict) and ("Url" in row or "url" in row) for row in body):
            return body
    if isinstance(body, dict):
        for key in _ROW_KEYS:
            if key in body and (rows := _find_volcengine_rows(body[key], depth + 1)) is not None:
                return rows
    return None


class VolcengineSearchProvider(SearchProvider):
    name = "volcengine"
    URL = "https://open.feedcoopapi.com/search_api/web_search"

    async def search(self, query: str, k: int) -> list[SearchHit]:
        body = await self.request("POST", json={
            "Query": query[:100], "SearchType": "web", "Count": max(1, min(k, 50)),
            "Filter": {"NeedContent": True, "NeedUrl": True, "BlockHosts": "|".join(BLOCK_HOSTS[:5])},
            "ContentFormats": "markdown",
        })
        meta = body.get("ResponseMetadata")
        if isinstance(meta, dict) and meta.get("Error"):
            raise SearchFailure("provider", self.name)
        return self.hits(_find_volcengine_rows(body), k, title="Title", url="Url", snippet="Snippet",
                         alternate_snippet="Summary", content="Content", site="SiteName")


class TavilyProvider(SearchProvider):
    name = "tavily"
    URL = "https://api.tavily.com/search"

    async def search(self, query: str, k: int) -> list[SearchHit]:
        body = await self.request("POST", json={
            "query": query, "max_results": max(1, min(k, 20)), "search_depth": "basic",
            "include_raw_content": True, "exclude_domains": list(BLOCK_HOSTS),
        })
        return self.hits(body.get("results"), k, snippet="content", content="raw_content")


class AnySearchProvider(SearchProvider):
    name = "anysearch"
    URL = "https://api.anysearch.com/v1/search"

    def __init__(self, api_key: str = "", transport: httpx.AsyncBaseTransport | None = None,
                 timeout: float = PROVIDER_TIMEOUT, *, result_format: Literal["json", "markdown"] = "json"):
        super().__init__(api_key, transport, timeout)
        self.result_format = result_format

    async def search(self, query: str, k: int) -> list[SearchHit]:
        return (await self.search_response(query, k)).results

    async def search_response(self, query: str, k: int) -> SearchResponse:
        body = await self.request("POST", json={
            "query": query[:200], "max_results": max(1, min(k, 10)),
            "language": "zh-CN", "format": self.result_format,
        })
        if body.get("code") != 0:
            raise SearchFailure("provider", self.name)
        data = body.get("data")
        rows = data.get("results") if isinstance(data, dict) else None
        hits = self.hits(rows, k, alternate_snippet="content", content="content", strict=self.result_format == "json")
        try:
            request_id = str(UUID(body.get("request_id", "")))
        except (ValueError, TypeError, AttributeError):
            request_id = None
        return SearchResponse(self.name, hits, request_id)


class AnySearchExtractor(SearchProvider):
    """Ask AnySearch for page text when direct fetch failed."""

    name = "anysearch"
    URL = "https://api.anysearch.com/v1/extract"

    def __init__(self, api_key: str = "", transport: httpx.AsyncBaseTransport | None = None,
                 timeout: float = 15.0):
        super().__init__(api_key, transport, timeout)

    async def __call__(self, url: str) -> str | None:
        try:
            body = await self.request("POST", json={"url": url})
        except SearchFailure:
            return None
        if body.get("code") != 0:
            return None
        data = body.get("data")
        content = data.get("content") if isinstance(data, dict) else None
        return content if isinstance(content, str) and content.strip() else None


class DeepSeekProvider(SearchProvider):
    name = "deepseek"
    URL = "https://api.deepseek.com/v1/tools/search"

    async def search(self, query: str, k: int, *, ori_question: str = "") -> list[SearchHit]:
        payload = {"query": query.strip()[:128], "count": max(1, min(k, 50)), "need_content": False}
        if ori_question := ori_question.strip()[:128]:
            payload["ori_question"] = ori_question
        body = await self.request("POST", json=payload)
        return self.hits(body.get("results"), k, snippet="summary", alternate_snippet="snippet",
                         content="content", site="site_name", scored=True)


class DeepSeekFetcher(SearchProvider):
    name = "deepseek"
    URL = "https://api.deepseek.com/v1/tools/fetch"

    async def __call__(self, url: str) -> tuple[str, str] | None:
        try:
            async with asyncio.timeout(self.timeout):
                body = await self.request("POST", json={"url": url})
        except (SearchFailure, TimeoutError):
            return None
        content = body.get("content")
        if isinstance(content, str) and content.strip():
            return _text(body.get("title")), content
        return None


class BochaProvider(SearchProvider):
    name = "bocha"
    URL = "https://api.bochaai.com/v1/web-search"

    async def search(self, query: str, k: int) -> list[SearchHit]:
        body = await self.request("POST", json={
            "query": query, "count": max(1, min(k, 50)), "summary": True, "freshness": "noLimit",
        })
        code = body.get("code")
        if code is not None and code != 200:
            raise SearchFailure("provider", self.name)
        data = body.get("data")
        if not isinstance(data, dict):
            raise SearchFailure("format", self.name)
        pages = data.get("webPages")
        if pages is None:
            return []
        rows = pages.get("value") if isinstance(pages, dict) else None
        return self.hits(rows, k, title="name", snippet="summary", alternate_snippet="snippet",
                         content="summary", site="siteName")


class ExaProvider(SearchProvider):
    name = "exa"
    URL = "https://api.exa.ai/search"
    auth_header = "x-api-key"
    auth_prefix = ""

    async def search(self, query: str, k: int) -> list[SearchHit]:
        body = await self.request("POST", json={
            "query": query, "numResults": max(1, min(k, 100)), "type": "auto",
            "contents": {"text": {"maxCharacters": 1200}},
        })
        return self.hits(body.get("results"), k, snippet="text", content="text")


class BraveProvider(SearchProvider):
    name = "brave"
    URL = "https://api.search.brave.com/res/v1/web/search"
    auth_header = "X-Subscription-Token"
    auth_prefix = ""

    async def search(self, query: str, k: int) -> list[SearchHit]:
        body = await self.request("GET", params={"q": query, "count": max(1, min(k, 20))})
        if "web" not in body and body.get("type") == "search":
            return []
        web = body.get("web")
        return self.hits(web.get("results") if isinstance(web, dict) else None, k, snippet="description")


class SearXNGProvider(SearchProvider):
    name = "searxng"

    def __init__(self, base_url: str, transport: httpx.AsyncBaseTransport | None = None,
                 timeout: float = PROVIDER_TIMEOUT):
        super().__init__(transport=transport, timeout=timeout)
        self.URL = f"{base_url.rstrip('/')}/search"

    async def search(self, query: str, k: int) -> list[SearchHit]:
        body = await self.request("GET", params={"q": query, "format": "json"})
        return self.hits(body.get("results"), k, snippet="content")


_KEY_PROVIDERS = {
    "deepseek": DeepSeekProvider, "bocha": BochaProvider, "volcengine": VolcengineSearchProvider, "tavily": TavilyProvider,
    "exa": ExaProvider, "brave": BraveProvider,
}


def build_provider(config: ProviderConfig, transport: httpx.AsyncBaseTransport | None = None, *,
                   timeout: float = PROVIDER_TIMEOUT,
                   anysearch_format: Literal["json", "markdown"] = "json") -> SearchProvider:
    if config.id == "searxng":
        return SearXNGProvider(config.base_url or "", transport, timeout)
    if config.id == "anysearch":
        return AnySearchProvider(config.api_key, transport, timeout, result_format=anysearch_format)
    return _KEY_PROVIDERS[config.id](config.api_key, transport, timeout)
