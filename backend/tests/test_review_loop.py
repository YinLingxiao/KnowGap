"""Interval scheduling and the real chat-to-agenda confirmation flow."""

import json
from contextlib import contextmanager
from datetime import datetime, timedelta, timezone
from types import SimpleNamespace

import pytest
from fastapi.testclient import TestClient

from app.agenda import store as agenda_store
from app.agent_tools.agenda import LIST_TOOL, UPDATE_TOOL, ToolError, run
from app.chat.agent import PROPOSE_REVIEW_TOOL
from app.chat.quizzes import seal_quizzes
from app.learner import review_store
from app.learner.query import subject_knowledge_mastery
from app.learner.review import REVIEW_INTERVALS, REVIEW_LIMIT, ReviewHistory, ReviewPoint, calculate_due
from app.main import create_app
from tests.test_acceptance_support import isolated_settings
from tests.test_agenda import listed, patch
from tests.test_chat import FakeChat, context_of, parse, send
from tests.test_knowledge_mastery import space, student_for
from tests.test_quizzes import QUIZ, attempt, block


class ReviewChat(FakeChat):
    def __init__(self):
        super().__init__()
        self.offers = []
        self.propose = True
        self.try_override = False

    async def stream(self, messages, tools=None):
        self.calls.append(messages[:])
        enabled = any(tool["function"]["name"] == PROPOSE_REVIEW_TOOL for tool in (tools or []))
        if messages[-1]["role"] == "user":
            self.offers.append((context_of(messages).get("due_reviews"), enabled))
            if enabled and self.propose:
                calls = [{"id": "review-card", "name": PROPOSE_REVIEW_TOOL, "arguments": "{}"}]
                if self.try_override:
                    calls.insert(0, {"id": "override", "name": PROPOSE_REVIEW_TOOL, "arguments": json.dumps({
                        "scheduled_date": "2099-01-01", "duration_minutes": 120,
                    })})
                yield "tool_calls", calls
                yield "finish", "tool_calls"
                return
        yield "text", "我们继续。"
        yield "finish", "stop"


@pytest.fixture
def review_env(tmp_path, monkeypatch):
    # Use the host's local calendar day, with enough room to probe the 24-hour boundary.
    as_of = datetime.now().replace(hour=12, minute=0, second=0, microsecond=0).astimezone(timezone.utc)
    clock = SimpleNamespace(now=as_of)
    monkeypatch.setattr(review_store, "_clock", lambda: clock.now)
    monkeypatch.setattr(agenda_store, "now", lambda: clock.now.isoformat())
    settings = isolated_settings(tmp_path)
    model = ReviewChat()
    with TestClient(create_app(settings, chat_model=model)) as client:
        yield client, model, clock, settings


def seed_mistake(client, subject_id, topic, as_of):
    store = client.app.state.chat_service.store
    student = student_for(store, subject_id)
    memory_id = f"{subject_id}:{topic}"
    last = (as_of - timedelta(days=2)).isoformat()
    previous = (as_of - timedelta(days=3)).isoformat()
    with store.connection() as db:
        db.execute("""
            INSERT INTO learner_memories
            (id, student_id, subject_id, kind, topic, summary, status, confidence, created_at, updated_at)
            VALUES (?, ?, ?, 'misconception', ?, '理解有误', 'needs_review', 0.8, ?, ?)
            """, (memory_id, student, subject_id, topic, previous, last))
        db.executemany("""
            INSERT INTO learner_memory_evidence(memory_id, quote, reason, signal, created_at)
            VALUES (?, '原话', '学习记录', 'supports', ?)
            """, [(memory_id, previous), (memory_id, last)])


