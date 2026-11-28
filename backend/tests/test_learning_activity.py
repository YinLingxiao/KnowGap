from datetime import datetime, timezone

import pytest
from fastapi.testclient import TestClient

from app.chat import store as chat_store
from app.chat.store import ChatStore
from app.main import create_app
from tests.test_acceptance_support import isolated_settings
from tests.test_chat import FakeChat


@pytest.fixture
def client(tmp_path, monkeypatch):
    class FixedDateTime(datetime):
        @classmethod
        def now(cls, tz=None):
            return datetime(2026, 11, 28, 12, tzinfo=timezone.utc).astimezone(tz)

    monkeypatch.setattr(chat_store, "datetime", FixedDateTime)
    with TestClient(create_app(isolated_settings(tmp_path), chat_model=FakeChat([]))) as client:
        yield client


def seed_message(store, conversation_id, created_at, *, role="user", status="complete"):
    with store.connection() as db:
        message_id = store._insert(db, conversation_id, role=role, kind="text", content="sample", status=status)
        db.execute("UPDATE conversation_messages SET created_at = ? WHERE id = ?", (created_at, message_id))


def test_daily_counts_include_main_and_thread_messages_and_keep_all_time_total(client):
    store = ChatStore(client.app.state.store)
    space = client.post("/api/subjects", json={"name": "Number theory"}).json()
    main_id = space["main_conversation_id"]
    thread = client.post(f"/api/subjects/{space['id']}/threads", json={
        "client_request_id": "learning-activity-thread",
    }).json()
    seed_message(store, main_id, "2026-11-28T00:01:00.005000+00:00")
    seed_message(store, thread["id"], "2026-11-28T13:30:00+00:00")
    seed_message(store, main_id, "2026-11-26T12:00:00+00:00")
    seed_message(store, main_id, "2025-01-01T23:59:00+00:00")
    seed_message(store, main_id, "2026-11-29T01:00:00+00:00")

    response = client.get("/api/learning/activity")
    assert response.status_code == 200
    assert response.json() == {
        "days": [{"date": "2026-11-26", "count": 1}, {"date": "2026-11-28", "count": 2}],
        "total": 5,
    }
    assert client.get("/api/learning/activity", params={"days": 2}).json() == {
        "days": [{"date": "2026-11-28", "count": 2}],
        "total": 5,
    }


def test_timezone_uses_javascript_offset_and_local_midnight(client):
    store = ChatStore(client.app.state.store)
    space = client.post("/api/subjects", json={"name": "Algebra"}).json()
    main_id = space["main_conversation_id"]
    seed_message(store, main_id, "2026-11-27T15:59:59.999999+00:00")
    seed_message(store, main_id, "2026-11-27T16:00:00.000001+00:00")
    seed_message(store, main_id, "2026-11-28T04:59:59.999999Z")

    assert client.get("/api/learning/activity", params={"days": 1, "tz_offset": -480}).json() == {
        "days": [{"date": "2026-11-28", "count": 2}],
        "total": 3,
    }
    assert client.get("/api/learning/activity", params={"days": 1, "tz_offset": 300}).json() == {
        "days": [],
        "total": 3,
    }


def test_counts_only_complete_user_messages_in_current_learners_spaces(client):
    store = ChatStore(client.app.state.store)
    own_space = client.post("/api/subjects", json={"name": "Own space"}).json()
    ordinary = client.post("/api/conversations", json={}).json()
    foreign_space = store.create_subject("other-student", "Other space", "", "")
    timestamp = "2026-11-28T10:00:00+00:00"
    own_main = own_space["main_conversation_id"]
    seed_message(store, ordinary["id"], timestamp)
    seed_message(store, foreign_space.main_conversation_id, timestamp)
    seed_message(store, own_main, timestamp, role="assistant")
    for status in ("failed", "streaming", "cancelled"):
        seed_message(store, own_main, timestamp, status=status)
    assert client.get("/api/learning/activity").json() == {"days": [], "total": 0}
    seed_message(store, own_main, timestamp)
    assert client.get("/api/learning/activity").json() == {
        "days": [{"date": "2026-11-28", "count": 1}],
        "total": 1,
    }


@pytest.mark.parametrize("params", [{"days": 0}, {"days": 401}, {"tz_offset": -841}, {"tz_offset": 841}])
def test_out_of_range_activity_parameters_return_422(client, params):
    assert client.get("/api/learning/activity", params=params).status_code == 422


@pytest.mark.parametrize("params", [{"days": 1, "tz_offset": -840}, {"days": 400, "tz_offset": 840}])
def test_activity_parameters_accept_range_endpoints(client, params):
    response = client.get("/api/learning/activity", params=params)
    assert response.status_code == 200
    assert response.json() == {"days": [], "total": 0}
