"""Per-mode behavior, narrowed schema, and the general default path."""

import asyncio
import json

import pytest
from fastapi.testclient import TestClient

from app.agent_tools import problem_search, web_search
from app.chat.agent import chat_messages, learning_context
from app.chat.service import ChatService
from app.chat.prompts import CONTEXT_PROMPTS, ROLE_PROMPTS
from app.chat.skills import attachment_guidance, builtin_skills, mode_widgets, recommend_widget, widget_prompt_for
from app.chat.store import ChatStore
from app.main import create_app
from app.memory.store import Store
from app.services.materials import MaterialStore
from tests.test_acceptance_support import isolated_settings
from tests.test_chat import FakeChat, parse
from tests.test_research_mode import Fetcher, SearchClient


STUDENT = "demo-student-001"
MODES = ("explain", "solve", "practice", "plan", "research", "organize", "review")
ROWS = [{"role": "user", "content": "你好", "kind": "text", "status": "complete", "meta_json": "{}"}]

def system_for(role: str = "chat", mode: str | None = None) -> str:
    messages = chat_messages(ROWS, [], None, [], conversation_role={"role": role}, mode=mode)
    return messages[0]["content"]


def schema_section(prompt: str) -> str:
    return prompt.split("【内联可交互学习微件规范（", 1)[1].split("【卡片写作与流式输出约定】", 1)[0]


@pytest.mark.parametrize("mode", MODES)
def test_mode_injects_label_prompt_and_hard_card_limit(mode):
    skill = builtin_skills.get_mode(mode)
    system = system_for("chat", mode)

    assert f"【本模式：{skill.title}】\n{skill.body()}" in system
    assert "回答原则：" not in system
    if mode_widgets(mode):
        assert f"本模式只使用以下卡片：{','.join(skill.widgets)}；其它类型一律不要输出。" in system
    else:
        assert "本模式不使用交互卡片" in system
        assert "【内联可交互学习微件规范（" not in system
    assert ("【沙箱可视化卡规范（" in system) == (mode in {"explain", "solve"})


@pytest.mark.parametrize("mode", MODES)
def test_main_mode_preserves_body_and_card_rule_without_widget_guides(mode):
    skill = builtin_skills.get_mode(mode)
    system = system_for("main", mode)

    card_rule = (
        f"本模式只使用以下卡片：{','.join(skill.widgets)}；其它类型一律不要输出。"
        if skill.widgets else "本模式不使用交互卡片，直接用文字或计划工具回复。"
    )
    assert f"【本模式：{skill.title}】\n{skill.body()}\n{card_rule}" in system
    assert "【内联可交互学习微件规范（" not in system
    assert "【卡片写作与流式输出约定】" not in system
    assert "【沙箱可视化卡规范（" not in system


def test_practice_schema_keeps_only_micro_quiz():
    system = system_for("chat", "practice")
    schema = schema_section(system)

    assert "3. 随堂小测" in schema
    for marker in ("1. 分步推演", "2. 概念对比", "4. 代码实验台", "5. 缺口卡"):
        assert marker not in schema
    assert "本模式只用下面这 1 种类型" in schema
    assert "5 种类型" not in schema
    assert "【沙箱可视化卡规范（" not in system


def test_recommended_widget_respects_mode_allowlist():
    assert recommend_widget("chat", "练习一下栈和队列的区别", mode="practice").startswith("micro_quiz")
    assert recommend_widget("chat", "栈和队列的区别是什么", mode="practice") is None
    assert recommend_widget("chat", "给我制定一下这周复习算法和链表的计划", mode="plan") is None
    assert recommend_widget("chat", "调研一下 React 和 Vue 的区别", mode="research").startswith("comparison_matrix")
    assert recommend_widget("chat", "画个二叉树遍历动画", mode="research") is None
    ctx = learning_context(chat_messages(
        [{"role": "user", "content": "栈和队列有什么区别", "kind": "text", "status": "complete", "meta_json": "{}"}],
        [], None, [], conversation_role={"role": "chat"}, mode="plan",
    ))
    assert ctx["recommended_widget"] is None


def test_organize_mode_with_blank_file_turn_goes_straight_to_notes():
    for mode in ("organize", "review"):
        guidance = attachment_guidance("chat", mode)
        assert "直接按当前模式整理材料" in guidance and "加载 file_to_notes" in guidance
        assert "再问用户想怎么处理" not in guidance


