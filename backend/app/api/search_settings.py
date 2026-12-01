"""Local settings endpoints for search providers."""

from fastapi import APIRouter, Request, Response
from starlette.concurrency import run_in_threadpool

from app.services.search.core import PROVIDER_TIMEOUT
from app.services.search.providers import build_provider


def search_settings_router(store, settings, guard, transport=None):
    router = APIRouter(prefix="/api/search", tags=["联网搜索"])

    @router.get("/config")
    async def get_config(request: Request, response: Response):
        guard(request)
        response.headers["Cache-Control"] = "no-store"
        return await run_in_threadpool(store.status)

    @router.put("/config")
    async def save_config(request: Request, body: dict):
        guard(request)
        return await run_in_threadpool(store.save, body)

    @router.post("/test")
    async def test_config(request: Request, body: dict | None = None):
        guard(request)
        config = await run_in_threadpool(store.probe, body or {})
        timeout = settings.anysearch_timeout_seconds if config.id == "anysearch" else PROVIDER_TIMEOUT
        results = await build_provider(config, transport, timeout=timeout).search("Cache 直接映射", 1)
        return {"status": "ok", "provider": config.id, "results": len(results)}

    return router
