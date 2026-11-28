"""Promote evidence-backed misconceptions without moving their evidence out of a space."""

import sqlite3
import unicodedata
from dataclasses import dataclass
from uuid import uuid4

from app.memory import curated
from app.services.materials import terms

PREFIX = "跨科目薄弱点："
MAX_CANDIDATES = 24

SUPPORTING_EVIDENCE = """
    EXISTS (
        SELECT 1 FROM learner_memory_evidence e LEFT JOIN conversations c ON c.id = e.conversation_id
        WHERE e.memory_id = m.id AND e.signal = 'supports' AND length(trim(e.quote)) > 0
          AND (
              (c.student_id = m.student_id AND c.subject_id = m.subject_id)
              OR (c.id IS NULL AND (
                  EXISTS (SELECT 1 FROM memory_promotion_sources
                          WHERE memory_id = m.id AND subject_id = m.subject_id)
                  OR NOT EXISTS (SELECT 1 FROM memory_promotion_sources WHERE memory_id = m.id)
              ))
          )
    )
"""


def ensure(db: sqlite3.Connection) -> None:
    db.execute("""
        CREATE TABLE IF NOT EXISTS memory_promotions (
            id TEXT PRIMARY KEY, student_id TEXT NOT NULL, content TEXT NOT NULL,
            conversation_id TEXT, message_id TEXT, note_id TEXT UNIQUE, pending_id TEXT UNIQUE,
            created_at TEXT NOT NULL, revoked_at TEXT, resolved_at TEXT
        )
    """)
    db.execute("""
        CREATE TABLE IF NOT EXISTS memory_promotion_sources (
            promotion_id TEXT NOT NULL REFERENCES memory_promotions(id) ON DELETE CASCADE,
            memory_id TEXT NOT NULL, subject_id TEXT NOT NULL, subject_name TEXT NOT NULL,
            resolved INTEGER NOT NULL DEFAULT 0,
            PRIMARY KEY (promotion_id, memory_id, subject_id)
        )
    """)
    db.execute("CREATE INDEX IF NOT EXISTS idx_promotion_student ON memory_promotions(student_id)")
    db.execute("CREATE INDEX IF NOT EXISTS idx_promotion_source ON memory_promotion_sources(memory_id)")


@dataclass(frozen=True)
class Source:
    id: str
    subject_id: str
    subject_name: str
    topic: str
    summary: str
    topic_key: str | None

    def for_model(self) -> dict:
        return {"id": self.id, "topic": self.topic, "description": self.summary}


def _eligible(db, student_id: str, ids: list[str] | None = None) -> list[Source]:
    condition = f"AND m.id IN ({','.join('?' for _ in ids)})" if ids is not None else ""
    rows = db.execute(f"""
        SELECT m.id, m.subject_id, s.name AS subject_name, m.topic, m.summary, m.topic_key
        FROM learner_memories m JOIN subjects s ON s.id = m.subject_id AND s.student_id = m.student_id
        WHERE m.student_id = ? AND m.kind = 'misconception' AND m.status != 'resolved'
          AND {SUPPORTING_EVIDENCE}
          {condition}
        ORDER BY m.updated_at DESC, m.id
    """, (student_id, *(ids or [])))
    return [Source(**dict(row)) for row in rows]


def _terms(source: Source) -> set[str]:
    text = unicodedata.normalize("NFKC", f"{source.topic} {source.summary}").casefold()
    return {term for term in terms(text) if len(term) > 1}


def _groups(db, student_id: str, ids: list[str], equivalent: tuple[str, ...] = (),
            content: str | None = None) -> list[sqlite3.Row]:
    return db.execute(f"""
        SELECT p.* FROM memory_promotions p WHERE p.student_id = ? AND (
          p.content = ? OR p.id IN ({','.join('?' for _ in equivalent)}) OR EXISTS (
            SELECT 1 FROM memory_promotion_sources s WHERE s.promotion_id = p.id
              AND s.memory_id IN ({','.join('?' for _ in ids)})
          )
        ) ORDER BY p.created_at, p.id
    """, (student_id, content, *equivalent, *ids)).fetchall()


def _spaces(db, promotion_id: str) -> set[str]:
    return {row[0] for row in db.execute(
        "SELECT subject_id FROM memory_promotion_sources WHERE promotion_id = ?", (promotion_id,),
    )}


