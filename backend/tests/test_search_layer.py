"""Search provider contracts and tool integration using synthetic credentials and HTTP responses."""

import asyncio
from collections import Counter
import json
from functools import partial
from types import SimpleNamespace

import httpx
import pytest
from fastapi.testclient import TestClient
from pydantic import SecretStr

from app.agent_tools import problem_search, web_search
from app.agents.llm import ProviderError
from app.chat import research
from app.config import Settings
from app.evals import run as eval_run
from app.main import create_app
from app.services.search import client as search_client
from app.services.search.client import MultiSearchClient
from app.services.search.core import BLOCK_HOSTS, PROVIDERS, ProviderConfig, SearchFailure
from app.services.search.providers import AnySearchExtractor, DeepSeekFetcher, build_provider
from app.services.search_settings import SearchSettings
from tests.test_acceptance_support import isolated_settings
from tests.test_chat import FakeChat
from tests.test_mode_evals import case
from tests.test_problem_search import KP, PAGE, StubFetcher, stub_extractor
from tests.test_research_mode import Fetcher, Model, conversation, output, start, url
from tests.test_thread_coordination import setup

BASE = "http://192.168.1.20:8080"
PAGE_URL = "https://example.test/page"
QUERY = "复杂度与缓存"
KEY = "synthetic-search-layer-key"
ORDER = ["searxng", "deepseek", "bocha", "volcengine", "tavily", "exa", "brave", "anysearch"]
WIRES = {
    "searxng": ("GET", BASE + "/search", None, {"q": QUERY, "format": "json"}),
    "deepseek": ("POST", "https://api.deepseek.com/v1/tools/search", "authorization",
                 {"query": QUERY, "count": 3, "need_content": False}),
    "bocha": ("POST", "https://api.bochaai.com/v1/web-search", "authorization",
              {"query": QUERY, "count": 3, "summary": True, "freshness": "noLimit"}),
    "volcengine": ("POST", "https://open.feedcoopapi.com/search_api/web_search", "authorization",
                   {"Query": QUERY, "SearchType": "web", "Count": 3,
                    "Filter": {"NeedContent": True, "NeedUrl": True, "BlockHosts": "|".join(BLOCK_HOSTS[:5])},
                    "ContentFormats": "markdown"}),
    "tavily": ("POST", "https://api.tavily.com/search", "authorization",
               {"query": QUERY, "max_results": 3, "search_depth": "basic",
                "include_raw_content": True, "exclude_domains": list(BLOCK_HOSTS)}),
    "exa": ("POST", "https://api.exa.ai/search", "x-api-key",
            {"query": QUERY, "numResults": 3, "type": "auto", "contents": {"text": {"maxCharacters": 1200}}}),
    "brave": ("GET", "https://api.search.brave.com/res/v1/web/search", "x-subscription-token",
              {"q": QUERY, "count": "3"}),
    "anysearch": ("POST", "https://api.anysearch.com/v1/search", "authorization",
                  {"query": QUERY, "max_results": 3, "language": "zh-CN", "format": "json"}),
}
KEY_PROVIDERS = [provider for provider in ORDER if provider != "searxng"]


@pytest.fixture(autouse=True)
def clear_search_environment(monkeypatch):
    monkeypatch.delenv("ANYSEARCH_TIMEOUT_SECONDS", raising=False)
    for spec in PROVIDERS.values():
        monkeypatch.delenv(spec.env_field.upper(), raising=False)


@pytest.fixture
def store(tmp_path):
    return SearchSettings(isolated_settings(tmp_path))


def envelope(provider, rows):
    if provider == "anysearch":
        return {"code": 0, "data": {"results": rows}}
    if provider == "bocha":
        return {"data": {"webPages": {"value": rows}}}
    if provider == "volcengine":
        return {"Result": {"WebResults": rows}}
    if provider == "brave":
        return {"web": {"results": rows}}
    return {"results": rows}


def hit(provider, address=PAGE_URL):
    fields = {
        "searxng": {"content": "摘要"},
        "deepseek": {"summary": "摘要", "snippet": "短摘要", "content": "", "site_name": "网站", "authority": -1,
                     "rerank_score": 1.75},
        "bocha": {"name": "标题", "snippet": "短摘要", "summary": "摘要", "siteName": "博查站"},
        "volcengine": {"Title": "标题", "Url": address, "Summary": "摘要", "Content": "正文"},
        "tavily": {"content": "摘要", "raw_content": "正文"},
        "exa": {"text": "正文"},
        "brave": {"description": "摘要"},
        "anysearch": {"snippet": "摘要", "content": "正文"},
    }
    return {"title": "标题", "url": address, **fields[provider]}


def adapter(provider, handler):
    return build_provider(ProviderConfig(provider, True, KEY, base_url=BASE), httpx.MockTransport(handler))


def public_status(data):
    return {item["id"]: item for item in data["providers"]}


def tool_search(store, handler, *, research=False):
    ctx = SimpleNamespace(web_search_client=MultiSearchClient(store, httpx.MockTransport(handler)), research=research)
    return json.loads(asyncio.run(web_search.run({"query": QUERY, "limit": 3}, ctx)))


