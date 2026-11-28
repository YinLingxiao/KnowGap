"""Agenda-owned migrations and transactional writes."""

import json
import os

from fastapi import HTTPException
from pydantic import ValidationError

from app.agenda.schemas import TaskDraft
from app.memory.store import ensure_column, new_id, now

KNOWLEDGE_REVIEW_SOURCE = "knowledge_review"
ROUTE_MILESTONE_SOURCE = "route_milestone"
DAILY_TASK_SOURCE = "daily_task"
_purged_review_databases = set()


def _database_key(store):
    path = getattr(store, "path", None)
    if path is None:
        path = store.store.path
    return os.path.normcase(os.path.abspath(path))


def ensure(store):
    # Kept outside ChatStore initialization; safe for existing databases and repeated calls.
    key = _database_key(store)
    purge = key not in _purged_review_databases
    with store.connection() as db:
        db.executescript("""
            CREATE TABLE IF NOT EXISTS agenda_tasks (
                id TEXT PRIMARY KEY, student_id TEXT NOT NULL,
                title TEXT NOT NULL, notes TEXT NOT NULL DEFAULT '',
                parent_id TEXT REFERENCES agenda_tasks(id) ON DELETE CASCADE,
                priority INTEGER NOT NULL DEFAULT 4, labels TEXT NOT NULL DEFAULT '[]',
                subject_id TEXT, thread_id TEXT, scheduled_date TEXT, scheduled_start_at TEXT,
                duration_minutes INTEGER, deadline_date TEXT,
                status TEXT NOT NULL DEFAULT 'open', completed_at TEXT,
                source TEXT NOT NULL DEFAULT 'manual', memory_id TEXT, review_step INTEGER,
                sort_order REAL NOT NULL DEFAULT 0, created_at TEXT NOT NULL, updated_at TEXT NOT NULL,
                UNIQUE(student_id, memory_id, review_step)
            );
            CREATE INDEX IF NOT EXISTS agenda_student_status ON agenda_tasks(student_id, status);
            CREATE TABLE IF NOT EXISTS agenda_review_abandoned (
                student_id TEXT NOT NULL, memory_id TEXT NOT NULL,
                PRIMARY KEY(student_id, memory_id)
            );
        """)
        # Serialize the check/add pair across concurrent first requests.
        db.execute("BEGIN IMMEDIATE")
        if "reminder_minutes" not in {row["name"] for row in db.execute("PRAGMA table_info(agenda_tasks)")}:
            db.execute("ALTER TABLE agenda_tasks ADD COLUMN reminder_minutes INTEGER")
        ensure_column(db, "agenda_tasks", "layer", "TEXT")
        ensure_column(db, "agenda_tasks", "basis", "TEXT")
        if db.execute("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'knowledge_points'").fetchone():
            ensure_column(db, "agenda_tasks", "knowledge_id", "TEXT REFERENCES knowledge_points(id) ON DELETE SET NULL")
            db.execute("CREATE INDEX IF NOT EXISTS agenda_knowledge_review "
                       "ON agenda_tasks(student_id, subject_id, source, status, knowledge_id)")
        if db.execute("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'knowledge_daily_completions'").fetchone():
            db.execute("""
                CREATE TRIGGER IF NOT EXISTS agenda_remove_daily_completion AFTER DELETE ON agenda_tasks
                WHEN OLD.layer IS NOT NULL
                BEGIN
                    DELETE FROM knowledge_daily_completions WHERE task_id = OLD.id;
                END
            """)
        if purge:
            # parent_id cascades on delete; detach learner-added subtasks so they survive the purge.
            db.execute("UPDATE agenda_tasks SET parent_id=NULL WHERE source!='review' AND parent_id IN "
                       "(SELECT id FROM agenda_tasks WHERE source='review')")
            db.execute("DELETE FROM agenda_tasks WHERE source='review'")
    if purge:
        _purged_review_databases.add(key)


def task(row):
    result = dict(row)
    result.pop("student_id", None)
    result["labels"] = json.loads(result["labels"])
    return result


def owned(db, student, task_id):
    row = db.execute("SELECT * FROM agenda_tasks WHERE id = ? AND student_id = ?", (task_id, student)).fetchone()
    if row is None:
        raise HTTPException(404, "任务不存在")
    return task(row)


