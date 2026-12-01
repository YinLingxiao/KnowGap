"""Compatibility client for callers that consume the AnySearch response schema."""

import hashlib
from typing import Callable

import httpx

from app.config import Settings
from app.models.schemas import WebSearchResponse, WebSource
from app.services.search.providers import AnySearchProvider


class AnySearchClient:
    def __init__(self, settings: Settings, transport: httpx.AsyncBaseTransport | None = None,
                 key_source: Callable[[], str] | None = None):
        self.settings = settings
        self.transport = transport
        self.key_source = key_source

    def _key(self) -> str:
        saved = self.key_source() if self.key_source else ""
        return (saved or self.settings.anysearch_api_key.get_secret_value()).strip()

    def has_key(self) -> bool:
        return bool(self._key())

    async def search(self, query: str, limit: int = 5) -> WebSearchResponse:
        provider = AnySearchProvider(self._key(), self.transport, self.settings.anysearch_timeout_seconds)
        response = await provider.search_response(query, limit)
        results = [
            WebSource(id="web-" + hashlib.sha256(hit.url.encode()).hexdigest()[:16],
                      label=f"网页{index}", title=hit.title, url=hit.url, snippet=hit.snippet)
            for index, hit in enumerate(response.results, 1)
        ]
        return WebSearchResponse(query=query, results=results, request_id=response.request_id)