def seed_quiz_mistake(client, subject, topic, as_of):
    store = client.app.state.chat_service.store
    main = subject["main_conversation_id"]
    user = store.add_user_message(main, "检验", "review-quiz-source")
    reply = store.start_reply(main, user, [])
    widget = {**QUIZ, "topic": topic}
    text = seal_quizzes(block(widget) + "\n" + block(widget), reply, main, store)
    store.finish_reply(reply, content=text, status="complete")
    with store.connection() as db:
        ids = [row["quiz_id"] for row in db.execute("SELECT quiz_id FROM quiz_items WHERE message_id = ?", (reply,))]
    assert len(ids) == 2
    for index, quiz_id in enumerate(ids):
        assert attempt(client, quiz_id, f"review-quiz-{index}", 0).status_code == 200
    with store.connection() as db:
        db.execute("UPDATE quiz_attempts SET created_at = ? WHERE conversation_id = ?",
                   ((as_of - timedelta(days=2)).isoformat(), main))


def reply_to(client, conversation_id, request_id):
    events = send(client, conversation_id, "下一步学什么？", request_id)
    return next(data["message"] for name, data in events if name == "done")


def decision(client, conversation_id, message_id, selected, **extra):
    return client.post(f"/api/conversations/{conversation_id}/messages/{message_id}/review-proposal",
                       json={"selected_knowledge_ids": selected, **extra})


def history(client, conversation_id):
    response = client.get(f"/api/conversations/{conversation_id}")
    assert response.status_code == 200
    return {item["id"]: item for item in response.json()["messages"]}


def test_due_intervals_and_progression():
    now = datetime(2026, 11, 28, tzinfo=timezone.utc)
    today = now.date()
    assert REVIEW_INTERVALS == (1, 3, 7, 14)
    for level, confidence, step in (("unmastered", .6, 1), ("learning", .9, 3), ("mastered", .79, 7)):
        point = ReviewPoint("a", "point", level, confidence, today - timedelta(days=step), "mastery")
        result, = calculate_due([point], {}, today=today, as_of=now)
        assert (result.due_date, result.scheduled_date, result.review_step, result.duration_minutes) == (today, today, step, 15)
    for previous_step, next_step in zip(REVIEW_INTERVALS, (3, 7, 14, 14)):
        completion = today - timedelta(days=next_step)
        point = ReviewPoint("a", "point", "learning", .6, completion - timedelta(days=1), "mastery")
        history = {"a": ReviewHistory(completed_date=completion, completed_step=previous_step)}
        result, = calculate_due([point], history, today=today, as_of=now)
        assert result.review_step == next_step and result.due_date == today
        assert calculate_due([point], history, today=today - timedelta(days=1), as_of=now) == []
        fresh_point = ReviewPoint("a", "point", "learning", .6, completion + timedelta(days=1), "mastery")
        assert calculate_due([fresh_point], history, today=today, as_of=now) == []


def test_due_filters_caps_and_prioritizes():
    now = datetime(2026, 11, 28, tzinfo=timezone.utc)
    today = now.date()
    old = today - timedelta(days=10)
    eligible = [ReviewPoint(f"p{i}", "point", "unmastered", .6, old + timedelta(days=i), "misconception")
                for i in range(7)]
    excluded = [
        ReviewPoint("mastered", "point", "mastered", .80, old, "mastery"),
        ReviewPoint("insufficient", "point", "insufficient_evidence", .69, old, "mastery"),
        ReviewPoint("undated", "point", "learning", .7, None, "mastery"),
        ReviewPoint("fresh", "point", "unmastered", .8, today, "mastery"),
    ]
    state = {
        "p0": ReviewHistory(open_date=today, open_step=1),
        "p1": ReviewHistory(open_step=1),
        "p6": ReviewHistory(open_date=today - timedelta(days=1), open_step=7),
    }
    capped = calculate_due([*reversed(eligible), *excluded], {}, today=today, as_of=now)
    assert len(capped) == REVIEW_LIMIT
    assert [item.knowledge_id for item in capped] == ["p0", "p1", "p2", "p3", "p4"]
    result = calculate_due([*reversed(eligible), *excluded], state, today=today, as_of=now)
    assert [item.knowledge_id for item in result] == ["p6", "p2", "p3", "p4", "p5"]
    assert result[0].missed and result[0].review_step == 7


