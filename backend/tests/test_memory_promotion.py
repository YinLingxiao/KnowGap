"""Scope, evidence gates, and the complete promotion and undo lifecycle."""

import asyncio
import json

import pytest
from fastapi.testclient import TestClient

from app.chat.service import ChatService
from app.main import create_app
from app.memory import promotion
from app.memory.curated import LIMITS, join_entries
from tests.test_acceptance_support import isolated_settings
from tests.test_chat import FakeChat, context_of, send
from tests.test_memory_boundary import STUDENT, make_store
from tests.test_quizzes import attempt, drill_reply


SUMMARY = "移项时容易漏掉符号变号"
QUOTE_A = "我把练习甲中移项后的减号写成了加号"
QUOTE_B = "我在实验乙里直接把右边的加号带到左边"


def match_all(payload):
    return {"matches": [item["id"] for item in payload["candidates"]], "summary": SUMMARY}


def seed(store, space, quote, *, topic="符号运算", related_id=None):
    conversation_id = space.main_conversation_id
    message_id = store.add_user_message(conversation_id, quote, None)
    result = store.record_observation(
        STUDENT, kind="misconception", topic=topic, topic_key=None, summary="方程移项未变号",
        quote=quote, reason="用户给出错误的变形", signal="supports", related_id=related_id,
        conversation_id=conversation_id, message_id=message_id, subject_id=space.id,
    )
    return result.memory.id


def observation(quote):
    return {"observations": [{"kind": "misconception", "topic": "符号运算", "summary": "方程移项未变号",
                              "evidence": quote, "reason": "用户给出错误的变形"}]}


async def check(service, memory_id, space):
    await service.schedule_promotion(STUDENT, [memory_id], space.main_conversation_id, None)


def test_restore_revokes_missing_promotion_and_restoring_or_importing_it_recovers_sources(tmp_path):
    model = FakeChat(promotions=[match_all])
    root = "/api/agent-memory"
    with TestClient(create_app(isolated_settings(tmp_path), chat_model=model)) as client:
        service = client.app.state.chat_service
        store = service.store
        left = store.create_subject(STUDENT, "代数", "", "")
        right = store.create_subject(STUDENT, "物理", "", "")
        seed(store, left, QUOTE_A)
        b = seed(store, right, QUOTE_B)
        store.save_agent_note(STUDENT, "memory", "课件保存在本地")
        before = store.agent_memory_versions(STUDENT, "memory")[0]
        client.portal.call(check, service, b, right)
        added = store.agent_memory_versions(STUDENT, "memory")[0]
        [entry] = store.agent_notes_view(STUDENT)["promotions"]
        assert added["source"] == "add"
        exported = client.get(f"{root}/export/memory").text

        response = client.post(f"{root}/history/memory/{before['id']}/restore")
        assert response.status_code == 200
        assert response.json()["memory"] == "课件保存在本地"
        assert response.json()["promotions"] == []
        assert store.agent_memory_versions(STUDENT, "memory")[0]["source"] == "restore"
        with store.connection() as db:
            assert db.execute("SELECT revoked_at FROM memory_promotions").fetchone()[0]
            assert db.execute("SELECT id FROM memory_write_log WHERE id = ?", (entry["id"],)).fetchone() is None
        client.portal.call(check, service, b, right)
        assert len(model.promotion_calls) == 1

        response = client.post(f"{root}/history/memory/{added['id']}/restore")
        assert response.status_code == 200
        assert response.json()["promotions"] == [entry]
        assert client.delete(f"{root}/{entry['id']}").status_code == 204

        files = {"memory": exported}
        preview = client.post(f"{root}/import/preview", json={"files": files})
        assert preview.status_code == 200
        response = client.post(f"{root}/import", json={"files": files, "token": preview.json()["token"]})
        assert response.status_code == 200
        assert response.json()["promotions"] == [entry]
        assert response.json()["limits"]["memory"] == LIMITS["memory"]
        assert response.json()["updated_at"]["memory"]
        assert store.agent_memory_versions(STUDENT, "memory")[0]["source"] == "import"
        assert client.delete(f"{root}/{entry['id']}").status_code == 204


