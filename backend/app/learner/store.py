"""Scoped storage shared by chat analysis, quizzes, the concept graph and outlines."""

import re
import sqlite3
import unicodedata
from collections.abc import Iterable
from typing import TypedDict

from app.memory.store import new_id

_ATTACK_PREFIX = re.compile(r"^(?:专项|focus)\s*[:：]\s*", re.IGNORECASE)
_UNSET = object()


class OutlinePoint(TypedDict, total=False):
    name: str
    description: str
    parent_name: str
    sort_order: int


def clean_name(value: str) -> str:
    return " ".join(value.split())[:120].strip()


def name_key(value: str) -> str:
    return " ".join(unicodedata.normalize("NFKC", value).casefold().split())


def owned_subject(db: sqlite3.Connection, student_id: str, subject_id: str) -> sqlite3.Row | None:
    return db.execute("SELECT * FROM subjects WHERE student_id = ? AND id = ?", (student_id, subject_id)).fetchone()


def _point(db, student_id, subject_id, knowledge_id):
    return db.execute(
        "SELECT * FROM knowledge_points WHERE student_id = ? AND subject_id = ? AND id = ?",
        (student_id, subject_id, knowledge_id),
    ).fetchone()


def points_by_name(db: sqlite3.Connection, student_id: str, subject_id: str) -> dict[str, sqlite3.Row]:
    return {row["name_key"]: row for row in db.execute(
        "SELECT * FROM knowledge_points WHERE student_id = ? AND subject_id = ? ORDER BY sort_order, rowid",
        (student_id, subject_id),
    )}


def analysis_knowledge_context(store, student_id: str, subject_id: str) -> list[str]:
    with store.connection() as db:
        return [row["name"] for row in db.execute("""
            SELECT name FROM knowledge_points WHERE student_id = ? AND subject_id = ?
            ORDER BY sort_order, rowid LIMIT 80
            """, (student_id, subject_id))]


def scoped_memory_id(db, student_id: str, subject_id: str | None, memory_id: str) -> str | None:
    row = db.execute("""
        SELECT id FROM learner_memories WHERE student_id = ? AND subject_id IS ? AND id = ?
        """, (student_id, subject_id, memory_id)).fetchone()
    return row["id"] if row else None


def match_name(value: str, points: dict[str, sqlite3.Row]) -> sqlite3.Row | None:
    return points.get(name_key(_ATTACK_PREFIX.sub("", value))) or points.get(name_key(value))


def ensure_point(db, student_id, subject_id, name, *, description="", source, sort_order=None) -> sqlite3.Row:
    """Insert or reuse a normalized name. The caller has already checked space ownership."""
    name = clean_name(name)
    key = name_key(name)
    if not key:
        raise ValueError("知识点名称不能为空。")
    if sort_order is None:
        sort_order = db.execute(
            "SELECT COALESCE(MAX(sort_order) + 1, 0) FROM knowledge_points WHERE student_id = ? AND subject_id = ?",
            (student_id, subject_id),
        ).fetchone()[0]
    return db.execute("""
        INSERT INTO knowledge_points(id, student_id, subject_id, name, name_key, description, source, sort_order)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?)
        ON CONFLICT(student_id, subject_id, name_key) DO UPDATE SET
            description = CASE WHEN knowledge_points.description = '' THEN excluded.description
                               ELSE knowledge_points.description END
        RETURNING *
        """, (new_id("kp"), student_id, subject_id, name, key, description.strip()[:300], source, sort_order)).fetchone()


def _set_parent(db, point, parent_id):
    if parent_id is not None:
        ancestor = _point(db, point["student_id"], point["subject_id"], parent_id)
        if ancestor is None:
            raise LookupError("父知识点不在此空间。")
        while ancestor is not None:
            if ancestor["id"] == point["id"]:
                raise ValueError("知识点父子关系不能形成循环。")
            ancestor = _point(db, point["student_id"], point["subject_id"], ancestor["parent_id"])
    db.execute("UPDATE knowledge_points SET parent_id = ? WHERE id = ?", (parent_id, point["id"]))


def create_knowledge_point(store, student_id: str, subject_id: str, name: str, *,
                           description: str = "", source: str = "outline", sort_order: int | None = None,
                           parent_id: str | None = None) -> dict:
    with store.connection() as db:
        db.execute("BEGIN IMMEDIATE")
        if not owned_subject(db, student_id, subject_id):
            raise LookupError("学习空间不存在或已删除。")
        point = ensure_point(db, student_id, subject_id, name, description=description, source=source, sort_order=sort_order)
        if parent_id is not None:
            _set_parent(db, point, parent_id)
        return dict(_point(db, student_id, subject_id, point["id"]))


def update_knowledge_point(store, student_id: str, subject_id: str, knowledge_id: str, *, name: str | None = None,
                           description: str | None = None, sort_order: int | None = None, parent_id=_UNSET) -> dict | None:
    with store.connection() as db:
        db.execute("BEGIN IMMEDIATE")
        point = _point(db, student_id, subject_id, knowledge_id)
        if point is None:
            return None
        name = point["name"] if name is None else clean_name(name)
        key = name_key(name)
        if not key:
            raise ValueError("知识点名称不能为空。")
        duplicate = db.execute(
            "SELECT id FROM knowledge_points WHERE student_id = ? AND subject_id = ? AND name_key = ? AND id != ?",
            (student_id, subject_id, key, knowledge_id),
        ).fetchone()
        if duplicate is not None:
            raise ValueError("此空间已有同名知识点。")
        if parent_id is not _UNSET:
            _set_parent(db, point, parent_id)
        db.execute("""
            UPDATE knowledge_points SET name = ?, name_key = ?, description = COALESCE(?, description),
                sort_order = COALESCE(?, sort_order)
            WHERE id = ?
            """, (name, key, description.strip()[:300] if description is not None else None, sort_order, knowledge_id))
        return dict(_point(db, student_id, subject_id, knowledge_id))