def test_main_proposes_once_and_confirms_subset(review_env):
    client, model, clock, settings = review_env
    subject = space(client)
    main, subject_id = subject["main_conversation_id"], subject["id"]
    seed_mistake(client, subject_id, "出栈顺序", clock.now)
    seed_quiz_mistake(client, subject, "栈顶位置", clock.now)
    model.try_override = True
    reply = reply_to(client, main, "review-confirm-turn")
    card = reply["review_proposal"]
    assert card["status"] == "pending"
    assert len(card["items"]) == 2
    assert model.offers[-1] == (card["items"], True)
    assert [call["ok"] for call in reply["tool_calls"]] == [False, True]
    assert {item["reason"] for item in card["items"]} == {"misconception", "quiz_mistake"}
    assert all(item["scheduled_date"] == clock.now.astimezone().date().isoformat() and item["duration_minutes"] == 15
               for item in card["items"])
    assert listed(client) == []
    assert reply_to(client, main, "review-next-pending")["review_proposal"] is None
    assert model.offers[-1] == (None, False)
    assert history(client, main)[reply["id"]]["review_proposal"] == card
    item, unselected = card["items"]
    selected = [item["knowledge_id"]]
    assert decision(client, main, reply["id"], [],).status_code == 422
    assert decision(client, main, reply["id"], ["foreign"]).status_code == 422
    assert decision(client, main, reply["id"], selected, duration_minutes=99).status_code == 422
    assert listed(client) == []
    response = decision(client, main, reply["id"], selected)
    confirmed = {**card, "status": "confirmed", "selected_knowledge_ids": selected}
    assert response.status_code == 200 and response.json() == confirmed
    assert decision(client, main, reply["id"], selected).json() == confirmed
    assert history(client, main)[reply["id"]]["review_proposal"] == confirmed
    task, = listed(client)
    assert task["source"] == "knowledge_review" and task["subject_id"] == subject_id
    for key in ("knowledge_id", "review_step", "scheduled_date", "duration_minutes"):
        assert task[key] == item[key]
    # Simulate a fresh process's first agenda access as well as restarting the application.
    store = client.app.state.chat_service.store
    with store.connection() as db:
        agenda_store.insert(db, student_for(store, subject_id), {"title": "旧复习", "source": "review"})
    agenda_store._purged_review_databases.discard(agenda_store._database_key(store))
    with TestClient(create_app(settings, chat_model=ReviewChat())) as restarted:
        assert listed(restarted, status="all") == [task]
        assert history(restarted, main)[reply["id"]]["review_proposal"] == confirmed

    assert patch(client, task, status="done").status_code == 200
    clock.now += timedelta(hours=23, minutes=59)
    assert reply_to(client, main, "review-subset-still-deferred")["review_proposal"] is None
    assert model.offers[-1] == (None, False)
    clock.now += timedelta(minutes=1)
    repeated, = reply_to(client, main, "review-subset-return-deferred")["review_proposal"]["items"]
    assert repeated["knowledge_id"] == unselected["knowledge_id"]


def test_model_can_wait_and_regeneration_preserves_pending(review_env):
    client, model, clock, _ = review_env
    subject = space(client)
    main = subject["main_conversation_id"]
    seed_mistake(client, subject["id"], "队列", clock.now)
    model.propose = False
    assert reply_to(client, main, "review-waits-first")["review_proposal"] is None
    assert model.offers[-1][0] and model.offers[-1][1]
    model.propose = True
    original = reply_to(client, main, "review-waits-second")
    assert original["review_proposal"]
    response = client.post(f"/api/conversations/{main}/regenerate")
    new = next(data["message"] for name, data in parse(response.text) if name == "done")
    assert new["id"] != original["id"]
    assert model.offers[-1] == (None, False)
    assert new["review_proposal"] == original["review_proposal"]
    assert list(history(client, main)).count(original["id"]) == 0
    assert listed(client) == []


