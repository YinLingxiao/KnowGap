"""资料库虚拟文件夹：迁移、命名规则、层级、跨空间、删除与隔离。"""
import pytest
from fastapi.testclient import TestClient

from app.main import create_app
from app.memory.store import Store
from app.models.schemas import DEMO_STUDENT
from app.services.materials import MaterialStore
from tests.test_acceptance_support import isolated_settings
from tests.test_subjects import new_subject


KEYWORD = "quicksort"
CONTENTS = b"quicksort partitions the input around a pivot."


@pytest.fixture
def app(tmp_path):
    return create_app(isolated_settings(tmp_path))


def upload(client, subject_id=None, folder_id=None, name="sorting.txt", contents=CONTENTS):
    params = {}
    if subject_id is not None:
        params["subject_id"] = subject_id
    if folder_id is not None:
        params["folder_id"] = folder_id
    response = client.post("/api/materials", params=params, files={"file": (name, contents)})
    assert response.status_code == 201, response.text
    return response.json()


def folder(client, name, subject_id=None, parent_id=None):
    response = client.post("/api/materials/folders",
                           json={"name": name, "subject_id": subject_id, "parent_id": parent_id})
    assert response.status_code == 201, response.text
    return response.json()


def folders(client, subject_id=None, general=False):
    params = {"general": "true"} if general else {"subject_id": subject_id}
    response = client.get("/api/materials/folders", params=params)
    assert response.status_code == 200, response.text
    return {row["id"]: row for row in response.json()}


def move(client, document_id, subject_id, **extra):
    return client.patch(f"/api/materials/{document_id}", json={"subject_id": subject_id, **extra})


def test_initialize_upgrades_old_schema_and_is_repeatable(tmp_path):
    settings = isolated_settings(tmp_path)
    store = Store(settings.resolved_database_path())
    store.initialize()
    with store.connection() as db:
        db.executescript('''
            CREATE TABLE course_materials (
                id TEXT PRIMARY KEY, student_id TEXT NOT NULL, title TEXT NOT NULL,
                kind TEXT NOT NULL, page_count INTEGER NOT NULL, chunk_count INTEGER NOT NULL,
                created_at TEXT NOT NULL
            );
            CREATE TABLE course_chunks (
                id TEXT PRIMARY KEY, document_id TEXT NOT NULL REFERENCES course_materials(id) ON DELETE CASCADE,
                content TEXT NOT NULL, page INTEGER, start_line INTEGER, end_line INTEGER
            );
            CREATE VIRTUAL TABLE course_index USING fts5(chunk_id UNINDEXED, terms);
        ''')
        db.execute("INSERT INTO course_materials VALUES "
                   "('material-old', ?, 'old.txt', 'txt', 0, 0, '2026-01-01')", (DEMO_STUDENT,))

    library = MaterialStore(store)
    library.initialize()
    library.initialize()  # 迁移可以重复执行

    with store.connection() as db:
        columns = {row["name"] for row in db.execute("PRAGMA table_info(course_materials)")}
        assert {"subject_id", "folder_id"} <= columns
        row = db.execute("SELECT folder_id, subject_id FROM course_materials WHERE id = 'material-old'").fetchone()
        assert row["folder_id"] is None and row["subject_id"] is None
        tables = {item["name"] for item in db.execute("SELECT name FROM sqlite_master WHERE type = 'table'")}
        assert "material_folders" in tables
    assert [material.folder_id for material in library.list_materials(DEMO_STUDENT)] == [None]
    assert library.list_folders(DEMO_STUDENT, general=True) == []


def test_folder_name_rules_reject_conflicts_and_bad_names(app):
    with TestClient(app) as client:
        space = new_subject(client, "Name rules")["id"]
        folder(client, "Notes", space)
        for name in ("notes", "  NOTES  "):
            assert client.post("/api/materials/folders",
                               json={"name": name, "subject_id": space}).status_code == 409
        for name in ("", "   ", "a/b", "a\\b", "bad\x01name", "长" * 61):
            assert client.post("/api/materials/folders",
                               json={"name": name, "subject_id": space}).status_code == 409
        other = folder(client, "Other", space)
        assert client.patch(f"/api/materials/folders/{other['id']}",
                            json={"name": "NOTES"}).status_code == 409
        assert client.patch(f"/api/materials/folders/{other['id']}",
                            json={"name": "  "}).status_code == 409
        assert client.patch(f"/api/materials/folders/{other['id']}",
                            json={"name": "Other renamed"}).json()["name"] == "Other renamed"