def test_memory_compaction_keeps_existing_promotions_out_of_the_merge(tmp_path, monkeypatch):
    original, incoming = "同一个目录里放着课件和示例", "同一个目录里也放着练习和答案"
    merged = "课件、示例、练习和答案同目录"
    model = FakeChat(promotions=[match_all])
    root = "/api/agent-memory"
    with TestClient(create_app(isolated_settings(tmp_path), chat_model=model)) as client:
        service = client.app.state.chat_service
        store = service.store
        left = store.create_subject(STUDENT, "代数", "", "")
        right = store.create_subject(STUDENT, "物理", "", "")
        seed(store, left, QUOTE_A)
        b = seed(store, right, QUOTE_B)
        client.portal.call(check, service, b, right)
        [entry] = store.agent_notes_view(STUDENT)["promotions"]
        expected = join_entries([merged, entry["content"]])
        monkeypatch.setitem(LIMITS, "memory", len(expected))
        body = {"target": "memory", "content": join_entries([original, incoming]), "preserve_promotions": True}
        history = store.agent_memory_versions(STUDENT, "memory")

        model.analyses.append({"merges": [{"ids": [0, 2], "content": merged}]})
        assert client.put(root, json=body).status_code == 422
        assert store.agent_memory_versions(STUDENT, "memory") == history
        assert store.agent_notes_view(STUDENT)["promotions"] == [entry]

        model.analyses.append({"merges": [{"ids": [0, 1], "content": merged}]})
        response = client.put(root, json=body)
        assert response.status_code == 200
        assert response.json()["memory"] == expected
        assert response.json()["promotions"] == [entry]
        assert all(call["entries"] == [{"id": 0, "text": original}, {"id": 1, "text": incoming}]
                   for call in model.analysis_calls)
        current, archive, *_ = store.agent_memory_versions(STUDENT, "memory")
        assert (current["source"], archive["source"]) == ("compaction", "before_compaction")
        assert store.agent_memory_version(STUDENT, "memory", archive["id"])["content"] == join_entries(
            [original, incoming, entry["content"]],
        )
        assert client.delete(f"{root}/{entry['id']}").status_code == 204
        assert store.agent_notes(STUDENT)["memory"] == merged


@pytest.mark.parametrize("approve", [False, True])
def test_promotion_can_trigger_compaction_and_still_be_revoked_after_later_edits(tmp_path, monkeypatch, approve):
    original, other = "同一个目录里放着课件和示例", "同一个目录里也放着练习和答案"
    merged = "课件、示例、练习和答案同目录"
    root = "/api/agent-memory"
    model = FakeChat(promotions=[match_all])
    with TestClient(create_app(isolated_settings(tmp_path), chat_model=model)) as client:
        service = client.app.state.chat_service
        service._agent_flag = lambda name: approve and name == "memory_write_approval"
        store = service.store
        left = store.create_subject(STUDENT, "代数", "", "")
        right = store.create_subject(STUDENT, "物理", "", "")
        seed(store, left, QUOTE_A)
        b = seed(store, right, QUOTE_B)
        before = join_entries([original, other])
        store.save_agent_note(STUDENT, "memory", before)
        expected = join_entries([merged, promotion.PREFIX + SUMMARY])
        monkeypatch.setitem(LIMITS, "memory", max(len(before), len(expected)))
        valid = {"merges": [{"ids": [0, 1], "content": merged}]}
        model.analyses.append({"merges": []} if approve else valid)
        client.portal.call(check, service, b, right)
        if approve:
            history = store.agent_memory_versions(STUDENT, "memory")
            [pending] = client.get(f"{root}/pending").json()
            path = f"{root}/pending/{pending['id']}"
            assert client.post(path, json={"allow": True}).status_code == 422
            assert client.get(f"{root}/pending").json() == [pending]
            assert store.agent_memory_versions(STUDENT, "memory") == history
            model.analyses.append(valid)
            assert client.post(path, json={"allow": True}).status_code == 200
            assert client.get(f"{root}/pending").json() == []

        view = store.agent_notes_view(STUDENT)
        [entry] = view["promotions"]
        assert view["memory"] == expected
        latest = store.agent_memory_versions(STUDENT, "memory")[0]
        assert latest["source"] == "compaction"
        with store.connection() as db:
            assert db.execute("SELECT compact_version_id FROM memory_write_log WHERE id = ?",
                              (entry["id"],)).fetchone()[0] == latest["id"]
        store.save_agent_note(STUDENT, "memory", "复习资料同目录", preserve_promotions=True)
        assert client.delete(f"{root}/{entry['id']}").status_code == 204
        assert store.agent_notes(STUDENT)["memory"] == "复习资料同目录"


