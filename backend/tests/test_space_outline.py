import asyncio
import json
from concurrent.futures import ThreadPoolExecutor
from threading import Event

import pytest
from fastapi.testclient import TestClient

from app.chat import subjects
from app.learner import outline
from app.learner.store import create_knowledge_point
from app.main import create_app
from tests.test_acceptance_support import isolated_settings
from tests.test_chat import FakeChat, send


def space(client, name="Algorithms"):
    response = client.post("/api/subjects", json={"name": name, "goal": "Reason about queue behavior"})
    assert response.status_code == 201, response.text
    return response.json()


def endpoint(subject):
    return f"/api/subjects/{subject['id']}/outline"


def upload(client, subject, filename="lecture.md", content=b"# FIFO\nA queue serves the earliest arrival."):
    return client.post("/api/materials", params={"subject_id": subject["id"]},
                       files={"file": (filename, content, "text/plain")})


def request_generation(client, subject, draft=None, language="en"):
    body = {"language": language}
    if draft is not None:
        body.update(revision=draft["revision"], conversation_id=draft["conversation_id"])
    return client.post(endpoint(subject), json=body)


def generate(client, subject, draft=None):
    response = request_generation(client, subject, draft)
    assert response.status_code == 200, response.text
    return response.json()


def edit(client, subject, draft, action, **fields):
    return client.patch(endpoint(subject), json={
        "action": action, "revision": draft["revision"], "conversation_id": draft["conversation_id"], **fields,
    })


def main_messages(client, subject):
    return client.get(f"/api/conversations/{subject['main_conversation_id']}").json()["messages"]


def outline_message(messages):
    cards = [message for message in messages if message["content"].startswith("```knowgap-widget\n")]
    assert len(cards) == 1
    return cards[0]["id"], json.loads(cards[0]["content"].splitlines()[1])


def point(name, material_id=None, **extra):
    return {"name": name, "description": f"Explain {name}.", "material_id": material_id, **extra}


def model_outline(*points):
    return {"chapters": [{"title": "Foundations", "points": list(points)}]}


class OutlineChat(FakeChat):
    def __init__(self, output=None):
        super().__init__(replies=["Main chat stayed active."])
        self.outline_inputs = []
        self.output = output

    async def complete_json(self, messages):
        if "只返回 JSON 对象" not in messages[0]["content"]:
            return await super().complete_json(messages)
        inputs = json.loads(messages[-1]["content"])
        self.outline_inputs.append(inputs)
        if self.output is not None:
            return self.output(inputs)
        materials = inputs["materials"]
        source = materials[0]["id"] if materials else None
        return model_outline(point("FIFO", source), point("Queue invariants", source))


def test_validates_limits_and_scopes_sources(tmp_path):
    foreign_id = ""

    def output(inputs):
        own = inputs["materials"][0]["id"]
        return model_outline(
            point("x" * (outline.MAX_NAME_LENGTH + 1), own),
            point("Cross-space point", foreign_id),
            point("Invented source", "missing"),
            point("Missing source"),
            point("Valid", own, source={"id": foreign_id, "title": "forged"}),
            point(" Ｖalid ", own),
        )

    model = OutlineChat(output)
    with TestClient(create_app(isolated_settings(tmp_path), chat_model=model)) as client:
        own, other = space(client), space(client, "Private notes")
        foreign_id = upload(client, other).json()["id"]
        own_id = upload(client, own).json()["id"]
        draft = generate(client, own)
        assert draft["chapters"][0]["points"] == [
            {"id": "point-1", "name": "Valid", "description": "Explain Valid.",
             "source": {"id": own_id, "title": "lecture.md"}},
        ]
        assert model.outline_inputs[0]["materials"] == [{
            "id": own_id, "title": "lecture.md", "outline": ["FIFO"], "excerpt": "# FIFO\nA queue serves the earliest arrival.",
        }]
        with pytest.MonkeyPatch.context() as patch:
            patch.setattr(subjects, "current_student", lambda: "wrong-student")
            for method, kwargs in [
                (client.get, {}), (client.post, {"json": {"language": "en"}}),
                (client.patch, {"json": {"action": "confirm", "revision": 1, "conversation_id": own["main_conversation_id"]}}),
            ]:
                assert method(endpoint(own), **kwargs).status_code == 404

    rows = [
        {"title": f"Chapter {chapter}", "points": [point(f"Point {chapter}-{index}", "own") for index in range(10)]}
        for chapter in range(100)
    ]
    valid = outline.validate_outline({"chapters": rows}, {"own": "Own"})
    assert sum(len(chapter["points"]) for chapter in valid) == outline.MAX_POINTS
    for row in rows:
        row["points"] = row["points"][:1]
    assert len(outline.validate_outline({"chapters": rows}, {"own": "Own"})) == outline.MAX_CHAPTERS
    assert not outline.validate_outline(model_outline(point("Outside", "own")), {})


