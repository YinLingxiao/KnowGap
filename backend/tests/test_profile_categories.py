import json

from fastapi.testclient import TestClient

from app.chat.agent import MEMORY_INSTRUCT_PROMPT, REVIEW_PROMPT, chat_messages, learning_context
from app.chat.skills import builtin_skills
from app.chat.store import ChatStore
from app.main import create_app
from app.memory.curated import LIMITS, SEP, snapshot_text, split_entries
from app.memory.store import Store
from app.models.schemas import DEMO_STUDENT
from tests.test_acceptance_support import isolated_settings
from tests.test_chat import FakeChat, send


def test_profile_writes_classify_each_entry_and_support_patch_and_remove(tmp_path):
    with TestClient(create_app(isolated_settings(tmp_path), chat_model=FakeChat())) as client:
        store = client.app.state.chat_service.store
        saved = client.put("/api/agent-memory", json={
            "target": "user",
            "content": SEP.join(["称呼：小林", "专业：计算机", "讲解偏好：先举例", "可用时间：每周两晚", "待补充"]),
        })
        assert saved.status_code == 200
        assert split_entries(saved.json()["user"]) == [
            "[关于我] 称呼：小林", "[关于我] 专业：计算机", "[学习偏好] 讲解偏好：先举例",
            "[目标与习惯] 可用时间：每周两晚", "[关于我] 待补充",
        ]
        assert store.apply_agent_memory(DEMO_STUDENT, "add", "user", "[Preference] 讲解偏好：先举例", None) == "已存在。"
        invalid = store.apply_agent_memory(DEMO_STUDENT, "add", "user", "甲§乙", None)
        assert not invalid.startswith("已更新")
        assert store.apply_agent_memory(
            DEMO_STUDENT, "patch", "user", "每月两晚", "可用时间：每周两晚",
        ).startswith("已更新")
        assert store.apply_agent_memory(
            DEMO_STUDENT, "remove", "user", "", "[Identity] 待补充",
        ).startswith("已更新")
        assert split_entries(store.agent_notes(DEMO_STUDENT)["user"]) == [
            "[关于我] 称呼：小林", "[关于我] 专业：计算机", "[学习偏好] 讲解偏好：先举例",
            "[目标与习惯] 每月两晚",
        ]


def test_startup_migrates_legacy_profile_once_and_keeps_pending_and_undo(tmp_path):
    settings = isolated_settings(tmp_path)
    base = Store(settings.resolved_database_path())
    base.initialize()
    store = ChatStore(base)
    store.initialize()
    stamp = "2026-11-16T00:00:00Z"
    legacy = [
        "[Identity] 称呼：小林", "[Preference] 讲解偏好：先举例", "[Context] 阶段目标：通过期末",
        "[Activity] 近期动态：本周复习", "[Experience] 用对照表记概念", "[Experience] 学习习惯：周日复盘",
        "讲解偏好：先举例", "未知内容\n保留第二行", "[Foreign] 保留未知前缀", "[关于我] 专业：计算机",
    ]
    expected = [
        "[关于我] 称呼：小林", "[学习偏好] 讲解偏好：先举例", "[目标与习惯] 阶段目标：通过期末",
        "[Activity] 近期动态：本周复习", "[学习偏好] 用对照表记概念", "[目标与习惯] 学习习惯：周日复盘",
        "[关于我] 未知内容\n保留第二行", "[关于我] [Foreign] 保留未知前缀", "[关于我] 专业：计算机",
    ]
    with store.connection() as db:
        db.execute("DELETE FROM legacy_imports WHERE kind = 'migration' AND legacy_id = 'profile_categories'")
        db.executemany("INSERT INTO agent_memory VALUES (?, ?, ?, ?)", [
            (DEMO_STUDENT, "user", SEP.join(legacy), stamp),
            (DEMO_STUDENT, "memory", "[Experience] 资料放本地", stamp),
            ("other-student", "user", "甲" * LIMITS["user"] + SEP + "年级：大二", stamp),
        ])
        db.executemany("INSERT INTO memory_write_log "
                       "(id,student_id,layer,content,conversation_id,message_id,created_at) VALUES (?,?,?,?,?,?,?)", [
            ("note-legacy-user", DEMO_STUDENT, "user", legacy[1], None, None, stamp),
            ("note-legacy-memory", DEMO_STUDENT, "memory", "[Experience] 资料放本地", None, None, stamp),
        ])
        db.execute("INSERT INTO agent_memory_pending VALUES (?, ?, ?, ?, ?, ?, ?)",
                   ("pending-legacy", DEMO_STUDENT, "patch", "user", "通过补考", legacy[2], stamp))

    for _ in range(2):
        with TestClient(create_app(settings, chat_model=FakeChat())) as client:
            notes = client.get("/api/agent-memory").json()
            assert split_entries(notes["user"]) == expected
            assert notes["updated_at"] == {"user": stamp, "memory": stamp}
            assert notes["memory"] == "[Experience] 资料放本地"
            assert client.get("/api/profile").json()["user"]["display_name"] == "小林"
            pending = client.get("/api/agent-memory/pending").json()
            assert [(item["id"], item["content"], item["old_text"]) for item in pending] == [
                ("pending-legacy", "[目标与习惯] 通过补考", "[目标与习惯] 阶段目标：通过期末"),
            ]
            with store.connection() as db:
                assert [tuple(row) for row in db.execute(
                    "SELECT id, content, created_at FROM memory_write_log ORDER BY id"
                )] == [
                    ("note-legacy-memory", "[Experience] 资料放本地", stamp),
                    ("note-legacy-user", "[学习偏好] 讲解偏好：先举例", stamp),
                ]
                assert db.execute(
                    "SELECT COUNT(*) FROM legacy_imports WHERE kind = 'migration' AND legacy_id = 'profile_categories'"
                ).fetchone()[0] == 1

    with TestClient(create_app(settings, chat_model=FakeChat())) as client:
        assert client.delete("/api/agent-memory/note-legacy-user").status_code == 204
        assert client.delete("/api/agent-memory/note-legacy-user").status_code == 404
        assert client.post("/api/agent-memory/pending/pending-legacy", json={"allow": True}).status_code == 200
        notes = client.get("/api/agent-memory").json()
        assert "[学习偏好] 讲解偏好：先举例" not in notes["user"]
        assert "[目标与习惯] 通过补考" in notes["user"]
        assert "[目标与习惯] 阶段目标：通过期末" not in notes["user"]
    assert split_entries(store.agent_notes("other-student")["user"]) == ["[关于我] " + "甲" * LIMITS["user"], "[关于我] 年级：大二"]
    reduced = store.save_agent_note("other-student", "user", "[关于我] " + "甲" * LIMITS["user"])
    assert reduced["user"] == "[关于我] " + "甲" * LIMITS["user"]
    assert store.apply_agent_memory("other-student", "remove", "user", "", reduced["user"]).startswith("已更新")


