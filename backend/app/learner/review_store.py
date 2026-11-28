"""Persist review proposals, decisions and completion evidence in the local database."""

import json
from dataclasses import asdict, replace
from datetime import date, datetime, timedelta, timezone

from fastapi import HTTPException

from app.agenda import store as agenda
from app.learner.mastery import _timestamp
from app.learner.query import subject_knowledge_mastery
from app.learner.review import REVIEW_INTERVALS, ReviewHistory, ReviewPoint, calculate_due
from app.learner.store import owned_subject


def _clock() -> datetime:
    return datetime.now(timezone.utc)


def _local_date(timestamp: str | None) -> date | None:
    value = _timestamp(timestamp) if timestamp else None
    return value.astimezone().date() if value else None


def _pending(db, conversation_id: str) -> bool:
    return db.execute("""
        SELECT 1 FROM conversation_messages
        WHERE conversation_id = ? AND json_extract(meta_json, '$.review_proposal.status') = 'pending'
        LIMIT 1
        """, (conversation_id,)).fetchone() is not None


def _open_tasks(db, student_id: str, subject_id: str):
    return db.execute("""
        SELECT t.id, t.knowledge_id, t.scheduled_date, t.review_step
        FROM agenda_tasks t JOIN knowledge_points p ON p.id = t.knowledge_id
        WHERE t.student_id = p.student_id AND t.subject_id = p.subject_id
          AND t.student_id = ? AND t.subject_id = ? AND t.source = ? AND t.status = 'open'
        """, (student_id, subject_id, agenda.KNOWLEDGE_REVIEW_SOURCE)).fetchall()


def _deferrals(db, student_id: str, subject_id: str) -> dict:
    return {
        row["knowledge_id"]: _timestamp(row["retry_at"])
        for row in db.execute("""
            SELECT d.* FROM knowledge_review_deferrals d JOIN knowledge_points p ON p.id = d.knowledge_id
            WHERE p.student_id = ? AND p.subject_id = ?
            """, (student_id, subject_id))
    }


def due_for_space(store, student_id: str, subject_id: str, conversation_id: str, *,
                  as_of: datetime | None = None) -> list[dict]:
    as_of = as_of if as_of is not None else _clock()
    with store.connection() as db:
        subject = owned_subject(db, student_id, subject_id)
        if subject is None or subject["main_conversation_id"] != conversation_id or _pending(db, conversation_id):
            return []
    points = subject_knowledge_mastery(store, student_id, subject_id, as_of=as_of, include_review_reason=True)
    if not points:
        return []
    agenda.ensure(store)
    with store.connection() as db:
        db.execute("BEGIN")
        history = {}
        for row in db.execute("""
            SELECT r.* FROM knowledge_review_completions r JOIN knowledge_points p ON p.id = r.knowledge_id
            WHERE p.student_id = ? AND p.subject_id = ? AND r.completed_at <= ?
            ORDER BY r.completed_at, r.task_id
            """, (student_id, subject_id, as_of.astimezone(timezone.utc).isoformat())):
            history[row["knowledge_id"]] = ReviewHistory(_local_date(row["completed_at"]), row["review_step"])
        for row in _open_tasks(db, student_id, subject_id):
            point_id, day = row["knowledge_id"], row["scheduled_date"]
            history[point_id] = replace(
                history.get(point_id, ReviewHistory()),
                open_date=date.fromisoformat(day) if day else None, open_step=row["review_step"],
            )
        for point_id, retry_at in _deferrals(db, student_id, subject_id).items():
            history[point_id] = replace(history.get(point_id, ReviewHistory()), deferred_until=retry_at)
    items = calculate_due(
        (ReviewPoint(p["id"], p["name"], p["level"], p["confidence"], _local_date(p["last_evidence_at"]), p["review_reason"])
         for p in points),
        history, today=as_of.astimezone().date(), as_of=as_of,
    )
    return [
        {**asdict(item), "due_date": item.due_date.isoformat(), "scheduled_date": item.scheduled_date.isoformat()}
        for item in items
    ]


def _main_reply(db, message_id: str):
    return db.execute("""
        SELECT m.meta_json, m.status, m.conversation_id, c.student_id, c.subject_id
        FROM conversation_messages m JOIN conversations c ON c.id = m.conversation_id
        JOIN subjects s ON s.main_conversation_id = c.id AND s.id = c.subject_id AND s.student_id = c.student_id
        WHERE m.id = ? AND m.role = 'assistant' AND m.reply_to IS NOT NULL AND c.kind = 'main'
        """, (message_id,)).fetchone()


def _space_points(db, student_id: str, subject_id: str) -> set[str]:
    return {row["id"] for row in db.execute(
        "SELECT id FROM knowledge_points WHERE student_id = ? AND subject_id = ?", (student_id, subject_id),
    )}