def candidates(db, student_id: str, memory_id: str) -> tuple[Source, list[Source]] | None:
    sources = _eligible(db, student_id)
    anchor = next((source for source in sources if source.id == memory_id), None)
    if anchor is None:
        return None
    known_spaces = set().union(*(_spaces(db, group["id"]) for group in _groups(db, student_id, [memory_id])))
    others = [source for source in sources if source.subject_id != anchor.subject_id]
    # Prefer new spaces, then related terms. Different terminology is still eligible for comparison.
    terms = _terms(anchor)
    others.sort(key=lambda source: (
        source.subject_id not in known_spaces,
        bool(anchor.topic_key and anchor.topic_key == source.topic_key),
        len(terms & _terms(source)),
    ), reverse=True)
    if anchor.subject_id in known_spaces and not any(source.subject_id not in known_spaces for source in others):
        return None
    return (anchor, others[:MAX_CANDIDATES]) if others else None


def previous_groups(db, student_id: str) -> dict[str, str]:
    return {row["id"]: row["content"].removeprefix(PREFIX) for row in db.execute("""
        SELECT id, content FROM memory_promotions WHERE student_id = ?
        ORDER BY revoked_at IS NOT NULL, created_at DESC, id
    """, (student_id,))}


def _link(db, promotion_id: str, sources: list[Source]) -> bool:
    return db.executemany("""
        INSERT INTO memory_promotion_sources (promotion_id, memory_id, subject_id, subject_name)
        VALUES (?, ?, ?, ?)
        ON CONFLICT (promotion_id, memory_id, subject_id) DO UPDATE SET
            resolved = 0, subject_name = excluded.subject_name
        WHERE memory_promotion_sources.resolved = 1
    """, [
        (promotion_id, source.id, source.subject_id, source.subject_name) for source in sources
    ]).rowcount > 0


def _copies_evidence(db, sources: list[Source], summary: str) -> bool:
    marks = ",".join("?" for _ in sources)
    for row in db.execute(f"SELECT quote FROM learner_memory_evidence WHERE memory_id IN ({marks})",
                          [source.id for source in sources]):
        quote = " ".join(row["quote"].split()).casefold()
        if quote and (quote == summary or (len(quote) >= 8 and quote in summary)
                      or (len(summary) >= 8 and summary in quote)):
            return True
    return False


def promote(db, student_id: str, anchor: Source, offered: list[Source], prior: dict[str, str], raw, timestamp: str, *,
            conversation_id: str | None, message_id: str | None, approve: bool) -> list[curated.MemoryWriteItem]:
    if not isinstance(raw, dict) or not isinstance(raw.get("matches"), list) or not isinstance(raw.get("summary"), str):
        return []
    matched = {value for value in raw["matches"] if isinstance(value, str)}
    proposed = {source.id: source for source in offered if source.id in matched}
    proposed[anchor.id] = anchor
    sources = [source for source in _eligible(db, student_id, list(proposed))
               if (source.subject_id, source.topic, source.summary) == (
                   proposed[source.id].subject_id, proposed[source.id].topic, proposed[source.id].summary)]
    spaces = {source.subject_id for source in sources}
    if len(spaces) < 2 or not any(source.id == anchor.id for source in sources):
        return []
    summary = " ".join(raw["summary"].split()).removeprefix(PREFIX).strip()
    if not summary or len(summary) > 120 or "§" in summary or curated.scan(summary):
        return []
    if _copies_evidence(db, sources, summary.casefold()):
        return []
    content = PREFIX + summary
    same_as = raw.get("same_as")
    equivalent = [item for item in same_as if isinstance(item, str) and item in prior] if isinstance(same_as, list) else []
    groups = _groups(db, student_id, [source.id for source in sources], tuple(dict.fromkeys(equivalent)), content)
    live = next((group for group in groups if group["revoked_at"] is None), None)
    if live is not None:
        # Link newly corroborating misconceptions to the original note.
        if _link(db, live["id"], sources):
            db.execute("UPDATE memory_promotions SET resolved_at = NULL WHERE id = ?", (live["id"],))
        return []
    if groups:
        seen_spaces = set().union(*(_spaces(db, group["id"]) for group in groups))
        if not spaces - seen_spaces:
            # Remember alternative misconception IDs from the same spaces as well.
            for group in groups:
                same_spaces = _spaces(db, group["id"])
                _link(db, group["id"], [source for source in sources if source.subject_id in same_spaces])
            return []
    events: list[curated.MemoryWriteItem] = []
    pending_ids: list[str] = []
    curated.apply(db, student_id, "add", "memory", content, None, timestamp, approve,
                  conversation_id=conversation_id, message_id=message_id, events=events, pending_ids=pending_ids)
    if not (events or pending_ids):
        return []
    promotion_id = uuid4().hex
    db.execute("""
        INSERT INTO memory_promotions (id, student_id, content, conversation_id, message_id, note_id, pending_id, created_at)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?)
    """, (promotion_id, student_id, content, conversation_id, message_id,
          events[0]["id"] if events else None, pending_ids[0] if pending_ids else None, timestamp))
    _link(db, promotion_id, sources)
    if events:
        events[0]["source_spaces"] = _source_names(db, promotion_id)
    return events


