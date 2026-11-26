import pytest
from fastapi.testclient import TestClient

from app.chat.store import ChatStore
from app.main import create_app
from app.memory.store import Store
from app.models.schemas import DEMO_STUDENT
from app.services.file_store import FileStore
from app.services.materials import MaterialStore
from tests.test_acceptance_support import isolated_settings
from tests.test_chat import FakeChat, send
from tests.test_subjects import new_chat, new_subject, observation


KEYWORD = "quicksort"
CONTENTS = b"quicksort partitions the input around a pivot."


@pytest.fixture
def app(tmp_path):
    model = FakeChat(["先选择基准。 [空间资料1]"], analyses=[
        observation("misconception", "排序", "认为排序不需要比较", "排序不需要比较"),
    ])
    return create_app(isolated_settings(tmp_path), chat_model=model)


def upload(client, subject_id=None, name="sorting.txt"):
    params = {"subject_id": subject_id} if subject_id else {}
    response = client.post("/api/materials", params=params, files={"file": (name, CONTENTS)})
    assert response.status_code == 201, response.text
    return response.json()


def move(client, document_id, target_id):
    return client.patch(f"/api/materials/{document_id}", json={"subject_id": target_id})


def material_ids(client, **params):
    return {row["id"] for row in client.get("/api/materials", params=params).json()}


def search(app, subject_id=None):
    return app.state.materials.search_scoped(DEMO_STUDENT, KEYWORD, 5, subject_id)


def test_move_changes_the_search_scope_and_preserves_citations(app):
    with TestClient(app) as client:
        first = new_subject(client, "Original space")["id"]
        second = new_subject(client, "Destination space")["id"]
        document = upload(client, first)
        document_id = document["id"]
        assert search(app, second) == search(app) == []
        original_source, = search(app, first)
        conversation = new_chat(client, first)
        send(client, conversation, "quicksort 怎么选择基准？", "req-material-move-1")
        conversation_path = f"/api/conversations/{conversation}"
        original_history = client.get(conversation_path).json()
        assert original_history["messages"][-1]["sources"][0]["id"] == original_source.id

        # Space → different space.
        response = move(client, document_id, second)
        assert response.status_code == 200
        assert response.json() == {**document, "subject_id": second}
        assert material_ids(client, subject_id=first) == set()
        assert material_ids(client, subject_id=second) == {document_id}
        assert search(app, first) == search(app) == []
        relocated, = search(app, second)
        assert relocated == original_source
        assert client.get(conversation_path).json() == original_history

        # Space → general, then general → space.
        assert move(client, document_id, None).json() == {**document, "subject_id": None}
        assert material_ids(client, unassigned=True) == {document_id}
        assert search(app)[0].source == "general"
        assert search(app, second)[0].label == "通用资料1"
        assert move(client, document_id, first).json() == document
        assert material_ids(client, unassigned=True) == set()
        assert search(app, first) == [original_source]
        assert search(app, second) == search(app) == []
        assert client.get(conversation_path).json() == original_history
        assert client.get(f"/api/files/{document_id}/download").content == CONTENTS


def test_move_rejects_foreign_missing_and_unspecified_destinations(app):
    with TestClient(app) as client:
        chat_store = app.state.chat_service.store
        foreign_space = chat_store.create_subject("other-student", "Private space", "", "").id
        foreign_doc = app.state.materials.add("other-student", "private.txt", CONTENTS, foreign_space)
        space = new_subject(client, "Own space")["id"]
        document_id = upload(client, space)["id"]
        for destination in (foreign_space, "missing-space"):
            assert move(client, document_id, destination).status_code == 404
        assert move(client, foreign_doc.id, space).status_code == 404
        assert move(client, "missing-material", None).status_code == 404
        assert client.patch(f"/api/materials/{document_id}", json={}).status_code == 422
        assert material_ids(client, subject_id=space) == {document_id}
        assert app.state.materials.list_materials("other-student")[0].subject_id == foreign_space
        assert client.delete(f"/api/subjects/{foreign_space}?materials=delete").status_code == 404


