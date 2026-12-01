"""Provider metadata, normalized results and safe error messages."""

from dataclasses import dataclass, field
from math import isfinite
from urllib.parse import urlsplit

from app.agents.llm import ProviderError

PROVIDER_TIMEOUT = 8.0
BLOCK_HOSTS = (
    "wenku.baidu.com", "pan.baidu.com", "doc88.com", "book118.com", "docin.com",
    "renrendoc.com", "taodocs.com", "wenku.so.com",
)


@dataclass(frozen=True)
class ProviderSpec:
    name: str
    env_field: str
    needs_key: bool = True


# Insertion order is the default priority.
PROVIDERS = {
    "searxng": ProviderSpec("SearXNG", "searxng_base_url", False),
    "deepseek": ProviderSpec("DeepSeek 搜索", "deepseek_search_api_key"),
    "bocha": ProviderSpec("博查", "bocha_api_key"),
    "volcengine": ProviderSpec("火山引擎", "volc_search_api_key"),
    "tavily": ProviderSpec("Tavily", "tavily_api_key"),
    "exa": ProviderSpec("Exa", "exa_api_key"),
    "brave": ProviderSpec("Brave", "brave_search_api_key"),
    "anysearch": ProviderSpec("AnySearch", "anysearch_api_key", False),
}


@dataclass(frozen=True)
class ProviderConfig:
    id: str
    enabled: bool
    api_key: str = field(default="", repr=False)
    key_source: str = "none"
    base_url: str | None = None

    @property
    def configured(self) -> bool:
        if self.id == "searxng":
            return bool(self.base_url)
        return not PROVIDERS[self.id].needs_key or bool(self.api_key)

    @property
    def available(self) -> bool:
        return self.enabled and self.configured


@dataclass(frozen=True)
class SearchHit:
    url: str
    title: str
    site: str
    snippet: str = ""
    content: str = ""
    provider: str = ""
    authority: int | float | None = None
    rerank_score: int | float | None = None


@dataclass(frozen=True)
class SearchResponse:
    provider: str
    results: list[SearchHit]
    request_id: str | None = None


_ERRORS = {
    "auth": (503, "密钥或权限无效，请检查搜索服务配置。"),
    "quota": (503, "搜索额度不足，请检查搜索服务配置。"),
    "timeout": (504, "搜索超时，请稍后重试。"),
    "network": (503, "暂时无法连接，请检查搜索服务配置。"),
    "http": (502, "服务返回异常，请稍后重试。"),
    "provider": (502, "服务返回异常，请稍后重试。"),
    "format": (502, "返回的数据格式异常，请稍后重试。"),
}


class SearchFailure(ProviderError):
    """A search failure described using fixed, credential-free text."""

    def __init__(self, kind: str, provider: str | None = None, status: int | None = None):
        self.kind = kind
        self.provider = provider
        code, message = _ERRORS[kind]
        if status == 429:
            message = "暂时限流，请稍后重试。"
        if provider == "searxng" and status == 403:
            message = "返回 403，请在 settings.yml 的 search.formats 中启用 json 格式。"
        super().__init__(code, f"{PROVIDERS[provider].name} {message}" if provider else message)


class SearchUnavailable(ProviderError):
    def __init__(self):
        super().__init__(503, "尚无可用的联网搜索源。")


def search_score(value) -> int | float | None:
    if type(value) is int or (isinstance(value, float) and isfinite(value)):
        return value
    return None


def safe_url(url, max_length: int = 2048) -> str | None:
    """Accept HTTP(S) URLs with a host and without credentials."""
    if not isinstance(url, str) or not url or len(url) > max_length:
        return None
    url = url.strip()
    try:
        parts = urlsplit(url)
        _ = parts.port
    except ValueError:
        return None
    if parts.scheme not in ("http", "https") or not parts.hostname or parts.username is not None or parts.password is not None:
        return None
    return url