def test_space_review_routes_course_notes_and_evidenced_global_facts(tmp_path):
    store = make_store(tmp_path, "scope.sqlite3")
    space = store.create_subject(STUDENT, "代数", "", "")
    other = store.create_subject(STUDENT, "力学", "", "")
    conversation = store.create_conversation(STUDENT, title=None, problem=None, client_request_id=None)
    notes = {"ops": [
        {"action": "add", "content": "[约定] 老师指定第四版教材，考试只考前三章"},
        {"scope": "global", "target": "user", "action": "add", "content": "[目标与习惯] 可用时间：周末上午",
         "evidence": ["各门课我都只在周末上午学"]},
        {"scope": "global", "target": "memory", "action": "add", "content": "经验法则：练习后写错因",
         "evidence": ["所有科目练习后写错因对我有效"]},
        {"scope": "global", "target": "user", "action": "add", "content": "[关于我] 专业：实验物理",
         "evidence": ["我是实验物理专业"]},
        {"scope": "global", "target": "user", "action": "add", "content": "[学习偏好] 学习特点：用图（推断）",
         "evidence": ["偏爱图表"]},
        {"scope": "global", "target": "user", "action": "add", "content": "[学习偏好] 讲解偏好：先看图表",
         "evidence": ["我也偏爱图表"]},
    ]}
    model = FakeChat(space_memory=[notes], analyses=[{"ops": [
        {"target": "memory", "action": "add", "content": "资料在 notes 目录"},
    ]}])
    service = ChatService(store, lambda: model)
    turns = [
        {"role": "user", "content": "老师指定第四版教材，考试只考前三章。各门课我都只在周末上午学。"},
        {"role": "assistant", "content": "我是实验物理专业"},
        {"role": "user", "content": "所有科目练习后写错因对我有效。我也偏爱图表。"},
    ]

    async def scenario():
        await service._review(STUDENT, model, turns, space.main_conversation_id, None)
        await asyncio.gather(*service.reviews)
        await service._review(STUDENT, model, turns, conversation, None)

    asyncio.run(scenario())
    view = store.space_memory_view(STUDENT, space.id)
    assert view["entries"] == ["[约定] 老师指定第四版教材，考试只考前三章"]
    assert view["history"][0]["source_id"] == space.main_conversation_id
    assert store.space_memory_entries(STUDENT, other.id) == []
    general = store.agent_notes(STUDENT)
    assert general["user"] == "[目标与习惯] 可用时间：周末上午"
    assert general["memory"].split("\n§\n") == ["经验法则：练习后写错因", "资料在 notes 目录"]
    store.revoke_space_memory(STUDENT, space.id, view["history"][0]["id"])
    assert store.space_memory_entries(STUDENT, space.id) == []


def test_space_review_compacts_evidenced_global_memory(tmp_path, monkeypatch):
    store = make_store(tmp_path, "review-compaction.sqlite3")
    space = store.create_subject(STUDENT, "代数", "", "")
    original = "各门课都先把错题归档再复习"
    quote = "各门课我都会在复习时记录错因"
    incoming = "各门课复习错题时都记录错因"
    merged = "各科先归档错题，复习时记录错因"
    note = {"scope": "global", "target": "memory", "action": "add", "content": incoming, "evidence": [quote]}
    model = FakeChat(space_memory=[{"ops": [note]}], analyses=[{"merges": [{"ids": [0, 1], "content": merged}]}])
    service = ChatService(store, lambda: model)
    store.save_agent_note(STUDENT, "memory", original)
    monkeypatch.setitem(LIMITS, "memory", len(merged))

    asyncio.run(service._review_space_memory(
        STUDENT, model, space, [{"role": "user", "content": quote}], space.main_conversation_id, None,
    ))

    assert store.agent_notes(STUDENT)["memory"] == merged
    latest = store.agent_memory_versions(STUDENT, "memory")[0]
    assert latest["source"] == "compaction"