def test_onboarding_profile_writes_stream_and_can_be_undone(tmp_path):
    class InterviewChat(FakeChat):
        async def stream(self, messages, tools=None):
            self.calls.append(messages)
            if len(self.calls) == 1:
                yield "tool_calls", [{
                    "id": "call-profile-preference",
                    "name": "memory",
                    "arguments": json.dumps({
                        "action": "add", "target": "user", "content": "[学习偏好] 讲解偏好：先看例子",
                    }, ensure_ascii=False),
                }]
                return
            yield "text", "记下了。"
            yield "finish", "stop"

    model = InterviewChat()
    with TestClient(create_app(isolated_settings(tmp_path), chat_model=model)) as client:
        assert client.patch("/api/profile", json={"display_name": "小林"}).status_code == 200
        assert client.put("/api/agent/settings", json={"memory_write_approval": True}).status_code == 200
        conversation = client.post("/api/onboarding/start", json={}).json()["conversation_id"]
        events = send(client, conversation, "讲新概念时请先举例", "req-onboarding-categories")
        assert learning_context(model.calls[0])["skill_hint"] == "onboarding_interview"
        items = [item for event, data in events if event == "memory_write" for item in data["items"]]
        assert len(items) == 1
        assert (items[0]["layer"], items[0]["content"]) == ("USER", "[学习偏好] 讲解偏好：先看例子")
        assert split_entries(client.get("/api/agent-memory").json()["user"]) == [
            "[关于我] 称呼：小林", "[学习偏好] 讲解偏好：先看例子",
        ]
        assert client.get("/api/onboarding").json()["status"] == "completed"
        assert client.delete(f"/api/agent-memory/{items[0]['id']}").status_code == 204
        assert client.get("/api/agent-memory").json()["user"] == "[关于我] 称呼：小林"


def test_preference_confirmation_and_settings_write_to_the_learning_category(tmp_path):
    model = FakeChat(analyses=[{"profile_ops": [{"layer": "学习偏好", "content": "喜欢先看推导"}]}])
    with TestClient(create_app(isolated_settings(tmp_path), chat_model=model)) as client:
        conversation = client.post("/api/conversations", json={}).json()["id"]
        send(client, conversation, "我喜欢先看推导", "req-profile-preference")
        messages = client.get(f"/api/conversations/{conversation}").json()["messages"]
        prompt = next(message["preference_prompt"] for message in messages if message.get("preference_prompt"))
        assert client.get("/api/agent-memory").json()["user"] == ""
        assert client.post(f"/api/preferences/{prompt['id']}", json={"allow": True}).json()["status"] == "accepted"
        entries = {"background": "准备期末", "explanation": "先讲结论", "interaction": "用短问答"}
        for explanation in ("先讲结论", "先给例子"):
            entries["explanation"] = explanation
            assert client.put("/api/onboarding/preferences", json=entries).json() == entries
        assert client.get("/api/onboarding/preferences").json() == entries
        assert split_entries(client.get("/api/agent-memory").json()["user"]) == [
            "[学习偏好] 喜欢先看推导", "[目标与习惯] 背景与目标：准备期末",
            "[学习偏好] 讲解偏好：先给例子", "[学习偏好] 互动偏好：用短问答",
        ]


def test_profile_prompts_and_context_use_the_new_prefixes():
    for prompt in (REVIEW_PROMPT, MEMORY_INSTRUCT_PROMPT, builtin_skills.catalog()["onboarding_interview"].body()):
        for prefix in ("[关于我]", "[学习偏好]", "[目标与习惯]"):
            assert prefix in prompt
        assert "[Identity]" not in prompt and "[Preference]" not in prompt and "[Context]" not in prompt

    snapshot = snapshot_text({
        "user": SEP.join(["[学习偏好] 讲解偏好：先举例", "[关于我] 先验技能：C语言、Java"]),
        "memory": "先验技能：Rust",
    })
    context = learning_context(chat_messages([], [], None, [], snapshot=snapshot, conversation_role={"role": "main"}))
    assert context["teaching_preferences"] == [{"source": "USER", "summary": "讲解偏好：先举例"}]
    assert context["prior_knowledge_anchors"] == ["C语言", "Java"]