@pytest.mark.parametrize("provider", ORDER)
def test_provider_protocol(provider):
    def handle(request):
        method, endpoint, header, payload = WIRES[provider]
        assert request.method == method
        assert str(request.url.copy_with(query=None)) == endpoint
        assert request.headers["accept"] == "application/json"
        if header:
            expected = f"Bearer {KEY}" if header == "authorization" else KEY
            assert request.headers[header] == expected
        for name in ("authorization", "x-api-key", "x-subscription-token"):
            if name != header:
                assert name not in request.headers
        if method == "POST":
            assert request.headers["content-type"] == "application/json"
            assert json.loads(request.content) == payload
        else:
            assert dict(request.url.params) == payload and not request.content
        row = hit(provider)
        if provider == "bocha":
            row.pop("title")
        if provider == "volcengine":
            row.pop("title")
            row.pop("url")
        return httpx.Response(200, json=envelope(provider, [row]))

    results = asyncio.run(adapter(provider, handle).search(QUERY, 3))
    assert len(results) == 1
    [item] = results
    assert (item.url, item.title, item.provider) == (PAGE_URL, "标题", provider)
    assert item.snippet == ("正文" if provider == "exa" else "摘要")
    assert item.content == ("正文" if provider in {"anysearch", "volcengine", "tavily", "exa"}
                            else "摘要" if provider == "bocha" else "")
    if provider == "bocha":
        assert item.site == "博查站"
    if provider == "deepseek":
        assert (item.site, item.authority, item.rerank_score) == ("网站", -1, 1.75)


@pytest.mark.parametrize("provider", ORDER)
@pytest.mark.parametrize("shape", ["optional_missing", "empty", "bad_envelope", "non_json"])
def test_provider_response_shapes(provider, shape):
    address = {"Url" if provider == "volcengine" else "url": PAGE_URL}
    responses = {
        "optional_missing": httpx.Response(200, json=envelope(provider, [{}, address, {"url": "javascript:bad"}])),
        "empty": httpx.Response(200, json=envelope(provider, [])),
        "bad_envelope": httpx.Response(200, json=envelope(provider, None)),
        "non_json": httpx.Response(200, text=f"<html>{KEY}</html>"),
    }
    search = adapter(provider, lambda _: responses[shape])
    if shape in {"bad_envelope", "non_json"}:
        with pytest.raises(SearchFailure) as caught:
            asyncio.run(search.search(QUERY, 3))
        assert caught.value.kind == "format" and KEY not in caught.value.detail
        assert PROVIDERS[provider].name in caught.value.detail
    else:
        results = asyncio.run(search.search(QUERY, 3))
        if shape == "empty":
            assert results == []
        else:
            [item] = results
            assert (item.url, item.title, item.snippet, item.content) == (PAGE_URL, "example.test", "", "")
            assert item.authority is None and item.rerank_score is None


def test_bocha_and_brave_empty_and_error_envelopes():
    assert asyncio.run(adapter("bocha", lambda _: httpx.Response(200, json={"code": 200, "data": {}})).search(QUERY, 3)) == []
    assert asyncio.run(adapter("bocha", lambda _: httpx.Response(200, json={"code": 200, "data": {"webPages": None}})).search(QUERY, 3)) == []
    with pytest.raises(SearchFailure) as caught:
        asyncio.run(adapter("bocha", lambda _: httpx.Response(200, json={"code": 500, "msg": KEY})).search(QUERY, 3))
    assert caught.value.kind == "provider" and KEY not in caught.value.detail
    assert asyncio.run(adapter("brave", lambda _: httpx.Response(200, json={"type": "search", "query": {"original": QUERY}})).search(QUERY, 3)) == []


def test_deepseek_truncates_and_uses_snippet_without_summary():
    query, question = "搜" * 130, "问" * 130

    def handle(request):
        assert json.loads(request.content) == {
            "query": query[:128], "count": 50, "need_content": False, "ori_question": question[:128],
        }
        row = {**hit("deepseek"), "summary": "", "authority": 0, "rerank_score": 0}
        return httpx.Response(200, json={"results": [row]})

    [item] = asyncio.run(adapter("deepseek", handle).search(query, 60, ori_question=question))
    assert (item.snippet, item.content, item.authority, item.rerank_score) == ("短摘要", "", 0, 0)


@pytest.mark.parametrize(("status", "message"), [
    (400, "服务返回异常"), (401, "密钥或权限无效"), (402, "额度不足"), (403, "密钥或权限无效"),
    (404, "服务返回异常"), (408, "搜索超时"), (413, "服务返回异常"), (429, "限流"),
    (500, "服务返回异常"), (502, "服务返回异常"), (504, "搜索超时"),
])
def test_deepseek_http_failures_try_next_provider(store, caplog, status, message):
    store.save({"providers": {"deepseek": {"api_key": KEY}}})
    called = []

    def handle(request):
        called.append(request.url.host)
        if request.url.host == "api.deepseek.com":
            return httpx.Response(status, json={"error": {"message": KEY}})
        return httpx.Response(200, json=envelope("anysearch", [hit("anysearch")]))

    result = tool_search(store, handle)
    assert result["provider"] == "anysearch" and KEY not in json.dumps(result)
    assert called == ["api.deepseek.com", "api.anysearch.com"]
    assert len([record for record in caplog.records if record.name == search_client.__name__]) == 1
    assert "DeepSeek 搜索" in caplog.text and message in caplog.text and KEY not in caplog.text


