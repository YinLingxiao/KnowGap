"""Daily learning tasks from space events through agenda completion."""

import json
from collections import Counter
from concurrent.futures import ThreadPoolExecutor
from dataclasses import replace
from datetime import datetime, timedelta
from time import monotonic, sleep
from types import SimpleNamespace

import pytest
from fastapi import FastAPI
from fastapi.testclient import TestClient

from app.agenda import store as agenda
from app.chat import quizzes
from app.chat.quizzes import seal_quizzes
from app.chat.subjects import subject_router
from app.learner import daily
from app.learner.query import subject_knowledge_mastery
from app.learner.review_store import due_for_space
from app.learner.store import create_knowledge_point
from app.main import create_app
from app.memory.curated import GOALS_AND_HABITS
from tests.test_acceptance_support import isolated_settings
from tests.test_agenda import agenda_with_review_rows, create as create_task, listed, patch
from tests.test_chat import FakeChat
from tests.test_knowledge_mastery import knowledge, space, student_for
from tests.test_quizzes import QUIZ, attempt, block
from tests.test_review_loop import seed_mistake


def content(slot, **changes):
    bounds = slot["difficulty"]
    return {
        "id": slot["id"], "title": f'{slot["layer"]} · {slot["name"]}', "basis": slot["knowledge_id"],
        "completion_standard": f'Demonstrate {slot["name"]} in one example.', "duration_minutes": 500,
        "difficulty": sum(bounds) / 2 if bounds else None, **changes,
    }


class DailyChat(FakeChat):
    def __init__(self):
        super().__init__()
        self.generated = []
        self.generation_prompts = []
        self.reviewed = []
        self.replies_for_daily = []

    async def complete_json(self, messages):
        prompt = messages[0]["content"]
        if prompt.startswith("Write the daily learning tasks"):
            calls = self.generated
            self.generation_prompts.append(prompt)
        elif prompt.startswith("Repair the rejected daily learning tasks"):
            calls = self.reviewed
        else:
            return await super().complete_json(messages)
        slots = json.loads(messages[-1]["content"])["slots"]
        calls.append(slots)
        if self.replies_for_daily:
            return self.replies_for_daily.pop(0)(slots)
        return {"items": [content(slot) for slot in slots]}


@pytest.fixture
def env(tmp_path, monkeypatch):
    stamp = datetime.now().replace(year=2027, month=3, day=10, hour=12, minute=0, second=0, microsecond=0).astimezone()
    clock = SimpleNamespace(now=stamp)
    monkeypatch.setattr(daily, "_clock", lambda: clock.now)
    monkeypatch.setattr(agenda, "now", lambda: clock.now.isoformat())
    monkeypatch.setattr(quizzes, "now", lambda: clock.now.isoformat())
    settings = isolated_settings(tmp_path)
    model = DailyChat()
    with TestClient(create_app(settings, chat_model=model)) as client:
        yield client, model, clock


def setup_space(client, name="Deque"):
    subject = space(client, name)
    store = client.app.state.chat_service.store
    student = student_for(store, subject["id"])
    return subject, store, student


def point(store, student, subject, name="Queue"):
    return create_knowledge_point(store, student, subject["id"], name)


def profile_minutes(store, student, minutes):
    store.apply_agent_memory(student, "add", "user", f"[{GOALS_AND_HABITS}] 可用时间：每天 {minutes} 分钟", None)


def route_minutes(store, student, subject, ids, minutes, deadline):
    agenda.ensure(store)
    milestone = {
        "number": 1, "date": deadline.date().isoformat(), "minutes": minutes,
        "items": [{"knowledge_id": p["id"], "name": p["name"], "activity": "learn"} for p in ids],
    }
    payload = {"state": {"daily_minutes": minutes, "language": "en"}, "draft": {"milestones": [milestone]}}
    with store.connection() as db:
        task_ids = agenda.insert_route_milestones(db, student, subject["id"], [milestone], "en")
        db.execute("""
            INSERT INTO space_routes(id, student_id, subject_id, target_date, payload_json, task_ids_json, confirmed_at)
            VALUES (?, ?, ?, ?, ?, ?, ?)
            """, (subject["id"], student, subject["id"], milestone["date"], json.dumps(payload),
                  json.dumps(task_ids), deadline.isoformat()))
    return task_ids[0]


