"""The scoped learner model, through the ordinary chat, quiz and graph entry points."""

import json
from contextlib import contextmanager
from datetime import datetime, timedelta, timezone

import pytest
from fastapi.testclient import TestClient

from app.chat.concept_graph import ensure_table
from app.chat.quizzes import seal_quizzes
from app.chat.skills import problem_drill_skill
from app.chat.store import ChatStore
from app.learner import migrate
from app.learner.mastery import Evidence, calculate_mastery
from app.learner.query import subject_knowledge_mastery
from app.learner.store import (
    create_knowledge_point, delete_knowledge_point, update_knowledge_point, write_outline_knowledge,
)
from app.main import create_app
from app.memory.store import Store, now
from app.services.materials import MaterialStore
from tests.test_acceptance_support import isolated_settings
from tests.test_chat import FakeChat, send
from tests.test_quizzes import QUIZ, attempt, block

AS_OF = datetime(2026, 7, 1, tzinfo=timezone.utc)


def space(client, name="数据结构"):
    response = client.post("/api/subjects", json={"name": name})
    assert response.status_code == 201, response.text
    return response.json()


def knowledge(client, subject_id):
    response = client.get(f"/api/subjects/{subject_id}/knowledge")
    assert response.status_code == 200, response.text
    assert response.json()["subject_id"] == subject_id
    return {point["name"]: point for point in response.json()["knowledge"]}


def student_for(store, subject_id):
    with store.connection() as db:
        return db.execute("SELECT student_id FROM subjects WHERE id = ?", (subject_id,)).fetchone()[0]


def quote_observation(topic, quote, *, kind="misconception", **extra):
    return {"observations": [{
        "kind": kind, "topic": topic, "summary": "学习记录", "evidence": quote, "reason": "学习者的原话", **extra,
    }]}


def save_memory(store, student, subject, topic, suffix, *, kind="misconception"):
    convo = subject.main_conversation_id if subject else store.create_conversation(
        student, title="通用", problem=None, client_request_id=None,
    )
    msg = store.add_user_message(convo, f"{topic} 的实际答案", f"evidence-req-{suffix}")
    return store.record_observation(
        student, kind=kind, topic=topic, topic_key=None, summary="学习记录", quote=topic, reason="答案",
        signal="supports", related_id=None, conversation_id=convo, message_id=msg,
        subject_id=subject.id if subject else None,
    ).memory


@pytest.fixture
def drill_quiz(monkeypatch):
    candidate = {
        "candidate_id": "cand_no_targets", "stem": "对有序数组，每次排除哪一段？",
        "options": ["随机一段", "目标不可能出现的一半"], "answer_index": 1,
        "knowledge_points": ["  二分\t 查找  "], "source": {}, "fingerprint": "drill-test",
    }
    monkeypatch.setattr(problem_drill_skill.ps, "lookup_candidate",
                        lambda candidate_id: candidate if candidate_id == candidate["candidate_id"] else None)
    widget, error = problem_drill_skill.check_widget({
        "question": candidate["stem"], "options": candidate["options"], "answerIndex": candidate["answer_index"],
        "meta": {"candidate_id": candidate["candidate_id"]},
    }, allowed_misconceptions=set())
    assert error is None
    assert "topic" not in widget and not widget["meta"]["target_misconceptions"]
    return widget


def test_analysis_reuses_model_call_and_falls_back_to_normalized_topic(tmp_path):
    model = FakeChat(analyses=[
        quote_observation("出栈次序错误", "栈先进先出", knowledge_point=" 栈的顺序 "),
        quote_observation("ＱＵＥＵＥ", "队列先进先出", kind="mastery", knowledge_point=42),
        quote_observation("出栈次序错误", "先放进去的先出栈"),
        quote_observation("哈希冲突", "碰撞时应该保留两个键", kind="mastery"),
    ])
    with TestClient(create_app(isolated_settings(tmp_path), chat_model=model)) as client:
        subject = space(client)
        subject_id, convo = subject["id"], subject["main_conversation_id"]
        store = client.app.state.chat_service.store
        student = student_for(store, subject_id)
        outline = write_outline_knowledge(store, student, subject_id, [{"name": "Queue"}, {"name": "栈的顺序"}])
        for index, text in enumerate(("栈先进先出", "队列先进先出", "先放进去的先出栈", "碰撞时应该保留两个键")):
            send(client, convo, text, f"knowledge-turn-{index}")

        points = knowledge(client, subject_id)
        assert list(points) == ["Queue", "栈的顺序", "哈希冲突"]
        assert points["Queue"]["id"] == outline[0]["id"]
        assert points["栈的顺序"]["id"] == outline[1]["id"]
        assert len(points["栈的顺序"]["memory_ids"]) == 1
        assert points["栈的顺序"]["level"] == "unmastered"
        assert points["Queue"]["level"] == points["哈希冲突"]["level"] == "insufficient_evidence"
        assert points["哈希冲突"]["source"] == "memory"
        assert len(model.analysis_calls) == 4
        assert model.analysis_calls[0]["existing_knowledge_points"] == ["Queue", "栈的顺序"]


