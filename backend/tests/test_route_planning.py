"""Confirmed outline to learning route, including the main-line and agenda boundaries."""

import asyncio
import json
from concurrent.futures import ThreadPoolExecutor
from datetime import date, timedelta
from threading import Event
from types import SimpleNamespace

import pytest
from fastapi import HTTPException
from fastapi.testclient import TestClient

from app.agenda import store as agenda
from app.learner import route
from app.main import create_app
from tests.test_acceptance_support import isolated_settings
from tests.test_agenda import create as create_task, listed, patch as edit_task
from tests.test_chat import parse
from tests.test_knowledge_mastery import space, student_for
from tests.test_space_outline import OutlineChat, edit, generate, model_outline, point


TODAY = date(2027, 1, 1)


class RouteChat(OutlineChat):
    def __init__(self):
        super().__init__(lambda _: model_outline(point("Basics"), point("Application"), point("Extension")))
        self.inputs = []
        self.foreign_id = None
        self.arrived = Event()
        self.release = None

    async def complete_json(self, messages):
        if not messages[0]["content"].startswith("Estimate the prerequisites"):
            return await super().complete_json(messages)
        points = json.loads(messages[-1]["content"])["points"]
        self.inputs.append(points)
        if self.release is not None:
            self.arrived.set()
            assert await asyncio.to_thread(self.release.wait, 10)
        basic, applied, extension = [item["id"] for item in points]
        return {"points": [
            {"id": extension, "prerequisite_ids": [self.foreign_id] if self.foreign_id else [], "minutes": 35},
            {"id": applied, "prerequisite_ids": [basic], "minutes": 25},
            {"id": basic, "prerequisite_ids": [], "minutes": 30},
        ]}


@pytest.fixture
def env(tmp_path, monkeypatch):
    clock = SimpleNamespace(today=TODAY)
    monkeypatch.setattr(route, "_today", lambda: clock.today)
    model = RouteChat()
    settings = isolated_settings(tmp_path)
    with TestClient(create_app(settings, chat_model=model)) as client:
        yield client, model, clock


def confirm_outline(client, subject):
    response = edit(client, subject, generate(client, subject), "confirm")
    assert response.status_code == 200, response.text
    return response.json()["confirmation_event"]["knowledge_ids"]


def turn(client, conversation, content, request_id, *, mode=None):
    response = client.post(f"/api/conversations/{conversation}/messages",
                           json={"content": content, "client_request_id": f"route-test-{request_id}", "mode": mode})
    assert response.status_code == 200, response.text
    return parse(response.text)


def done(events):
    return next(data["message"] for name, data in events if name == "done")


def act(client, conversation, message, action, revision=None, **fields):
    return client.post(f"/api/conversations/{conversation}/messages/{message['id']}/route-draft",
                       json={"action": action, "revision": revision or message["route_draft"]["revision"], **fields})


def history(client, conversation):
    response = client.get(f"/api/conversations/{conversation}")
    assert response.status_code == 200, response.text
    return response.json()["messages"]


def saved_routes(client):
    with client.app.state.chat_service.store.connection() as db:
        return [dict(row) for row in db.execute("SELECT * FROM space_routes ORDER BY rowid")]


def route_tasks(client, **params):
    return [task for task in listed(client, **params) if task["source"] == agenda.ROUTE_MILESTONE_SOURCE]