def test_queue_and_main_are_idle_before_generating_once(tmp_path, monkeypatch):
    main_started, release_main = Event(), Event()
    upload_started, release_upload = Event(), Event()
    waiting = Event()

    class BlockedMain(OutlineChat):
        async def stream(self, messages):
            main_started.set()
            assert await asyncio.to_thread(release_main.wait, 8)
            async for chunk in super().stream(messages):
                yield chunk

    model = BlockedMain()
    with TestClient(create_app(isolated_settings(tmp_path), chat_model=model)) as client:
        subject = space(client)
        main_id = subject["main_conversation_id"]
        service = client.app.state.chat_service
        original_upload = service.library.add_with_ocr
        original_wait = service.outlines._wait_for_idle

        async def blocked_upload(*args, **kwargs):
            upload_started.set()
            assert await asyncio.to_thread(release_upload.wait, 8)
            return await original_upload(*args, **kwargs)

        async def observed_wait(*args):
            waiting.set()
            await original_wait(*args)

        monkeypatch.setattr(service.library, "add_with_ocr", blocked_upload)
        monkeypatch.setattr(service.outlines, "_wait_for_idle", observed_wait)
        monkeypatch.setattr(outline, "IDLE_POLL_SECONDS", 0.01)
        with ThreadPoolExecutor(max_workers=4) as threads:
            reply = threads.submit(send, client, main_id, "How do queues work?", "outline-test-main")
            assert main_started.wait(4)
            parsed = threads.submit(upload, client, subject)
            assert upload_started.wait(4)
            first = threads.submit(generate, client, subject)
            second = threads.submit(generate, client, subject)
            try:
                assert waiting.wait(4)
                assert not first.done()
                assert not model.outline_inputs
                release_upload.set()
                assert parsed.result(5).status_code == 201
                assert not first.done()
                assert not model.outline_inputs
                assert any(message["status"] == "streaming" for message in main_messages(client, subject))
            finally:
                release_main.set()
                release_upload.set()
            reply.result(5)
            assert first.result(5) == second.result(5)
        assert generate(client, subject)["based_on_materials"] is True
        assert len(model.outline_inputs) == 1
        assert outline_message(main_messages(client, subject))[1]["revision"] == 1


def test_upload_failure_releases_outline_wait(tmp_path, monkeypatch):
    started, release, waiting = Event(), Event(), Event()
    model = OutlineChat()
    with TestClient(create_app(isolated_settings(tmp_path), chat_model=model)) as client:
        subject = space(client)
        service = client.app.state.chat_service
        original_upload = service.library.add_with_ocr
        original_wait = service.outlines._wait_for_idle

        async def blocked_upload(*args, **kwargs):
            started.set()
            assert await asyncio.to_thread(release.wait, 8)
            return await original_upload(*args, **kwargs)

        async def observed_wait(*args):
            waiting.set()
            await original_wait(*args)

        monkeypatch.setattr(service.library, "add_with_ocr", blocked_upload)
        monkeypatch.setattr(service.outlines, "_wait_for_idle", observed_wait)
        with ThreadPoolExecutor(max_workers=2) as threads:
            failed = threads.submit(upload, client, subject, "broken.pdf", b"not a PDF")
            try:
                assert started.wait(4)
                draft = threads.submit(generate, client, subject)
                assert waiting.wait(4)
                assert not model.outline_inputs
            finally:
                release.set()
            assert failed.result(5).status_code == 422
            assert draft.result(5)["based_on_materials"] is False
            assert not service.library.parsing


def test_publish_waits_for_new_main_turn_and_rechecks_materials(tmp_path, monkeypatch):
    outline_started, release_outline = Event(), Event()
    main_started, release_main = Event(), Event()
    publishing = Event()

    class BlockedOutline(OutlineChat):
        async def complete_json(self, messages):
            response = await super().complete_json(messages)
            if "只返回 JSON 对象" in messages[0]["content"] and len(self.outline_inputs) == 1:
                outline_started.set()
                assert await asyncio.to_thread(release_outline.wait, 8)
            return response

        async def stream(self, messages):
            main_started.set()
            assert await asyncio.to_thread(release_main.wait, 8)
            async for chunk in super().stream(messages):
                yield chunk

    model = BlockedOutline()
    with TestClient(create_app(isolated_settings(tmp_path), chat_model=model)) as client:
        subject, other = space(client), space(client, "Other")
        material = upload(client, subject).json()["id"]
        main_id = subject["main_conversation_id"]
        service = client.app.state.chat_service
        original_wait = service.outlines._wait_for_idle

        async def observed_wait(*args):
            if outline_started.is_set():
                publishing.set()
            await original_wait(*args)

        monkeypatch.setattr(service.outlines, "_wait_for_idle", observed_wait)
        with ThreadPoolExecutor(max_workers=2) as threads:
            draft = threads.submit(generate, client, subject)
            try:
                assert outline_started.wait(4)
                reply = threads.submit(send, client, main_id, "What is FIFO?", "outline-race-main")
                assert main_started.wait(4)
                assert client.patch(f"/api/materials/{material}", json={"subject_id": other["id"]}).status_code == 200
                release_outline.set()
                assert publishing.wait(4)
                assert client.get(endpoint(subject)).json() is None
            finally:
                release_outline.set()
                release_main.set()
            reply.result(5)
            assert draft.result(5)["based_on_materials"] is False
        assert [len(item["materials"]) for item in model.outline_inputs] == [1, 0]
        assert outline_message(main_messages(client, subject))[1]["revision"] == 1