@pytest.mark.parametrize(("answers", "expected", "score"), [
    ([], "insufficient_evidence", None),
    ([True], "insufficient_evidence", 1.0),
    ([False, False], "unmastered", 0.0),
    ([False, False, True], "unmastered", 1 / 3),
    ([False, False, False, True, True], "learning", 0.4),
    ([False, True, True], "learning", 2 / 3),
    ([False, True, True, True], "mastered", 0.75),
])
def test_pure_mastery_level_boundaries(answers, expected, score):
    evidence = [
        Evidence(f"quiz:{index}", AS_OF.isoformat(), "quiz", correct)
        for index, correct in enumerate(answers)
    ]
    result = calculate_mastery(evidence, as_of=AS_OF)
    assert result.level == expected
    if score is None:
        assert result.score is None
    else:
        assert result.score == pytest.approx(score)
    assert result.last_evidence_at == (AS_OF.isoformat() if answers else None)


def test_decay_last_valid_time_and_one_event_per_turn():
    old = (AS_OF - timedelta(days=90)).isoformat()
    current = AS_OF.isoformat()
    evidence = [Evidence(f"wrong-{i}", old, "misconception", status="needs_review") for i in range(2)]
    evidence.extend([
        Evidence("correction", current, "misconception", False, "resolved"),
        Evidence("correction", current, "mastery"),
        Evidence("quiz", current, "quiz"),
        Evidence("invalid", "yesterday", "quiz"),
        Evidence("future", (AS_OF + timedelta(days=1)).isoformat(), "quiz"),
    ])
    present = calculate_mastery(evidence, as_of=AS_OF)
    assert present.level == "mastered"
    assert present.last_evidence_at == current
    assert present.confidence == pytest.approx(2.5 / 3)
    stale = calculate_mastery(evidence[:-1], as_of=AS_OF + timedelta(days=180))
    assert stale.level == "insufficient_evidence"
    assert stale.confidence < present.confidence / 4
    assert stale.last_evidence_at == current
    assert calculate_mastery(evidence[2:4], as_of=AS_OF).level == "insufficient_evidence"
    weak = [Evidence(str(i), current, "mastery", inferred=True) for i in range(2)]
    assert calculate_mastery(weak, as_of=AS_OF).level == "insufficient_evidence"


def test_quiz_correctness_and_attempt_time_use_independent_graded_evidence(tmp_path):
    with TestClient(create_app(isolated_settings(tmp_path), chat_model=FakeChat())) as client:
        subject = space(client)
        sid, convo = subject["id"], subject["main_conversation_id"]
        store = client.app.state.chat_service.store
        student = student_for(store, sid)
        memory = save_memory(store, student, store.subject(sid, student), "栈的顺序", "quiz")
        user_id = store.add_user_message(convo, "给我四道题", "knowledge-quiz-prompt")
        reply_id = store.start_reply(convo, user_id, [])
        targeted = {**QUIZ, "meta": {"target_misconceptions": [memory.id],
                                      "option_misconceptions": [memory.id, None, None]}}
        titled = {**QUIZ, "topic": "栈的顺序"}
        sealed = seal_quizzes("\n".join(map(block, [targeted, titled, titled, titled])), reply_id, convo, store)
        store.finish_reply(reply_id, content=sealed, status="complete")
        levels, scores = [], []
        for i, option in enumerate([0, 0, 1, 1]):
            quiz_id = f"{reply_id}:{i}"
            action = f"knowledge-quiz-{i}"
            graded = attempt(client, quiz_id, action, option).json()
            assert graded["correct"] is (option == 1)
            point = knowledge(client, sid)["栈的顺序"]
            assert attempt(client, quiz_id, action, option).json()["attempt_id"] == graded["attempt_id"]
            with store.connection() as db:
                submitted = db.execute("SELECT created_at FROM quiz_attempts WHERE id = ?", (graded["attempt_id"],)).fetchone()[0]
            assert point["last_evidence_at"] == submitted
            levels.append(point["level"])
            scores.append(point["score"])
        assert levels == ["unmastered", "unmastered", "unmastered", "learning"]
        assert scores[1] < scores[0] < scores[2] < scores[3]
        # Four graded attempts + one original learner quote. The targeted quiz
        # also wrote a memory evidence row, which must not count as a second event.
        assert scores[-1] == pytest.approx((2 * 1.25 + 0.15) / (4 * 1.25 + 1), abs=0.001)