def test_folder_depth_limit_and_subtree_move_limit(app):
    with TestClient(app) as client:
        space = new_subject(client, "Depth")["id"]
        chain = []
        parent = None
        for level in range(1, 6):
            current = folder(client, f"L{level}", space, parent)
            chain.append(current["id"])
            parent = current["id"]
        assert client.post("/api/materials/folders",
                           json={"name": "L6", "subject_id": space, "parent_id": chain[-1]}).status_code == 409

        # a1 > a2 > a3（高度 3），放到第 4 层下面会到第 7 层
        a1 = folder(client, "A1", space)
        a2 = folder(client, "A2", space, a1["id"])
        folder(client, "A3", space, a2["id"])
        deep = []
        parent = None
        for level in range(1, 5):
            current = folder(client, f"B{level}", space, parent)
            deep.append(current["id"])
            parent = current["id"]
        for parent_id in (deep[3], deep[2]):
            assert client.patch(f"/api/materials/folders/{a1['id']}",
                                json={"parent_id": parent_id}).status_code == 409
        assert client.patch(f"/api/materials/folders/{a1['id']}",
                            json={"parent_id": deep[1]}).status_code == 200
        assert folders(client, space)[a1["id"]]["parentId"] == deep[1]


def test_folder_cannot_move_into_itself_or_descendant(app):
    with TestClient(app) as client:
        space = new_subject(client, "Cycle")["id"]
        top = folder(client, "Top", space)
        middle = folder(client, "Middle", space, top["id"])
        bottom = folder(client, "Bottom", space, middle["id"])
        assert client.patch(f"/api/materials/folders/{top['id']}",
                            json={"parent_id": top["id"]}).status_code == 409
        assert client.patch(f"/api/materials/folders/{top['id']}",
                            json={"parent_id": bottom["id"]}).status_code == 409
        assert folders(client, space)[top["id"]]["parentId"] is None


def test_folder_stays_in_its_space_and_materials_can_cross_with_folder(app):
    with TestClient(app) as client:
        first = new_subject(client, "First")["id"]
        second = new_subject(client, "Second")["id"]
        first_folder = folder(client, "First folder", first)
        second_folder = folder(client, "Second folder", second)
        assert client.patch(f"/api/materials/folders/{first_folder['id']}",
                            json={"parent_id": second_folder["id"]}).status_code == 409
        document = upload(client, first, first_folder["id"])
        # 资料可以跨空间，并落到目标空间的文件夹
        moved = move(client, document["id"], second, folder_id=second_folder["id"])
        assert moved.status_code == 200, moved.text
        assert moved.json()["subject_id"] == second
        assert moved.json()["folder_id"] == second_folder["id"]
        assert client.get("/api/materials", params={"subject_id": second}).json()[0]["folder_id"] == second_folder["id"]
        # 目标文件夹属于别的空间时拒绝
        another = upload(client, second, second_folder["id"])
        assert move(client, another["id"], second, folder_id=first_folder["id"]).status_code == 409
        assert client.get("/api/materials", params={"subject_id": second}).json()[0]["folder_id"] == second_folder["id"]


def test_lift_delete_moves_children_and_renames_collisions(app):
    with TestClient(app) as client:
        space = new_subject(client, "Lift")["id"]
        removed = folder(client, "Temp", space)
        existing = folder(client, "Shared", space)
        child = folder(client, "Shared", space, removed["id"])
        nested = folder(client, "Nested", space, child["id"])
        direct = upload(client, space, removed["id"])
        inner = upload(client, space, child["id"])
        deep = upload(client, space, nested["id"])

        assert client.delete(f"/api/materials/folders/{removed['id']}", params={"mode": "lift"}).status_code == 204
        listing = folders(client, space)
        assert removed["id"] not in listing
        lifted = listing[child["id"]]
        assert lifted["parentId"] is None
        assert lifted["name"] == "Shared（2）"
        assert listing[nested["id"]]["parentId"] == child["id"]
        assert existing["id"] in listing
        materials = {row["id"]: row for row in client.get("/api/materials", params={"subject_id": space}).json()}
        assert materials[direct["id"]]["folder_id"] is None
        assert materials[inner["id"]]["folder_id"] == child["id"]
        assert materials[deep["id"]]["folder_id"] == nested["id"]