@pytest.mark.parametrize(("failure", "message"), [
    (429, "限流"), (402, "额度不足"), (401, "密钥或权限无效"), (403, "密钥或权限无效"),
    (503, "服务返回异常"), ("timeout", "搜索超时"), ("network", "暂时无法连接"), ("format", "格式异常"),
])
def test_failover_uses_next_provider(store, caplog, failure, message):
    store.save({"providers": {"bocha": {"api_key": KEY}, "exa": {"api_key": KEY}}})
    called = []

    def handle(request):
        called.append(request.url.host)
        if request.url.host == "api.bochaai.com":
            if failure == "timeout":
                raise httpx.ReadTimeout(KEY)
            if failure == "network":
                raise httpx.ConnectError(KEY)
            if failure == "format":
                return httpx.Response(200, text=KEY)
            return httpx.Response(failure, json={"message": KEY})
        assert request.url.host == "api.exa.ai"
        return httpx.Response(200, json=envelope("exa", [hit("exa")]))

    result = tool_search(store, handle)
    assert called == ["api.bochaai.com", "api.exa.ai"]
    assert result == {"status": "ok", "query": QUERY, "provider": "exa", "results": [
        {"label": "网1", "title": "标题", "url": PAGE_URL, "snippet": "正文"},
    ]}
    assert "博查" in caplog.text and message in caplog.text and KEY not in caplog.text


def test_failover_reserves_time_for_next_provider(store):
    store.save({"providers": {"bocha": {"api_key": KEY}, "anysearch": {"enabled": True}}})
    called = []

    async def handle(request):
        called.append(request.url.host)
        if request.url.host == "api.bochaai.com":
            await asyncio.Event().wait()
        return httpx.Response(200, json=envelope("anysearch", [hit("anysearch")]))

    result = asyncio.run(MultiSearchClient(store, httpx.MockTransport(handle), budget=5).search(QUERY, 3))
    assert called == ["api.bochaai.com", "api.anysearch.com"]
    assert result.provider == "anysearch"


@pytest.mark.parametrize(("budget", "expected"), [(11, 4), (18, 6), (None, 8)])
def test_first_provider_timeout_with_seven_available_sources(store, budget, expected):
    providers = {provider: {"api_key": KEY} for provider in KEY_PROVIDERS if provider != "deepseek"}
    store.save({"providers": {**providers, "searxng": {"base_url": BASE}}})
    assert len(store.available()) == 7

    def handle(request):
        assert request.url.host == "192.168.1.20"
        assert request.extensions["timeout"]["read"] == pytest.approx(expected, abs=0.05)
        return httpx.Response(200, json=envelope("searxng", [hit("searxng")]))

    result = asyncio.run(MultiSearchClient(store, httpx.MockTransport(handle), budget=budget).search(QUERY, 3))
    assert result.provider == "searxng"


@pytest.mark.parametrize(("elapsed", "expected"), [(10.75, 0.25), (11, None), (12, None)])
def test_research_budget_uses_short_remainder_or_skips_exhausted_attempt(store, monkeypatch, elapsed, expected):
    store.save({"providers": {"bocha": {"api_key": KEY}, "exa": {"api_key": KEY}}})
    clock = 0.0
    monkeypatch.setattr(search_client, "asyncio", SimpleNamespace(
        to_thread=asyncio.to_thread, timeout=asyncio.timeout,
        get_running_loop=lambda: SimpleNamespace(time=lambda: clock),
    ))
    called = []

    def handle(request):
        nonlocal clock
        called.append((request.url.host, request.extensions["timeout"]["read"]))
        if request.url.host == "api.bochaai.com":
            clock = elapsed
            raise httpx.ReadTimeout("simulated timeout")
        return httpx.Response(200, json=envelope("exa", [hit("exa")]))

    client = MultiSearchClient(store, httpx.MockTransport(handle), budget=11)
    if expected is None:
        with pytest.raises(ProviderError, match="搜索超时"):
            asyncio.run(client.search(QUERY, 3))
        assert called == [("api.bochaai.com", 4)]
    else:
        assert asyncio.run(client.search(QUERY, 3)).provider == "exa"
        assert called == [("api.bochaai.com", 4), ("api.exa.ai", expected)]


def test_all_sources_fail_safely(store):
    store.save({"providers": {"bocha": {"api_key": KEY}}})
    called = []

    def handle(request):
        called.append(request.url.host)
        return httpx.Response(500, json={"error": KEY})

    result = tool_search(store, handle)
    assert called == ["api.bochaai.com", "api.anysearch.com"]
    assert result["status"] == "error" and not result["results"]
    assert "code" not in result and "provider" not in result
    assert all(value in result["note"] for value in ("博查", "AnySearch", "服务返回异常"))
    assert KEY not in result["note"]


def test_empty_results_stop_fallback(store):
    store.save({"providers": {"bocha": {"api_key": KEY}, "brave": {"api_key": KEY}},
                "order": ["brave", *(provider for provider in ORDER if provider != "brave")]})

    def handle(request):
        assert request.url.host == "api.search.brave.com"
        return httpx.Response(200, json=envelope("brave", []))

    result = tool_search(store, handle)
    assert result["status"] == "no_result" and result["provider"] == "brave" and not result["results"]


def test_disabled_and_unconfigured_sources_are_skipped(store):
    store.save({"providers": {"bocha": {"api_key": KEY, "enabled": False},
                              "exa": {"enabled": True}, "searxng": {"enabled": True}}})

    def handle(request):
        assert request.url.host == "api.anysearch.com" and "authorization" not in request.headers
        return httpx.Response(200, json=envelope("anysearch", [hit("anysearch")]))

    assert [config.id for config in store.available()] == ["anysearch"]
    assert tool_search(store, handle)["provider"] == "anysearch"