def seed_mastered(store, student, subject, p, clock):
    stamp = (clock.now - timedelta(hours=1)).isoformat()
    memory = store.record_observation(
        student, kind="mastery", topic=p["name"], topic_key=None, summary="Explained the invariant",
        quote="It is a FIFO queue.", reason="An explanation with an example", signal="supports",
        related_id=None, conversation_id=None, message_id=None, subject_id=subject["id"],
    ).memory
    with store.connection() as db:
        db.execute("UPDATE learner_memories SET created_at = ?, updated_at = ? WHERE id = ?", (stamp, stamp, memory.id))
        db.execute("UPDATE learner_memory_evidence SET created_at = ? WHERE memory_id = ?", (stamp, memory.id))
        db.execute("""
            INSERT INTO learner_memory_evidence(memory_id, quote, reason, signal, created_at)
            VALUES (?, 'An equivalent trace', 'Independent evidence', 'supports', ?)
            """, (memory.id, stamp))


def url(subject):
    return f'/api/subjects/{subject["id"]}/daily-tasks'


def read(client, subject, language="en"):
    response = client.get(url(subject), params={"language": language})
    assert response.status_code == 200, response.text
    return response.json()


def snapshot(store, student, subject, clock):
    with store.connection() as db:
        return daily._snapshot(db, student, subject["id"], clock.now.date().isoformat())


def wait_for(read_value, condition):
    deadline = monotonic() + 5
    while monotonic() < deadline:
        value = read_value()
        if condition(value):
            return value
        sleep(.01)
    pytest.fail("Timed out waiting for daily task background work")


def open_plan(client, store, student, subject, clock):
    read(client, subject)
    wait_for(lambda: snapshot(store, student, subject, clock), lambda state: "open" in state["events"])
    return read(client, subject)


def confirm(client, subject, plan, selected):
    return client.post(url(subject) + "/confirm", json={
        "day": plan["day"], "revision": plan["revision"], "selected_ids": selected,
    })


def test_slots_use_g_review_and_mastery_difficulty(env):
    client, model, clock = env
    subject, store, student = setup_space(client)
    new = point(store, student, subject, "Tail sentinel")
    strong = point(store, student, subject, "BFS")
    seed_mastered(store, student, subject, strong, clock)
    seed_mistake(client, subject["id"], "Stack", clock.now)
    profile_minutes(store, student, 5)
    route_minutes(store, student, subject, [new, strong], 50, clock.now + timedelta(days=4))
    g, = due_for_space(store, student, subject["id"], subject["main_conversation_id"], as_of=clock.now)
    plan = open_plan(client, store, student, subject, clock)
    assert plan["available_minutes"] == 50
    assert [item["layer"] for item in plan["items"]] == ["review", "learn", "apply", "challenge"]
    assert sum(item["duration_minutes"] for item in plan["items"]) == 50
    review, learn, apply, challenge = plan["items"]
    assert review["review"] == g and review["duration_minutes"] == g["duration_minutes"] == 15
    assert learn["knowledge_id"] == new["id"] and "Current route milestone" in learn["basis"]
    assert challenge["knowledge_id"] == strong["id"]
    assert len(model.generated) == 1 and not model.reviewed
    assert [slot["duration_minutes"] for slot in model.generated[0]] == [15, 10, 10, 15]
    points = {p["id"]: p for p in subject_knowledge_mastery(store, student, subject["id"], as_of=clock.now)}
    assert daily.difficulty_for(points[new["id"]], "apply") is None
    for task, slot in zip((apply, challenge), model.generated[0][2:]):
        p = points[task["knowledge_id"]]
        low, high = slot["difficulty"]
        ability = round(.45 + .50 * p["score"], 2)
        assert .70 <= round(ability + .40 - high, 2) <= round(ability + .40 - low, 2) <= .85
        assert low <= task["difficulty"] <= high
    assert daily.difficulty_for(points[strong["id"]], "apply")[1] == model.generated[0][-1]["difficulty"][0]


def test_slots_cap_each_layer_with_excess_candidates():
    points = {
        name: {"id": name, "name": name, "description": "", "level": level, "score": .8, "confidence": .9}
        for level in ("learning", "mastered")
        for name in (f"{level}-{index}" for index in range(3))
    }
    reviews = [
        {"knowledge_id": f"mastered-{index}", "duration_minutes": 15, "missed": False, "reason": "mastery"}
        for index in range(3)
    ]
    slots = daily.plan_slots(points, reviews, [], {}, [], [], 150, "2027-03-10")
    assert Counter(slot.layer for slot in slots) == {"review": 2, "learn": 2, "apply": 2, "challenge": 1}