def test_short_space_chat_records_stable_profile_and_confirms_preference(tmp_path):
    skill = "我在入学前学过 C 语言"
    preference = "我更喜欢先看例子"
    course = "这门课的考试只考前三章"
    model = FakeChat(analyses=[
        {"profile_ops": [
            {"scope": "global", "layer": "关于我", "content": "先验技能：C 语言", "evidence": skill},
            {"scope": "space", "layer": "目标与习惯", "content": "只复习前三章", "evidence": course},
        ]},
        {"profile_ops": [
            {"scope": "global", "layer": "学习偏好", "content": "讲解偏好：先看例子", "evidence": preference},
            {"scope": "global", "layer": "关于我", "content": "专业：数学", "evidence": "我是数学专业"},
        ], "observations": [
            {"scope": "space", "kind": "preference", "topic": "考试复习",
             "summary": "只复习前三章", "evidence": course, "reason": "限本课程"},
        ]},
    ])
    with TestClient(create_app(isolated_settings(tmp_path), chat_model=model)) as client:
        store = client.app.state.chat_service.store
        space = store.create_subject(STUDENT, "代数", "", "")
        other = store.create_subject(STUDENT, "力学", "", "")
        conversation_id = client.post("/api/conversations", json={"subject_id": space.id}).json()["id"]
        send(client, conversation_id, f"{skill}。{course}。", "short-001")
        send(client, conversation_id, f"{preference}。{course}。", "short-002")
        messages = client.get(f"/api/conversations/{conversation_id}").json()["messages"]
        prompt, = [message["preference_prompt"] for message in messages if message.get("preference_prompt")]
        assert store.agent_notes(STUDENT)["user"] == "[关于我] 先验技能：C 语言"
        assert store.memories(STUDENT) == []
        assert store.space_memory_entries(STUDENT, space.id) == []
        assert model.space_memory_calls == []

        assert client.post(f"/api/preferences/{prompt['id']}", json={"allow": True}).json()["status"] == "accepted"
        send(client, other.main_conversation_id, "讲讲碰撞问题", "short-003")
        assert context_of(model.calls[-1])["teaching_preferences"] == [
            {"source": "USER", "summary": "讲解偏好：先看例子"},
        ]


def test_candidates_require_different_spaces_unresolved_status_and_supporting_evidence(tmp_path):
    store = make_store(tmp_path, "gates.sqlite3")
    left = store.create_subject(STUDENT, "代数", "", "")
    right = store.create_subject(STUDENT, "物理", "", "")
    outside = store.create_subject("other-student", "他人的空间", "", "")
    a = seed(store, left, QUOTE_A)
    seed(store, left, "另一次记录", topic="另一道符号题")
    b = seed(store, right, QUOTE_B)
    c = seed(store, right, "已经改正", topic="别的符号错误")
    moved = seed(store, left, "只在代数里做过的练习", topic="移动过的记录")
    bogus = seed(store, left, "对方的证据", topic="他人的记录")
    store.update_memory(c, STUDENT, None, "resolved")
    store.update_memory(moved, STUDENT, None, None, right.id)
    with store.connection() as db:
        db.execute("DELETE FROM learner_memory_evidence WHERE memory_id = ?", (b,))
        db.execute("UPDATE learner_memories SET student_id = ?, subject_id = ? WHERE id = ?",
                   ("other-student", outside.id, bogus))
        assert promotion.candidates(db, STUDENT, a) is None

    assert seed(store, right, QUOTE_B, related_id=b) == b
    model = FakeChat(promotions=[{"matches": [c, bogus], "summary": SUMMARY},
                                 {"matches": [b], "summary": QUOTE_B}, match_all])
    service = ChatService(store, lambda: model)

    async def scenario():
        await check(service, a, left)
        await check(service, a, left)
        assert store.agent_notes_view(STUDENT)["promotions"] == []
        await check(service, a, left)
        await check(service, b, right)

    asyncio.run(scenario())
    assert len(store.agent_notes_view(STUDENT)["promotions"]) == 1
    assert len(model.promotion_calls) == 3
    assert all([item["id"] for item in call["candidates"]] == [b] for call in model.promotion_calls)
    assert QUOTE_A not in json.dumps(model.promotion_calls, ensure_ascii=False)
    assert QUOTE_B not in json.dumps(model.promotion_calls, ensure_ascii=False)


