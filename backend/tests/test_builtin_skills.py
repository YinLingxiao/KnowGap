"""Acceptance tests for bundled skills, prompt assembly, and worker dispatch."""

import asyncio
import json
from pathlib import Path
import runpy
import sys
from types import ModuleType, SimpleNamespace

import pytest
from fastapi.testclient import TestClient
import yaml

from app.agent_tools import DEFINITIONS, run as run_tool
from app.agent_tools.guard import ToolError
from app.agents.llm import ProviderError
from app.chat.agent import PROPOSE_REVIEW_TOOL, chat_messages, learning_context
from app.chat.skills import builtin_skills
from app.main import create_app
from tests.test_acceptance_support import isolated_settings
from tests.test_chat import FakeChat, parse
from tests.test_thread_coordination import STUDENT, settle, setup

MODES = {"explain", "solve", "practice", "plan", "research", "organize", "review"}
FILE_SKILLS = {
    "read_pdf", "read_docx", "read_pptx", "read_xlsx", "make_pdf", "make_docx", "make_pptx", "make_xlsx",
    "file_close_read", "file_to_notes", "file_check_work", "file_data_explain", "file_summary", "file_quiz",
    "file_qa", "file_edit", "file_export",
}
OTHER_SKILLS = {
    "deep_explain", "socratic_practice", "study_note_builder", "problem_drill", "roadmap_planner",
    "onboarding_interview", "knowgap-visual", "transfer_learning",
}
TOOL_NAMES = {definition["function"]["name"] for definition in DEFINITIONS} | {PROPOSE_REVIEW_TOOL}
CHAT_MODE_TOOLS = {
    "explain": {"search_materials", "read_document", "update_plan"},
    "solve": {"search_materials", "read_document", "run_code", "update_plan"},
    "practice": {"search_materials", "read_document", "search_good_problems", "verify_problem_variant", "update_plan"},
    "plan": {"update_plan", "agenda_list", "agenda_add", "agenda_update"},
    "research": {"search_materials", "read_document", "web_search", "web_fetch"},
    "organize": {"search_materials", "read_document", "create_document", "edit_document", "update_plan"},
    "review": {"search_materials", "read_document", "create_document"},
}


class Capture(FakeChat):
    async def stream(self, messages, tools=None):
        self.calls.append((list(messages), {tool["function"]["name"]: tool["function"] for tool in tools or []}))
        yield "text", "我们继续。"
        yield "finish", "stop"


def test_builtin_catalog_validates_manifests():
    skills = builtin_skills.catalog()
    assert set(skills) == MODES | FILE_SKILLS | OTHER_SKILLS
    assert {name for name, skill in skills.items() if skill.kind == "mode"} == MODES
    assert {name for name, skill in skills.items() if skill.kind == "file"} == FILE_SKILLS
    for name, skill in skills.items():
        assert name == skill.name == skill.folder.name
        assert len(skill.description.splitlines()) == 1
        assert set(skill.tools) <= TOOL_NAMES
        assert set(skill.widgets) <= builtin_skills.WIDGETS
        assert 0 < len(skill.body()) <= builtin_skills.MAX_BODY


def manifest(tmp_path, fields=None, body="先检查输入。"):
    folder = tmp_path / "test-skill"
    folder.mkdir(exist_ok=True)
    data = {"name": "test-skill", "description": "测试技能。", "kind": "guide", "tools": [], "widgets": []}
    for field, value in (fields or {}).items():
        if value is None:
            del data[field]
        else:
            data[field] = value
    path = folder / "SKILL.md"
    path.write_text(f"---\n{yaml.safe_dump(data, allow_unicode=True)}---\n\n{body}\n", encoding="utf-8")
    return path