def test_unavailable_preserves_settings_status(store):
    saved = store.save({"providers": {provider: {"enabled": False} for provider in ORDER}})

    def deny(_):
        pytest.fail("没有可用搜索源时不得发请求")

    result = tool_search(store, deny, research=True)
    assert result["status"] == "error" and result["code"] == "unconfigured"
    assert all(not item["enabled"] for item in saved["providers"])
    assert public_status(saved)["anysearch"]["needs_key"] is False


def test_research_searches_anonymously(tmp_path, store, monkeypatch):
    seen = []
    link = url(1)

    def handle(request):
        assert request.url.host == "api.anysearch.com" and "authorization" not in request.headers
        seen.append(json.loads(request.content)["query"])
        return httpx.Response(200, json=envelope("anysearch", [hit("anysearch", link)]))

    monkeypatch.setattr(web_search, "MultiSearchClient",
                        partial(MultiSearchClient, transport=httpx.MockTransport(handle)))

    async def scenario():
        chat_store, service, _, _ = setup(tmp_path, Model([]))
        service.search_settings = store
        service.web_fetcher = Fetcher([], {link: "无权图可以按层探索。"})
        try:
            generation = start(chat_store, service, conversation(chat_store))
            await generation.task
            message, _ = output(chat_store, generation)
            searches = [json.loads(tool.output) for tool in message.tool_calls if tool.name == "web_search"]
            assert message.status == "complete" and searches
            assert all(result["status"] == "ok" and result["provider"] == "anysearch" for result in searches)
            assert service.web_fetcher.calls
        finally:
            await service.close()

    asyncio.run(scenario())
    assert seen


@pytest.mark.parametrize("lower_authority", [-1, 3])
def test_research_uses_deepseek_scores_to_break_ties(tmp_path, store, monkeypatch, lower_authority):
    lower, higher = url(1), url(2)
    question = "请核对研究问题的原始表述"
    lower_rerank = 3.0 if lower_authority == -1 else 1.0
    store.save({"providers": {"deepseek": {"api_key": KEY}}})
    monkeypatch.setattr(research, "MAX_PAGES", 1)

    def handle(request):
        payload = json.loads(request.content)
        assert request.url.host == "api.deepseek.com" and payload["ori_question"] == question
        rows = [
            {**hit("deepseek", lower), "authority": lower_authority, "rerank_score": lower_rerank},
            {**hit("deepseek", higher), "authority": 3, "rerank_score": 2.0},
        ]
        if "适用条件" in payload["query"]:
            rows.reverse()
        return httpx.Response(200, json={"results": rows})

    monkeypatch.setattr(web_search, "MultiSearchClient",
                        partial(MultiSearchClient, transport=httpx.MockTransport(handle)))

    async def scenario():
        model = Model([], count=1, alternates=True)
        chat_store, service, _, _ = setup(tmp_path, model)
        service.search_settings = store
        service.web_fetcher = Fetcher([], {lower: "低优先级正文。", higher: "已读取的资料。"})
        try:
            generation = start(chat_store, service, conversation(chat_store), question)
            await generation.task
            message, _ = output(chat_store, generation)
            searches = [json.loads(tool.output) for tool in message.tool_calls if tool.name == "web_search"]
            assert len(searches) == 2 and all(result["provider"] == "deepseek" for result in searches)
            assert [row["authority"] for row in searches[0]["results"]] == [lower_authority, 3]
            assert [row["rerank_score"] for row in searches[0]["results"]] == [lower_rerank, 2.0]
            assert service.web_fetcher.calls == [higher]
            assert model.answers[0]["pages"] == ["网页1"] and higher in message.content and lower not in message.content
        finally:
            await service.close()

    asyncio.run(scenario())


