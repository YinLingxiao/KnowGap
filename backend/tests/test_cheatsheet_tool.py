import asyncio
import json
from types import SimpleNamespace

import pytest
from fastapi.testclient import TestClient

from app.agent_tools.cheatsheet_tool import TOOL_NAME, run
from app.agent_tools.guard import ToolError
from app.main import create_app
from tests.test_acceptance_support import isolated_settings
from tests.test_chat import FakeChat, send


class SheetChat(FakeChat):
    def __init__(self, generated):
        super().__init__(analyses=[generated])
        self.tool_names = []

    async def stream(self, messages, tools=None):
        self.tool_names.append({tool["function"]["name"] for tool in tools or []})
        self.calls.append(list(messages))
        if len(self.calls) == 1:
            yield "tool_calls", [{"id": "sheet-call", "name": TOOL_NAME, "arguments": "{}"}]
            yield "finish", "tool_calls"
        else:
            yield "text", "请查看一页纸结果。"
            yield "finish", "stop"


@pytest.mark.parametrize("assigned_to_space", [False, True])
def test_cheatsheet_is_not_registered_or_executed_in_plain_chat(tmp_path, assigned_to_space):
    model = SheetChat({})
    with TestClient(create_app(isolated_settings(tmp_path), chat_model=model)) as client:
        body = {}
        if assigned_to_space:
            subject = client.post("/api/subjects", json={"name": "数列"}).json()
            body["subject_id"] = subject["id"]
        cid = client.post("/api/conversations", json=body).json()["id"]
        result = dict(send(client, cid, "帮我出一页纸", "req-sheet-0001"))["tool_end"]
    assert all(TOOL_NAME not in names for names in model.tool_names)
    assert TOOL_NAME not in model.calls[0][0]["content"]
    assert not result["ok"] and result["output"] == "当前对话不支持这个工具。"


@pytest.mark.parametrize("role", ["main", "thread"])
def test_cheatsheet_uses_the_button_builder_validator_and_cache(tmp_path, role):
    model = SheetChat({
        "formulas": [{"name": "无效项"}, {"name": "等比数列", "formula": "$a_n=a_1q^{n-1}$"}],
        "quiz": [{"question": "无答案"}],
    })
    with TestClient(create_app(isolated_settings(tmp_path), chat_model=model)) as client:
        subject = client.post("/api/subjects", json={"name": "数列"}).json()
        sid = subject["id"]
        cid = subject["main_conversation_id"] if role == "main" else client.post(
            f"/api/subjects/{sid}/threads", json={"title": "等比数列", "client_request_id": "thread-sheet-0001"},
        ).json()["id"]
        result = dict(send(client, cid, "整理一页考前纸", "req-sheet-0002"))["tool_end"]
        assert result["ok"] and all(TOOL_NAME in names for names in model.tool_names)
        assert TOOL_NAME in model.calls[0][0]["content"]
        sheet = json.loads(result["output"])
        assert [formula["name"] for formula in sheet["sections"]["formulas"]] == ["等比数列"]
        assert sheet["sections"]["quiz"] == []
        assert "等比数列" in sheet["markdown"] and sheet["subject_id"] == sid
        button_sheet = client.post(f"/api/subjects/{sid}/cheatsheet", json={}).json()
        assert button_sheet == {**sheet, "cached": True}
        restored = client.get(f"/api/conversations/{cid}").json()["messages"][-1]
        assert restored["tool_calls"] == [result]


def test_cheatsheet_reports_validation_failure_to_the_model(tmp_path):
    model = SheetChat({"formulas": [{"name": "没有公式"}], "quiz": [{}]})
    with TestClient(create_app(isolated_settings(tmp_path), chat_model=model)) as client:
        subject = client.post("/api/subjects", json={"name": "数列"}).json()
        result = dict(send(client, subject["main_conversation_id"], "帮我出一页纸", "req-sheet-0003"))["tool_end"]
    assert not result["ok"] and "未通过一页纸校验" in result["output"]
    assert next(turn["content"] for turn in model.calls[1] if turn["role"] == "tool") == result["output"]


def test_cheatsheet_tool_does_not_accept_a_scope_override():
    with pytest.raises(ToolError, match="不接受参数"):
        asyncio.run(run({"subject_id": "another-space"}, SimpleNamespace(subject_id="current")))
    with pytest.raises(ToolError, match="只能在学习空间"):
        asyncio.run(run({}, SimpleNamespace(subject_id=None)))