@pytest.mark.parametrize("fields,body,error", [
    ({"name": None}, "正文", "缺少必填字段"),
    ({"name": "other"}, "正文", "文件夹名"),
    ({"description": "一行\n两行"}, "正文", "description"),
    ({"kind": "other"}, "正文", "未知技能类型"),
    ({"tools": "read_document"}, "正文", "字符串列表"),
    ({"tools": ["unregistered"]}, "正文", "tools 包含未知项"),
    ({"widgets": ["unregistered"]}, "正文", "widgets 包含未知项"),
    ({"widgets": None}, "正文", "缺少必填字段"),
    ({}, "", "正文无效"),
    ({}, "文" * (builtin_skills.MAX_BODY + 1), "正文无效"),
], ids=["missing-name", "wrong-name", "multiline-description", "invalid-kind", "wrong-tool-type",
        "unknown-tool", "unknown-card", "missing-widgets", "empty-body", "long-body"])
def test_invalid_manifests(tmp_path, fields, body, error):
    with pytest.raises(ValueError, match=error):
        builtin_skills.parse_skill(manifest(tmp_path, fields, body), TOOL_NAMES)


def test_manifest_accepts_frontmatter_and_body_at_their_limits(tmp_path):
    body = "文" * builtin_skills.MAX_BODY
    path = manifest(tmp_path, body=body)
    header, closing, remainder = path.read_text(encoding="utf-8")[4:].partition("\n---\n")
    comment = "#" + "字" * (builtin_skills.MAX_FRONTMATTER - len(header) - 2)
    path.write_text(f"---\n{header}\n{comment}{closing}{remainder}", encoding="utf-8")

    skill = builtin_skills.parse_skill(path, TOOL_NAMES)
    assert skill.name == "test-skill"
    assert skill.body() == body


def test_builtin_reference_is_lazy_and_must_be_cited(tmp_path, monkeypatch):
    body = "用到细节时请读 [操作说明](references/steps.md)。"
    path = manifest(tmp_path, body=body)
    skill = builtin_skills.parse_skill(path, TOOL_NAMES)
    references = path.parent / "references"
    references.mkdir()
    (references / "uncited.md").write_text("不应被读取。", encoding="utf-8")
    monkeypatch.setattr(builtin_skills, "catalog", lambda: {skill.name: skill})
    ctx = SimpleNamespace(user_skill_ids=set())

    def load(reference=None):
        args = {"skill": skill.name, **({"reference": reference} if reference else {})}
        return asyncio.run(run_tool("load_skill", args, ctx))

    assert load() == body  # The cited file does not exist yet.
    for name in ("references/steps.md", "references/uncited.md", "references/../SKILL.md", str(path)):
        with pytest.raises(ToolError):
            load(name)
    cited = references / "steps.md"
    cited.write_text("详细的操作说明。", encoding="utf-8")
    assert load("./references/steps.md") == "详细的操作说明。"
    cited.write_text("文" * (builtin_skills.MAX_REFERENCE + 1), encoding="utf-8")
    with pytest.raises(ToolError, match="超过"):
        load("references/steps.md")


def test_catalog_lists_all_builtins_and_current_user_skills(tmp_path):
    model = Capture()
    with TestClient(create_app(isolated_settings(tmp_path), chat_model=model)) as client:
        custom = client.post("/api/skills", json={
            "name": "概念卡方法", "role": "chat", "description": "用例子做概念卡。", "content": "独立正文标记。",
        }).json()
        hidden = client.post("/api/skills", json={"name": "支线技巧", "role": "thread", "content": "另一个技能。"}).json()
        chat = client.post("/api/conversations", json={}).json()["id"]
        assert client.post(f"/api/conversations/{chat}/messages", json={
            "content": "做概念卡", "client_request_id": "catalog-message",
        }).status_code == 200
    messages, tools = model.calls[0]
    system = messages[0]["content"]
    for name, skill in builtin_skills.catalog().items():
        assert f"- {name}：{skill.description}" in system
    assert f"- {custom['id']}：概念卡方法——用例子做概念卡。" in system
    assert "独立正文标记。" not in system and hidden["id"] not in system
    assert set(tools["load_skill"]["parameters"]["properties"]["skill"]["enum"]) == MODES | FILE_SKILLS | OTHER_SKILLS | {custom["id"]}
    assert {"agenda_list", "create_document", "skill_manage"} <= set(tools)
    assert {"web_search", "web_fetch", "search_good_problems", "verify_problem_variant"}.isdisjoint(tools)