def test_general_outline_can_be_regenerated_with_materials(tmp_path):
    model = OutlineChat()
    with TestClient(create_app(isolated_settings(tmp_path), chat_model=model)) as client:
        subject = space(client)
        draft = generate(client, subject)
        assert not draft["based_on_materials"]
        assert model.outline_inputs[-1] == {"name": "Algorithms", "goal": "Reason about queue behavior",
                                            "language": "en", "materials": []}
        original_id, saved = outline_message(main_messages(client, subject))
        assert saved == draft
        source = upload(client, subject)
        assert source.status_code == 201, source.text
        assert generate(client, subject) == draft
        regenerated = generate(client, subject, draft)
        assert regenerated["based_on_materials"] is True
        assert regenerated["revision"] == 2
        assert regenerated["chapters"][0]["points"][0]["source"]["id"] == source.json()["id"]
        assert outline_message(main_messages(client, subject)) == (original_id, regenerated)

        other = space(client, "Other")
        assert client.patch(f"/api/materials/{source.json()['id']}", json={"subject_id": other["id"]}).status_code == 200
        assert edit(client, subject, regenerated, "confirm").status_code == 409
        assert generate(client, subject, regenerated)["based_on_materials"] is False


@pytest.mark.parametrize("change", ["revision", "language"])
def test_regeneration_runs_independently_when_revision_or_language_changes(tmp_path, change):
    old_started, release_old = Event(), Event()

    class BlockedRegeneration(OutlineChat):
        async def complete_json(self, messages):
            response = await super().complete_json(messages)
            if "只返回 JSON 对象" in messages[0]["content"] and len(self.outline_inputs) == 2:
                old_started.set()
                assert await asyncio.to_thread(release_old.wait, 10)
            return response

    model = BlockedRegeneration(lambda inputs: model_outline(point(f"Outline in {inputs['language']}")))
    with TestClient(create_app(isolated_settings(tmp_path), chat_model=model)) as client:
        subject = space(client)
        draft = generate(client, subject)
        with ThreadPoolExecutor(max_workers=2) as threads:
            old = threads.submit(request_generation, client, subject, draft)
            try:
                assert old_started.wait(4)
                language = "en"
                if change == "revision":
                    point_id = draft["chapters"][0]["points"][0]["id"]
                    edited = edit(client, subject, draft, "rename", point_id=point_id, name="Edited topic")
                    assert edited.status_code == 200, edited.text
                    draft = edited.json()
                else:
                    language = "zh"
                new = threads.submit(request_generation, client, subject, draft, language).result(5)
                assert new.status_code == 200, new.text
                assert new.json()["revision"] == draft["revision"] + 1
                assert new.json()["chapters"][0]["points"][0]["name"] == f"Outline in {language}"
            finally:
                release_old.set()
            assert old.result(5).status_code == 409
        assert len(model.outline_inputs) == 3
        assert outline_message(main_messages(client, subject))[1] == new.json()


@pytest.mark.parametrize("legacy_card", [False, True])
def test_main_reply_can_regenerate_after_an_outline_card(tmp_path, legacy_card):
    settings = isolated_settings(tmp_path)
    with TestClient(create_app(settings, chat_model=OutlineChat())) as client:
        subject = space(client)
        main_id = subject["main_conversation_id"]
        send(client, main_id, "How do queues work?", "outline-before-regeneration")
        draft = generate(client, subject)
        user, original, card = main_messages(client, subject)
        assert card["space_outline_card"] is True
        assert card["reply_to"] is None
        store = client.app.state.chat_service.store
        with store.connection() as db:
            db.execute("UPDATE conversation_messages SET meta_json = json_set(meta_json, '$.preserved', 'value') WHERE id = ?",
                       (card["id"],))
            if legacy_card:
                db.execute("UPDATE conversation_messages SET meta_json = json_remove(meta_json, '$.space_outline_card') WHERE id = ?",
                           (card["id"],))

    with TestClient(create_app(settings, chat_model=FakeChat(["Use first in, first out."]))) as client:
        assert main_messages(client, subject)[-1]["space_outline_card"] is True
        store = client.app.state.chat_service.store
        assert store.message_meta(card["id"]) == {"space_outline_card": True, "preserved": "value"}
        response = client.post(f"/api/conversations/{main_id}/regenerate")
        assert response.status_code == 200, response.text
        messages = main_messages(client, subject)
        assert outline_message(messages) == (card["id"], draft)
        assert [message["id"] for message in messages[:2]] == [user["id"], card["id"]]
        assert messages[-1]["id"] != original["id"]
        assert messages[-1]["reply_to"] == user["id"]
        assert messages[-1]["content"] == "Use first in, first out."

        with store.connection() as db:
            store._insert(db, main_id, role="assistant", kind="text", content="Other update", status="complete")
        assert client.post(f"/api/conversations/{main_id}/regenerate").status_code == 409