def delete_knowledge_point(store, student_id: str, subject_id: str, knowledge_id: str) -> bool:
    with store.connection() as db:
        return db.execute(
            "DELETE FROM knowledge_points WHERE student_id = ? AND subject_id = ? AND id = ?",
            (student_id, subject_id, knowledge_id),
        ).rowcount == 1


def write_outline_knowledge(store, student_id: str, subject_id: str, entries: Iterable[OutlinePoint], *,
                            db: sqlite3.Connection | None = None) -> list[dict]:
    """Upsert an entire outline atomically. Parent names may refer to later rows or existing points."""
    if db is None:
        with store.connection() as connection:
            connection.execute("BEGIN IMMEDIATE")
            return write_outline_knowledge(store, student_id, subject_id, entries, db=connection)
    if not owned_subject(db, student_id, subject_id):
        raise LookupError("学习空间不存在或已删除。")
    written = {}
    for entry in entries:
        point = ensure_point(db, student_id, subject_id, entry["name"], description=entry.get("description", ""),
                             source="outline", sort_order=entry.get("sort_order"))
        written.setdefault(point["id"], entry)
    by_name = points_by_name(db, student_id, subject_id)
    for point in by_name.values():
        entry = written.get(point["id"])
        if entry is None or not entry.get("parent_name"):
            continue
        parent = by_name.get(name_key(clean_name(entry["parent_name"])))
        if parent is None:
            raise LookupError("大纲里的父知识点不存在。")
        _set_parent(db, point, parent["id"])
    return [dict(_point(db, student_id, subject_id, point_id)) for point_id in written]


def _link_memory(db, row, knowledge_name: str) -> None:
    if not name_key(knowledge_name):
        return
    point = ensure_point(db, row["student_id"], row["subject_id"], knowledge_name,
                         description=row["summary"], source="memory")
    db.execute("""
        INSERT INTO knowledge_memory_links(memory_id, knowledge_id) VALUES (?, ?)
        ON CONFLICT(memory_id) DO UPDATE SET knowledge_id = excluded.knowledge_id
        """, (row["id"], point["id"]))


def link_observation(store, student_id: str, subject_id: str, memory_ids: list[str], knowledge_name: str | None) -> None:
    if not memory_ids:
        return
    with store.connection() as db:
        db.execute("BEGIN IMMEDIATE")
        if not owned_subject(db, student_id, subject_id):
            return
        rows = [
            db.execute("""
                SELECT m.*, p.name AS linked_name FROM learner_memories m
                LEFT JOIN knowledge_memory_links l ON l.memory_id = m.id
                LEFT JOIN knowledge_points p ON p.id = l.knowledge_id
                    AND p.student_id = m.student_id AND p.subject_id = m.subject_id
                WHERE m.id = ? AND m.student_id = ? AND m.subject_id = ?
                  AND m.kind IN ('misconception', 'mastery')
                """, (memory_id, student_id, subject_id)).fetchone()
            for memory_id in memory_ids
        ]
        # A correction can update both memories in the same turn. Reuse their
        # prior classification when the current analysis omitted a point name.
        linked_name = next((row["linked_name"] for row in rows if row and row["linked_name"]), None)
        for row in rows:
            if row is not None and (knowledge_name or row["linked_name"] is None):
                _link_memory(db, row, knowledge_name or linked_name or row["topic"])


def drain_memory_links(db, student_id: str | None = None, subject_id: str | None = None) -> None:
    """Resolve pending, committed memory writes with the same Unicode matching as explicit links."""
    for row in db.execute("""
        SELECT m.* FROM knowledge_memory_links l
        JOIN learner_memories m ON m.id = l.memory_id
        JOIN subjects s ON s.id = m.subject_id AND s.student_id = m.student_id
        WHERE l.knowledge_id IS NULL AND (? IS NULL OR m.student_id = ?) AND (? IS NULL OR m.subject_id = ?)
        ORDER BY m.created_at, m.id
        """, (student_id, student_id, subject_id, subject_id)).fetchall():
        if name_key(row["topic"]):
            _link_memory(db, row, row["topic"])
        else:
            db.execute("DELETE FROM knowledge_memory_links WHERE memory_id = ?", (row["id"],))


def link_fog_nodes(db, student_id: str, subject_id: str, nodes: list[dict]) -> None:
    for node in nodes:
        if name_key(node["name"]):
            point = db.execute("""
                SELECT p.* FROM knowledge_fog_links l JOIN knowledge_points p ON p.id = l.knowledge_id
                WHERE p.student_id = ? AND p.subject_id = ? AND l.fog_id = ?
                """, (student_id, subject_id, node["id"])).fetchone() or ensure_point(
                db, student_id, subject_id, node["name"], description=node["summary"], source="concept_graph",
            )
            db.execute("INSERT OR IGNORE INTO knowledge_fog_links(fog_id, knowledge_id) VALUES (?, ?)",
                       (node["id"], point["id"]))


def fog_knowledge_ids(db, student_id: str, subject_id: str) -> dict[str, str]:
    return {row["fog_id"]: row["knowledge_id"] for row in db.execute("""
        SELECT l.fog_id, l.knowledge_id FROM knowledge_fog_links l JOIN knowledge_points p ON p.id = l.knowledge_id
        WHERE p.student_id = ? AND p.subject_id = ?
        """, (student_id, subject_id))}
