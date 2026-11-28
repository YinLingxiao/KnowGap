"""Full versions of the two local, curated memory blocks."""

import sqlite3

VERSION_LIMIT = 50


def ensure(db: sqlite3.Connection) -> None:
    db.execute("""
        CREATE TABLE IF NOT EXISTS agent_memory_versions (
            id INTEGER PRIMARY KEY AUTOINCREMENT,
            student_id TEXT NOT NULL,
            target TEXT NOT NULL CHECK(target IN ('user', 'memory')),
            created_at TEXT NOT NULL,
            source TEXT NOT NULL,
            content TEXT NOT NULL
        )
    """)
    db.execute("""
        CREATE INDEX IF NOT EXISTS agent_memory_versions_scope
        ON agent_memory_versions(student_id, target, id DESC)
    """)


def seed_existing(db: sqlite3.Connection) -> None:
    db.execute("""
        INSERT INTO agent_memory_versions (student_id, target, created_at, source, content)
        SELECT student_id, target, updated_at, 'initial', content FROM agent_memory AS note
        WHERE NOT EXISTS (
            SELECT 1 FROM agent_memory_versions AS version
            WHERE version.student_id = note.student_id AND version.target = note.target
        )
    """)


def _latest(db: sqlite3.Connection, student_id: str, target: str) -> sqlite3.Row | None:
    return db.execute("""
        SELECT id, content FROM agent_memory_versions
        WHERE student_id = ? AND target = ? ORDER BY id DESC LIMIT 1
    """, (student_id, target)).fetchone()


def _insert(db: sqlite3.Connection, student_id: str, target: str, timestamp: str, source: str, content: str) -> int:
    cursor = db.execute("""
        INSERT INTO agent_memory_versions (student_id, target, created_at, source, content)
        VALUES (?, ?, ?, ?, ?)
    """, (student_id, target, timestamp, source, content))
    return cursor.lastrowid


def record(
    db: sqlite3.Connection, student_id: str, target: str, timestamp: str, source: str,
    previous: str, previous_at: str | None, updated: str, *, before_compaction: str | None = None,
) -> int:
    latest = _latest(db, student_id, target)
    if latest is None or latest["content"] != previous:
        _insert(db, student_id, target, previous_at or timestamp, "initial", previous)
    if before_compaction is not None and before_compaction != previous:
        _insert(db, student_id, target, timestamp, "before_compaction", before_compaction)
    version_id = _insert(db, student_id, target, timestamp, source, updated)
    db.execute("""
        DELETE FROM agent_memory_versions WHERE student_id = ? AND target = ? AND id <= (
            SELECT id FROM agent_memory_versions WHERE student_id = ? AND target = ?
            ORDER BY id DESC LIMIT 1 OFFSET ?
        )
    """, (student_id, target, student_id, target, VERSION_LIMIT))
    return version_id


def list_versions(db: sqlite3.Connection, student_id: str, target: str) -> list[dict]:
    rows = db.execute("""
        SELECT id, created_at, source FROM agent_memory_versions
        WHERE student_id = ? AND target = ? ORDER BY id DESC
    """, (student_id, target))
    return [dict(row) for row in rows]


def get(db: sqlite3.Connection, student_id: str, target: str, version_id: int) -> dict | None:
    row = db.execute("""
        SELECT id, created_at, source, content FROM agent_memory_versions
        WHERE student_id = ? AND target = ? AND id = ?
    """, (student_id, target, version_id)).fetchone()
    return dict(row) if row is not None else None


def before_latest_compaction(
    db: sqlite3.Connection, student_id: str, target: str, version_id: int, current: str,
) -> str | None:
    latest = _latest(db, student_id, target)
    if latest is None or latest["id"] != version_id or latest["content"] != current:
        return None
    row = db.execute("""
        SELECT content FROM agent_memory_versions
        WHERE student_id = ? AND target = ? AND id < ? AND source != 'before_compaction'
        ORDER BY id DESC LIMIT 1
    """, (student_id, target, version_id)).fetchone()
    return row["content"] if row is not None else None