def test_disjoint_space_groups_reuse_semantically_matching_promotion(tmp_path):
    store = make_store(tmp_path, "disjoint.sqlite3")
    a, b, c, d = [store.create_subject(STUDENT, name, "", "") for name in ("代数", "力学", "化学", "电路")]
    first = seed(store, a, QUOTE_A)
    second = seed(store, b, QUOTE_B)

    def reword(payload):
        assert list(payload["previous"].values()) == [SUMMARY]
        return {**match_all(payload), "summary": "变换等式时容易忘记调整正负号",
                "same_as": list(payload["previous"])}

    model = FakeChat(promotions=[match_all, reword])
    service = ChatService(store, lambda: model)
    asyncio.run(check(service, first, a))
    original, = store.agent_notes_view(STUDENT)["promotions"]
    store.update_memory(first, STUDENT, None, "resolved")
    store.update_memory(second, STUDENT, None, "resolved")
    assert store.agent_notes_view(STUDENT)["promotions"][0]["resolved"]
    third = seed(store, c, "我在重排反应方程时保留了原先的负号")
    fourth = seed(store, d, "我在移动电流等式中的一项时忘了改成减号")
    asyncio.run(check(service, fourth, d))
    entry, = store.agent_notes_view(STUDENT)["promotions"]
    assert entry["id"] == original["id"] and entry["content"] == original["content"]
    assert not entry["resolved"]
    assert set(entry["source_spaces"]) == {a.name, b.name, c.name, d.name}
    assert {item["id"] for item in model.promotion_calls[-1]["candidates"]} == {third}


def test_concurrent_disjoint_groups_recheck_new_promotion_history(tmp_path):
    store = make_store(tmp_path, "concurrent-promotion.sqlite3")
    a, b, c, d = [store.create_subject(STUDENT, name, "", "") for name in ("代数", "力学", "化学", "电路")]
    first = seed(store, a, QUOTE_A)
    second = seed(store, b, QUOTE_B)
    third = seed(store, c, "我在重排反应方程时保留了原先的负号")
    fourth = seed(store, d, "我在移动电流等式中的一项时忘了改成减号")

    async def scenario():
        started, release = asyncio.Event(), asyncio.Event()

        class PausedJudge(FakeChat):
            async def _promotion_reply(self, messages):
                payload = json.loads(messages[-1]["content"])
                if payload["anchor"]["id"] == third and not payload["previous"]:
                    started.set()
                    await release.wait()
                return await super()._promotion_reply(messages)

        def reword(payload):
            return {"matches": [fourth], "summary": "变换等式时容易忘记调整正负号",
                    "same_as": list(payload["previous"])}

        model = PausedJudge(promotions=[{"matches": [second], "summary": SUMMARY}, reword, reword])
        service = ChatService(store, lambda: model)
        pending = service.schedule_promotion(STUDENT, [third], c.main_conversation_id, None)
        await asyncio.wait_for(started.wait(), 5)
        await check(service, first, a)
        release.set()
        await asyncio.wait_for(pending, 5)
        assert [list(call["previous"].values()) for call in model.promotion_calls] == [[], [], [SUMMARY]]

    asyncio.run(scenario())
    entry, = store.agent_notes_view(STUDENT)["promotions"]
    assert entry["content"] == promotion.PREFIX + SUMMARY
    assert set(entry["source_spaces"]) == {a.name, b.name, c.name, d.name}


@pytest.mark.parametrize("change", ["delete", "move-to-global", "move-to-space", "already-missing", "delete-space"])
def test_inactive_promotion_source_counts_as_resolved(tmp_path, change):
    store = make_store(tmp_path, "inactive-source.sqlite3")
    left = store.create_subject(STUDENT, "代数", "", "")
    right = store.create_subject(STUDENT, "力学", "", "")
    third = store.create_subject(STUDENT, "化学", "", "")
    a = seed(store, left, QUOTE_A)
    b = seed(store, right, QUOTE_B)
    service = ChatService(store, lambda: FakeChat(promotions=[match_all]))
    asyncio.run(check(service, a, left))
    initial, = store.agent_notes_view(STUDENT)["promotions"]
    store.update_memory(a, STUDENT, None, "resolved")
    assert not store.agent_notes_view(STUDENT)["promotions"][0]["resolved"]

    if change == "delete":
        assert store.delete_memory(b, STUDENT)
    elif change == "delete-space":
        assert store.delete_subject(right.id, STUDENT)
    elif change == "already-missing":
        with store.connection() as db:
            db.execute("DELETE FROM learner_memories WHERE id = ?", (b,))
            promotion.refresh_resolution(db, STUDENT, b, "2026-11-28T00:00:00Z")
    else:
        target = third.id if change == "move-to-space" else None
        assert store.update_memory(b, STUDENT, None, None, target).subject_id == target

    with store.connection() as db:
        assert [tuple(row) for row in db.execute(
            "SELECT subject_id, resolved FROM memory_promotion_sources WHERE memory_id = ?", (b,),
        )] == [(right.id, 1)]
    resolved, = store.agent_notes_view(STUDENT)["promotions"]
    assert resolved["id"] == initial["id"] and resolved["resolved"]
    assert resolved["source_spaces"] == initial["source_spaces"]

    if change == "move-to-space":
        assert seed(store, third, "我在配平时移项漏掉了负号", related_id=b) == b
        service = ChatService(store, lambda: FakeChat(promotions=[match_all]))
        store.update_memory(a, STUDENT, None, "needs_review")
        asyncio.run(check(service, b, third))
        reopened, = store.agent_notes_view(STUDENT)["promotions"]
        assert reopened["id"] == initial["id"] and not reopened["resolved"]
        assert set(reopened["source_spaces"]) == {left.name, right.name, third.name}