def _source_names(db, promotion_id: str) -> list[str]:
    return [row[0] for row in db.execute("""
        SELECT COALESCE(s.name, min(source.subject_name))
        FROM memory_promotion_sources source LEFT JOIN subjects s ON s.id = source.subject_id
        WHERE source.promotion_id = ? GROUP BY source.subject_id ORDER BY 1, source.subject_id
    """, (promotion_id,))]


def pending_notes(db, student_id: str) -> list[dict]:
    names = {row["pending_id"]: _source_names(db, row["id"]) for row in db.execute(
        "SELECT id, pending_id FROM memory_promotions WHERE student_id = ? AND pending_id IS NOT NULL", (student_id,),
    )}
    return [{**item, "source_spaces": names[item["id"]]} if item["id"] in names else item
            for item in curated.pending(db, student_id)]


def entries(db, student_id: str, *, conversation_id: str | None = None) -> list[dict]:
    query = "AND conversation_id = ?" if conversation_id is not None else ""
    return [{"id": row["note_id"], "layer": "MEMORY", "content": row["content"],
             "source_spaces": _source_names(db, row["id"]), "resolved": bool(row["resolved_at"]),
             "updated_at": row["resolved_at"] or row["created_at"], "message_id": row["message_id"]}
            for row in db.execute(f"""
                SELECT * FROM memory_promotions WHERE student_id = ? AND note_id IS NOT NULL AND revoked_at IS NULL
                {query} ORDER BY created_at, rowid
            """, (student_id, *([conversation_id] if conversation_id is not None else [])))]


def record_removed(db, student_id: str, timestamp: str) -> None:
    current = set(curated.split_entries(curated.read_all(db, student_id)["memory"]))
    for row in db.execute("""
        SELECT id, note_id, content FROM memory_promotions
        WHERE student_id = ? AND note_id IS NOT NULL AND revoked_at IS NULL
    """, (student_id,)).fetchall():
        if row["content"] not in current:
            db.execute("UPDATE memory_promotions SET revoked_at = ? WHERE id = ?", (timestamp, row["id"]))
            db.execute("DELETE FROM memory_write_log WHERE id = ?", (row["note_id"],))


def reconcile_restored_entries(db, student_id: str, timestamp: str) -> None:
    record_removed(db, student_id, timestamp)
    current = set(curated.split_entries(curated.read_all(db, student_id)["memory"]))
    rows = db.execute("""
        SELECT id, note_id, content, conversation_id, message_id, revoked_at FROM memory_promotions
        WHERE student_id = ? AND note_id IS NOT NULL
        ORDER BY revoked_at IS NOT NULL, rowid DESC
    """, (student_id,)).fetchall()
    for row in rows:
        if row["content"] not in current:
            continue
        current.remove(row["content"])
        if row["revoked_at"] is None:
            continue
        db.execute("""
            UPDATE memory_promotions SET revoked_at = NULL, resolved_at = CASE WHEN NOT EXISTS (
                SELECT 1 FROM memory_promotion_sources WHERE promotion_id = ? AND resolved = 0
            ) THEN COALESCE(resolved_at, ?) ELSE NULL END WHERE id = ?
        """, (row["id"], timestamp, row["id"]))
        db.execute("""
            INSERT INTO memory_write_log (id, student_id, layer, content, conversation_id, message_id, created_at)
            VALUES (?, ?, 'memory', ?, ?, ?, ?)
        """, (row["note_id"], student_id, row["content"], row["conversation_id"], row["message_id"], timestamp))


