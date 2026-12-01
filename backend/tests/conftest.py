"""Tests never reach the real network.

Any httpx client created without an explicit transport gets one that refuses every request to a non-loopback
host, so code paths that would search or fetch online (for example anonymous AnySearch in research mode) fail
fast instead of depending on the machine's connection or on keys in a local .env. Loopback hosts stay reachable
because some tests start their own local listeners. Tests that exercise HTTP pass their own MockTransport,
TestClient or factory, and are unaffected.
"""

import httpx
import pytest

LOOPBACK = {"127.0.0.1", "localhost", "::1", "[::1]"}


def _refuse(request: httpx.Request) -> httpx.ConnectError:
    return httpx.ConnectError(f"network disabled in tests: {request.url.host}", request=request)


class _NoNetwork(httpx.AsyncBaseTransport):
    def __init__(self):
        self._local = httpx.AsyncHTTPTransport()

    async def handle_async_request(self, request: httpx.Request) -> httpx.Response:
        if request.url.host in LOOPBACK:
            return await self._local.handle_async_request(request)
        raise _refuse(request)

    async def aclose(self) -> None:
        await self._local.aclose()


class _NoNetworkSync(httpx.BaseTransport):
    def __init__(self):
        self._local = httpx.HTTPTransport()

    def handle_request(self, request: httpx.Request) -> httpx.Response:
        if request.url.host in LOOPBACK:
            return self._local.handle_request(request)
        raise _refuse(request)

    def close(self) -> None:
        self._local.close()


@pytest.fixture(autouse=True)
def _no_real_network(monkeypatch):
    real_async = httpx.AsyncClient.__init__
    real_sync = httpx.Client.__init__

    def async_init(self, *args, transport=None, **kwargs):
        real_async(self, *args, transport=transport or _NoNetwork(), **kwargs)

    def sync_init(self, *args, transport=None, **kwargs):
        real_sync(self, *args, transport=transport or _NoNetworkSync(), **kwargs)

    monkeypatch.setattr(httpx.AsyncClient, "__init__", async_init)
    monkeypatch.setattr(httpx.Client, "__init__", sync_init)