def test_chat_notice_persists_is_isolated_and_can_be_undone(tmp_path):
    model = FakeChat(analyses=[observation(QUOTE_A), observation(QUOTE_B)], promotions=[match_all, match_all])
    with TestClient(create_app(isolated_settings(tmp_path), chat_model=model)) as client:
        store = client.app.state.chat_service.store
        left = store.create_subject(STUDENT, "代数", "", "")
        right = store.create_subject(STUDENT, "物理", "", "")
        first = send(client, left.main_conversation_id, QUOTE_A, "left-0001")
        assert not any(name == "memory_write" for name, _ in first)
        events = send(client, right.main_conversation_id, QUOTE_B, "right-0002")
        items = [item for name, data in events if name == "memory_write" for item in data["items"]]
        assert len(items) == 1
        note = items[0]
        assert note == {"id": note["id"], "content": promotion.PREFIX + SUMMARY,
                        "layer": "MEMORY", "source_spaces": ["代数", "物理"]}
        assert next(i for i, (name, _) in enumerate(events) if name == "done") < next(
            i for i, (name, _) in enumerate(events) if name == "memory_write")
        history = f"/api/conversations/{right.main_conversation_id}"
        assert client.get(history).json()["messages"][-1]["memory_writes"] == items
        sources = store.memories(STUDENT)
        right_id = next(item.id for item in sources if item.subject_id == right.id)
        with store.connection() as db:
            assert {row[0] for row in db.execute("SELECT memory_id FROM memory_promotion_sources")} == {
                item.id for item in sources if item.kind == "misconception"
            }

        send(client, left.main_conversation_id, "继续复习符号运算", "left-0002")
        left_prompt = json.dumps(model.calls[-1], ensure_ascii=False)
        assert SUMMARY in left_prompt and QUOTE_B not in left_prompt and right_id not in left_prompt
        assert "以本空间 Memory.md 和本空间学情为准" in left_prompt
        assert "只有出现新证据时才能修改通用记忆" in left_prompt
        assert any(item["id"] != right_id for item in context_of(model.calls[-1])["learner_memories"])

        assert client.delete(f"/api/agent-memory/{note['id']}").status_code == 204
        assert client.get(history).json()["messages"][-1]["memory_writes"] == []
        assert client.get("/api/agent-memory").json()["promotions"] == []
        model.analyses.append(observation(QUOTE_B))
        send(client, right.main_conversation_id, QUOTE_B, "right-0003")
        assert len(model.promotion_calls) == 1

        third = store.create_subject(STUDENT, "化学", "", "")
        fresh_quote = "反应式变形后我没有改符号就写到了另一边"
        model.analyses.append(observation(fresh_quote))
        send(client, third.main_conversation_id, fresh_quote, "third-0001")
        new_entry, = client.get("/api/agent-memory").json()["promotions"]
        assert new_entry["id"] != note["id"]
        assert new_entry["source_spaces"] == ["代数", "化学", "物理"]

        assert client.put("/api/agent-memory", json={"target": "memory", "content": "", "preserve_promotions": True}).json()["promotions"]
        assert client.put("/api/agent-memory", json={"target": "memory", "content": ""}).json()["promotions"] == []
        model.analyses.append(observation(fresh_quote))
        send(client, third.main_conversation_id, fresh_quote, "third-0002")
        assert client.get("/api/agent-memory").json()["promotions"] == []