@pytest.mark.parametrize(("target", "scenario", "expected"), [
    (PAGE_URL, "direct", ["direct"]),
    (PAGE_URL, "deepseek", ["direct", "deepseek"]),
    (PAGE_URL, "empty", ["direct", "deepseek", "anysearch"]),
    (PAGE_URL, "403", ["direct", "deepseek", "anysearch"]),
    (PAGE_URL, "404", ["direct", "deepseek", "anysearch"]),
    (PAGE_URL, "anysearch_only", ["direct", "anysearch"]),
    (PAGE_URL, "disabled", ["direct"]),
    ("http://127.0.0.1/private", "unsafe", []),
    (PAGE_URL, "private-dns", []),
])
def test_web_fetch_fallback_order_and_url_checks(store, monkeypatch, target, scenario, expected):
    store.save({"providers": {
        "deepseek": {"api_key": KEY, "enabled": scenario not in {"disabled", "anysearch_only"}},
        "anysearch": {"enabled": scenario != "disabled"},
    }})
    called = []

    async def resolve(_):
        return ["10.0.0.1" if scenario == "private-dns" else "93.184.216.34"]

    def handle(request):
        if request.method == "GET":
            called.append("direct")
            if scenario == "direct":
                return httpx.Response(200, text="<title>直接读取</title><p>直接正文</p>")
            return httpx.Response(503)
        assert json.loads(request.content) == {"url": target}
        if request.url.host == "api.deepseek.com":
            called.append("deepseek")
            assert request.method == "POST" and str(request.url) == "https://api.deepseek.com/v1/tools/fetch"
            assert request.headers["authorization"] == f"Bearer {KEY}"
            if scenario in {"403", "404"}:
                return httpx.Response(int(scenario), json={"message": KEY})
            return httpx.Response(200, json={"title": "DeepSeek 原文", "content": "## 原文" if scenario == "deepseek" else ""})
        called.append("anysearch")
        assert request.method == "POST" and str(request.url) == "https://api.anysearch.com/v1/extract"
        assert "authorization" not in request.headers
        return httpx.Response(200, json={"code": 0, "data": {"content": "AnySearch 原文"}})

    transport = httpx.MockTransport(handle)
    monkeypatch.setattr(problem_search, "DeepSeekFetcher", partial(DeepSeekFetcher, transport=transport))
    monkeypatch.setattr(problem_search, "AnySearchExtractor", partial(AnySearchExtractor, transport=transport))
    fetcher = problem_search.PageFetcher(transport=transport, resolver=resolve)
    raw = asyncio.run(problem_search.run_web_fetch({"url": target}, fetcher=fetcher, research=scenario != "deepseek",
                                                  search_settings=store))
    assert called == expected and KEY not in raw
    result = json.loads(raw)
    if scenario == "direct":
        assert (result["title"], result["text"]) == ("直接读取", "直接正文")
    elif scenario == "deepseek":
        assert (result["title"], result["text"]) == ("DeepSeek 原文", "## 原文")
    elif scenario in {"empty", "403", "404", "anysearch_only"}:
        assert result["text"] == "AnySearch 原文"
    else:
        assert result["error"] and not result["text"]


def test_load_pages_falls_back_to_anysearch_on_empty_html_without_deepseek():
    async def resolve(_):
        return ["93.184.216.34"]

    spa_body = "例题：设函数在闭区间连续，求定积分并给出详细推导步骤。" * 6

    async def extract(url):
        assert url == PAGE_URL
        return spa_body

    transport = httpx.MockTransport(lambda _: httpx.Response(200, text="<html><body><div id='app'></div></body></html>"))
    fetcher = problem_search.PageFetcher(transport=transport, resolver=resolve, extract=extract)
    raw_hit = problem_search.RawHit(url=PAGE_URL, title="SPA", site="example.test")
    stats = Counter()
    pages = asyncio.run(problem_search.load_pages([raw_hit], fetcher, stats, deepseek=None))
    assert len(pages) == 1 and pages[0].text == spa_body and stats["extracted"] == 1


def test_legacy_file_and_config_response(store):
    store.path.write_text(json.dumps({"anysearch_api_key": KEY}), encoding="utf-8")
    with TestClient(create_app(store.settings)) as client:
        response = client.get("/api/search/config")
        assert response.status_code == 200 and response.headers["cache-control"] == "no-store"
        data = response.json()
        assert set(data) == {"has_key", "source", "providers"} and KEY not in response.text
        assert data["has_key"] is True and data["source"] == "saved"
        assert [item["id"] for item in data["providers"]] == ORDER
        for item in data["providers"]:
            assert set(item) == {"id", "name", "enabled", "needs_key", "has_key", "key_source", "base_url"}
            assert item["has_key"] == item["enabled"] == (item["id"] == "anysearch")
            assert item["needs_key"] == (item["id"] not in {"anysearch", "searxng"})
            assert item["base_url"] is None
        assert client.put("/api/search/config", json={}).json() == data
        assert client.put("/api/search/config", json={"providers": {"bocha": {"enabled": False}}}).json() == data
        cleared = client.put("/api/search/config", json={"providers": {"anysearch": {"api_key": ""}}})
        assert cleared.status_code == 200 and cleared.json()["source"] == "none"
    assert "anysearch_api_key" not in json.loads(store.path.read_text(encoding="utf-8"))


def test_saved_seven_provider_order_is_preserved(store):
    old_order = [provider for provider in reversed(ORDER) if provider != "deepseek"]
    store.path.write_text(json.dumps({"order": old_order}), encoding="utf-8")
    assert [item["id"] for item in store.status()["providers"]] == [*old_order, "deepseek"]
    with TestClient(create_app(store.settings)) as client:
        invalid = client.put("/api/search/config", json={"order": old_order})
        assert invalid.status_code == 422 and "8 个搜索源" in invalid.text