def test_audit_rejects_invalid_items_and_caps_minutes():
    first = daily.DailySlot("one", "learn", "k1", "One", "", "learning", "Known", 10)
    second = replace(first, id="two", knowledge_id="k2", name="Two")
    third = replace(first, id="three", knowledge_id="k3", name="Three")
    fourth = replace(first, id="four", layer="apply", knowledge_id="k4", name="Four", difficulty=(.2, .3))
    fifth = replace(first, id="five", knowledge_id="k5", name="Five")
    existing = [{"id": "old", "title": " learn · Five ", "layer": "learn", "knowledge_id": "k5"}]
    raw = [content(daily._model_slot(slot)) for slot in (first, second, third, fourth, fifth)]
    raw[2]["basis"] = "foreign-point-id"
    raw[3]["difficulty"] = .9
    accepted, retry, dropped = daily.audit([first, second, third, fourth, fifth], {"items": raw}, existing, 10)
    assert [(item["id"], item["duration_minutes"]) for item in accepted] == [("one", 10)]
    assert {key: issue["reason"] for key, issue in retry.items()} == {
        "three": "missing_or_invalid_basis", "four": "invalid_difficulty",
    }
    assert dropped == [("two", "over_budget"), ("five", "duplicate_knowledge_layer")]
    raw[1]["title"] = raw[0]["title"]
    _, retry, _ = daily.audit([first, second], {"items": raw}, [], 20)
    assert retry["two"]["reason"] == "duplicate_title"


def test_review_failure_is_discarded(env):
    client, model, clock = env
    subject, store, student = setup_space(client)
    for name in ("One", "Two"):
        point(store, student, subject, name)
    profile_minutes(store, student, 25)
    model.replies_for_daily = [
        lambda slots: {"items": [content(slot, basis="unknown") for slot in slots]},
        lambda slots: {"items": [content(slots[0]), content(slots[1], basis=None)]},
    ]
    result = open_plan(client, store, student, subject, clock)
    assert len(result["items"]) == len(model.generated) == len(model.reviewed) == 1
    discarded, = snapshot(store, student, subject, clock)["discarded"]
    assert discarded[1] == "review_failed:missing_or_invalid_basis:missing_or_invalid_basis"
    assert not listed(client)


def test_confirmation_restoration_and_scope(env):
    client, model, clock = env
    subject, store, student = setup_space(client)
    other = space(client, "Other space")
    foreign = store.create_subject("another-student", "Private", "", "")
    for name in ("One", "Two"):
        point(store, student, subject, name)
    profile_minutes(store, student, 20)
    plan = open_plan(client, store, student, subject, clock)
    first, second = plan["items"]
    assert read(client, subject) == plan and len(model.generated) == 1
    assert read(client, other)["items"] == []
    assert client.get(f"/api/subjects/{foreign.id}/daily-tasks").status_code == 404
    assert client.post(f"/api/subjects/{foreign.id}/daily-tasks/confirm", json={
        "day": plan["day"], "revision": plan["revision"], "selected_ids": [first["id"]],
    }).status_code == 404
    assert not listed(client)
    assert confirm(client, other, plan, [first["id"]]).status_code == 422
    assert confirm(client, subject, plan, [first["id"], first["id"]]).status_code == 422
    with ThreadPoolExecutor(max_workers=2) as pool:
        requests = [pool.submit(confirm, client, subject, plan, [second["id"]]) for _ in range(2)]
        results = [request.result() for request in requests]
    assert all(result.status_code == 200 for result in results)
    saved = results[0].json()
    assert results[1].json() == saved == read(client, subject)
    assert [item["status"] for item in saved["items"]] == ["excluded", "confirmed"]
    task, = listed(client, subject_id=subject["id"])
    assert (task["title"], task["layer"], task["basis"], task["notes"]) == (
        second["title"], "learn", second["basis"], second["completion_standard"],
    )
    assert not listed(client, subject_id=other["id"])
    assert patch(client, task, subject_id=other["id"]).status_code == 422
    subtask = create_task(client, title="My note", parent_id=task["id"])
    assert client.delete(f'/api/subjects/{subject["id"]}').status_code == 204
    surviving, = listed(client)
    assert surviving["id"] == subtask["id"] and surviving["parent_id"] is None
    assert snapshot(store, student, subject, clock)["items"] == []