def references(db, student, data, task_id=None):
    subject = data.get("subject_id")
    if subject is not None and not db.execute("SELECT 1 FROM subjects WHERE id = ? AND student_id = ?", (subject, student)).fetchone():
        raise HTTPException(422, "subject_id 不属于当前学生")
    thread = data.get("thread_id")
    if thread is not None and not db.execute(
        "SELECT 1 FROM conversations WHERE id = ? AND student_id = ? AND kind = 'thread'", (thread, student)
    ).fetchone():
        raise HTTPException(422, "thread_id 不属于当前学生的支线")
    parent = data.get("parent_id")
    if parent is not None:
        row = db.execute("SELECT parent_id FROM agenda_tasks WHERE id = ? AND student_id = ?", (parent, student)).fetchone()
        if row is None:
            raise HTTPException(404, "父任务不存在")
        if row["parent_id"] or parent == task_id or (task_id and db.execute(
            "SELECT 1 FROM agenda_tasks WHERE parent_id = ?", (task_id,)
        ).fetchone()):
            raise HTTPException(422, "只支持两层任务")


def insert(db, student, data):
    data = {"notes": "", "parent_id": None, "priority": 4, "labels": [], "subject_id": None,
            "thread_id": None, "scheduled_date": None, "scheduled_start_at": None,
            "duration_minutes": None, "deadline_date": None, "reminder_minutes": None, "status": "open", "completed_at": None,
            "source": "manual", "memory_id": None, "review_step": None, "sort_order": 0, **data}
    data.update(id=new_id("task"), student_id=student, created_at=now(), updated_at=now())
    data["labels"] = json.dumps(data["labels"], ensure_ascii=False)
    keys = list(data)
    db.execute(f"INSERT INTO agenda_tasks ({','.join(keys)}) VALUES ({','.join('?' for _ in keys)})",
               [data[k] for k in keys])
    return owned(db, student, data["id"])


def insert_route_milestones(db, student, subject_id, milestones, language):
    english = language == "en"
    standards = (
        {"review": "Review {name} and recall its key ideas.", "learn": "Explain {name} and complete an example."}
        if english else
        {"review": "复习「{name}」并回忆要点。", "learn": "解释「{name}」并完成一道例题。"}
    )
    task_ids = []
    for milestone in milestones:
        items = milestone["items"]
        label = f"Milestone {milestone['number']}" if english else f"里程碑 {milestone['number']}"
        total = f"{milestone['minutes']} min" if english else f"{milestone['minutes']} 分钟"
        notes = [standards[item["activity"]].format(name=item["name"]) for item in items]
        task = insert(db, student, {
            "title": f"{label} · {' / '.join(item['name'] for item in items)}"[:200],
            "notes": "\n".join([total, *notes]), "subject_id": subject_id, "source": ROUTE_MILESTONE_SOURCE,
            "deadline_date": milestone["date"], "scheduled_date": milestone["date"],
            "sort_order": milestone["number"],
        })
        task_ids.append(task["id"])
    return task_ids


def retire_route_milestones(db, student, subject_id, task_ids):
    db.execute("""
        UPDATE agenda_tasks SET status = 'cancelled', updated_at = ?
        WHERE student_id = ? AND subject_id = ? AND source = ? AND status = 'open'
          AND parent_id IS NULL AND id IN (SELECT value FROM json_each(?))
    """, (now(), student, subject_id, ROUTE_MILESTONE_SOURCE, json.dumps(task_ids)))


def delete_route_milestones(db, student, subject_id):
    params = (student, subject_id, ROUTE_MILESTONE_SOURCE)
    db.execute("""
        UPDATE agenda_tasks SET parent_id = NULL
        WHERE parent_id IN (SELECT id FROM agenda_tasks WHERE student_id = ? AND subject_id = ? AND source = ?)
    """, params)
    db.execute("DELETE FROM agenda_tasks WHERE student_id = ? AND subject_id = ? AND source = ?", params)


def delete_daily_tasks(db, student, subject_id):
    if not any(row["name"] == "layer" for row in db.execute("PRAGMA table_info(agenda_tasks)")):
        return
    params = (student, subject_id)
    scoped = "SELECT id FROM agenda_tasks WHERE student_id = ? AND subject_id = ? AND layer IS NOT NULL"
    db.execute(f"UPDATE agenda_tasks SET parent_id = NULL WHERE parent_id IN ({scoped})", params)
    db.execute(f"DELETE FROM agenda_tasks WHERE id IN ({scoped})", params)


