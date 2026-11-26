import asyncio
import json

import pytest
from fastapi.testclient import TestClient

from app.agent_tools.guard import ToolError
from app.agent_tools.run_code import run
from app.chat.service import ChatService
from app.code_sandbox import router as sandbox_router, runner
from app.main import create_app
from app.models.schemas import DEMO_STUDENT
from tests.test_acceptance_support import isolated_settings
from tests.test_agent_regressions import chat_store
from tests.test_chat import FakeChat, parse, send


class CodeChat(FakeChat):
    def __init__(self, *snippets):
        super().__init__()
        self.snippets = snippets
        self.tools = set()

    async def stream(self, messages, tools=None):
        self.calls.append(list(messages))
        self.tools = {tool["function"]["name"] for tool in tools or []}
        if len(self.calls) == 1:
            yield "tool_calls", [
                {"id": f"run-{i}", "name": "run_code", "arguments": json.dumps({
                    "language": "python", "code": code, "stdin": "7\n",
                })}
                for i, code in enumerate(self.snippets)
            ]
            yield "finish", "tool_calls"
        else:
            yield "text", "已核对运行结果。"
            yield "finish", "stop"


def test_default_runs_without_approval_and_result_survives_readback(tmp_path):
    model = CodeChat("print(int(input()) ** 2)")
    with TestClient(create_app(isolated_settings(tmp_path), chat_model=model)) as client:
        assert client.get("/api/agent/settings").json()["run_code_approval"] is False
        cid = client.post("/api/conversations", json={}).json()["id"]
        events = send(client, cid, "验证 7 的平方", "req-code-0001")
        assert "tool_approval" not in dict(events)
        assert "run_code" in model.tools
        assert "不用运行结果代替讲解" in model.calls[0][0]["content"]
        record = dict(events)["tool_end"]
        assert record["ok"]
        expected = {
            "language": "python", "code": "print(int(input()) ** 2)", "stdout": "49\n", "stderr": "",
            "exit_code": 0, "timed_out": False, "ok": True, "status": "ok",
        }
        result = json.loads(record["output"])
        assert {key: result[key] for key in expected} == expected
        assert next(m["content"] for m in model.calls[1] if m["role"] == "tool") == record["output"]
        stored = client.get(f"/api/conversations/{cid}").json()["messages"][-1]
        assert stored["tool_calls"] == [record]
        assert client.app.state.chat_service.store.message_meta(stored["id"])["tool_calls"] == [record]


def test_blacklist_blocks_before_the_toolchain_runs(monkeypatch):
    def unexpected(_):
        pytest.fail("a blocked snippet must never start a toolchain")

    monkeypatch.setattr(runner, "get_toolchain", unexpected)
    result = json.loads(asyncio.run(run({"language": "python", "code": "import socket\nprint(1)"})))
    assert result["status"] == "blocked" and not result["ok"]
    assert "安全黑名单" in result["message"] and result["exit_code"] == -1
    assert result["stdout"] == result["stderr"] == "" and not result["timed_out"]


def test_runtime_timeout_and_stderr_use_sandbox_results(monkeypatch):
    failure = json.loads(asyncio.run(run({"language": "python", "code": "raise ValueError('check')"})))
    assert failure["status"] == "runtime_error" and failure["exit_code"] == 1
    assert "ValueError: check" in failure["stderr"] and not failure["timed_out"]

    monkeypatch.setattr(runner, "TIME_LIMIT_SECONDS", 0.2)
    timeout = json.loads(asyncio.run(run({"language": "python", "code": "while True:\n    pass"})))
    assert timeout["status"] == "timeout" and timeout["timed_out"] and not timeout["ok"]


def test_run_code_reuses_the_playground_input_and_concurrency_limits():
    with pytest.raises(ToolError, match="代码沙盒参数无效"):
        asyncio.run(run({"language": "python", "code": "x" * 20_001}))
    for _ in range(sandbox_router.MAX_CONCURRENT_RUNS):
        assert sandbox_router._slots.acquire(blocking=False)
    try:
        with pytest.raises(ToolError, match="沙盒正忙"):
            asyncio.run(run({"language": "python", "code": "print(1)"}))
    finally:
        for _ in range(sandbox_router.MAX_CONCURRENT_RUNS):
            sandbox_router._slots.release()