def test_saved_keys_override_environment_and_clear(tmp_path, monkeypatch):
    root = tmp_path / "synthetic-root.env"
    backend = tmp_path / "synthetic-backend.env"
    envs = {provider: PROVIDERS[provider].env_field.upper() for provider in KEY_PROVIDERS}
    root.write_text("\n".join(f"{name}=root-{provider}-synthetic" for provider, name in envs.items()), encoding="utf-8")
    backend.write_text(f"{envs['exa']}=backend-exa-synthetic\n", encoding="utf-8")
    monkeypatch.setenv(envs["bocha"], "environment-bocha-synthetic")
    monkeypatch.setenv("SEARXNG_BASE_URL", BASE)
    settings = Settings(_env_file=(root, backend), database_path=tmp_path / "test.sqlite3")
    keys = {provider: f"saved-{provider}-synthetic" for provider in KEY_PROVIDERS}
    with TestClient(create_app(settings)) as client:
        checked = client.get("/api/search/config").json()
        assert all(item["enabled"] for item in checked["providers"])
        assert all(public_status(checked)[provider]["key_source"] == "environment" for provider in KEY_PROVIDERS)
        saved = client.put("/api/search/config", json={
            "providers": {**{provider: {"api_key": key} for provider, key in keys.items()},
                          "searxng": {"base_url": "http://localhost:8085/"}},
        })
        assert saved.status_code == 200 and saved.json()["source"] == "saved"
        status = public_status(saved.json())
        assert status["searxng"]["base_url"] == "http://localhost:8085"
        assert all(status[provider]["key_source"] == "saved" for provider in KEY_PROVIDERS)
        assert all(key not in saved.text and key not in client.get("/api/search/config").text for key in keys.values())
        saved_store = SearchSettings(settings)
        assert {config.id: config.api_key for config in saved_store.available() if config.id in keys} == keys
        cleared = client.put("/api/search/config", json={
            "providers": {**{provider: {"api_key": ""} for provider in keys}, "searxng": {"base_url": ""}},
        })
        assert cleared.status_code == 200 and cleared.json()["source"] == "environment"
        status = public_status(cleared.json())
        assert status["searxng"]["base_url"] == BASE and not status["searxng"]["has_key"]
        assert all(status[provider]["key_source"] == "environment" for provider in keys)
        expected = {provider: f"root-{provider}-synthetic" for provider in keys}
        expected.update(bocha="environment-bocha-synthetic", exa="backend-exa-synthetic")
        assert {config.id: config.api_key for config in saved_store.available() if config.id in keys} == expected
        assert all(key not in cleared.text for key in expected.values())


@pytest.mark.parametrize("order", [[], ORDER[:-1], [*ORDER[:-1], "bocha"], [*ORDER[:-1], KEY], [[KEY]] * 8, None])
def test_order_validation(store, order):
    with TestClient(create_app(store.settings)) as client:
        bad = client.put("/api/search/config", json={"order": order, "anysearch_api_key": KEY})
        assert bad.status_code == 422 and KEY not in bad.text
        current = client.get("/api/search/config").json()
        assert [item["id"] for item in current["providers"]] == ORDER and current["source"] == "none"
        reordered = client.put("/api/search/config", json={"order": list(reversed(ORDER))})
        assert reordered.status_code == 200
        assert [item["id"] for item in reordered.json()["providers"]] == list(reversed(ORDER))


@pytest.mark.parametrize("address,normalized", [
    (BASE + "/", BASE), ("http://[::1]:8080/", "http://[::1]:8080"), ("https://searx.local", "https://searx.local"),
    ("ftp://localhost", None), ("http://localhost/search", None), ("http://localhost?", None),
    ("http://localhost#anchor", None), (f"http://{KEY}@localhost", None), ("http://@localhost", None),
    ("http://localhost:65536", None), ("http://localhost:0", None), ("http://", None),
    ("http://local host", None), ("http://localhost\\foo", None), (12, None),
])
def test_base_url_validation(store, address, normalized):
    with TestClient(create_app(store.settings)) as client:
        response = client.put("/api/search/config", json={"providers": {"searxng": {"base_url": address}}})
        if normalized is None:
            assert response.status_code == 422 and KEY not in response.text
        else:
            assert response.status_code == 200
            status = public_status(response.json())
            assert status["searxng"]["base_url"] == normalized and status["searxng"]["enabled"]


@pytest.mark.parametrize("body", [
    {"providers": [KEY]},
    {"providers": {"bocha": {"api_key": [KEY]}}},
    {"providers": {"volcengine": {"enabled": KEY}}},
    {"providers": {"brave": {"base_url": KEY}}},
    {"providers": {"searxng": {"api_key": KEY}}},
    {"providers": {KEY: {"api_key": "some-key"}}},
    [KEY],
])
def test_invalid_config_does_not_echo_keys(store, body):
    with TestClient(create_app(store.settings)) as client:
        response = client.put("/api/search/config", json=body)
        assert response.status_code == 422 and KEY not in response.text
        assert isinstance(response.json()["detail"], str)


def probe_client(store, monkeypatch, handler):
    from app.api import search_settings as search_api

    def build(config, _transport, **kwargs):
        return build_provider(config, httpx.MockTransport(handler), **kwargs)

    monkeypatch.setattr(search_api, "build_provider", build)
    return TestClient(create_app(store.settings))