@pytest.mark.parametrize("mode", sorted(MODES))
def test_selected_mode_only_sends_its_body_cards_and_tools(tmp_path, mode):
    model = Capture()
    with TestClient(create_app(isolated_settings(tmp_path), chat_model=model), base_url="http://localhost") as client:
        chat = client.post("/api/conversations", json={}).json()["id"]
        response = client.post(f"/api/conversations/{chat}/messages", json={
            "content": "看一下链表", "client_request_id": "mode-message", "mode": mode,
        })
        assert response.status_code == 200 and any(name == "done" for name, _ in parse(response.text)), response.text
    messages, tools = model.calls[0]
    system = messages[0]["content"]
    selected = builtin_skills.get_mode(mode)
    assert selected.body() in system
    for name in MODES - {mode}:
        assert builtin_skills.get_mode(name).body() not in system
    assert "skill_hint" not in learning_context(messages)
    for card in builtin_skills.CARD_KEYS:
        assert (f'{{"type":"{card}"' in system) == (card in selected.widgets)
    assert ("【沙箱可视化卡规范（" in system) == (builtin_skills.VISUAL_KEY in selected.widgets)
    if mode == "research":
        assert not tools  # The server runs retrieval before the tool-free answer stage.
    else:
        assert set(tools) == CHAT_MODE_TOOLS[mode] | {"load_skill", "session_search", "memory"}


@pytest.mark.parametrize("skill_id", sorted(FILE_SKILLS))
def test_load_skill_reads_all_file_workflows(skill_id):
    ctx = SimpleNamespace(user_skill_ids=set())
    result = asyncio.run(run_tool("load_skill", {"skill": skill_id}, ctx))
    assert result == builtin_skills.catalog()[skill_id].body()


def test_attachment_intent_does_not_inject_a_skill():
    rows = [dict(role="user", content="把这份材料整理成复习笔记并导出 Word", kind="text", status="complete", meta_json="{}")]
    messages = chat_messages(rows, [], None, [], attached_files=[{"id": "f1", "name": "讲义.pdf"}])
    context = learning_context(messages)
    assert "active_skill" not in context and "skill_hint" not in context
    assert "excerpt_complete" in context["attachment_guidance"] and "[资料N]" in context["attachment_guidance"]
    for message in (message for message in messages if message["role"] == "system"):
        assert all(builtin_skills.catalog()[name].body() not in message["content"] for name in FILE_SKILLS)


class DispatchModel(Capture):
    def __init__(self, *, fail_worker=False):
        super().__init__()
        self.fail_worker = fail_worker

    async def stream(self, messages, tools=None):
        role = learning_context(messages)["conversation_role"]["role"]
        if role == "main" and not any(message["role"] == "tool" for message in messages):
            properties = next(tool["function"]["parameters"]["properties"] for tool in tools
                              if tool["function"]["name"] == "dispatch_thread")
            assert set(properties["mode"]["enum"]) == MODES
            assert "skill" not in properties
            yield "tool_calls", [{"id": "dispatch-test", "name": "dispatch_thread", "arguments": json.dumps({
                "title": "资料核对", "task": "查找链表定义与出处", "mode": "research",
            })}]
            yield "finish", "tool_calls"
            return
        if role == "thread" and self.fail_worker:
            raise ProviderError(502, "模拟执行中断")
        async for event in super().stream(messages, tools):
            yield event