def test_all_delete_removes_subtree_materials_chunks_index_and_originals(app):
    with TestClient(app) as client:
        space = new_subject(client, "All")["id"]
        top = folder(client, "Top", space)
        child = folder(client, "Child", space, top["id"])
        in_top = upload(client, space, top["id"], name="top.txt")
        in_child = upload(client, space, child["id"], name="child.txt")
        kept = upload(client, space, None, name="kept.txt")
        directory = app.state.materials.originals.directory
        assert all((directory / row["id"]).is_file() for row in (in_top, in_child, kept))
        with app.state.store.connection() as db:
            chunk_ids = [row["id"] for row in db.execute(
                "SELECT id FROM course_chunks WHERE document_id IN (?, ?)", (in_top["id"], in_child["id"]))]
            assert chunk_ids

        assert client.delete(f"/api/materials/folders/{top['id']}", params={"mode": "all"}).status_code == 204
        assert client.get("/api/materials", params={"subject_id": space}).json()[0]["id"] == kept["id"]
        for document in (in_top, in_child):
            assert client.get(f"/api/files/{document['id']}/download").status_code == 404
            assert not (directory / document["id"]).exists()
        assert set(folders(client, space)).isdisjoint({top["id"], child["id"]})
        with app.state.store.connection() as db:
            assert db.execute("SELECT id FROM course_chunks WHERE document_id IN (?, ?)",
                              (in_top["id"], in_child["id"])).fetchall() == []
            assert db.execute("SELECT id FROM stored_files WHERE id IN (?, ?)",
                              (in_top["id"], in_child["id"])).fetchall() == []
            indexed = {row["chunk_id"] for row in db.execute("SELECT chunk_id FROM course_index")}
            assert indexed.isdisjoint(chunk_ids)
        assert app.state.materials.search(DEMO_STUDENT, KEYWORD)


def test_batch_move_is_atomic(app):
    with TestClient(app) as client:
        space = new_subject(client, "Batch")["id"]
        destination = folder(client, "Destination", space)
        first = upload(client, space, None, name="one.txt")
        second = upload(client, space, None, name="two.txt")

        response = client.post("/api/materials/batch-move", json={
            "material_ids": [first["id"], "missing-material"],
            "folder_ids": [], "subject_id": space, "folder_id": destination["id"],
        })
        assert response.status_code == 404
        materials = {row["id"]: row for row in client.get("/api/materials", params={"subject_id": space}).json()}
        assert materials[first["id"]]["folder_id"] is None

        one = folder(client, "One", space)
        response = client.post("/api/materials/batch-move", json={
            "material_ids": [], "folder_ids": [one["id"], "missing-folder"],
            "subject_id": space, "folder_id": destination["id"],
        })
        assert response.status_code == 404
        assert folders(client, space)[one["id"]]["parentId"] is None

        other_space = new_subject(client, "Other batch")["id"]
        foreign = folder(client, "Foreign", other_space)
        response = client.post("/api/materials/batch-move", json={
            "material_ids": [first["id"]], "folder_ids": [], "subject_id": space, "folder_id": foreign["id"],
        })
        assert response.status_code == 409
        materials = {row["id"]: row for row in client.get("/api/materials", params={"subject_id": space}).json()}
        assert materials[first["id"]]["folder_id"] is None

        response = client.post("/api/materials/batch-move", json={
            "material_ids": [first["id"], second["id"]], "folder_ids": [one["id"]],
            "subject_id": space, "folder_id": destination["id"],
        })
        assert response.status_code == 200, response.text
        assert response.json() == {"materials": 2, "folders": 1}
        materials = {row["id"]: row for row in client.get("/api/materials", params={"subject_id": space}).json()}
        assert {materials[first["id"]]["folder_id"], materials[second["id"]]["folder_id"]} == {destination["id"]}
        assert folders(client, space)[one["id"]]["parentId"] == destination["id"]


def test_upload_into_folder(app):
    with TestClient(app) as client:
        space = new_subject(client, "Upload folder")["id"]
        target = folder(client, "Handouts", space)
        document = upload(client, space, target["id"])
        assert document["folder_id"] == target["id"]
        assert client.get("/api/materials", params={"subject_id": space}).json()[0]["folder_id"] == target["id"]
        other_space = new_subject(client, "Upload other")["id"]
        foreign = folder(client, "Foreign", other_space)
        response = client.post("/api/materials", params={"subject_id": space, "folder_id": foreign["id"]},
                               files={"file": ("bad.txt", CONTENTS)})
        assert response.status_code == 409


def test_delete_space_clears_folders_in_both_modes(app):
    with TestClient(app) as client:
        kept_space = new_subject(client, "Keep materials")["id"]
        kept_folder = folder(client, "Kept folder", kept_space)
        kept_document = upload(client, kept_space, kept_folder["id"])
        assert client.delete(f"/api/subjects/{kept_space}", params={"materials": "general"}).status_code == 204
        with app.state.store.connection() as db:
            row = db.execute("SELECT subject_id, folder_id FROM course_materials WHERE id = ?",
                             (kept_document["id"],)).fetchone()
            assert row["subject_id"] is None and row["folder_id"] is None
            assert db.execute("SELECT id FROM material_folders WHERE subject_id = ?", (kept_space,)).fetchall() == []
        assert client.get("/api/materials", params={"unassigned": "true"}).json()[0]["id"] == kept_document["id"]

        delete_space = new_subject(client, "Delete materials")["id"]
        delete_folder = folder(client, "Delete folder", delete_space)
        delete_document = upload(client, delete_space, delete_folder["id"])
        assert client.delete(f"/api/subjects/{delete_space}", params={"materials": "delete"}).status_code == 204
        assert client.get("/api/materials", params={"subject_id": delete_space}).json() == []
        with app.state.store.connection() as db:
            assert db.execute("SELECT id FROM material_folders WHERE subject_id = ?", (delete_space,)).fetchall() == []
            assert db.execute("SELECT id FROM course_materials WHERE id = ?", (delete_document["id"],)).fetchall() == []
        assert client.get(f"/api/files/{delete_document['id']}/download").status_code == 404