@pytest.mark.parametrize(("preset", "base_url"), [
    ("deepseek", "https://model-gateway.example/v1"), ("custom", "https://api.deepseek.com/v1"),
])
def test_deepseek_key_precedence_and_library_opt_in(store, monkeypatch, preset, base_url):
    env_key, model_key, disabled_key = "synthetic-deepseek-env", "synthetic-deepseek-model", "synthetic-disabled"
    requests = []

    def handle(request):
        assert request.url.host == "api.deepseek.com"
        requests.append(request.headers["authorization"])
        return httpx.Response(200, json={"results": [hit("deepseek")]})

    with probe_client(store, monkeypatch, handle) as client:
        def status(response, source, enabled):
            assert response.status_code == 200
            assert all(key not in response.text for key in (KEY, env_key, model_key, disabled_key))
            item = public_status(response.json())["deepseek"]
            assert (item["key_source"], item["enabled"], item["has_key"]) == (source, enabled, source != "none")

        def model_provider(name, key):
            response = client.post("/api/models/providers", json={
                "name": name, "preset": preset, "base_url": base_url, "auth_mode": "api_key", "api_key": key,
            })
            assert response.status_code == 200 and key not in response.text
            return response.json()["id"]

        def probe(expected):
            response = client.post("/api/search/test", json={"provider": "deepseek"})
            assert response.json() == {"status": "ok", "provider": "deepseek", "results": 1}
            assert all(key not in response.text for key in (KEY, env_key, model_key))
            assert requests[-1] == f"Bearer {expected}"

        disabled = model_provider("Disabled", disabled_key)
        assert client.patch(f"/api/models/providers/{disabled}", json={"enabled": False}).status_code == 200
        status(client.get("/api/search/config"), "none", False)
        model_provider("Enabled", model_key)
        status(client.get("/api/search/config"), "model_library", False)
        available = client.app.state.chat_service.search_settings.available
        assert "deepseek" not in {config.id for config in available()}
        assert not requests

        monkeypatch.setattr(store.settings, "deepseek_search_api_key", SecretStr(env_key))
        status(client.get("/api/search/config"), "environment", True)
        probe(env_key)
        status(client.put("/api/search/config", json={"providers": {"deepseek": {"api_key": KEY}}}), "saved", True)
        probe(KEY)
        status(client.put("/api/search/config", json={"providers": {"deepseek": {"api_key": ""}}}), "environment", True)
        monkeypatch.setattr(store.settings, "deepseek_search_api_key", SecretStr(""))
        status(client.get("/api/search/config"), "model_library", False)
        status(client.put("/api/search/config", json={"providers": {"deepseek": {"enabled": True}}}),
               "model_library", True)
        assert "deepseek" in {config.id for config in available()}
        probe(model_key)


@pytest.mark.parametrize("provider", ORDER)
def test_probe_each_provider(store, monkeypatch, provider):
    store.save({"providers": {provider: {"enabled": False}}})
    seen = []

    def handle(request):
        seen.append(request.url.host)
        if provider == "searxng":
            assert str(request.url.copy_with(query=None)) == BASE + "/search"
            assert request.headers.get("authorization") is None
        else:
            header = WIRES[provider][2]
            assert request.headers[header] == (f"Bearer {KEY}" if header == "authorization" else KEY)
        return httpx.Response(200, json=envelope(provider, [hit(provider)]))

    with probe_client(store, monkeypatch, handle) as client:
        body = {"base_url": BASE} if provider == "searxng" else {"api_key": KEY}
        response = client.post("/api/search/test", json={"provider": provider, **body})
        assert response.status_code == 200
        assert response.json() == {"status": "ok", "provider": provider, "results": 1}
        status = public_status(client.get("/api/search/config").json())[provider]
        assert status["has_key"] is status["enabled"] is False and status["base_url"] is None
    assert len(seen) == 1


@pytest.mark.parametrize("provider", KEY_PROVIDERS)
def test_probe_errors_do_not_echo_keys(store, monkeypatch, provider):
    def handle(_):
        return httpx.Response(401, json={"message": KEY})

    with probe_client(store, monkeypatch, handle) as client:
        response = client.post("/api/search/test", json={"provider": provider, "api_key": KEY})
        assert response.status_code == 503 and KEY not in response.text
        assert f"{PROVIDERS[provider].name} 密钥或权限无效" in response.json()["detail"]


def test_searxng_403_explains_json_configuration(store, monkeypatch):
    with probe_client(store, monkeypatch, lambda _: httpx.Response(403, text=KEY)) as client:
        response = client.post("/api/search/test", json={"provider": "searxng", "base_url": BASE})
        assert response.status_code == 503 and KEY not in response.text
        assert "settings.yml 的 search.formats 中启用 json" in response.json()["detail"]


def test_problem_search_fuses_new_providers_with_lectures(store, monkeypatch):
    shared = "https://math.example.edu.cn/shared"
    exa_only = "https://isolated.example.com/page"
    called, fused = [], []
    store.save({"providers": {"exa": {"api_key": KEY}, "bocha": {"api_key": KEY}, "anysearch": {"enabled": False}}})

    def handle(request):
        called.append(request.url.host)
        if request.url.host == "api.bochaai.com":
            return httpx.Response(200, json=envelope("bocha", [hit("bocha", shared)]))
        assert request.url.host == "api.exa.ai"
        return httpx.Response(200, json=envelope("exa", [
            {**hit("exa", exa_only), "text": PAGE},
            {**hit("exa", shared), "text": PAGE},
        ]))

    monkeypatch.setattr(problem_search, "build_provider",
                        partial(build_provider, transport=httpx.MockTransport(handle)))
    real_fuse = problem_search.fuse

    def capture(ranked, stats):
        fused.extend(real_fuse(ranked, stats))
        return fused

    monkeypatch.setattr(problem_search, "fuse", capture)

    def lecture(student, query, limit, subject):
        assert student == "student-1" and subject == "course-1"
        return [SimpleNamespace(title="课程讲义", excerpt=PAGE, page=2, document_id="doc-1")]

    ctx = SimpleNamespace(search_settings=store, student_id="student-1", library=SimpleNamespace(search_scoped=lecture))
    result = asyncio.run(problem_search.search_good_problems(
        {"knowledge_point": KP, "course_id": "course-1", "count": 2}, ctx,
        fetcher=StubFetcher(), extractor=stub_extractor([])))
    assert sorted(called) == ["api.bochaai.com"] * 2 + ["api.exa.ai"] * 2
    assert [item.url for item in fused] == [shared, exa_only, None]
    assert fused[0].provider == "exa" and fused[-1].origin == "lecture"
    assert result["status"] == "ok" and len(result["candidates"]) == 2