def test_revocation_survives_replaced_misconception_ids_and_store_initialization(tmp_path):
    store = make_store(tmp_path, "revoked.sqlite3")
    left = store.create_subject(STUDENT, "代数", "", "")
    right = store.create_subject(STUDENT, "物理", "", "")
    a = seed(store, left, QUOTE_A)
    b = seed(store, right, QUOTE_B)
    model = FakeChat(promotions=[match_all])
    service = ChatService(store, lambda: model)
    asyncio.run(check(service, a, left))
    entry, = store.agent_notes_view(STUDENT)["promotions"]
    assert store.revoke_agent_memory(STUDENT, entry["id"])

    store.delete_memory(a, STUDENT)
    store.delete_memory(b, STUDENT)
    store = make_store(tmp_path, "revoked.sqlite3")
    new_a = seed(store, left, QUOTE_A)
    new_b = seed(store, right, QUOTE_B, related_id=new_a)
    assert {a, b}.isdisjoint({new_a, new_b}) and new_a != new_b

    def reword(payload):
        return {**match_all(payload), "summary": "变换等式时容易忘记调整正负号",
                "same_as": list(payload["previous"])}

    model = FakeChat(promotions=[reword, reword])
    service = ChatService(store, lambda: model)
    asyncio.run(check(service, new_b, right))
    assert store.agent_notes_view(STUDENT)["promotions"] == []
    assert list(model.promotion_calls[0]["previous"].values()) == [SUMMARY]

    third = store.create_subject(STUDENT, "化学", "", "")
    c = seed(store, third, "等式改写时我的正负号仍然写反了")
    asyncio.run(check(service, c, third))
    revived, = store.agent_notes_view(STUDENT)["promotions"]
    assert revived["id"] != entry["id"]
    assert revived["source_spaces"] == ["代数", "化学", "物理"]


@pytest.mark.parametrize("trigger", ["correction", "quiz"])
def test_existing_misconception_updates_schedule_promotion(tmp_path, trigger):
    model = FakeChat(promotions=[match_all])
    with TestClient(create_app(isolated_settings(tmp_path), chat_model=model)) as client:
        service = client.app.state.chat_service
        store = service.store
        left = store.create_subject(STUDENT, "代数", "", "")
        right = store.create_subject(STUDENT, "物理", "", "")
        seed(store, left, QUOTE_A)
        b = seed(store, right, QUOTE_B)
        conversation_id = right.main_conversation_id
        user_id = next(item for item in store.memories(STUDENT) if item.id == b).evidence[0].message_id
        if trigger == "quiz":
            quiz = {"type": "micro_quiz", "question": "移项时右边的加号如何处理？", "options": ["保留", "变号"],
                    "answerIndex": 1, "explanation": "移项要变号。",
                    "meta": {"target_misconceptions": [b], "option_misconceptions": [b, None]}}
            reply, _ = drill_reply(store, conversation_id, user_id, quiz)
            assert attempt(client, f"{reply}:0", "promotion-quiz", 0).status_code == 200
        else:
            reply = store.start_reply(conversation_id, user_id, [])
            store.finish_reply(reply, content="注意移项的符号。", status="complete")
            assert client.patch(f"/api/learner-memories/{b}", json={"status": "needs_review"}).status_code == 200

        async def settled():
            await asyncio.gather(*service.reviews)

        client.portal.call(settled)
        notes = client.get(f"/api/conversations/{conversation_id}").json()["messages"][-1]["memory_writes"]
        assert len(notes) == 1 and notes[0]["source_spaces"] == ["代数", "物理"]