def test_approval_is_per_call_and_denial_never_runs_code(tmp_path, monkeypatch):
    executed = []

    async def track_run(body):
        executed.append(body.code)
        return await sandbox_router.run_limited(body)

    monkeypatch.setattr("app.agent_tools.run_code.run_limited", track_run)

    class Settings:
        def agent_config(self):
            return {"run_code_approval": True, "auto_approve": True}

    async def scenario():
        store = chat_store(tmp_path)
        cid = store.create_conversation(DEMO_STUDENT, title=None, problem=None, client_request_id=None)
        uid = store.add_user_message(cid, "核对两个算式", "req-approval-001")
        model = CodeChat("print(6 * 7)", "print(2 ** 5)")
        service = ChatService(store, lambda: model, settings=Settings())
        generation = service.begin(DEMO_STUDENT, cid, uid, [])
        approvals = []
        async for chunk in service.events(generation):
            for name, event in parse(chunk):
                if name == "tool_approval":
                    assert event["name"] == "run_code"
                    assert store.message_meta(generation.assistant_message_id)["pending_approval"] == event
                    assert executed == (["print(6 * 7)"] if approvals else [])
                    assert not service.resolve_approval(event["id"], True, allow_run_code=False)
                    assert service.resolve_approval(event["id"], not approvals)
                    approvals.append(event["id"])
        assert len(set(approvals)) == 2 and executed == ["print(6 * 7)"]
        meta = store.message_meta(generation.assistant_message_id)
        assert meta["pending_approval"] is None
        first, second = meta["tool_calls"]
        assert json.loads(first["output"])["stdout"] == "42\n"
        assert second["ok"] is False and "拒绝" in second["output"]
        assert [item["content"] for item in model.calls[-1] if item["role"] == "tool"] == [
            first["output"], second["output"],
        ]
        await service.close()

    asyncio.run(asyncio.wait_for(scenario(), timeout=10))


def test_approval_setting_persists_and_partial_writes_keep_other_settings(tmp_path):
    settings = isolated_settings(tmp_path)
    with TestClient(create_app(settings)) as client:
        assert client.put("/api/agent/settings", json={"auto_approve": True}).status_code == 200
        saved = client.put("/api/agent/settings", json={"run_code_approval": True}).json()
        assert saved["run_code_approval"] is saved["auto_approve"] is True
    with TestClient(create_app(settings)) as client:
        assert client.get("/api/agent/settings").json()["run_code_approval"] is True
        saved = client.put("/api/agent/settings", json={"run_code_approval": False}).json()
        assert saved["run_code_approval"] is False and saved["auto_approve"] is True


@pytest.mark.parametrize("address,headers", [(("192.0.2.1", 50000), {}),
    (("testclient", 50000), {"Origin": "https://untrusted.example"})])
def test_chat_respects_sandbox_access_even_if_the_model_calls_the_tool(tmp_path, monkeypatch, address, headers):
    monkeypatch.delenv(sandbox_router.ALLOW_REMOTE_ENV, raising=False)
    model = CodeChat("print(1)")
    app = create_app(isolated_settings(tmp_path), chat_model=model)
    with TestClient(app, client=address, headers=headers) as client:
        cid = client.post("/api/conversations", json={}).json()["id"]
        events = send(client, cid, "核对", "req-code-0002")
        assert "run_code" not in model.tools
        assert "不用运行结果代替讲解" not in model.calls[0][0]["content"]
        assert dict(events)["tool_end"]["output"] == "当前对话不支持这个工具。"


def test_queue_provenance_defaults_off_and_is_replaced_when_content_is_edited(tmp_path):
    store = chat_store(tmp_path)
    service = ChatService(store, FakeChat)
    cid = store.create_conversation(DEMO_STUDENT, title=None, problem=None, client_request_id=None)
    with store.connection() as db:
        db.execute("ALTER TABLE chat_outbox DROP COLUMN allow_run_code")
        db.execute("INSERT INTO chat_outbox(id, conversation_id, client_request_id, content, created_at) "
                   "VALUES ('legacy', ?, 'old', '原有输入', '2026-01-01')", (cid,))
    store.initialize()
    store.initialize()
    assert service.streams.item("legacy")["allow_run_code"] == 0
    item = service.streams.enqueue(cid, "来自本机", "new", allow_run_code=True)
    assert item["allow_run_code"] == 1
    assert service.streams.change(cid, item["id"], "外部编辑", allow_run_code=False)
    assert service.streams.item(item["id"])["allow_run_code"] == 0