def test_streaming_review_rejects_decisions(review_env):
    client, _, clock, _ = review_env
    subject = space(client)
    main = subject["main_conversation_id"]
    seed_mistake(client, subject["id"], "队列", clock.now)
    original = reply_to(client, main, "review-before-streaming")
    card = original["review_proposal"]
    selected = [card["items"][0]["knowledge_id"]]
    store = client.app.state.chat_service.store
    replacement = store.start_reply(main, original["reply_to"], [original["id"]])

    assert decision(client, main, replacement, selected).status_code == 409
    assert decision(client, main, replacement, None).status_code == 409
    assert listed(client) == []
    assert history(client, main)[replacement]["review_proposal"] == card

    store.finish_reply(replacement, content="继续复习", status="complete")
    assert decision(client, main, replacement, selected).json()["status"] == "confirmed"


def test_finish_reply_preserves_confirmed_review(review_env, monkeypatch):
    client, _, clock, _ = review_env
    subject = space(client)
    main = subject["main_conversation_id"]
    seed_mistake(client, subject["id"], "队列", clock.now)
    reply = reply_to(client, main, "review-before-finish")
    selected = [reply["review_proposal"]["items"][0]["knowledge_id"]]
    response = decision(client, main, reply["id"], selected)
    assert response.status_code == 200 and response.json()["status"] == "confirmed"
    task, = listed(client)

    store = client.app.state.chat_service.store
    connection = store.connection
    statements = []

    @contextmanager
    def traced_connection():
        with connection() as db:
            db.set_trace_callback(statements.append)
            yield db

    with monkeypatch.context() as trace:
        trace.setattr(store, "connection", traced_connection)
        store.finish_reply(reply["id"], content="更新正文", status="complete", meta={"reasoning": "新内容"})

    assert statements[0] == "BEGIN IMMEDIATE"
    assert statements[1].startswith("SELECT meta_json FROM conversation_messages")
    updated = history(client, main)[reply["id"]]
    assert updated["content"] == "更新正文"
    assert store.message_meta(reply["id"])["reasoning"] == "新内容"
    assert updated["review_proposal"] == response.json()
    assert listed(client) == [task]


def test_defer_and_space_isolation(review_env):
    client, model, clock, _ = review_env
    space_a, space_b = space(client, "图论"), space(client, "电路")
    a, b = (subject["main_conversation_id"] for subject in (space_a, space_b))
    seed_mistake(client, space_a["id"], "图的度数", clock.now)
    seed_mistake(client, space_b["id"], "戴维南", clock.now)
    general = client.post("/api/conversations", json={"title": "随聊"}).json()["id"]
    thread = client.post(f"/api/subjects/{space_a['id']}/threads", json={"client_request_id": "review-thread-1"}).json()["id"]
    for conversation in (general, thread):
        assert reply_to(client, conversation, f"review-isolation-{conversation}")["review_proposal"] is None
        assert model.offers[-1] == (None, False)
    first = reply_to(client, a, "review-space-a")
    second = reply_to(client, b, "review-space-b")
    item_a, = first["review_proposal"]["items"]
    item_b, = second["review_proposal"]["items"]
    assert item_a["knowledge_name"] == "图的度数" and item_b["knowledge_name"] == "戴维南"
    assert decision(client, b, first["id"], None).status_code == 404
    assert decision(client, a, first["id"], [item_b["knowledge_id"]]).status_code == 422
    deferred = decision(client, a, first["id"], None).json()
    assert deferred["status"] == "deferred"
    assert listed(client) == []
    assert history(client, a)[first["id"]]["review_proposal"] == deferred
    assert decision(client, b, second["id"], [item_b["knowledge_id"]]).status_code == 200
    task, = listed(client)
    store = client.app.state.chat_service.store
    student = student_for(store, space_a["id"])
    for conversation, names in ((general, []), (a, []), (b, ["戴维南"])):
        ctx = SimpleNamespace(store=store, student_id=student, conversation_id=conversation)
        assert [item["title"] for item in json.loads(run(LIST_TOOL, {}, ctx))["tasks"]] == names
    with pytest.raises(ToolError):
        run(UPDATE_TOOL, {"task_id": task["id"], "status": "done"},
            SimpleNamespace(store=store, student_id=student, conversation_id=a))
    clock.now += timedelta(hours=23, minutes=59)
    assert reply_to(client, a, "review-still-deferred")["review_proposal"] is None
    clock.now += timedelta(minutes=1)
    repeated, = reply_to(client, a, "review-return-deferred")["review_proposal"]["items"]
    assert repeated["knowledge_id"] == item_a["knowledge_id"]


