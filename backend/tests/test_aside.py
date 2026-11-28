import asyncio
import json
from types import SimpleNamespace

import pytest
from fastapi.testclient import TestClient

from app.agents.llm import ProviderError
from app.main import create_app
from tests.test_acceptance_support import isolated_settings
from tests.test_chat import FakeChat


BODY = {"selection": "栈是后进先出。", "question": "为什么？"}


@pytest.fixture
def aside(tmp_path):
    model = FakeChat(["最后放入的元素位于栈顶，最先被取出。"])
    app = create_app(isolated_settings(tmp_path), chat_model=model)
    with TestClient(app) as client:
        response = client.post("/api/conversations", json={})
        assert response.status_code == 201
        yield client, app.state.chat_service, model, response.json()["id"]


def endpoint(conversation_id):
    return f"/api/conversations/{conversation_id}/aside"


def raw_aside(client, conversation_id, *, disconnect=None):
    """Capture ASGI chunks individually instead of TestClient's buffered body."""
    async def exchange():
        messages = []
        received = False

        async def receive():
            nonlocal received
            if not received:
                received = True
                return {"type": "http.request", "body": json.dumps(BODY).encode(), "more_body": False}
            if disconnect is None:
                await asyncio.Future()
            else:
                await disconnect.wait()
            return {"type": "http.disconnect"}

        async def send(message):
            messages.append(message)

        path = endpoint(conversation_id)
        scope = {
            "type": "http", "asgi": {"version": "3.0", "spec_version": "2.3"},
            "http_version": "1.1", "scheme": "http", "method": "POST", "path": path,
            "root_path": "", "query_string": b"", "headers": [(b"content-type", b"application/json")],
        }
        await asyncio.wait_for(client.app(scope, receive, send), timeout=3)
        return messages

    return client.portal.call(exchange)


def test_aside_streams_only_text_in_separate_chunks(aside):
    client, _, _, conversation_id = aside
    events = raw_aside(client, conversation_id)
    assert events[0]["status"] == 200
    assert dict(events[0]["headers"])[b"content-type"] == b"text/plain; charset=utf-8"
    chunks = [event["body"].decode() for event in events[1:] if event.get("body")]
    assert len(chunks) > 1
    assert "".join(chunks) == "最后放入的元素位于栈顶，最先被取出。"
    assert events[-1]["more_body"] is False


def test_aside_uses_bounded_context_and_leaves_sqlite_untouched(aside):
    client, service, model, conversation_id = aside
    store = service.store
    with store.connection() as db:
        for index in range(8):
            store._insert(
                db, conversation_id, role="user" if index % 2 == 0 else "assistant",
                kind="text", content=f"会话第{index}条" + ("长" * 900 + "超出边界" if index == 2 else ""),
                status="complete",
            )
        for content, status, meta in (
            ("不完整回复", "streaming", {}),
            ("内部事件", "complete", {"system_event": {"type": "thread_report"}}),
            ("  ", "complete", {}),
        ):
            store._insert(db, conversation_id, role="user", kind="text", content=content, status=status, meta=meta)
    store.record_usage("existing", conversation_id, None, "chat", "fake", {"input_tokens": 10})

    def snapshot():
        with store.connection() as db:
            return [
                [tuple(row) for row in db.execute(query)]
                for query in (
                    "SELECT * FROM conversations ORDER BY id",
                    "SELECT * FROM conversation_messages ORDER BY seq",
                    "SELECT * FROM model_usage ORDER BY id",
                )
            ]

    before = snapshot()
    service.model_library = SimpleNamespace(service_settings=lambda purpose: purpose)
    model_purposes = []

    def build_model(purpose):
        model_purposes.append(purpose)
        return model

    service.model_factory = build_model
    response = client.post(endpoint(conversation_id), json={
        **BODY, "history": [
            {"role": "user", "content": "什么是栈？"},
            {"role": "assistant", "content": "栈是一种数据结构。"},
        ],
    })
    assert response.status_code == 200
    assert snapshot() == before
    assert model_purposes == ["memory"]
    assert len(model.calls) == 1
    system, user = model.calls[0]
    assert system == {
        "role": "system",
        "content": (
            "你在回答学习者对上文某句话的随手提问。根据下面的对话片段和被选中的原文，"
            "用中文简洁直接地回答，3～6 句，不要寒暄，不要复述问题。"
        ),
    }
    assert user["role"] == "user"
    snippet, rest = user["content"].split("\n\n被选中的原文\n")
    assert snippet.split("\n\n") == [
        "对话片段\n[user]: " + ("会话第2条" + "长" * 900)[:800],
        "[assistant]: 会话第3条", "[user]: 会话第4条", "[assistant]: 会话第5条",
        "[user]: 会话第6条", "[assistant]: 会话第7条",
    ]
    assert rest == "栈是后进先出。\n\n小窗问答\n[user]: 什么是栈？\n\n[assistant]: 栈是一种数据结构。\n\n[user]: 为什么？"


def test_aside_returns_404_for_missing_and_other_students(aside):
    client, service, model, _ = aside
    other = service.store.create_conversation("another-student", title=None, problem=None, client_request_id=None)
    for conversation_id in ("missing", other):
        response = client.post(endpoint(conversation_id), json=BODY)
        assert response.status_code == 404
    assert model.calls == []


@pytest.mark.parametrize("changes", [
    {"selection": ""},
    {"selection": "字" * 2001},
    {"question": "   "},
    {"question": "字" * 2001},
    {"history": [{"role": "user", "content": "历史"}] * 7},
    {"history": [{"role": "assistant", "content": "字" * 4001}]},
    {"history": [{"role": "user", "content": ""}]},
    {"history": [{"role": "system", "content": "历史"}]},
    {"extra": "unexpected"},
])
def test_aside_rejects_invalid_body(aside, changes):
    client, _, model, conversation_id = aside
    assert client.post(endpoint(conversation_id), json={**BODY, **changes}).status_code == 422
    assert model.calls == []


@pytest.mark.parametrize(("reply", "status", "detail"), [
    (ProviderError(503, "模型服务暂不可用。"), 503, "模型服务暂不可用。"),
    ("", 502, "模型没有返回文本，请重试。"),
])
def test_aside_maps_providers_errors_before_headers(aside, reply, status, detail):
    client, _, model, conversation_id = aside
    model.replies[:] = [reply]
    response = client.post(endpoint(conversation_id), json=BODY)
    assert (response.status_code, response.json()["detail"]) == (status, detail)


@pytest.mark.parametrize("after_first_chunk", [False, True])
def test_aside_disconnect_closes_the_model_stream(aside, after_first_chunk):
    client, _, model, conversation_id = aside
    disconnect = asyncio.Event()
    closed = []

    async def stream(messages):
        try:
            if after_first_chunk:
                yield "text", "第一块"
            disconnect.set()
            await asyncio.Future()
        finally:
            closed.append(True)

    model.stream = stream
    events = raw_aside(client, conversation_id, disconnect=disconnect)
    assert closed == [True]
    assert events[0]["status"] == (200 if after_first_chunk else 499)