def test_problem_search_fetches_deepseek_before_anysearch(store, monkeypatch):
    store.save({"providers": {"deepseek": {"api_key": KEY}}})
    question = "请帮我找一道真题"
    fetch_calls = []

    async def resolve(_):
        return ["93.184.216.34"]

    def handle(request):
        if request.method == "GET":
            fetch_calls.append("direct")
            return httpx.Response(503)
        payload = json.loads(request.content)
        if request.url.path.endswith("/search"):
            if request.url.host == "api.deepseek.com":
                assert payload["ori_question"] == question
                return httpx.Response(200, json={"results": [hit("deepseek")]})
            return httpx.Response(200, json=envelope("anysearch", []))
        assert payload == {"url": PAGE_URL}
        if request.url.path.endswith("/fetch"):
            fetch_calls.append("deepseek")
            return httpx.Response(404)
        fetch_calls.append("anysearch")
        return httpx.Response(200, json={"code": 0, "data": {"content": PAGE}})

    transport = httpx.MockTransport(handle)
    monkeypatch.setattr(problem_search, "build_provider", partial(build_provider, transport=transport))
    monkeypatch.setattr(problem_search, "PageFetcher", partial(problem_search.PageFetcher, transport=transport, resolver=resolve))
    monkeypatch.setattr(problem_search, "DeepSeekFetcher", partial(DeepSeekFetcher, transport=transport))
    monkeypatch.setattr(problem_search, "AnySearchExtractor", partial(AnySearchExtractor, transport=transport))
    ctx = SimpleNamespace(search_settings=store, original_question=question)
    problem_search.clear_cache()
    try:
        result = asyncio.run(problem_search.search_good_problems(
            {"knowledge_point": KP, "count": 1}, ctx, extractor=stub_extractor([])))
        assert result["status"] == "ok" and result["dropped_stats"]["extracted"] == 1
        assert fetch_calls == ["direct", "deepseek", "anysearch"]
    finally:
        problem_search.clear_cache()


def test_problem_cache_respects_provider_selection(store, monkeypatch):
    problem_search.clear_cache()
    called = []

    def handle(request):
        called.append(request.url.host)
        return httpx.Response(200, json=envelope("exa", [{**hit("exa"), "text": PAGE}]))

    monkeypatch.setattr(problem_search, "build_provider",
                        partial(build_provider, transport=httpx.MockTransport(handle)))
    store.save({"providers": {"exa": {"api_key": KEY}, "anysearch": {"enabled": False}}})
    ctx = SimpleNamespace(search_settings=store)
    args = {"knowledge_point": KP, "count": 1}

    async def solve():
        return await problem_search.search_good_problems(args, ctx, fetcher=StubFetcher(), extractor=stub_extractor([]))

    try:
        assert asyncio.run(solve())["status"] == "ok"
        assert asyncio.run(solve())["dropped_stats"]["cache_hit"] == 1
        store.save({"providers": {"exa": {"enabled": False}}})
        result = asyncio.run(solve())
        assert result["status"] == "no_result" and not result["candidates"]
        assert called == ["api.exa.ai"] * 2
    finally:
        problem_search.clear_cache()


def test_eval_cli_selects_provider(tmp_path, monkeypatch):
    seen = []

    async def run(cases, path, **kwargs):
        seen.append(kwargs["search_provider"])
        return [{"passed": True} for _ in cases]

    monkeypatch.setattr(eval_run, "run_cases", run)
    monkeypatch.setattr(eval_run, "RESULTS", tmp_path)
    args = ["--mode", "research", "--label", "test", "--limit", "1", "--search"]
    assert eval_run.main([*args, "exa"]) == 0 and seen == ["exa"]
    with pytest.raises(SystemExit) as raised:
        eval_run.main([*args, "unknown"])
    assert raised.value.code == 2


def test_eval_restricts_provider_and_records_each_search(tmp_path, monkeypatch):
    seen = []
    monkeypatch.setenv("BOCHA_API_KEY", "synthetic-bocha-key")
    monkeypatch.setenv("EXA_API_KEY", KEY)

    def handle(request):
        seen.append(request.url.host)
        assert request.url.host == "api.exa.ai" and request.headers["x-api-key"] == KEY
        return httpx.Response(200, json=envelope("exa", []))

    def build(config, _transport, **kwargs):
        return build_provider(config, httpx.MockTransport(handle), **kwargs)

    monkeypatch.setattr(search_client, "build_provider", build)
    target = case("research-provider", mode="research")
    report = tmp_path / "results.jsonl"
    rows = asyncio.run(eval_run.run_cases([target], report, chat_model=FakeChat(replies=["已有知识。"]),
                                         search_provider="exa"))
    searches = [tool for tool in rows[0]["tools"] if tool["name"] == "web_search"]
    assert rows[0]["passed"] and searches and len(searches) == len(seen)
    assert all(tool["provider"] == "exa" and tool["ok"] is False for tool in searches)
    assert KEY not in report.read_text(encoding="utf-8")