def test_graph_validation_and_backward_schedule():
    points = [
        {"id": "application", "name": "Application", "level": "learning", "confidence": 0.6},
        {"id": "review", "name": "Remembered", "level": "mastered", "confidence": 0.9},
        {"id": "base", "name": "Foundation", "level": "unmastered", "confidence": 0.8},
        {"id": "relearn", "name": "Low confidence", "level": "mastered", "confidence": 0.70},
    ]
    entries = [
        {"id": "application", "prerequisite_ids": ["base"], "minutes": 85},
        {"id": "review", "prerequisite_ids": [], "minutes": 30},
        {"id": "base", "prerequisite_ids": ["review"], "minutes": 150},
        {"id": "relearn", "prerequisite_ids": [], "minutes": 20},
    ]
    for invalid in (
        [*entries[:1], {**entries[1], "prerequisite_ids": ["application"]}, *entries[2:]],
        [*entries[:1], {**entries[1], "prerequisite_ids": ["other-space"]}, *entries[2:]],
        [*entries[:1], {**entries[1], "minutes": True}, *entries[2:]],
        entries[:-1],
        [*entries[:-1], entries[0]],
    ):
        with pytest.raises(ValueError):
            route.validate_graph({"points": invalid}, points)

    graph = route.validate_graph({"points": entries}, points)
    assert [node["id"] for node in graph] == ["review", "base", "application", "relearn"]
    state = route._state({item["id"]: item for item in points}, graph, "2027-01-10", 40, None, "en")
    draft = route.calculate_route(state, TODAY)
    assert draft["shortfall_minutes"] == 0
    assert draft["total_minutes"] == 15 + 150 + 85 + 20
    first, last = draft["milestones"]
    # Ten 40-minute days. The first 130 slots are free. The initial 165 minutes
    # then end in day 8, so only the 15-minute review closes in the first week.
    assert first["date"] == "2027-01-04"
    assert [(item["knowledge_id"], item["activity"], item["minutes"]) for item in first["items"]] == [
        ("review", "review", 15),
    ]
    assert last["date"] == "2027-01-10"
    assert [item["knowledge_id"] for item in last["items"]] == ["base", "application", "relearn"]
    assert last["items"][1]["prerequisites"] == ["Foundation"]


def test_outline_offer_and_missing_inputs(env):
    client, model, _ = env
    subject = space(client)
    main = subject["main_conversation_id"]
    unconfirmed = done(turn(client, main, "准备一下", "before", mode="plan"))
    assert "先确认学习大纲" in unconfirmed["content"]
    ids = confirm_outline(client, subject)
    collect = done(turn(client, main, "好", "yes"))
    assert "目标日期和每天" in collect["content"] and not collect["route_draft"]
    assert model.inputs == [] and model.calls == []
    collect = done(turn(client, main, "2027-02-30", "bad-date"))
    assert "目标日期和每天" in collect["content"]
    collect = done(turn(client, main, "2027-01-02", "give-date"))
    assert "每天可以学习多长时间" in collect["content"]
    assert not model.inputs
    finished = done(turn(client, main, "每天 1.1 小时", "give-time"))
    assert finished["route_draft"]["daily_minutes"] == 66
    assert finished["route_draft"]["target_date"] == "2027-01-02"
    assert finished["memory_writes"][0]["content"] == "[目标与习惯] 可用时间：每天 66 分钟"
    assert [item["id"] for item in model.inputs[0]] == ids
    assert saved_routes(client) == route_tasks(client) == []


def test_queued_plan_keeps_its_mode(env):
    client, model, _ = env
    subject = space(client)
    main = subject["main_conversation_id"]
    confirm_outline(client, subject)
    queued = client.post(f"/api/conversations/{main}/outbox", json={
        "content": "准备一下", "client_request_id": "queued-route-test", "mode": "plan",
    })
    assert queued.status_code == 200, queued.text
    receipt = queued.json()
    assert receipt["mode"] == "plan" and receipt["status"] == "dispatched"
    result = client.get(f"/api/conversations/{main}/runs/{receipt['run_id']}/events")
    assert result.status_code == 200, result.text
    assert "目标日期和每天" in done(parse(result.text))["content"]
    assert model.calls == model.inputs == []


@pytest.mark.parametrize(("text", "expected"), [
    ("每天 1.1 小时", 66),
    ("每天 2.2 小时", 132),
    ("1.1 hours and 5 minutes", 71),
    ("每天半小时", 30),
    ("每天 1.11 小时", None),
    ("每天 24.1 小时", None),
])
def test_decimal_hours_convert_to_whole_minutes(text, expected):
    assert route._minutes(text) == expected


