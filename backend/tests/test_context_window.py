import copy
import json
from types import SimpleNamespace

import pytest
from fastapi.testclient import TestClient

from app.chat.agent import (
    COMPRESS_PROMPT, SUMMARY_SECTIONS, chat_messages, compact_tool_results, context_budget,
    estimate_context_tokens, learning_context,
)
from app.chat.plan import PlanStore
from app.config import DEFAULT_CONTEXT_WINDOW
from app.main import create_app
from app.models.model_library_schemas import ModelEntry
from app.models.schemas import DEMO_STUDENT
from tests.test_acceptance_support import isolated_settings
from tests.test_chat import FakeChat, send, transcript_of


class WindowChat(FakeChat):
    def __init__(self, window):
        super().__init__()
        self.settings = SimpleNamespace(llm_context_window=window, llm_model="window-test")
        self.compression_inputs = []

    async def complete_json(self, messages):
        if messages[0]["content"] == COMPRESS_PROMPT:
            self.compression_inputs.append(json.loads(messages[-1]["content"]))
            return dict.fromkeys(SUMMARY_SECTIONS, "保留早期线索")
        return await super().complete_json(messages)


def test_model_window_defaults_and_api_round_trip(tmp_path):
    assert ModelEntry.model_validate({"id": "legacy", "name": "Legacy"}).context_window == DEFAULT_CONTEXT_WINDOW
    settings = isolated_settings(tmp_path)
    assert settings.llm_context_window == DEFAULT_CONTEXT_WINDOW
    with TestClient(create_app(settings)) as client:
        provider = client.post("/api/models/providers", json={
            "name": "Test Provider", "preset": "custom", "base_url": "https://example.test/v1",
            "auth_mode": "api_key", "api_key": "sample-key-for-test",
        }).json()
        url = f"/api/models/providers/{provider['id']}/models"
        assert client.post(url, json={"id": "legacy"}).json()["context_window"] == DEFAULT_CONTEXT_WINDOW
        assert client.post(url, json={"id": "custom", "context_window": 64_000}).json()["context_window"] == 64_000
        for invalid in (0, -8, 1.2, True, "32000"):
            assert client.patch(f"{url}/custom", json={"context_window": invalid}).status_code == 422
        changed = client.patch(f"{url}/custom", json={"context_window": 48_000})
        assert changed.json()["context_window"] == 48_000
        assert client.patch(f"{url}/custom", json={"name": "Custom"}).json()["context_window"] == 48_000
    app = create_app(settings)
    with TestClient(app) as client:
        catalog = {item["model_id"]: item["context_window"] for item in client.get("/api/models").json()}
        assert catalog == {"legacy": DEFAULT_CONTEXT_WINDOW, "custom": 48_000}
        assert app.state.model_library.resolve(f"{provider['id']}/custom").llm_context_window == 48_000


@pytest.mark.parametrize(("window", "compresses"), [(16_384, True), (65_536, False)])
def test_selected_window_controls_history_and_only_older_turns_are_summarized(tmp_path, window, compresses):
    model = WindowChat(window)
    settings = isolated_settings(tmp_path)
    app = create_app(settings, chat_model=model)
    with TestClient(app) as client:
        cid = client.post("/api/conversations", json={}).json()["id"]
        store = app.state.chat_service.store
        old = store.add_user_message(cid, "早期问题\n" + "甲" * 10_000, "context-old")
        recent = store.add_user_message(cid, "近期问题逐字保留", "context-recent")
        # Queued inputs can be stored before a reply that belongs to an earlier turn.
        old_reply = store.start_reply(cid, old, [])
        plan_call = {"id": "old-plan", "name": "update_plan", "arguments": "{}", "output": "旧计划工具数据"}
        store.finish_reply(old_reply, content="早期迟到的回复", status="complete", meta={"tool_calls": [plan_call]})
        recent_reply = store.start_reply(cid, recent, [])
        store.finish_reply(recent_reply, content="近期回复逐字保留", status="complete")
        plans = PlanStore(store)
        plans.update(cid, DEMO_STUDENT, [{"title": "计划原文", "status": "in_progress", "note": "保留说明"}])
        plan, _ = plans.context(cid, DEMO_STUDENT, consume=False)

        events = send(client, cid, "当前问题逐字保留", "context-current")
        markers = [data for name, data in events if name == "context_compressed"]
        sent = transcript_of(model.calls[0])
        assert [item["content"] for item in sent[-3:]] == ["近期问题逐字保留", "近期回复逐字保留", "当前问题逐字保留"]
        assert learning_context(model.calls[0])["learning_plan"] == plan
        assert any(item["content"] == "早期迟到的回复" for item in sent) is (not compresses)
        assert len(markers) == len(model.compression_inputs) == int(compresses)
        if compresses:
            payload = json.dumps(model.compression_inputs[0], ensure_ascii=False)
            assert "早期迟到的回复" in payload and "早期问题" in payload
            for protected in ("近期问题", "近期回复", "当前问题", "计划原文", "旧计划工具数据"):
                assert protected not in payload
            assert markers[0]["up_to_seq"] == 1
            assert all(f"【{label}】" in markers[0]["summary"] for label in SUMMARY_SECTIONS.values())
            assert learning_context(model.calls[0])["compressed_session_history"] == markers[0]["summary"]
        expected = markers[0] if compresses else None
        assert client.get(f"/api/conversations/{cid}").json()["context_summary"] == expected

    with TestClient(create_app(settings, chat_model=WindowChat(window))) as client:
        restored = client.get(f"/api/conversations/{cid}").json()
        assert restored["context_summary"] == expected
        assert any(message["id"] == old_reply for message in restored["messages"])