@pytest.mark.parametrize(("topic", "legacy", "expected"), [
    (None, False, "二分 查找"),
    (None, True, "二分 查找"),
    (" \t ", False, "二分 查找"),
    ("  折半\t 搜索  ", False, "折半 搜索"),
])
def test_drill_quiz_attribution(tmp_path, drill_quiz, topic, legacy, expected):
    with TestClient(create_app(isolated_settings(tmp_path), chat_model=FakeChat())) as client:
        subject = space(client)
        sid, convo = subject["id"], subject["main_conversation_id"]
        store = client.app.state.chat_service.store
        user_id = store.add_user_message(convo, "开始带练", "drill-quiz-prompt")
        reply_id = store.start_reply(convo, user_id, [])
        widget = drill_quiz if topic is None else {**drill_quiz, "topic": topic}
        sealed = seal_quizzes(block(widget), reply_id, convo, store)
        store.finish_reply(reply_id, content=sealed, status="complete")
        quiz_id = f"{reply_id}:0"
        with store.connection() as db:
            meta = json.loads(db.execute("SELECT meta_json FROM quiz_items WHERE quiz_id = ?", (quiz_id,)).fetchone()[0])
            assert meta["knowledge_topic"] == expected
            if legacy:
                db.execute("UPDATE quiz_items SET meta_json = ? WHERE quiz_id = ?",
                           (json.dumps(drill_quiz["meta"]), quiz_id))

        response = attempt(client, quiz_id, "drill-attempt", drill_quiz["answerIndex"])
        assert response.status_code == 200, response.text
        assert response.json()["correct"] is True and response.json()["memory_changes"] == []
        [point] = knowledge(client, sid).values()
        assert point["name"] == expected and point["source"] == "quiz"
        assert point["score"] == 1.0 and point["last_evidence_at"]


def test_knowledge_read_takes_write_lock_only_for_pending_links_in_its_space(tmp_path, monkeypatch):
    with TestClient(create_app(isolated_settings(tmp_path), chat_model=FakeChat())) as client:
        left, right = space(client, "甲"), space(client, "乙")
        store = client.app.state.chat_service.store
        student = student_for(store, right["id"])
        memory = save_memory(store, student, store.subject(right["id"], student), "二叉树", "pending-link")
        transactions = []
        original_connection = store.connection

        @contextmanager
        def traced_connection():
            with original_connection() as db:
                db.set_trace_callback(lambda sql: transactions.append(sql) if sql.startswith("BEGIN") else None)
                yield db

        monkeypatch.setattr(store, "connection", traced_connection)
        assert knowledge(client, left["id"]) == {}
        assert transactions == ["BEGIN"]
        transactions.clear()
        assert knowledge(client, right["id"])["二叉树"]["memory_ids"] == [memory.id]
        assert transactions == ["BEGIN", "BEGIN IMMEDIATE"]
        transactions.clear()
        assert knowledge(client, right["id"])["二叉树"]["memory_ids"] == [memory.id]
        assert transactions == ["BEGIN"]