def test_ambiguous_time_and_incidental_date_are_not_inferred(env):
    client, model, _ = env
    subject = space(client)
    main = subject["main_conversation_id"]
    confirm_outline(client, subject)
    store = client.app.state.chat_service.store
    student = student_for(store, subject["id"])
    store.apply_agent_memory(student, "add", "user", "[目标与习惯] 可用时间：只有周末有 2 小时", None)
    missing = done(turn(client, main, "今天帮我生成学习路线", "incidental", mode="plan"))
    assert "目标日期和每天" in missing["content"]
    ambiguous = done(turn(client, main, "2027-01-10，每天 20-40 分钟", "range"))
    assert "每天可以学习多长时间" in ambiguous["content"]
    assert not ambiguous["memory_writes"] and not model.inputs
    assert done(turn(client, main, "2027-01-10，大约 3 分钟", "bare-minutes"))["route_draft"]["daily_minutes"] == 3
    regular = done(turn(client, main, "帮我制定明天的学习计划。", "ordinary-planning"))
    assert regular["route_draft"] is None and model.calls


def test_profile_time_and_route_confirmation(env):
    client, model, _ = env
    subject = space(client)
    main = subject["main_conversation_id"]
    confirm_outline(client, subject)
    store = client.app.state.chat_service.store
    student = student_for(store, subject["id"])
    store.apply_agent_memory(student, "add", "user", "[目标与习惯] 可用时间：每天 1 小时 15 分钟", None)
    store.apply_agent_memory(student, "add", "user", "[目标与习惯] 学习习惯：每天复习 5 分钟", None)
    collect = done(turn(client, main, "Please generate a learning route", "route-mode", mode="plan"))
    assert "target date" in collect["content"] and "per day" not in collect["content"]
    assert not model.inputs
    message = done(turn(client, main, "2027-01-12", "deadline"))
    draft = message["route_draft"]
    assert draft["daily_minutes"] == 75 and draft["status"] == "draft"
    assert message["memory_writes"] == []
    assert [{*item} for item in model.inputs[0]] == [{"id", "name", "description", "level"}] * 3
    assert {item["level"] for item in model.inputs[0]} == {"insufficient_evidence"}
    assert saved_routes(client) == route_tasks(client) == []
    confirmed = act(client, main, message, "confirm")
    assert confirmed.status_code == 200, confirmed.text
    assert confirmed.json()["status"] == "confirmed"
    assert act(client, main, message, "confirm").json() == confirmed.json()
    tasks = route_tasks(client, subject_id=subject["id"])
    assert len(tasks) == 1 and tasks[0]["parent_id"] is None
    assert tasks[0]["deadline_date"] == tasks[0]["scheduled_date"] == "2027-01-12"
    assert tasks[0]["duration_minutes"] is None and "90 min" in tasks[0]["notes"]
    assert "Explain Basics" in tasks[0]["notes"]
    assert len(saved_routes(client)) == 1
    regenerate = client.post(f"/api/conversations/{main}/regenerate")
    assert regenerate.status_code == 200, regenerate.text
    restored = done(parse(regenerate.text))
    assert restored["route_draft"] == confirmed.json()
    assert len(model.inputs) == 1
    typed = done(turn(client, main, "Confirm the route milestones", "typed-confirm"))
    assert "Confirm on the route draft" in typed["content"]
    assert len(route_tasks(client)) == 1
    assert next(row for row in history(client, main) if row["id"] == restored["id"])["route_draft"] == confirmed.json()


