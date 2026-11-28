"""Read the knowledge list and calculate mastery from a consistent SQLite snapshot."""

from collections import defaultdict
from dataclasses import asdict
from datetime import datetime, timezone

from app.chat.insights import _summary_cards
from app.learner.mastery import Evidence, _timestamp, calculate_mastery
from app.learner.store import drain_memory_links, match_name, owned_subject, points_by_name


def _memory_evidence(db, student_id, subject_id, evidence, memory_ids, thread_points) -> None:
    for row in db.execute("""
        SELECT m.id, l.knowledge_id FROM knowledge_memory_links l
        JOIN learner_memories m ON m.id = l.memory_id
        JOIN knowledge_points p ON p.id = l.knowledge_id
        WHERE p.student_id = m.student_id AND p.subject_id = m.subject_id
          AND p.student_id = ? AND p.subject_id = ?
        ORDER BY m.id
        """, (student_id, subject_id)):
        memory_ids[row["id"]] = row["knowledge_id"]

    for row in db.execute("""
        SELECT e.*, m.kind, m.status, m.updated_at, m.user_corrected, l.knowledge_id
        FROM learner_memory_evidence e
        JOIN learner_memories m ON m.id = e.memory_id
        JOIN knowledge_memory_links l ON l.memory_id = m.id
        JOIN knowledge_points p ON p.id = l.knowledge_id
        LEFT JOIN conversations c ON c.id = e.conversation_id
        WHERE p.student_id = m.student_id AND p.subject_id = m.subject_id
          AND p.student_id = ? AND p.subject_id = ?
          AND (e.conversation_id IS NULL OR (c.student_id = p.student_id AND c.subject_id = p.subject_id))
        """, (student_id, subject_id)):
        point_id = row["knowledge_id"]
        if row["conversation_id"]:
            thread_points[row["conversation_id"]].add(point_id)
        # The directly graded attempt is counted below, even when it also changed a memory.
        if row["source"] == "quiz_attempt":
            continue
        event_id = f"message:{row['message_id']}" if row["message_id"] else f"memory_evidence:{row['id']}"
        # Do not apply today's status to every historical observation. An edit
        # may change the interpretation, but does not create another event.
        status = row["status"] if row["updated_at"] == row["created_at"] or row["user_corrected"] else ""
        evidence[point_id].append(Evidence(
            event_id, row["created_at"], row["kind"], row["signal"] == "supports", status, row["source"] == "inferred",
        ))


def _quiz_evidence(db, student_id, subject_id, evidence, thread_points) -> None:
    for row in db.execute("""
        SELECT a.*, l.knowledge_id FROM knowledge_quiz_links l
        JOIN quiz_attempts a ON a.id = l.attempt_id
        JOIN conversations c ON c.id = a.conversation_id
        JOIN knowledge_points p ON p.id = l.knowledge_id
        WHERE c.student_id = p.student_id AND c.subject_id = p.subject_id
          AND p.student_id = ? AND p.subject_id = ?
        """, (student_id, subject_id)):
        point_id = row["knowledge_id"]
        thread_points[row["conversation_id"]].add(point_id)
        evidence[point_id].append(Evidence(f"quiz:{row['id']}", row["created_at"], "quiz", bool(row["correct"])))


def _thread_evidence(db, subject, evidence, memory_points, thread_points, by_name) -> dict[str, list[str]]:
    cards = _summary_cards(db, subject["main_conversation_id"])
    thread_ids: dict[str, list[str]] = defaultdict(list)
    for thread in db.execute("""
        SELECT id, title, thread_status, resolved_at, updated_at FROM conversations
        WHERE student_id = ? AND subject_id = ? AND kind = 'thread'
        ORDER BY id
        """, (subject["student_id"], subject["id"])):
        thread_id = thread["id"]
        resolved = thread["thread_status"] == "resolved"
        card = cards.get(thread_id, {}) if resolved else {}
        point_ids = thread_points[thread_id]
        point_ids.update(memory_points[mid] for mid in card.get("memory_ids", []) if isinstance(mid, str) and mid in memory_points)
        for title in (thread["title"], card.get("title", "")):
            if isinstance(title, str) and (point := match_name(title, by_name)):
                point_ids.add(point["id"])
        for point_id in point_ids:
            thread_ids[point_id].append(thread_id)
            if resolved:
                evidence[point_id].append(Evidence(
                    f"thread:{thread_id}", thread["resolved_at"] or thread["updated_at"], "resolved_thread",
                ))
    return thread_ids