@pytest.mark.parametrize("resume", [False, True], ids=["fresh-worker", "resume-worker"])
def test_dispatch_mode_reaches_worker_and_survives_resume(tmp_path, resume):
    async def scenario():
        model = DispatchModel(fail_worker=resume)
        store, service, space, main = setup(tmp_path, model)
        try:
            user = store.add_user_message(main, "查找链表定义与出处", "dispatch-mode-user")
            await service.begin(STUDENT, main, user, []).task
            await settle(service)
            [thread] = store.threads(space, STUDENT)
            first, reply = store.conversation(thread.id, STUDENT).messages
            assert store.message_meta(first.id)["mode"] == "research"
            if resume:
                assert reply.status == "failed" and reply.checkpoint_available
                model.fail_worker = False
                generation = service.resume(STUDENT, thread.id, reply.id)
                assert generation.mode == "research"
                await generation.task
            assert store.message(reply.id, STUDENT).status == "complete"
            [(messages, tools)] = [(messages, tools) for messages, tools in model.calls
                                   if learning_context(messages)["conversation_role"]["role"] == "thread"]
            assert builtin_skills.get_mode("research").body() in messages[0]["content"]
            assert builtin_skills.get_mode("explain").body() not in messages[0]["content"]
            assert not tools
        finally:
            await service.close()

    asyncio.run(scenario())


def test_legacy_skill_paths_are_removed():
    chat = builtin_skills.BUILTIN_DIR.parents[1]
    assert not (chat / "prompts/zh/modes.yaml").exists()
    assert not list((chat / "skills/system").glob("*.yaml"))
    assert not (chat / "skills/file_skills.py").exists()
    assert not (chat / "skills/main_skills.py").exists()
    assert not (chat / "skills/thread_skills.py").exists()
    assert not (chat / "skills/visual_guide.py").exists()


def test_packaging_includes_all_builtin_files(monkeypatch):
    backend = builtin_skills.BUILTIN_DIR.parents[3]
    app_data = []

    def analysis(*args, **kwargs):
        app_data.extend(kwargs["datas"])
        return SimpleNamespace(pure=[], scripts=[], binaries=[], datas=app_data)

    for name in ("PyInstaller", "PyInstaller.utils", "PyInstaller.utils.hooks"):
        module = ModuleType(name)
        module.collect_data_files = module.collect_dynamic_libs = module.collect_submodules = lambda *a, **k: []
        monkeypatch.setitem(sys.modules, name, module)
    runpy.run_path(str(backend / "knowgap.spec"), init_globals={
        "SPECPATH": str(backend), "Analysis": analysis, "PYZ": lambda *a: None,
        "EXE": lambda *a, **k: None, "COLLECT": lambda *a, **k: None,
    })
    packaged = {}
    for source, destination in app_data:
        folder = Path(source)
        for path in folder.rglob("*"):
            if path.is_file():
                packaged[path] = Path(destination) / path.relative_to(folder)
    for path in builtin_skills.BUILTIN_DIR.rglob("*"):
        if path.is_file():
            assert packaged[path] == path.relative_to(backend)


# Plan mode on a main thread without a confirmed outline is answered by the route flow, not the model.
@pytest.mark.parametrize("mode", sorted(MODES - {"plan"}))
def test_main_keeps_its_coordinator_tools_in_every_mode(tmp_path, mode):
    async def scenario():
        model = Capture()
        store, service, _space, main = setup(tmp_path, model)
        try:
            user = store.add_user_message(main, "帮我看看这个", f"main-mode-{mode}", mode=mode)
            await service.begin(STUDENT, main, user, []).task
            await settle(service)
            [(_messages, tools)] = [(messages, tools) for messages, tools in model.calls
                                    if learning_context(messages)["conversation_role"]["role"] == "main"]
            # Web research and problem search stay with threads; the main thread dispatches them.
            assert {"web_search", "web_fetch", "search_good_problems", "verify_problem_variant"}.isdisjoint(tools)
            assert {"dispatch_thread", "load_skill"} <= set(tools)
        finally:
            await service.close()

    asyncio.run(scenario())