def test_excluded_tasks_free_layer_slots_without_repeating(env):
    client, _, clock = env
    subject, store, student = setup_space(client)
    for name in ("Alpha", "Beta"):
        point(store, student, subject, name)
    profile_minutes(store, student, 45)
    plan = open_plan(client, store, student, subject, clock)
    excluded, selected = plan["items"]
    response = confirm(client, subject, plan, [selected["id"]])
    assert response.status_code == 200
    assert [item["status"] for item in response.json()["items"]] == ["excluded", "confirmed"]

    new_points = {point(store, student, subject, name)["id"] for name in ("Gamma", "Delta")}
    service = client.app.state.chat_service.daily
    event = "thread:extra-candidates"
    client.portal.call(service.schedule, student, subject["id"], event)
    updated = wait_for(lambda: snapshot(store, student, subject, clock), lambda state: event in state["events"])
    assert [item["status"] for item in updated["items"]] == ["excluded", "confirmed", "pending"]
    assert updated["items"][0]["id"] == excluded["id"]
    assert updated["items"][2]["knowledge_id"] in new_points


def test_confirmation_returns_409_when_available_time_shrinks(env):
    client, _, clock = env
    subject, store, student = setup_space(client)
    for name in ("Alpha", "Beta"):
        point(store, student, subject, name)
    profile_minutes(store, student, 20)
    plan = open_plan(client, store, student, subject, clock)
    assert sum(item["duration_minutes"] for item in plan["items"]) == 20
    occupied = create_task(client, title="Existing work", subject_id=subject["id"], scheduled_date=plan["day"],
                           duration_minutes=5)
    response = confirm(client, subject, plan, [item["id"] for item in plan["items"]])
    assert response.status_code == 409
    assert response.json()["detail"] == "可用学习时长已变化。"
    assert listed(client, subject_id=subject["id"]) == [occupied]
    assert read(client, subject) == plan


def test_daily_routes_return_503_without_service(env):
    client, _, _ = env
    subject, store, _ = setup_space(client)
    app = FastAPI()
    app.include_router(subject_router(store, library=client.app.state.materials))
    with TestClient(app) as unavailable:
        draft = {"day": "2027-03-10", "revision": 1}
        for response in (unavailable.get(url(subject)), confirm(unavailable, subject, draft, ["daily-1"])):
            assert response.status_code == 503
            assert response.json()["detail"] == "模型服务不可用。"


def test_events_supplement_without_rebuilding(env):
    client, model, clock = env
    subject, store, student = setup_space(client)
    first = point(store, student, subject, "First")
    profile_minutes(store, student, 45)
    plan = open_plan(client, store, student, subject, clock)
    with store.connection() as db:
        old_snapshot = daily._snapshot(db, student, subject["id"], plan["day"])
        assert old_snapshot.pop("language") == "en"
        daily._save(db, student, subject["id"], old_snapshot)
    assert read(client, subject, "zh") == plan
    assert snapshot(store, student, subject, clock)["language"] == "zh"
    assert read(client, subject) == plan
    assert snapshot(store, student, subject, clock)["language"] == "en"
    saved, = plan["items"]
    assert confirm(client, subject, plan, [saved["id"]]).status_code == 200
    point(store, student, subject, "New from thread")
    thread = store.create_thread(student, subject["id"], title="Parallel work", anchor_message_id=None,
                                 client_request_id="daily-thread")
    response = client.post(f"/api/conversations/{thread}/resolve", json={
        "title": "Parallel work", "summary": "The linked topic was clarified.", "takeaways": [],
    })
    assert response.status_code == 200, response.text
    thread_event = "thread:" + response.json()["message_id"]
    added = wait_for(lambda: snapshot(store, student, subject, clock), lambda state: thread_event in state["events"])
    assert [(x["knowledge_id"], x["status"]) for x in added["items"]][:1] == [(first["id"], "confirmed")]
    assert len(added["items"]) == 2 and added["items"][1]["status"] == "pending"
    assert added["items"][1]["basis"].startswith("Knowledge point to learn")

    main = subject["main_conversation_id"]
    user = store.add_user_message(main, "Quiz", "daily-quiz")
    reply = store.start_reply(main, user, [])
    widget = {**QUIZ, "topic": "Quiz topic"}
    sealed = seal_quizzes(block(widget) + "\n" + block(widget), reply, main, store)
    store.finish_reply(reply, content=sealed, status="complete")
    for index in range(2):
        response = attempt(client, f"{reply}:{index}", f"daily-attempt-{index}", 1)
        assert response.status_code == 200, response.text
        event = "quiz:" + response.json()["attempt_id"]
        progressed = wait_for(lambda: snapshot(store, student, subject, clock), lambda state: event in state["events"])
    assert [x["id"] for x in progressed["items"]][:2] == [x["id"] for x in added["items"]]
    assert any(x["layer"] == "apply" and x["status"] == "pending" for x in progressed["items"])
    assert len(listed(client, subject_id=subject["id"])) == 1
    assert len(model.generated) >= 3
    assert all("completion standard in English." in prompt for prompt in model.generation_prompts)
    before = len(model.generated)
    assert attempt(client, f"{reply}:1", "daily-attempt-1", 1).json() == response.json()
    assert read(client, subject)["items"] == progressed["items"]
    assert len(model.generated) == before