def update(db, student, task_id, changes):
    previous = owned(db, student, task_id)
    # Null clears collections/text to their empty representations, not SQL NULL.
    for key, empty in (("notes", ""), ("labels", [])):
        if key in changes and changes[key] is None:
            changes[key] = empty
    merged = {**previous, **changes}
    is_review = previous["source"] == KNOWLEDGE_REVIEW_SOURCE
    is_daily = previous["layer"] is not None
    if is_daily and (merged["source"] != previous["source"] or merged["subject_id"] != previous["subject_id"]):
        raise HTTPException(422, "每日任务须保留原来源与空间")
    if is_review:
        if merged["source"] != KNOWLEDGE_REVIEW_SOURCE or (
            previous["knowledge_id"] is not None and merged["subject_id"] != previous["subject_id"]
        ):
            raise HTTPException(422, "复习任务须保留原来源和知识点所属空间")
        if (previous["status"] != "open" and merged["status"] == "open" and previous["knowledge_id"]
                and db.execute("""
                    SELECT 1 FROM agenda_tasks
                    WHERE student_id = ? AND subject_id = ? AND source = ? AND status = 'open' AND knowledge_id = ?
                    """, (student, previous["subject_id"], KNOWLEDGE_REVIEW_SOURCE, previous["knowledge_id"])).fetchone()):
            raise HTTPException(409, "该知识点已有待完成的复习任务")
    try:
        TaskDraft.model_validate({k: merged[k] for k in TaskDraft.model_fields})
    except ValidationError as exc:
        raise HTTPException(422, "计划日期或任务字段无效") from exc
    references(db, student, merged, task_id)
    if "status" in changes:
        changes["completed_at"] = (previous["completed_at"] or now()) if changes["status"] == "done" else None
    changes["updated_at"] = now()
    if "labels" in changes:
        changes["labels"] = json.dumps(changes["labels"], ensure_ascii=False)
    db.execute(f"UPDATE agenda_tasks SET {','.join(k + '=?' for k in changes)} WHERE id=? AND student_id=?",
               [*changes.values(), task_id, student])
    updated = owned(db, student, task_id)
    if is_review and previous["status"] != updated["status"]:
        from app.learner.review_store import record_completion, retract_completion

        if updated["status"] == "done" and updated["knowledge_id"]:
            record_completion(db, {**updated, "student_id": student})
        elif previous["status"] == "done":
            retract_completion(db, task_id)
    elif is_daily and previous["status"] != updated["status"]:
        if updated["status"] == "done" and updated["knowledge_id"]:
            db.execute("""
                INSERT OR IGNORE INTO knowledge_daily_completions(task_id, knowledge_id, completed_at)
                SELECT ?, id, ? FROM knowledge_points WHERE id = ? AND student_id = ? AND subject_id = ?
                """, (task_id, updated["completed_at"], updated["knowledge_id"], student, updated["subject_id"]))
        elif previous["status"] == "done":
            db.execute("DELETE FROM knowledge_daily_completions WHERE task_id = ?", (task_id,))
    return updated


def tasks(db, student, status="open", subject=None):
    return [task(r) for r in db.execute(
        "SELECT * FROM agenda_tasks WHERE student_id=? AND status!='cancelled' "
        "AND (?='all' OR status=?) AND (? IS NULL OR subject_id=?) ORDER BY sort_order, created_at, id",
        (student, status, status, subject, subject)
    ).fetchall()]


def threads(db, student):
    return [dict(r) for r in db.execute(
        "SELECT c.id AS thread_id, c.title, s.id AS subject_id, s.name AS subject_name, "
        "s.color AS subject_color, NULL AS deadline_date, c.updated_at "
        "FROM conversations c JOIN subjects s ON s.id=c.subject_id AND s.student_id=c.student_id "
        "WHERE c.student_id=? AND c.kind='thread' AND COALESCE(c.thread_status,'open')='open' "
        "ORDER BY c.updated_at DESC, c.id", (student,)
    ).fetchall()]
