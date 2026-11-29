"""Google AI Studio preset: native Gemini routing, URL checks and model listing; no network or real keys."""

import asyncio
import json

import httpx
import pytest
from fastapi.testclient import TestClient
from pydantic import SecretStr

from app.agents.llm import ChatCompletionsChat, ProviderError, is_gemini_api, is_gemini_native, is_vertex_native
from app.main import create_app
from app.models.model_library_schemas import ModelLibraryFile
from app.services.model_library import infer_preset
from tests.test_acceptance_support import isolated_settings
from tests.test_model_library import library_path, settings

BASE = "https://generativelanguage.googleapis.com/v1beta/models"
KEY = "synthetic-ai-studio-key"


@pytest.mark.parametrize("url,expected", [
    (BASE, True), (BASE + "/", True), (BASE.replace("/v1beta/", "/v1/"), True),
    ("https://generativelanguage.googleapis.com/v1beta/openai", False),
    (BASE + "/gemini-4-argon:generateContent", False), (BASE + "?key=" + KEY, False),
    (BASE.replace("https:", "http:"), False), (BASE.replace(".com/", ".com:444/"), False),
    (BASE.replace("googleapis.com", "googleapis.com.evil.test"), False),
])
def test_ai_studio_routing_is_specific(url, expected):
    assert is_gemini_api(url) is expected
    assert is_gemini_native(url) is expected
    assert is_vertex_native(url) is False


def test_chat_streams_through_the_native_channel_with_the_key_in_a_header(tmp_path):
    seen = []

    def handler(request: httpx.Request) -> httpx.Response:
        seen.append(request)
        body = {"candidates": [{"content": {"role": "model", "parts": [{"text": "你好"}]}, "finishReason": "STOP"}]}
        return httpx.Response(200, text=f"data: {json.dumps(body)}\n\n", headers={"content-type": "text/event-stream"})

    config = isolated_settings(tmp_path).model_copy(update={
        "llm_api_key": SecretStr(KEY), "llm_base_url": BASE, "llm_model": "gemini-4-argon",
    })

    async def run():
        model = ChatCompletionsChat(config, httpx.MockTransport(handler))
        return [item async for item in model.stream([{"role": "user", "content": "你好"}])]

    items = asyncio.run(run())
    assert ("text", "你好") in items and items[-1] == ("finish", "stop")
    request = seen[0]
    assert str(request.url) == BASE + "/gemini-4-argon:streamGenerateContent?alt=sse"
    assert request.headers["x-goog-api-key"] == KEY and "authorization" not in request.headers
    assert KEY not in str(request.url)


def test_infer_preset_recognises_ai_studio_and_retires_ark():
    assert infer_preset(BASE, "api_key") == ("gemini", "Google AI Studio")
    assert infer_preset("https://ark.cn-beijing.volces.com/api/v3", "api_key") == ("custom", "自定义")


def test_stored_ark_provider_still_loads_as_custom():
    data = ModelLibraryFile.model_validate({"providers": [{
        "id": "prov-0a0b0c0d", "name": "火山方舟", "preset": "ark",
        "base_url": "https://ark.cn-beijing.volces.com/api/v3", "auth_mode": "api_key",
    }]})
    assert data.providers[0].preset == "custom" and data.providers[0].name == "火山方舟"


def test_ark_preset_is_no_longer_accepted_for_new_providers(tmp_path):
    with TestClient(create_app(settings(tmp_path))) as client:
        created = client.post("/api/models/providers", json={
            "name": "火山方舟", "preset": "ark", "base_url": "https://ark.cn-beijing.volces.com/api/v3",
            "auth_mode": "api_key", "api_key": KEY,
        })
        assert created.status_code == 422 and KEY not in created.text


def test_ai_studio_preset_requires_the_native_root_and_an_api_key(tmp_path):
    with TestClient(create_app(settings(tmp_path))) as client:
        for wrong in ("https://generativelanguage.googleapis.com/v1beta/openai", BASE + "/gemini-4-argon"):
            response = client.post("/api/models/providers", json={
                "name": "Google AI Studio", "preset": "gemini", "base_url": wrong, "auth_mode": "api_key", "api_key": KEY,
            })
            assert response.status_code == 422 and KEY not in response.text
            assert "generativelanguage.googleapis.com/v1beta/models" in response.text
        ok = client.post("/api/models/providers", json={
            "name": "Google AI Studio", "preset": "gemini", "base_url": BASE + "/", "auth_mode": "api_key", "api_key": KEY,
        })
        assert ok.status_code == 200, ok.text
        assert ok.json()["preset"] == "gemini" and ok.json()["base_url"] == BASE and KEY not in ok.text
        broken = client.patch(f"/api/models/providers/{ok.json()['id']}", json={
            "base_url": "https://generativelanguage.googleapis.com/v1beta/openai", "api_key": KEY,
        })
        assert broken.status_code == 422 and KEY not in broken.text
        assert json.loads(library_path(tmp_path).read_text("utf-8"))["providers"][0]["base_url"] == BASE