def test_materials_use_the_current_local_student_without_an_auth_header(app, monkeypatch):
    with TestClient(app) as client:
        monkeypatch.setattr(app.state.profile, "student_id", lambda: "local-owner")
        demo_doc = app.state.materials.add(DEMO_STUDENT, "demo.txt", CONTENTS)
        space = new_subject(client, "Local space")["id"]
        document_id = upload(client, space)["id"]

        assert material_ids(client, subject_id=space) == {document_id}
        assert move(client, demo_doc.id, space).status_code == 404
        assert move(client, document_id, None).status_code == 200
        assert material_ids(client, unassigned=True) == {document_id}
        assert client.get(f"/api/files/{document_id}/download").content == CONTENTS


def test_startup_migrates_legacy_materials_to_the_local_profile_twice(tmp_path):
    settings = isolated_settings(tmp_path)
    store = Store(settings.resolved_database_path())
    store.initialize()
    chat_store = ChatStore(store)
    chat_store.initialize()
    files = FileStore(store)
    files.initialize()
    library = MaterialStore(store)
    library.initialize()
    library.originals = files

    student_id = "legacy-owner"
    with store.connection() as db:
        db.execute("CREATE TABLE users (id TEXT PRIMARY KEY, display_name TEXT, avatar_text TEXT, updated_at TEXT)")
        db.execute("INSERT INTO users VALUES (?, 'Old learner', 'O', '2026-01-01')", (student_id,))
    space = chat_store.create_subject(student_id, "Legacy space", "", "").id
    general = library.add(DEMO_STUDENT, "general.txt", CONTENTS)
    scoped = library.add(DEMO_STUDENT, "scoped.txt", CONTENTS, space)
    original_sources = {source.document_id: source.id for source in library.search(DEMO_STUDENT, KEYWORD)}
    assert set(original_sources) == {general.id, scoped.id}
    existing = library.add(student_id, "existing.txt", b"Existing local notes.")
    generated = files.save_generated(DEMO_STUDENT, None, "generated.txt", "text", CONTENTS)

    # Both startups must expose the same legacy documents, source IDs and bytes.
    for _ in range(2):
        with TestClient(create_app(settings, chat_model=FakeChat())) as client:
            assert client.get("/api/profile").json()["user"]["id"] == student_id
            assert material_ids(client) == {general.id, scoped.id, existing.id}
            assert material_ids(client, unassigned=True) == {general.id, existing.id}
            assert material_ids(client, subject_id=space) == {scoped.id}
            response = client.get("/api/materials/search", params={"q": KEYWORD})
            assert response.status_code == 200
            assert {item["document_id"]: item["id"] for item in response.json()} == original_sources
            for material in (general, scoped):
                download = client.get(f"/api/files/{material.id}/download")
                assert download.status_code == 200 and download.content == CONTENTS
                assert files.get(material.id, DEMO_STUDENT) is None
            assert library.list_materials(DEMO_STUDENT) == []
            assert files.get(generated["id"], DEMO_STUDENT)[1] == CONTENTS
            assert client.get(f"/api/files/{generated['id']}/download").status_code == 404


def test_startup_keeps_demo_spaces_and_materials_for_the_default_profile(app, tmp_path):
    with TestClient(app) as client:
        seeded = client.post("/api/demo/seed")
        assert seeded.status_code == 200
        space = seeded.json()["subject_id"]
        assert material_ids(client) == set()
        document_id = upload(client, space)["id"]
        original_sources = search(app, space)
        assert [source.document_id for source in original_sources] == [document_id]

    restarted = create_app(isolated_settings(tmp_path), chat_model=FakeChat())
    with TestClient(restarted) as client:
        assert client.get("/api/profile").json()["user"]["id"] == DEMO_STUDENT
        assert client.post("/api/demo/seed").json()["subject_id"] == space
        assert material_ids(client, subject_id=space) == {document_id}
        assert search(restarted, space) == original_sources
        assert client.get(f"/api/files/{document_id}/download").content == CONTENTS