@pytest.mark.parametrize("approve_stale", [False, True])
def test_approval_rechecks_evidence_and_all_resolved_preserves_entry(tmp_path, approve_stale):
    store = make_store(tmp_path, "approval.sqlite3")
    left = store.create_subject(STUDENT, "代数", "", "")
    right = store.create_subject(STUDENT, "物理", "", "")
    a = seed(store, left, QUOTE_A)
    b = seed(store, right, QUOTE_B)
    model = FakeChat(promotions=[match_all])
    service = ChatService(store, lambda: model)
    service._agent_flag = lambda name: name == "memory_write_approval"
    asyncio.run(check(service, b, right))
    pending, = store.pending_notes(STUDENT)
    assert pending["source_spaces"] == ["代数", "物理"]
    assert store.agent_notes(STUDENT)["memory"] == ""
    if approve_stale:
        store.update_memory(a, STUDENT, None, "resolved")
    result = store.decide_pending(STUDENT, pending["id"], True)
    if approve_stale:
        assert result == "来源已变化，未写入。"
        assert store.agent_notes_view(STUDENT)["promotions"] == []
        return

    assert result.startswith("已更新")
    initial, = store.agent_notes_view(STUDENT)["promotions"]
    approved, = [version for version in store.agent_memory_versions(STUDENT, "memory") if version["source"] == "add"]
    assert store.agent_memory_version(STUDENT, "memory", approved["id"])["content"] == initial["content"]
    store.update_memory(a, STUDENT, None, "resolved")
    assert not store.agent_notes_view(STUDENT)["promotions"][0]["resolved"]
    store.update_memory(b, STUDENT, None, "resolved")
    resolved, = store.agent_notes_view(STUDENT)["promotions"]
    assert resolved["resolved"] and resolved["id"] == initial["id"]
    assert resolved["content"] in store.agent_notes(STUDENT)["memory"]
    assert "来源均已解决" in store.frozen_notes(right.main_conversation_id, STUDENT)


@pytest.mark.parametrize("deactivate", ["resolve", "delete-evidence"])
def test_approval_allows_two_still_eligible_spaces(tmp_path, deactivate):
    store = make_store(tmp_path, "approval-extra-source.sqlite3")
    left = store.create_subject(STUDENT, "代数", "", "")
    right = store.create_subject(STUDENT, "物理", "", "")
    third = store.create_subject(STUDENT, "化学", "", "")
    a = seed(store, left, QUOTE_A)
    b = seed(store, right, QUOTE_B)
    model = FakeChat(promotions=[match_all, match_all])
    service = ChatService(store, lambda: model)
    service._agent_flag = lambda name: name == "memory_write_approval"
    asyncio.run(check(service, b, right))
    pending, = store.pending_notes(STUDENT)
    c = seed(store, third, "改写反应式后少改了一个符号")
    asyncio.run(check(service, c, third))
    updated, = store.pending_notes(STUDENT)
    assert updated["id"] == pending["id"] and set(updated["source_spaces"]) == {left.name, right.name, third.name}

    if deactivate == "resolve":
        store.update_memory(c, STUDENT, None, "resolved")
    else:
        with store.connection() as db:
            db.execute("DELETE FROM learner_memory_evidence WHERE memory_id = ?", (c,))
    assert store.decide_pending(STUDENT, pending["id"], True).startswith("已更新")
    assert store.pending_notes(STUDENT) == []
    entry, = store.agent_notes_view(STUDENT)["promotions"]
    assert not entry["resolved"]
    with store.connection() as db:
        assert dict(db.execute("SELECT memory_id, resolved FROM memory_promotion_sources").fetchall()) == {
            a: 0, b: 0, c: 1,
        }
    store.update_memory(a, STUDENT, None, "resolved")
    store.update_memory(b, STUDENT, None, "resolved")
    assert store.agent_notes_view(STUDENT)["promotions"][0]["resolved"]


def test_background_promotion_rechecks_sources_after_model_wait(tmp_path):
    store = make_store(tmp_path, "race.sqlite3")
    left = store.create_subject(STUDENT, "代数", "", "")
    right = store.create_subject(STUDENT, "物理", "", "")
    a = seed(store, left, QUOTE_A)

    async def scenario():
        started, release = asyncio.Event(), asyncio.Event()

        class PausedJudge(FakeChat):
            async def _promotion_reply(self, messages):
                started.set()
                await release.wait()
                return await super()._promotion_reply(messages)

        model = PausedJudge(analyses=[observation(QUOTE_B)], promotions=[match_all])
        service = ChatService(store, lambda: model)
        conversation_id = right.main_conversation_id
        user_id = store.add_user_message(conversation_id, QUOTE_B, None)
        generation = service.begin(STUDENT, conversation_id, user_id, [])
        await asyncio.wait_for(started.wait(), 5)
        await asyncio.wait_for(generation.task, 5)
        assert not service.is_generating(conversation_id)
        assert any(name == "done" for name, _ in generation.queue.events)
        assert not generation.queue.closed
        store.update_memory(a, STUDENT, None, "resolved")
        release.set()
        await asyncio.wait_for(asyncio.gather(*service.reviews), 5)
        assert generation.queue.closed
        assert store.agent_notes_view(STUDENT)["promotions"] == []
        await service.close()

    asyncio.run(scenario())