def test_fetch_lists_ai_studio_chat_models_with_the_key_only_in_a_header(monkeypatch, tmp_path):
    seen = []

    def handler(request: httpx.Request) -> httpx.Response:
        seen.append(request)
        return httpx.Response(200, json={"models": [
            {"name": "models/gemini-4-argon", "displayName": "Gemini 4 Argon",
             "supportedGenerationMethods": ["generateContent", "countTokens"]},
            {"name": "models/gemini-2.5-flash", "displayName": "Gemini 2.5 Flash",
             "supportedGenerationMethods": ["generateContent"]},
            {"name": "models/gemini-embedding-001", "supportedGenerationMethods": ["embedContent"]},
            {"name": "models/aqa", "supportedGenerationMethods": ["generateAnswer"]},
            {"name": "models/gemini-2.5-flash-preview-tts", "supportedGenerationMethods": ["generateContent"]},
        ]})

    transport = httpx.MockTransport(handler)
    real = httpx.Client

    def factory(*args, **kwargs):
        kwargs["transport"] = transport
        return real(*args, **kwargs)

    monkeypatch.setattr("app.services.model_library.httpx.Client", factory)
    with TestClient(create_app(settings(tmp_path))) as client:
        provider_id = client.post("/api/models/providers", json={
            "name": "Google AI Studio", "preset": "gemini", "base_url": BASE, "auth_mode": "api_key", "api_key": KEY,
        }).json()["id"]
        fetched = client.post(f"/api/models/providers/{provider_id}/fetch")
        assert fetched.status_code == 200, fetched.text
        assert [(item["id"], item["name"]) for item in fetched.json()] == [
            ("gemini-4-argon", "Gemini 4 Argon"), ("gemini-2.5-flash", "Gemini 2.5 Flash"),
        ]
        assert fetched.json()[0]["tags"]["tools"] is True and KEY not in fetched.text
    request = seen[0]
    assert str(request.url) == BASE + "?pageSize=1000"
    assert request.headers["x-goog-api-key"] == KEY and "authorization" not in request.headers


def test_fetch_failures_do_not_echo_the_upstream_body(monkeypatch, tmp_path):
    transport = httpx.MockTransport(lambda request: httpx.Response(400, text=KEY + " API key not valid"))
    real = httpx.Client

    def factory(*args, **kwargs):
        kwargs["transport"] = transport
        return real(*args, **kwargs)

    monkeypatch.setattr("app.services.model_library.httpx.Client", factory)
    with TestClient(create_app(settings(tmp_path))) as client:
        provider_id = client.post("/api/models/providers", json={
            "name": "Google AI Studio", "preset": "gemini", "base_url": BASE, "auth_mode": "api_key", "api_key": KEY,
        }).json()["id"]
        fetched = client.post(f"/api/models/providers/{provider_id}/fetch")
        assert fetched.status_code == 502 and KEY not in fetched.text


def stream_error(tmp_path, status, body, base=BASE):
    config = isolated_settings(tmp_path).model_copy(update={
        "llm_api_key": SecretStr(KEY), "llm_base_url": base, "llm_model": "gemini-4-argon",
    })

    async def run():
        model = ChatCompletionsChat(config, httpx.MockTransport(lambda request: httpx.Response(status, json=body)))
        return [item async for item in model.stream([{"role": "user", "content": "你好"}])]

    with pytest.raises(ProviderError) as error:
        asyncio.run(run())
    return error.value


def test_ai_studio_quota_errors_are_not_reported_as_vertex_billing(tmp_path):
    error = stream_error(tmp_path, 429, {"error": {"code": 429, "status": "RESOURCE_EXHAUSTED", "message":
        "You exceeded your current quota, please check your plan and billing details."}})
    assert error.status_code == 503 and "AI Studio" in error.detail and "额度" in error.detail
    assert "Vertex" not in error.detail and "check your plan" not in error.detail


def test_ai_studio_invalid_key_points_to_ai_studio(tmp_path):
    error = stream_error(tmp_path, 400, {"error": {"code": 400, "status": "INVALID_ARGUMENT",
                                                   "message": "API key not valid. Please pass a valid API key."}})
    assert "Gemini API Key" in error.detail and "Vertex" not in error.detail and KEY not in error.detail


def test_ai_studio_paid_tier_denial_mentions_ai_studio_billing(tmp_path):
    error = stream_error(tmp_path, 403, {"error": {"code": 403, "status": "PERMISSION_DENIED",
                                                   "message": "This model requires a billing account."}})
    assert error.status_code == 503 and "AI Studio" in error.detail and "Vertex" not in error.detail


def test_vertex_billing_hint_is_unchanged(tmp_path):
    error = stream_error(tmp_path, 403, {"error": {"code": 403, "status": "PERMISSION_DENIED",
                                                   "message": "Access requires an eligible paid billing account."}},
                         base="https://aiplatform.googleapis.com/v1/publishers/google/models")
    assert "Vertex" in error.detail and "结算账号" in error.detail