def test_concept_graph_link_and_resolved_thread_evidence(tmp_path):
    model = FakeChat(analyses=[{"concepts": [
        {"name": "AVL 树", "summary": "按高度维持平衡", "related_ids": []},
        {"name": "ＡＶＬ 树", "summary": "重复概念", "related_ids": []},
    ]}])
    with TestClient(create_app(isolated_settings(tmp_path), chat_model=model)) as client:
        subject = space(client)
        sid = subject["id"]
        store = client.app.state.chat_service.store
        student = student_for(store, sid)
        endpoint = f"/api/subjects/{sid}/concept-graph"
        first = client.post(endpoint, json={}).json()
        [node] = first["nodes"]
        [point] = knowledge(client, sid).values()
        assert point["source"] == "concept_graph" and point["description"] == "按高度维持平衡"
        assert point["id"] == node["knowledge_id"] and point["last_evidence_at"] is None
        cached = client.post(endpoint, json={}).json()
        assert cached["cached"] and cached["nodes"] == first["nodes"] and len(model.analysis_calls) == 1
        # Resolution contributes one modest event to the existing fog concept,
        # even when the thread did not write a separate memory.
        thread_id = store.create_thread(student, sid, title="Focus: AVL 树", anchor_message_id=None,
                                        client_request_id="knowledge-thread")
        assert knowledge(client, sid)["AVL 树"]["last_evidence_at"] is None
        store.resolve_thread(thread_id, student, "AVL 平衡条件", "算出左右子树高度差。通过了自测。", [])
        resolved = knowledge(client, sid)["AVL 树"]
        assert resolved["last_evidence_at"] and resolved["thread_ids"] == [thread_id]
        assert resolved["confidence"] > 0 and resolved["level"] == "insufficient_evidence"
        store.reopen_thread(thread_id, student)
        assert knowledge(client, sid)["AVL 树"]["last_evidence_at"] is None


def test_legacy_backfill_is_atomic_and_once_only(tmp_path, monkeypatch, drill_quiz):
    raw_store = Store(tmp_path / "legacy.sqlite3")
    raw_store.initialize()
    MaterialStore(raw_store).initialize()
    store = ChatStore(raw_store)
    with monkeypatch.context() as before_upgrade:
        before_upgrade.setattr(migrate, "initialize", lambda _: None)
        store.initialize()
    student = "legacy-learner"
    subject = store.create_subject(student, "旧空间", "", "")
    wrong = save_memory(store, student, subject, "Ｓｔａｃｋ", "legacy-1")
    right = save_memory(store, student, subject, "stack", "legacy-2", kind="mastery")
    save_memory(store, student, None, "通用主题", "legacy-3")
    ensure_table(store)
    user_id = store.add_user_message(subject.main_conversation_id, "测试", "knowledge-legacy-prompt")
    reply_id = store.start_reply(subject.main_conversation_id, user_id, [])
    sealed = seal_quizzes("\n".join([block({**QUIZ, "topic": "循环队列"}), block(drill_quiz)]),
                          reply_id, subject.main_conversation_id, store)
    store.finish_reply(reply_id, content=sealed, status="complete")
    payload = {"nodes": [{"id": "fog-legacy", "name": "树", "summary": "分层结构", "related_ids": []}]}
    with store.connection() as db:
        for index, meta in enumerate(({}, drill_quiz["meta"])):
            quiz_id = f"{reply_id}:{index}"
            db.execute("UPDATE quiz_items SET meta_json = ? WHERE quiz_id = ?", (json.dumps(meta), quiz_id))
            db.execute("""INSERT INTO quiz_attempts(id, action_id, quiz_id, conversation_id, option_index, correct, created_at)
                          VALUES (?, ?, ?, ?, 1, 1, ?)""",
                       (f"qa-legacy-{index}", f"act-legacy-{index}", quiz_id, subject.main_conversation_id, now()))
        db.execute("INSERT INTO subject_concept_graphs VALUES (?, ?, ?, ?, ?)",
                   (student, subject.id, "legacy", json.dumps(payload), now()))

    def broken_backfill(_):
        raise RuntimeError("simulated migration interruption")

    with monkeypatch.context() as interrupted:
        interrupted.setattr(migrate, "_backfill_quizzes", broken_backfill)
        with pytest.raises(RuntimeError, match="migration interruption"):
            store.initialize()
    with store.connection() as db:
        assert db.execute("SELECT 1 FROM sqlite_master WHERE name = 'knowledge_points'").fetchone() is None
        assert db.execute("SELECT COUNT(*) FROM learner_memories").fetchone()[0] == 3

    store.initialize()
    at = datetime.now(timezone.utc)
    first = subject_knowledge_mastery(store, student, subject.id, as_of=at)
    by_name = {point["name"]: point for point in first}
    assert set(by_name) == {"Ｓｔａｃｋ", "循环队列", "二分 查找", "树"}
    assert set(by_name["Ｓｔａｃｋ"]["memory_ids"]) == {wrong.id, right.id}
    for name in ("循环队列", "二分 查找"):
        assert by_name[name]["source"] == "quiz" and by_name[name]["score"] == 1.0
    assert by_name["树"]["source"] == "concept_graph"
    with store.connection() as db:
        marker = tuple(db.execute("SELECT * FROM learner_migrations").fetchone())
    store.initialize()
    assert subject_knowledge_mastery(store, student, subject.id, as_of=at) == first
    with store.connection() as db:
        assert [tuple(row) for row in db.execute("SELECT * FROM learner_migrations")] == [marker]