def test_folders_are_owner_scoped(app):
    with TestClient(app) as client:
        space = new_subject(client, "Owner")["id"]
        own = folder(client, "Mine", space)
        other_space = app.state.chat_service.store.create_subject("other-student", "Other", "", "").id
        private = app.state.materials.create_folder("other-student", "Private", other_space)
        general = app.state.materials.create_folder("other-student", "Private general", None)

        visible = folders(client, space)
        assert own["id"] in visible
        assert private["id"] not in visible and general["id"] not in visible
        assert client.patch(f"/api/materials/folders/{private['id']}",
                            json={"name": "Hijacked"}).status_code == 404
        assert client.delete(f"/api/materials/folders/{private['id']}").status_code == 404
        assert client.post("/api/materials/folders", json={"name": "Child", "parent_id": private["id"]}).status_code == 404
        assert client.get("/api/materials/folders", params={"subject_id": other_space}).status_code == 404
        assert folders(client, general=True) == {}
        assert app.state.materials.list_folders("other-student", general=True)[0]["id"] == general["id"]


def test_batch_move_rejects_name_conflict_with_target(app):
    with TestClient(app) as client:
        space = new_subject(client, "Batch name conflict")["id"]
        target = folder(client, "Target", space)
        folder(client, "notes", space, target["id"])
        source = folder(client, "Notes", space)

        response = client.post("/api/materials/batch-move", json={
            "material_ids": [], "folder_ids": [source["id"]],
            "subject_id": space, "folder_id": target["id"],
        })
        assert response.status_code == 409
        assert response.json()["detail"] == "同一个位置已经有同名文件夹了。"
        assert folders(client, space)[source["id"]]["parentId"] is None


def test_batch_move_rejects_duplicate_names_in_batch(app):
    with TestClient(app) as client:
        space = new_subject(client, "Batch duplicate names")["id"]
        target = folder(client, "Target", space)
        left = folder(client, "Left", space)
        right = folder(client, "Right", space)
        first = folder(client, "Same", space, left["id"])
        second = folder(client, "same", space, right["id"])

        response = client.post("/api/materials/batch-move", json={
            "material_ids": [], "folder_ids": [first["id"], second["id"]],
            "subject_id": space, "folder_id": target["id"],
        })
        assert response.status_code == 409
        listing = folders(client, space)
        assert listing[first["id"]]["parentId"] == left["id"]
        assert listing[second["id"]]["parentId"] == right["id"]


def test_lift_delete_does_not_rename_same_name_child(app):
    with TestClient(app) as client:
        space = new_subject(client, "Lift same name")["id"]
        removed = folder(client, "Notes", space)
        child = folder(client, "Notes", space, removed["id"])

        assert client.delete(f"/api/materials/folders/{removed['id']}", params={"mode": "lift"}).status_code == 204
        listing = folders(client, space)
        assert removed["id"] not in listing
        assert listing[child["id"]]["name"] == "Notes"
        assert listing[child["id"]]["parentId"] is None
        assert "Notes（2）" not in {row["name"] for row in listing.values()}


def test_legacy_patch_only_subject_keeps_old_behavior(app):
    with TestClient(app) as client:
        first = new_subject(client, "Old first")["id"]
        second = new_subject(client, "Old second")["id"]
        document = upload(client, first)
        assert "folder_id" in document and document["folder_id"] is None
        moved = move(client, document["id"], second)
        assert moved.status_code == 200
        assert moved.json() == {**document, "subject_id": second, "folder_id": None}
        assert client.get("/api/materials", params={"subject_id": second}).json()[0]["id"] == document["id"]

        target = folder(client, "Target", first)
        filed = upload(client, first, target["id"])
        same_space = move(client, filed["id"], first)
        assert same_space.status_code == 200
        assert same_space.json()["folder_id"] == target["id"]
        crossed = move(client, filed["id"], second)
        assert crossed.status_code == 200
        assert crossed.json()["folder_id"] is None