@pytest.mark.parametrize("params", [{}, {"materials": "general"}], ids=["legacy", "explicit"])
def test_delete_subject_can_keep_materials_as_general(app, params):
    with TestClient(app) as client:
        space = new_subject(client, "Space to remove")["id"]
        document_id = upload(client, space)["id"]
        source_id = search(app, space)[0].id
        assert client.delete(f"/api/subjects/{space}", params=params).status_code == 204
        assert client.get(f"/api/subjects/{space}").status_code == 404
        assert material_ids(client, unassigned=True) == {document_id}
        assert search(app)[0].id == source_id
        assert client.get(f"/api/files/{document_id}/download").content == CONTENTS


def test_delete_subject_removes_originals_chunks_and_index(app):
    with TestClient(app) as client:
        space = new_subject(client, "Space to remove")["id"]
        documents = [upload(client, space, name)["id"] for name in ("notes.txt", "slides.txt")]
        keep = upload(client)["id"]
        conversation = new_chat(client, space)
        send(client, conversation, "排序不需要比较", "req-material-delete-1")
        document_path = app.state.materials.originals.directory
        assert all((document_path / document_id).is_file() for document_id in documents)
        with app.state.store.connection() as db:
            chunk_ids = [
                row["id"] for row in db.execute("SELECT id FROM course_chunks WHERE document_id IN (?, ?)", documents)
            ]
            assert chunk_ids

        assert client.delete(f"/api/subjects/{space}?materials=typo").status_code == 422
        assert client.delete(f"/api/subjects/{space}?materials=delete").status_code == 204
        assert material_ids(client) == {keep}
        assert {source.document_id for source in search(app, space)} == {keep}
        for document_id in documents:
            assert client.get(f"/api/files/{document_id}/download").status_code == 404
            assert not (document_path / document_id).exists()
        with app.state.store.connection() as db:
            assert db.execute("SELECT id FROM stored_files WHERE id IN (?, ?)", documents).fetchall() == []
            assert db.execute("SELECT id FROM course_chunks WHERE document_id IN (?, ?)", documents).fetchall() == []
            indexed = {row["chunk_id"] for row in db.execute("SELECT chunk_id FROM course_index")}
            assert indexed.isdisjoint(chunk_ids)
        assert client.get(f"/api/conversations/{conversation}").json()["subject_id"] is None
        memories = client.get("/api/learner-memories").json()
        assert len(memories) == 1 and memories[0]["subject_id"] is None


def test_upload_cannot_recreate_material_or_original_after_subject_deletion(app, monkeypatch):
    with TestClient(app) as client:
        library = app.state.materials
        space = new_subject(client, "Space to remove")["id"]
        add = library.add

        def add_after_deleting_subject(*args, **kwargs):
            assert client.delete(f"/api/subjects/{space}?materials=delete").status_code == 204
            return add(*args, **kwargs)

        monkeypatch.setattr(library, "add", add_after_deleting_subject)
        response = client.post("/api/materials", params={"subject_id": space},
                               files={"file": ("sorting.txt", CONTENTS)})
        assert response.status_code == 404
        assert material_ids(client) == set()

        second_space = new_subject(client, "Another space")["id"]
        monkeypatch.setattr(library, "add", add)
        save_original = library.originals.save_original

        def save_after_deleting_subject(document_id, *args):
            assert client.delete(f"/api/subjects/{second_space}?materials=delete").status_code == 204
            save_original(document_id, *args)

        monkeypatch.setattr(library.originals, "save_original", save_after_deleting_subject)
        document_id = upload(client, second_space)["id"]
        assert material_ids(client) == set()
        assert not (library.originals.directory / document_id).exists()
        assert client.get(f"/api/files/{document_id}/download").status_code == 404