def test_shortfall_needs_explicit_decisions(env):
    client, model, _ = env
    subject = space(client)
    main = subject["main_conversation_id"]
    basic, applied, extension = confirm_outline(client, subject)
    message = done(turn(client, main, "制定学习路线，今天完成，每天 40 分钟", "tight", mode="plan"))
    draft = message["route_draft"]
    assert draft["total_minutes"] == 90 and draft["shortfall_minutes"] == 50
    assert {item["knowledge_id"] for item in draft["unscheduled"]} == {applied, extension}
    suggestions = {item["knowledge_id"]: item for item in draft["suggestions"]}
    assert suggestions[basic]["kind"] == "compress" and suggestions[basic]["saved_minutes"] == 15
    assert suggestions[extension]["kind"] == "drop" and suggestions[extension]["saved_minutes"] == 35
    assert all(item["decision"] == "pending" for item in suggestions.values())
    assert act(client, main, message, "confirm").status_code == 409

    rejected = act(client, main, message, "tradeoff", knowledge_id=extension, accept=False).json()
    assert rejected["total_minutes"] == 90 and rejected["suggestions"][0]["decision"] == "rejected"
    assert act(client, main, message, "target", target_date="2027-01-02").status_code == 409
    accepted = act(client, main, message, "tradeoff", rejected["revision"], knowledge_id=extension, accept=True).json()
    assert accepted["shortfall_minutes"] == 15 and accepted["total_minutes"] == 55
    rescheduled = act(client, main, message, "target", accepted["revision"], target_date="2027-01-02").json()
    assert rescheduled["shortfall_minutes"] == 0
    assert [item["knowledge_id"] for milestone in rescheduled["milestones"] for item in milestone["items"]] == [basic, applied]
    assert rescheduled["suggestions"][0]["decision"] == "accepted"
    assert route_tasks(client) == saved_routes(client) == []
    assert len(model.inputs) == 1


def test_route_adjustment_requires_confirmation(env, monkeypatch):
    client, model, clock = env
    subject = space(client)
    main = subject["main_conversation_id"]
    basic, _, _ = confirm_outline(client, subject)
    message = done(turn(client, main, "制定学习路线，2027-01-03，每天 45 分钟", "initial"))
    assert act(client, main, message, "confirm").status_code == 200
    prior_task, = route_tasks(client)
    child = create_task(client, title="My own exercise", parent_id=prior_task["id"], subject_id=subject["id"])
    clock.today = TODAY + timedelta(days=3)
    read_mastery = route.subject_knowledge_mastery

    def progressed(*args):
        return [{**item, "level": "mastered", "confidence": 0.95} if item["id"] == basic else item
                for item in read_mastery(*args)]

    monkeypatch.setattr(route, "subject_knowledge_mastery", progressed)
    adjustment = done(turn(client, main, "解释一下队列。", "next-use"))
    assert adjustment["content"] == "Main chat stayed active."
    assert adjustment["route_draft"]["status"] == "draft"
    assert adjustment["route_draft"]["adjustment_reasons"] == ["mastery_changed", "milestone_missed"]
    assert len(saved_routes(client)) == 1 and route_tasks(client) == [prior_task]
    next_turn = done(turn(client, main, "再举一个例子。", "next-again"))
    assert next_turn["route_draft"] is None
    changed = act(client, main, adjustment, "target", target_date="2027-01-12").json()
    assert changed["milestones"][0]["items"][0]["activity"] == "review"
    assert route_tasks(client) == [prior_task]
    assert act(client, main, adjustment, "confirm", changed["revision"]).status_code == 200
    previous, current = saved_routes(client)
    assert previous["superseded_at"] and current["superseded_at"] is None
    assert route_tasks(client)[0]["id"] != prior_task["id"]
    assert any(task["id"] == child["id"] for task in listed(client))
    assert len(model.inputs) == 1