def resolved_entries(db, student_id: str) -> set[str]:
    return {row[0] for row in db.execute("""
        SELECT content FROM memory_promotions WHERE student_id = ? AND note_id IS NOT NULL
        AND revoked_at IS NULL AND resolved_at IS NOT NULL
    """, (student_id,))}


def refresh_resolution(db, student_id: str, memory_id: str, timestamp: str, *, moved: bool = False) -> None:
    if moved:
        sources = _eligible(db, student_id, [memory_id])
        if sources:
            # A transfer can only corroborate the original note with evidence from its new space.
            for group in _groups(db, student_id, [memory_id]):
                if group["revoked_at"] is None:
                    _link(db, group["id"], sources)
    # Deleted memories and historical space associations no longer keep a promotion open.
    db.execute(f"""
        UPDATE memory_promotion_sources SET resolved = COALESCE((
            SELECT m.status = 'resolved' FROM learner_memories m
            WHERE m.id = memory_promotion_sources.memory_id
              AND m.subject_id = memory_promotion_sources.subject_id
              AND {SUPPORTING_EVIDENCE}
        ), 1) WHERE memory_id = ?
        AND promotion_id IN (SELECT id FROM memory_promotions WHERE student_id = ?)
    """, (memory_id, student_id))
    db.execute("""
        UPDATE memory_promotions SET resolved_at = CASE WHEN NOT EXISTS (
            SELECT 1 FROM memory_promotion_sources source
            WHERE source.promotion_id = memory_promotions.id AND source.resolved = 0
        ) THEN COALESCE(resolved_at, ?) ELSE NULL END
        WHERE student_id = ? AND revoked_at IS NULL AND EXISTS (
            SELECT 1 FROM memory_promotion_sources source
            WHERE source.promotion_id = memory_promotions.id AND source.memory_id = ?
        )
    """, (timestamp, student_id, memory_id))


def decide(db, student_id: str, pending_id: str, allow: bool, timestamp: str) -> str | None:
    row = db.execute("SELECT * FROM memory_promotions WHERE student_id = ? AND pending_id = ?",
                     (student_id, pending_id)).fetchone()
    if row is None:
        return curated.decide(db, student_id, pending_id, allow, timestamp)
    if not allow:
        db.execute("DELETE FROM agent_memory_pending WHERE id = ?", (pending_id,))
        db.execute("UPDATE memory_promotions SET pending_id = NULL, revoked_at = ? WHERE id = ?",
                   (timestamp, row["id"]))
        return "已拒绝。"
    linked = db.execute("SELECT memory_id, subject_id FROM memory_promotion_sources WHERE promotion_id = ?",
                        (row["id"],)).fetchall()
    pairs = {(source["memory_id"], source["subject_id"]) for source in linked}
    eligible = [source for source in _eligible(db, student_id, list({x[0] for x in pairs}))
                if (source.id, source.subject_id) in pairs]
    if len({source.subject_id for source in eligible}) < 2:
        db.execute("DELETE FROM agent_memory_pending WHERE id = ?", (pending_id,))
        db.execute("DELETE FROM memory_promotions WHERE id = ?", (row["id"],))
        return "来源已变化，未写入。"
    events: list[curated.MemoryWriteItem] = []
    result = curated.apply(db, student_id, "add", "memory", row["content"], None, timestamp,
                           conversation_id=row["conversation_id"], message_id=row["message_id"], events=events)
    if not events and not result.startswith("已存在"):
        return result
    db.execute("DELETE FROM agent_memory_pending WHERE id = ?", (pending_id,))
    if not events:
        db.execute("DELETE FROM memory_promotions WHERE id = ?", (row["id"],))
        return result
    eligible_pairs = {(source.id, source.subject_id) for source in eligible}
    db.executemany("""
        UPDATE memory_promotion_sources SET resolved = ?
        WHERE promotion_id = ? AND memory_id = ? AND subject_id = ?
    """, [(int(pair not in eligible_pairs), row["id"], *pair) for pair in pairs])
    db.execute("UPDATE memory_promotions SET pending_id = NULL, note_id = ?, resolved_at = NULL WHERE id = ?",
               (events[0]["id"], row["id"]))
    return result