def test_completion_advances_and_updates_mastery(review_env):
    client, _, clock, _ = review_env
    subject = space(client)
    subject_id, main = subject["id"], subject["main_conversation_id"]
    seed_mistake(client, subject_id, "散列表", clock.now)
    reply = reply_to(client, main, "review-to-complete")
    item, = reply["review_proposal"]["items"]
    assert item["review_step"] == 1
    assert decision(client, main, reply["id"], [item["knowledge_id"]]).status_code == 200
    task, = listed(client)
    store = client.app.state.chat_service.store
    student = student_for(store, subject_id)

    def mastery():
        point, = subject_knowledge_mastery(store, student, subject_id, as_of=clock.now)
        return point

    before = mastery()
    assert patch(client, task, status="done").json()["completed_at"] == clock.now.isoformat()
    after = mastery()
    assert after["last_evidence_at"] == clock.now.isoformat() and after["score"] > before["score"]
    assert patch(client, task, status="done").status_code == 200
    assert mastery() == after
    assert patch(client, task, status="open").status_code == 200
    assert mastery() == before
    assert patch(client, task, status="done").status_code == 200
    assert client.delete(f"/api/agenda/tasks/{task['id']}").status_code == 204
    assert mastery() == after
    clock.now += timedelta(days=2)
    assert reply_to(client, main, "review-not-next-yet")["review_proposal"] is None
    clock.now += timedelta(days=1)
    advanced, = reply_to(client, main, "review-now-next")["review_proposal"]["items"]
    assert advanced["review_step"] == 3 and not advanced["missed"]


def test_missed_requires_confirmation_to_replace(review_env):
    client, _, clock, _ = review_env
    subject = space(client)
    subject_id, main = subject["id"], subject["main_conversation_id"]
    seed_mistake(client, subject_id, "树的遍历", clock.now)
    reply = reply_to(client, main, "review-first-scheduled")
    first, = reply["review_proposal"]["items"]
    assert decision(client, main, reply["id"], [first["knowledge_id"]]).status_code == 200
    task, = listed(client)
    assert reply_to(client, main, "review-still-today")["review_proposal"] is None
    clock.now += timedelta(days=1)
    assert listed(client) == [task]
    reply = reply_to(client, main, "review-today-missed")
    missed, = reply["review_proposal"]["items"]
    assert missed["missed"] and missed["due_date"] == task["scheduled_date"]
    assert missed["review_step"] == first["review_step"]
    assert listed(client) == [task]
    assert decision(client, main, reply["id"], [missed["knowledge_id"]]).status_code == 200
    rescheduled, = listed(client, status="all")
    assert rescheduled["id"] != task["id"] and rescheduled["scheduled_date"] == missed["scheduled_date"]
    with client.app.state.store.connection() as db:
        assert db.execute("SELECT status FROM agenda_tasks WHERE id = ?", (task["id"],)).fetchone()[0] == "cancelled"
        assert db.execute("SELECT COUNT(*) FROM knowledge_review_completions").fetchone()[0] == 0