def _review_evidence(db, student_id, subject_id, evidence) -> None:
    for row in db.execute("""
        SELECT r.* FROM knowledge_review_completions r JOIN knowledge_points p ON p.id = r.knowledge_id
        WHERE p.student_id = ? AND p.subject_id = ?
        """, (student_id, subject_id)):
        evidence[row["knowledge_id"]].append(Evidence(
            f"review:{row['task_id']}", row["completed_at"], "mastery", status="uncertain", inferred=True,
        ))
    for row in db.execute("""
        SELECT d.* FROM knowledge_daily_completions d JOIN knowledge_points p ON p.id = d.knowledge_id
        WHERE p.student_id = ? AND p.subject_id = ?
        """, (student_id, subject_id)):
        evidence[row["knowledge_id"]].append(Evidence(
            f"daily:{row['task_id']}", row["completed_at"], "mastery", status="uncertain", inferred=True,
        ))


def _review_reason(evidence: list[Evidence], as_of: datetime) -> str:
    signals = []
    for item in evidence:
        timestamp = _timestamp(item.created_at)
        if timestamp is None or timestamp > as_of:
            continue
        if item.kind == "quiz" and not item.supports:
            signals.append((timestamp, "quiz_mistake"))
        elif item.kind == "misconception" and item.supports:
            signals.append((timestamp, "misconception"))
    return max(signals)[1] if signals else "mastery"


def subject_knowledge_mastery(store, student_id: str, subject_id: str, *,
                              as_of: datetime | None = None, include_review_reason: bool = False) -> list[dict] | None:
    """Return ordered points with computed mastery, or None for a missing or foreign space."""
    evidence: dict[str, list[Evidence]] = defaultdict(list)
    memory_points: dict[str, str] = {}
    thread_points: dict[str, set[str]] = defaultdict(set)
    with store.connection() as db:
        db.execute("BEGIN")
        subject = owned_subject(db, student_id, subject_id)
        if subject is None:
            return None
        pending = db.execute("""
            SELECT 1 FROM knowledge_memory_links l
            JOIN learner_memories m ON m.id = l.memory_id
            WHERE l.knowledge_id IS NULL AND m.student_id = ? AND m.subject_id = ?
            LIMIT 1
            """, (student_id, subject_id)).fetchone()
        if pending:
            # Restart under a write lock instead of upgrading a potentially stale snapshot.
            db.rollback()
            db.execute("BEGIN IMMEDIATE")
            subject = owned_subject(db, student_id, subject_id)
            if subject is None:
                return None
            drain_memory_links(db, student_id, subject_id)
        points = points_by_name(db, student_id, subject_id)
        _memory_evidence(db, student_id, subject_id, evidence, memory_points, thread_points)
        _quiz_evidence(db, student_id, subject_id, evidence, thread_points)
        thread_ids = _thread_evidence(db, subject, evidence, memory_points, thread_points, points)
        _review_evidence(db, student_id, subject_id, evidence)
    timestamp = as_of if as_of is not None else datetime.now(timezone.utc)
    memories_by_point: dict[str, list[str]] = defaultdict(list)
    for memory_id, point_id in memory_points.items():
        memories_by_point[point_id].append(memory_id)
    return [
        {
            **{key: point[key] for key in ("id", "name", "description", "source", "sort_order", "parent_id")},
            **asdict(calculate_mastery(evidence[point["id"]], as_of=timestamp)),
            "memory_ids": memories_by_point[point["id"]],
            "thread_ids": thread_ids[point["id"]],
            **({"review_reason": _review_reason(evidence[point["id"]], timestamp)} if include_review_reason else {}),
        }
        for point in points.values()
    ]