def _current_items(db, student_id: str, subject_id: str, items: list[dict], as_of: datetime) -> list[dict]:
    points = _space_points(db, student_id, subject_id)
    opened = {row["knowledge_id"]: row for row in _open_tasks(db, student_id, subject_id)}
    deferrals = _deferrals(db, student_id, subject_id)
    today = as_of.astimezone().date().isoformat()
    valid = []
    for item in items:
        point_id = item["knowledge_id"]
        retry = deferrals.get(point_id)
        if point_id not in points or (retry and retry > as_of):
            continue
        task = opened.get(point_id)
        if item["missed"]:
            if not task or not task["scheduled_date"] or task["scheduled_date"] >= today:
                continue
        elif task:
            continue
        valid.append(item)
    return valid


def build_proposal(db, message_id: str, items: list[dict]) -> dict | None:
    """Called inside the reply's write transaction after a model requested its card."""
    reply = _main_reply(db, message_id)
    if reply is None or _pending(db, reply["conversation_id"]):
        return None
    valid = _current_items(db, reply["student_id"], reply["subject_id"], items, _clock())
    if not valid:
        return None
    return {"status": "pending", "items": valid, "selected_knowledge_ids": []}


def decide_proposal(store, student_id: str, conversation_id: str, message_id: str,
                    selected_knowledge_ids: list[str] | None, *, as_of: datetime | None = None) -> dict:
    as_of = as_of if as_of is not None else _clock()
    agenda.ensure(store)
    with store.connection() as db:
        db.execute("BEGIN IMMEDIATE")
        reply = _main_reply(db, message_id)
        if not reply or reply["student_id"] != student_id or reply["conversation_id"] != conversation_id:
            raise HTTPException(404, "复习安排不存在")
        if reply["status"] != "complete":
            raise HTTPException(409, "回复尚未完成")
        proposal = json.loads(reply["meta_json"]).get("review_proposal")
        if proposal is None:
            raise HTTPException(404, "复习安排不存在")
        if proposal["status"] != "pending":
            return proposal
        subject_id, items = reply["subject_id"], proposal["items"]
        selected = set(selected_knowledge_ids or [])
        if selected_knowledge_ids is not None and (
            not selected or len(selected) != len(selected_knowledge_ids)
            or not selected <= {item["knowledge_id"] for item in items}
        ):
            raise HTTPException(422, "请选择这批复习中的有效条目")
        chosen = [item for item in items if item["knowledge_id"] in selected]
        if _current_items(db, student_id, subject_id, chosen, as_of) != chosen:
            raise HTTPException(409, "所选知识点的复习状态已变化")
        overdue = {row["knowledge_id"]: row["id"] for row in _open_tasks(db, student_id, subject_id)}
        for item in chosen:
            point_id = item["knowledge_id"]
            if item["missed"]:
                agenda.update(db, student_id, overdue[point_id], {"status": "cancelled"})
            agenda.insert(db, student_id, {
                "title": item["knowledge_name"], "subject_id": subject_id, "knowledge_id": point_id,
                "source": agenda.KNOWLEDGE_REVIEW_SOURCE, "review_step": item["review_step"],
                "scheduled_date": item["scheduled_date"], "duration_minutes": item["duration_minutes"],
            })
        retry_at = (as_of.astimezone(timezone.utc) + timedelta(days=1)).isoformat()
        points = _space_points(db, student_id, subject_id)
        db.executemany("""
            INSERT INTO knowledge_review_deferrals(knowledge_id, retry_at) VALUES (?, ?)
            ON CONFLICT(knowledge_id) DO UPDATE SET retry_at = MAX(retry_at, excluded.retry_at)
            """, ((item["knowledge_id"], retry_at) for item in items if item["knowledge_id"] in points - selected))
        proposal.update(
            status="deferred" if selected_knowledge_ids is None else "confirmed",
            selected_knowledge_ids=[item["knowledge_id"] for item in chosen],
        )
        db.execute("""
            UPDATE conversation_messages SET meta_json = json_set(meta_json, '$.review_proposal', json(?))
            WHERE id = ?
            """, (json.dumps(proposal, ensure_ascii=False), message_id))
        return proposal


def record_completion(db, task: dict) -> None:
    if task["review_step"] not in REVIEW_INTERVALS:
        return
    db.execute("""
        INSERT OR IGNORE INTO knowledge_review_completions(task_id, knowledge_id, review_step, completed_at)
        SELECT ?, id, ?, ? FROM knowledge_points WHERE id = ? AND student_id = ? AND subject_id = ?
        """, (task["id"], task["review_step"], task["completed_at"],
              task["knowledge_id"], task["student_id"], task["subject_id"]))


def retract_completion(db, task_id: str) -> None:
    db.execute("DELETE FROM knowledge_review_completions WHERE task_id = ?", (task_id,))