def test_tool_chain_compacts_old_results_and_keeps_full_pairs_and_plan(tmp_path, monkeypatch):
    plan_output = "计划结果逐字保留 " + "plan " * 150
    search_results = []

    class ToolChat(WindowChat):
        async def stream(self, messages, tools=None):
            self.calls.append(copy.deepcopy(messages))
            round_number = len(self.calls)
            if round_number == 1:
                # Each result fits on its own. Together they cross the selected window's threshold.
                available = context_budget(self) - estimate_context_tokens([*messages, *tools])
                assert available > 4000
                search_results.extend([
                    "较早的搜索结果 https://example.test/old " + "old facts " * (available // 4),
                    "最新搜索结果 " + "recent facts " * (available // 5),
                ])
            if round_number <= 2:
                names = ["session_search", "update_plan"] if round_number == 1 else ["session_search"]
                yield "tool_calls", [
                    {"id": f"tool-{round_number}-{index}", "name": name, "arguments": json.dumps({"query": "stack"})}
                    for index, name in enumerate(names)
                ]
            else:
                yield "text", "工具链已完成。"
            yield "finish", "stop"

    search_calls = 0

    async def run_tool(name, _arguments, _ctx):
        nonlocal search_calls
        if name == "update_plan":
            return plan_output
        output = search_results[search_calls]
        search_calls += 1
        return output

    monkeypatch.setattr("app.chat.service.run_tool", run_tool)
    model = ToolChat(32_768)
    with TestClient(create_app(isolated_settings(tmp_path), chat_model=model)) as client:
        cid = client.post("/api/conversations", json={}).json()["id"]
        events = send(client, cid, "检查工具上下文", "context-tools")
        markers = [data for name, data in events if name == "context_compressed"]
        assert len(markers) == 1
        assert "https://example.test/old" in markers[0]["summary"]
        assert "最新搜索结果" not in markers[0]["summary"]
        assert not model.compression_inputs
        assert len(model.calls) == 3
        old_output, newest_output = search_results
        assert next(item["content"] for item in model.calls[1] if item.get("tool_call_id") == "tool-1-0") == old_output
        for messages in model.calls[1:]:
            for index, message in enumerate(messages):
                ids = [call["id"] for call in message.get("tool_calls", [])]
                assert [result["tool_call_id"] for result in messages[index + 1:index + 1 + len(ids)]] == ids
            assert [call["id"] for item in messages for call in item.get("tool_calls", [])] == [
                item["tool_call_id"] for item in messages if item["role"] == "tool"
            ]
        sent = {item["tool_call_id"]: item["content"] for item in model.calls[-1] if item["role"] == "tool"}
        assert sent == {"tool-1-0": markers[0]["summary"], "tool-1-1": plan_output, "tool-2-0": newest_output}
        restored = client.get(f"/api/conversations/{cid}").json()
        reply = restored["messages"][-1]
        assert reply["id"] == markers[0]["message_id"]
        assert reply["tool_context_summary"] == markers[0]["summary"]
        assert [call["output"] for call in reply["tool_calls"]] == [old_output, plan_output, newest_output]


def test_tool_compaction_respects_legacy_checkpoint_retry_notice():
    call = {"role": "assistant", "content": "", "tool_calls": [
        {"id": "result-id", "type": "function", "function": {"name": "session_search", "arguments": "{}"}},
    ]}
    result = {"role": "tool", "tool_call_id": "result-id", "content": "书" * 1000}
    retry_notice = {"role": "user", "content": "legacy retry notice"}
    tools = copy.deepcopy([call, result])
    messages = [call, result, retry_notice]
    assert not compact_tool_results(messages, tools, 500, newest_budget=2000)
    summaries = compact_tool_results(messages, tools, 500, newest_budget=900)
    assert summaries == {1: tools[1]["content"]}
    assert messages == [call, tools[1], retry_notice]
    assert tools[1]["tool_call_id"] == "result-id"


def test_existing_summary_uses_original_row_boundary_for_late_replies():
    history = [
        {"id": "old", "seq": 1, "role": "user", "reply_to": None, "kind": "text",
         "content": "被旧摘要覆盖", "status": "complete", "meta_json": "{}"},
        {"id": "late", "seq": 3, "role": "assistant", "reply_to": "old", "kind": "text",
         "content": "历史中较晚写入的回复", "status": "complete", "meta_json": "{}"},
    ]
    prompt = chat_messages(history, [], None, [], compressed_summary="旧版摘要", compressed_up_to_seq=2)
    assert transcript_of(prompt) == [{"role": "assistant", "content": "历史中较晚写入的回复"}]