def test_adjustment_preserves_completed_milestones(env):
    client, _, clock = env
    subject = space(client)
    main = subject["main_conversation_id"]
    basic, applied, extension = confirm_outline(client, subject)
    message = done(turn(client, main, "生成学习路线，2027-01-10，每天 15 分钟", "multi-week"))
    milestones = message["route_draft"]["milestones"]
    assert [item["knowledge_id"] for item in milestones[0]["items"]] == [basic]
    assert act(client, main, message, "confirm").status_code == 200
    completed, missed = route_tasks(client)
    assert edit_task(client, completed, status="done").status_code == 200
    clock.today = date(2027, 1, 11)
    adjustment = done(turn(client, main, "给我举一个队列例子。", "after-missed"))
    assert adjustment["route_draft"]["adjustment_reasons"] == ["milestone_missed"]
    result = act(client, main, adjustment, "target", target_date="2027-01-25").json()
    assert [item["knowledge_id"] for milestone in result["milestones"] for item in milestone["items"]] == [
        applied, extension,
    ]
    assert act(client, main, adjustment, "confirm", result["revision"]).status_code == 200
    remaining = {task["id"]: task["status"] for task in route_tasks(client, status="all")}
    assert remaining[completed["id"]] == "done" and missed["id"] not in remaining


def test_confirmation_rolls_back(env, monkeypatch):
    client, _, _ = env
    subject = space(client)
    main = subject["main_conversation_id"]
    confirm_outline(client, subject)
    message = done(turn(client, main, "生成学习路线，2027-01-08，每天 20 分钟", "test-rollback"))
    write = agenda.insert_route_milestones

    def fail_after_writing(*args):
        write(*args)
        raise HTTPException(503, "simulated write failure")

    monkeypatch.setattr(agenda, "insert_route_milestones", fail_after_writing)
    assert act(client, main, message, "confirm").status_code == 503
    assert route_tasks(client) == saved_routes(client) == []
    assert history(client, main)[-1]["route_draft"] == message["route_draft"]
    monkeypatch.setattr(agenda, "insert_route_milestones", write)
    assert act(client, main, message, "confirm").status_code == 200


def test_route_isolation_and_stale_decisions(env):
    client, model, _ = env
    one, two = space(client, "One"), space(client, "Two")
    main, other = one["main_conversation_id"], two["main_conversation_id"]
    ids = confirm_outline(client, one)
    other_ids = confirm_outline(client, two)
    model.foreign_id = other_ids[0]
    events = turn(client, main, "Generate a learning route by 2027-01-06, 40 minutes per day.", "foreign", mode="plan")
    assert [value["status_code"] for kind, value in events if kind == "error"] == [502]
    assert saved_routes(client) == route_tasks(client) == []
    model.foreign_id = None
    first = done(turn(client, main, "Generate a learning route by 2027-01-06.", "one", mode="plan"))
    second = done(turn(client, main, "Generate a learning route by 2027-01-08.", "two", mode="plan"))
    assert {item["id"] for submission in model.inputs for item in submission} == set(ids)
    assert act(client, other, second, "confirm").status_code == 404
    with pytest.raises(HTTPException) as exc:
        route.decide_route(client.app.state.chat_service.store, "wrong-learner", main, second["id"],
                           SimpleNamespace(action="confirm", revision=1))
    assert exc.value.status_code == 404
    assert act(client, main, second, "confirm").status_code == 200
    assert act(client, main, first, "confirm").status_code == 409
    assert all(message["route_draft"] is None for message in history(client, other))
    assert route_tasks(client, subject_id=two["id"]) == []
    assert client.delete(f"/api/subjects/{one['id']}").status_code in (200, 204)
    assert saved_routes(client) == route_tasks(client) == []
    assert all(message["route_draft"] is None for message in history(client, main))


def test_draft_is_not_published_after_space_deletion(env):
    client, model, _ = env
    subject = space(client)
    main = subject["main_conversation_id"]
    confirm_outline(client, subject)
    model.release = Event()
    with ThreadPoolExecutor(max_workers=1) as pool:
        in_flight = pool.submit(turn, client, main, "生成学习路线，2027-01-12，每天 30 分钟", "deleted-space")
        try:
            assert model.arrived.wait(5)
            assert client.delete(f"/api/subjects/{subject['id']}").status_code == 204
        finally:
            model.release.set()
        events = in_flight.result(timeout=10)
    assert [value["status_code"] for kind, value in events if kind == "error"] == [409]
    assert saved_routes(client) == route_tasks(client) == []
    assert all(message["route_draft"] is None for message in history(client, main))