def test_approaching_milestone_triggers_in_background(env):
    client, model, clock = env
    near, store, student = setup_space(client, "Near")
    far = space(client, "Far")
    near_point = point(store, student, near, "Near point")
    far_point = point(store, student, far, "Far point")
    near_task = route_minutes(store, student, near, [near_point], 10, clock.now + timedelta(days=2))
    route_minutes(store, student, far, [far_point], 10, clock.now + timedelta(days=3))
    service = client.app.state.chat_service.daily
    watcher = client.portal.start_task_soon(service.watch_milestones)
    try:
        state = wait_for(lambda: snapshot(store, student, near, clock),
                         lambda plan: f"milestone:{near_task}" in plan["events"])
        assert state["items"][0]["knowledge_id"] == near_point["id"]
        assert not snapshot(store, student, far, clock)["events"]
        assert len(model.generated) == 1
    finally:
        watcher.cancel()


def test_missed_are_suggestions_for_yesterday_only(env):
    client, model, clock = env
    subject, store, student = setup_space(client)
    point(store, student, subject)
    seed_mistake(client, subject["id"], "Hashing", clock.now)
    profile_minutes(store, student, 35)
    first = open_plan(client, store, student, subject, clock)
    selected = [item["id"] for item in first["items"]]
    assert len(selected) == 3 and confirm(client, subject, first, selected).status_code == 200
    yesterday = {task["layer"]: task for task in listed(client)}
    clock.now += timedelta(days=1)
    next_day = open_plan(client, store, student, subject, clock)
    suggestions = {item["layer"]: item for item in next_day["items"]}
    assert {item["reschedule_task_id"] for item in suggestions.values()} == {t["id"] for t in yesterday.values()}
    assert len(model.generated) == 1
    assert {t["scheduled_date"] for t in listed(client)} == {first["day"]}
    assert confirm(client, subject, first, selected).status_code == 409
    assert confirm(client, subject, next_day, [suggestions["review"]["id"]]).status_code == 200
    updated = {task["layer"]: task for task in listed(client)}
    assert updated["review"]["id"] != yesterday["review"]["id"]
    assert updated["review"]["scheduled_date"] == next_day["day"]
    assert updated["review"]["review_step"] == yesterday["review"]["review_step"]
    assert updated["learn"]["id"] == yesterday["learn"]["id"]
    assert patch(client, updated["review"], status="done").status_code == 200
    clock.now += timedelta(days=1)
    third = open_plan(client, store, student, subject, clock)
    assert not any(item["reschedule_task_id"] for item in third["items"])
    assert {task["id"] for task in listed(client)} == {yesterday["learn"]["id"], yesterday["apply"]["id"]}


def test_existing_agenda_migration_and_completion_evidence(env, tmp_path):
    old = agenda_with_review_rows(tmp_path / "legacy-agenda.sqlite3")
    for _ in range(2):
        agenda.ensure(old)
    with old.connection() as db:
        manual = agenda.owned(db, "s", "manual")
        assert (manual["layer"], manual["basis"], manual["status"]) == (None, None, "open")

    client, _, clock = env
    subject, store, student = setup_space(client)
    new = point(store, student, subject)
    profile_minutes(store, student, 10)
    plan = open_plan(client, store, student, subject, clock)
    item, = plan["items"]
    assert confirm(client, subject, plan, [item["id"]]).status_code == 200
    task, = listed(client)
    before = knowledge(client, subject["id"])[new["name"]]
    assert before["last_evidence_at"] is None
    assert patch(client, task, status="done").status_code == 200
    evidence, = subject_knowledge_mastery(store, student, subject["id"], as_of=clock.now)
    assert datetime.fromisoformat(evidence["last_evidence_at"]) == clock.now
    assert evidence["level"] == "insufficient_evidence" and evidence["confidence"] > 0
    assert patch(client, task, status="open").status_code == 200
    assert subject_knowledge_mastery(store, student, subject["id"], as_of=clock.now)[0]["last_evidence_at"] is None
    assert patch(client, task, status="done").status_code == 200
    assert client.delete(f'/api/agenda/tasks/{task["id"]}').status_code == 204
    assert subject_knowledge_mastery(store, student, subject["id"], as_of=clock.now)[0]["last_evidence_at"] is None