def test_confirm_edits_and_restore(tmp_path):
    settings = isolated_settings(tmp_path)
    model = OutlineChat(lambda _: model_outline(point("FIFO"), point("Queue invariants"), point("Disposable point")))
    with TestClient(create_app(settings, chat_model=model)) as client:
        subject = space(client)
        store = client.app.state.chat_service.store
        subject_id = subject["id"]
        main_id = subject["main_conversation_id"]
        student_id = store.conversation_student(main_id)
        existing = create_knowledge_point(store, student_id, subject_id, "FIFO", source="memory")
        draft = generate(client, subject)
        _, snapshot = outline_message(main_messages(client, subject))
        assert snapshot == draft
        points = draft["chapters"][0]["points"]
        assert edit(client, subject, draft, "rename", point_id=points[0]["id"], name="x" * 121).status_code == 422
        renamed = edit(client, subject, draft, "rename", point_id=points[1]["id"], name="Queue safety").json()
        assert renamed["chapters"][0]["points"][1]["name"] == "Queue safety"
        assert edit(client, subject, draft, "delete", point_id=points[0]["id"]).status_code == 409
        deleted = edit(client, subject, renamed, "delete", point_id=points[2]["id"]).json()
        assert [item["name"] for item in deleted["chapters"][0]["points"]] == ["FIFO", "Queue safety"]
        confirmed = edit(client, subject, deleted, "confirm").json()
        assert confirmed["confirmed"] is True and confirmed["can_generate_route"] is True
        assert edit(client, subject, deleted, "confirm").json() == confirmed
        assert outline.is_outline_confirmed(store, student_id, subject_id) is True
        assert outline.is_outline_confirmed(store, "wrong-student", subject_id) is False
        assert outline.outline_confirmed_event(store, student_id, subject_id) == confirmed["confirmation_event"]
        assert existing["id"] in confirmed["confirmation_event"]["knowledge_ids"]
        knowledge = client.get(f"/api/subjects/{subject_id}/knowledge").json()["knowledge"]
        assert {(p["name"], p["source"]) for p in knowledge} == {("Queue safety", "outline"), ("FIFO", "memory")}
        assert next(p["id"] for p in knowledge if p["name"] == "FIFO") == existing["id"]
        assert outline_message(main_messages(client, subject))[1] == confirmed

    model = OutlineChat()
    with TestClient(create_app(settings, chat_model=model)) as client:
        assert client.get(endpoint(subject)).json() == confirmed
        assert generate(client, subject) == confirmed
        assert not model.outline_inputs
        assert outline_message(main_messages(client, subject))[1] == confirmed
        assert edit(client, subject, confirmed, "delete", point_id=points[1]["id"]).status_code == 409


def test_confirmation_rolls_back(tmp_path):
    with TestClient(create_app(isolated_settings(tmp_path), chat_model=OutlineChat())) as client:
        subject = space(client)
        draft = generate(client, subject)
        store = client.app.state.chat_service.store
        with store.connection() as db:
            db.execute("""
                CREATE TRIGGER fail_outline_update BEFORE UPDATE OF content ON conversation_messages
                BEGIN SELECT RAISE(ABORT, 'test failure'); END
                """)
        assert edit(client, subject, draft, "confirm").status_code == 503
        assert client.get(endpoint(subject)).json() == draft
        assert not client.get(f"/api/subjects/{subject['id']}/knowledge").json()["knowledge"]


def test_space_removal_drops_outline_message(tmp_path):
    with TestClient(create_app(isolated_settings(tmp_path), chat_model=OutlineChat())) as client:
        subject = space(client)
        draft = generate(client, subject)
        card_id, _ = outline_message(main_messages(client, subject))
        edit(client, subject, draft, "confirm")
        assert client.delete(f"/api/subjects/{subject['id']}").status_code == 204
        assert all(message["id"] != card_id for message in main_messages(client, subject))
        assert client.get(endpoint(subject)).status_code == 404