def test_crud_outlines_and_cross_space_evidence_isolation(tmp_path):
    model = FakeChat()
    with TestClient(create_app(isolated_settings(tmp_path), chat_model=model)) as client:
        store = client.app.state.chat_service.store
        left, right = space(client, "甲"), space(client, "乙")
        left_id, right_id = left["id"], right["id"]
        student = student_for(store, left_id)
        outsider = store.create_subject("other-owner", "他人的空间", "", "")
        assert client.get(f"/api/subjects/{outsider.id}/knowledge").status_code == 404
        assert client.get("/api/subjects/missing/knowledge").status_code == 404
        assert knowledge(client, right_id) == {}

        child, parent = write_outline_knowledge(store, student, left_id, [
            {"name": "Ｓｔａｃｋ　frame", "parent_name": "栈", "sort_order": 3},
            {"name": "Stack frame", "parent_name": "栈"},
            {"name": "栈", "sort_order": 1},
        ])
        assert child["parent_id"] == parent["id"]
        assert list(knowledge(client, left_id)) == ["栈", "Ｓｔａｃｋ frame"]
        assert create_knowledge_point(store, student, left_id, " STACK  FRAME ")["id"] == child["id"]
        other = create_knowledge_point(store, student, right_id, "栈")
        assert other["id"] != parent["id"]
        assert update_knowledge_point(store, student, right_id, child["id"], name="越界") is None
        assert not delete_knowledge_point(store, student, right_id, child["id"])
        with pytest.raises(LookupError, match="父知识点"):
            update_knowledge_point(store, student, left_id, child["id"], parent_id=other["id"])
        with pytest.raises(ValueError, match="循环"):
            update_knowledge_point(store, student, left_id, parent["id"], parent_id=child["id"])
        with pytest.raises(LookupError):
            write_outline_knowledge(store, student, left_id, [{"name": "临时", "parent_name": "缺失"}])
        assert "临时" not in knowledge(client, left_id)
        assert update_knowledge_point(store, student, left_id, child["id"], name="栈帧")["name"] == "栈帧"
        assert delete_knowledge_point(store, student, left_id, child["id"])

        old = save_memory(store, student, store.subject(left_id, student), "栈", "left")
        baseline = knowledge(client, left_id)["栈"]
        model.analyses.append(quote_observation("栈", "我先取最后压入的", kind="mastery",
                                                related_memory_id=old.id, effect="weakens", knowledge_point="栈"))
        send(client, right["main_conversation_id"], "我先取最后压入的", "foreign-link-test")
        assert knowledge(client, left_id)["栈"]["last_evidence_at"] == baseline["last_evidence_at"]
        assert knowledge(client, right_id)["栈"]["last_evidence_at"] is None
        assert len(store.memories(student)) == 1
        convo = right["main_conversation_id"]
        user = store.add_user_message(convo, "出一道题", "knowledge-scope-quiz")
        reply = store.start_reply(convo, user, [])
        widget = {**QUIZ, "question": "不含知识点名称的题目", "meta": {"target_misconceptions": [old.id]}}
        seal_quizzes(block(widget), reply, convo, store)
        assert attempt(client, f"{reply}:0", "knowledge-scope-quiz-action", 1).json()["memory_changes"] == []
        assert knowledge(client, right_id)["栈"]["last_evidence_at"] is None
        assert store.update_memory(old.id, student, None, None, subject_id=right_id)
        assert knowledge(client, left_id)["栈"]["memory_ids"] == []
        moved = knowledge(client, right_id)["栈"]
        assert moved["memory_ids"] == [old.id] and moved["last_evidence_at"] is None