def test_review_schema_keeps_contrasts_quiz_and_gap_only():
    system = system_for("chat", "review")
    schema = schema_section(system)

    for marker in ("2. 概念对比", "3. 随堂小测", "5. 缺口卡"):
        assert marker in schema
    for marker in ("1. 分步推演", "4. 代码实验台"):
        assert marker not in schema
    assert "本模式只用下面这 3 种类型" in schema
    assert "【沙箱可视化卡规范（" not in system
    assert "read_document" in system and "gap 卡" in system


def test_research_mode_enables_web_search_in_chat(tmp_path, monkeypatch):
    class Capture(FakeChat):
        async def stream(self, messages, tools=None):
            self.calls.append((messages, {tool["function"]["name"] for tool in (tools or [])}))
            yield "text", "好。"
            yield "finish", "stop"

    model = Capture()
    link = "https://standards.example/http3"
    monkeypatch.setattr(web_search, "_client", lambda _ctx: SearchClient([], [link]))
    monkeypatch.setattr(problem_search, "_fetcher", lambda: Fetcher([], {link: "HTTP/3 uses QUIC."}))
    with TestClient(create_app(isolated_settings(tmp_path), chat_model=model)) as client:
        cid = client.post("/api/conversations", json={}).json()["id"]
        r1 = client.post(
            f"/api/conversations/{cid}/messages",
            json={"content": "查一下 HTTP/3 的差异", "client_request_id": "req-res-1", "mode": "research"},
        )
        assert r1.status_code == 200
        assert {"web_search", "web_fetch"} <= {data["name"] for kind, data in parse(r1.text) if kind == "tool_start"}
        r2 = client.post(
            f"/api/conversations/{cid}/messages",
            json={"content": "讲一下快速排序", "client_request_id": "req-exp-1", "mode": "explain"},
        )
        assert r2.status_code == 200

    _, research_tools = model.calls[0]
    _, explain_tools = model.calls[1]
    assert not research_tools
    assert not ({"web_search", "web_fetch"} & explain_tools)


@pytest.mark.parametrize("role", ["main", "thread", "chat"])
def test_mode_none_keeps_the_role_base_and_default_card_contract(role):
    system = system_for(role, None)

    assert system.startswith(f"{ROLE_PROMPTS[role]}\n\n{CONTEXT_PROMPTS[role]}")
    assert "【技能目录】" in system and "【本模式：" not in system
    assert all(builtin_skills.get_mode(mode).body() not in system for mode in MODES)
    assert (widget_prompt_for(None) in system) == (role != "main")


def test_invalid_mode_is_rejected_by_the_api(tmp_path):
    with TestClient(create_app(isolated_settings(tmp_path), chat_model=FakeChat(["好。"]))) as client:
        conversation = client.post("/api/conversations", json={}).json()["id"]
        for mode, request_id in (("quiz", "req-bad-quiz"), ("practice ", "req-bad-space")):
            response = client.post(
                f"/api/conversations/{conversation}/messages",
                json={"content": "你好", "client_request_id": request_id, "mode": mode},
            )
            assert response.status_code == 422, (mode, response.text)


def test_valid_mode_is_saved_on_the_user_message(tmp_path):
    settings = isolated_settings(tmp_path)
    with TestClient(create_app(settings, chat_model=FakeChat(["好。"]))) as client:
        conversation = client.post("/api/conversations", json={}).json()["id"]
        response = client.post(
            f"/api/conversations/{conversation}/messages",
            json={"content": "帮我练两道题", "client_request_id": "req-mode-ok", "mode": "practice"},
        )
        assert response.status_code == 200, response.text

        chat = ChatStore(Store(settings.resolved_database_path()))
        user = next(row for row in chat.history(conversation) if row["role"] == "user")
        assert json.loads(user["meta_json"])["mode"] == "practice"


def test_begin_reads_mode_from_the_user_message_meta(tmp_path):
    async def scenario():
        base = Store(tmp_path / "inherit.sqlite3")
        base.initialize()
        MaterialStore(base).initialize()
        chat = ChatStore(base)
        chat.initialize()
        conversation = chat.create_conversation(
            STUDENT, title=None, problem=None, client_request_id="conv-mode-inherit",
        )
        user_id = chat.add_user_message(conversation, "帮我练两道题", "req-mode-inherit")
        chat.merge_meta(user_id, {"mode": "practice"})
        service = ChatService(chat, lambda: FakeChat(["好。"]))
        generation = service.begin(STUDENT, conversation, user_id, [])

        assert generation.mode == "practice"
        await generation.task

    asyncio.run(scenario())
