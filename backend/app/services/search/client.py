"""Ordered fallback for general-purpose web search."""

import asyncio
import logging

import httpx

from app.agents.llm import ProviderError
from app.services.search.core import PROVIDER_TIMEOUT, SearchFailure, SearchResponse, SearchUnavailable
from app.services.search.providers import DeepSeekProvider, build_provider
from app.services.search_settings import SearchSettings

logger = logging.getLogger(__name__)


class MultiSearchClient:
    def __init__(self, store: SearchSettings, transport: httpx.AsyncBaseTransport | None = None, *,
                 budget: float | None = None, ori_question: str = ""):
        self.store = store
        self.transport = transport
        self.budget = budget
        self.ori_question = ori_question

    async def search(self, query: str, limit: int) -> SearchResponse:
        configs = await asyncio.to_thread(self.store.available)
        if not configs:
            raise SearchUnavailable()

        loop = asyncio.get_running_loop()
        deadline = loop.time() + self.budget if self.budget is not None else None
        failures = []
        for index, config in enumerate(configs):
            timeout = self.store.settings.anysearch_timeout_seconds if config.id == "anysearch" else PROVIDER_TIMEOUT
            if deadline is not None:
                remaining = deadline - loop.time()
                if remaining <= 0:
                    break
                share = remaining / min(3, len(configs) - index)
                timeout = min(timeout, remaining, max(4.0, share))
            provider = build_provider(config, self.transport, timeout=timeout)
            try:
                async with asyncio.timeout(timeout):
                    if isinstance(provider, DeepSeekProvider):
                        results = await provider.search(query, limit, ori_question=self.ori_question)
                    else:
                        results = await provider.search(query, limit)
                return SearchResponse(config.id, results)
            except TimeoutError:
                failure = SearchFailure("timeout", config.id)
            except SearchFailure as exc:
                failure = exc
            logger.warning("%s", failure.detail)
            failures.append(failure)
        if not failures:
            raise SearchFailure("timeout")
        raise ProviderError(failures[-1].status_code, " ".join(failure.detail for failure in failures))
