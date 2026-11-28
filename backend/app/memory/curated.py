"""Two capped, entry-based notes the agent maintains itself."""

import re
import sqlite3
from typing import Literal, NotRequired, TypedDict
from uuid import uuid4

from app.memory import history
from app.memory.store import ensure_column

SEP = "\n§\n"
LIMITS = {"user": 1375, "memory": 2200}
INJECTION = re.compile(r"忽略以上|ignore previous|ignore all|system prompt|你现在是|<\s*/?\s*system", re.I)
# sk- 只在词首才像密钥：task-1、disk-scheduling、flask-sqlalchemy 这类不算。
SECRET = re.compile(r"(?<![A-Za-z0-9])sk-[A-Za-z0-9]|Bearer\s+\S|api[_-]?key\s*[:=]", re.I)
LONG_TOKEN = re.compile(r"[A-Za-z0-9+/]{40,}={0,2}")

ABOUT_ME = "关于我"
LEARNING_PREFERENCES = "学习偏好"
GOALS_AND_HABITS = "目标与习惯"
PROFILE_CATEGORIES = (ABOUT_ME, LEARNING_PREFERENCES, GOALS_AND_HABITS)
LEGACY_PROFILE_CATEGORIES = {
    "identity": ABOUT_ME,
    "preference": LEARNING_PREFERENCES,
    "context": GOALS_AND_HABITS,
    "activity": GOALS_AND_HABITS,
    "experience": LEARNING_PREFERENCES,
}
PROFILE_PREFIX_RE = re.compile(
    rf"^(?:[-*][ \t]*)?\[({'|'.join((*PROFILE_CATEGORIES, *LEGACY_PROFILE_CATEGORIES))})\][ \t]*",
    re.IGNORECASE,
)
_PROFILE_FIELDS = (
    (ABOUT_ME, re.compile(r"^(?P<field>称呼|姓名|身份|专业|学历|年级|先验技能|背景技能|技能栈|常学领域|学习背景)[：:]")),
    (LEARNING_PREFERENCES, re.compile(
        r"^(?P<field>讲解偏好|互动偏好|学习偏好|学习特点|学习方法|有效(?:的)?学习方法|经验法则)[：:]"
        r"|^(?:我\s*)?(?:更?喜欢|更?偏好|习惯于先看|prefer\b|I prefer\b)", re.IGNORECASE,
    )),
    (GOALS_AND_HABITS, re.compile(
        r"^(?P<field>背景与目标|阶段目标|长期目标|学习目标|目标|背景约束|约束|可用时间|学习时间|学习习惯|"
        r"近期动态|阶段复盘|考试|截止日期)[：:]"
        r"|^(?:我\s*)?(?:每天|每周|最近|本周|下周|正在准备|正在学习|打算|计划|准备(?:考|复习))",
    )),
)


class MemoryWriteItem(TypedDict):
    id: str
    layer: Literal["USER", "MEMORY"]
    content: str
    source_spaces: NotRequired[list[str]]


def ensure(db: sqlite3.Connection) -> None:
    db.execute("""
        CREATE TABLE IF NOT EXISTS agent_memory (
            student_id TEXT NOT NULL,
            target TEXT NOT NULL CHECK(target IN ('memory', 'user')),
            content TEXT NOT NULL DEFAULT '',
            updated_at TEXT NOT NULL,
            PRIMARY KEY (student_id, target)
        )
    """)
    db.execute("""
        CREATE TABLE IF NOT EXISTS agent_memory_pending (
            id TEXT PRIMARY KEY, student_id TEXT NOT NULL,
            action TEXT NOT NULL, target TEXT NOT NULL,
            content TEXT NOT NULL DEFAULT '', old_text TEXT NOT NULL DEFAULT '',
            created_at TEXT NOT NULL
        )
    """)
    db.execute("""
        CREATE TABLE IF NOT EXISTS agent_state (
            student_id TEXT PRIMARY KEY,
            turns_since_note INTEGER NOT NULL DEFAULT 0,
            onboarded INTEGER NOT NULL DEFAULT 0,
            onboarding_conversation_id TEXT
        )
    """)
    cols = {row[1] for row in db.execute("PRAGMA table_info(agent_state)").fetchall()}
    if "onboarded" not in cols:
        db.execute("ALTER TABLE agent_state ADD COLUMN onboarded INTEGER NOT NULL DEFAULT 0")
    if "onboarding_conversation_id" not in cols:
        db.execute("ALTER TABLE agent_state ADD COLUMN onboarding_conversation_id TEXT")
    db.execute("""
        CREATE TABLE IF NOT EXISTS conversation_note_state (
            student_id TEXT NOT NULL, conversation_id TEXT NOT NULL
                REFERENCES conversations(id) ON DELETE CASCADE,
            turns_since_note INTEGER NOT NULL DEFAULT 0,
            PRIMARY KEY (student_id, conversation_id)
        )
    """)
    db.execute("""
        CREATE TABLE IF NOT EXISTS memory_write_log (
            id TEXT PRIMARY KEY,
            student_id TEXT NOT NULL,
            layer TEXT NOT NULL CHECK(layer IN ('user', 'memory')),
            content TEXT NOT NULL,
            conversation_id TEXT,
            message_id TEXT,
            created_at TEXT NOT NULL
        )
    """)
    ensure_column(db, "memory_write_log", "compact_version_id", "INTEGER")
    history.ensure(db)
    db.execute("CREATE INDEX IF NOT EXISTS idx_memory_write_conversation ON memory_write_log(student_id, conversation_id)")


def split_entries(content: str) -> list[str]:
    if not content or not content.strip():
        return []
    return [part.strip() for part in re.split(r"\s*§\s*", content) if part.strip()]


def join_entries(items: list[str]) -> str:
    return SEP.join(items)


def profile_category(label: str) -> str | None:
    return label if label in PROFILE_CATEGORIES else LEGACY_PROFILE_CATEGORIES.get(label.lower())


def strip_profile_prefix(entry: str) -> str:
    return PROFILE_PREFIX_RE.sub("", entry, count=1).strip()


def profile_field(body: str) -> str:
    for _, pattern in _PROFILE_FIELDS:
        match = pattern.match(body)
        if match and match["field"]:
            return match["field"]
    return ""


def normalize_profile_entry(entry: str, *, fallback: str = ABOUT_ME) -> str:
    entry = entry.strip()
    if not entry:
        return ""
    prefix = PROFILE_PREFIX_RE.match(entry)
    label = prefix[1] if prefix else ""
    # 空间同步用上次写入的原文查找并替换这条摘要。
    if label.lower() == "activity":
        return entry
    body = strip_profile_prefix(entry) or entry
    category = profile_category(label)
    if not category or label.lower() == "experience":
        category = next((group for group, pattern in _PROFILE_FIELDS if pattern.search(body)), category or fallback)
    return f"[{category}] {body}"


def migrate_profile_categories(db: sqlite3.Connection) -> None:
    """Update USER and its exact-match references in the startup transaction."""
    history.seed_existing(db)
    marker = db.execute("INSERT OR IGNORE INTO legacy_imports VALUES ('migration', 'profile_categories')")
    if marker.rowcount == 0:
        return
    for student_id, content, updated_at in db.execute(
        "SELECT student_id, content, updated_at FROM agent_memory WHERE target = 'user'"
    ).fetchall():
        entries = list(dict.fromkeys(normalize_profile_entry(entry) for entry in split_entries(content)))
        updated = join_entries(entries)
        if content != updated:
            store_content(db, student_id, "user", updated, updated_at, "migration")
    for note_id, content in db.execute("SELECT id, content FROM memory_write_log WHERE layer = 'user'").fetchall():
        updated = normalize_profile_entry(content)
        if content != updated:
            db.execute("UPDATE memory_write_log SET content = ? WHERE id = ?", (updated, note_id))
    for pending_id, action, content, old_text in db.execute(
        "SELECT id, action, content, old_text FROM agent_memory_pending WHERE target = 'user'"
    ).fetchall():
        previous = normalize_profile_entry(old_text)
        fallback = PROFILE_PREFIX_RE.match(previous)[1] if action == "patch" and previous else ABOUT_ME
        updated = normalize_profile_entry(content, fallback=fallback)
        if (content, old_text) != (updated, previous):
            db.execute("UPDATE agent_memory_pending SET content = ?, old_text = ? WHERE id = ?", (updated, previous, pending_id))


def scan_kind(text: str) -> str | None:
    if INJECTION.search(text or ""):
        return "injection"
    if SECRET.search(text or "") or LONG_TOKEN.search(text or ""):
        return "secret"
    return None


def scan(text: str) -> str | None:
    return {"injection": "内容像是在注入指令，已拒绝。", "secret": "内容像是密钥，已拒绝。"}.get(scan_kind(text))


def snapshot_text(notes: dict[str, str]) -> str:
    user = notes.get("user") or "（空）"
    memory = notes.get("memory") or "（空）"
    return f"USER（本轮开始时的快照）：\n{user}\n\nMEMORY（本轮开始时的快照）：\n{memory}"


def read_all(db: sqlite3.Connection, student_id: str) -> dict[str, str]:
    rows = db.execute(
        "SELECT target, content FROM agent_memory WHERE student_id = ?", (student_id,),
    ).fetchall()
    found = {row["target"]: row["content"] for row in rows}
    return {"user": found.get("user", ""), "memory": found.get("memory", "")}


def read_updated_at(db: sqlite3.Connection, student_id: str) -> dict[str, str | None]:
    rows = db.execute(
        "SELECT target, updated_at FROM agent_memory WHERE student_id = ?", (student_id,),
    ).fetchall()
    found = {row["target"]: row["updated_at"] for row in rows}
    return {"user": found.get("user"), "memory": found.get("memory")}


def store_content(
    db: sqlite3.Connection, student_id: str, target: str, content: str, timestamp: str, source: str,
    *, before_compaction: str | None = None,
) -> int | None:
    row = db.execute(
        "SELECT content, updated_at FROM agent_memory WHERE student_id = ? AND target = ?", (student_id, target),
    ).fetchone()
    previous, previous_at = row if row is not None else ("", None)
    if content == previous:
        return None
    db.execute("""
        INSERT INTO agent_memory(student_id, target, content, updated_at) VALUES (?, ?, ?, ?)
        ON CONFLICT(student_id, target) DO UPDATE SET content = excluded.content, updated_at = excluded.updated_at
    """, (student_id, target, content, timestamp))
    return history.record(
        db, student_id, target, timestamp, source, previous, previous_at, content, before_compaction=before_compaction,
    )


def _over_capacity(target: str, current: str, updated: str) -> bool:
    # An older note or a recovered pre-merge version may already exceed the limit. Allow reductions.
    return len(updated) > LIMITS[target] and len(updated) >= len(current)


def _compact(student_id: str, target: str, current: str, updated: str) -> str | None:
    from app.memory.compaction import resolve
    return resolve(student_id, target, current, updated)


def _capacity_error(target: str, updated: str) -> str:
    return f"写入需要 {len(updated)} 字，上限 {LIMITS[target]} 字。无法合并到上限以内，请先精简。"


def write(db: sqlite3.Connection, student_id: str, target: str, content: str, timestamp: str) -> None:
    if target not in LIMITS:
        raise ValueError("target 只能是 user 或 memory。")
    items: list[str] = []
    for item in split_entries(content):
        blocked = scan(item)
        if blocked:
            raise ValueError(blocked)
        if target == "user":
            item = normalize_profile_entry(item)
        if item not in items:
            items.append(item)
    updated = join_entries(items)
    current = read_all(db, student_id)[target]
    if updated == current:
        return
    if _over_capacity(target, current, updated):
        compacted = _compact(student_id, target, current, updated)
        if compacted is None:
            raise ValueError(_capacity_error(target, updated))
        store_content(db, student_id, target, compacted, timestamp, "compaction", before_compaction=updated)
        return
    source = "delete" if set(items) < set(split_entries(current)) else "edit"
    store_content(db, student_id, target, updated, timestamp, source)


def _queue(db: sqlite3.Connection, student_id: str, action: str, target: str, content: str, old_text: str, timestamp: str) -> str:
    pending_id = f"pending-{uuid4().hex}"
    db.execute(
        "INSERT INTO agent_memory_pending VALUES (?, ?, ?, ?, ?, ?, ?)",
        (pending_id, student_id, action, target, content, old_text, timestamp),
    )
    return pending_id


def apply(
    db: sqlite3.Connection,
    student_id: str,
    action: str,
    target: str,
    content,
    old_text,
    timestamp: str,
    approve: bool = False,
    *,
    conversation_id: str | None = None,
    message_id: str | None = None,
    events: list[MemoryWriteItem] | None = None,
    pending_ids: list[str] | None = None,
) -> str:
    if target not in LIMITS:
        return "target 只能是 user 或 memory。"
    if action not in {"add", "patch", "remove"}:
        return "action 只能是 add、patch 或 remove。"
    piece = content.strip() if isinstance(content, str) else ""
    previous = old_text.strip() if isinstance(old_text, str) else ""
    if action != "remove":
        blocked = scan(piece)
        if blocked:
            return blocked
    if target == "user":
        parts = split_entries(piece)
        if len(parts) > 1 and action != "remove":
            return "每次只能写入一条用户笔记。"
        previous = normalize_profile_entry(previous)
        fallback = PROFILE_PREFIX_RE.match(previous)[1] if action == "patch" and previous else ABOUT_ME
        piece = normalize_profile_entry(parts[0] if parts else "", fallback=fallback)
    current = read_all(db, student_id)[target]
    items = split_entries(current)
    if action == "add":
        if not piece:
            return "content 不能为空。"
        if piece in items:
            return "已存在。"
        items.append(piece)
        queued = (piece, "")
    else:
        if not previous:
            return f"{action} 需要 old_text。"
        hits = [index for index, item in enumerate(items) if item == previous]
        if len(hits) != 1:
            return "没有找到这条笔记。" if not hits else f"old_text 匹配了 {len(hits)} 条，需要唯一匹配。"
        if action == "patch":
            if not piece:
                return "content 不能为空。"
            if piece in items and items[hits[0]] != piece:
                return "已存在。"
            items[hits[0]] = piece
            queued = (piece, previous)
        else:
            del items[hits[0]]
            queued = ("", previous)
    updated = join_entries(items)
    if updated == current:
        return "已存在。"
    if approve:
        pending_id = _queue(db, student_id, action, target, queued[0], queued[1], timestamp)
        if pending_ids is not None:
            pending_ids.append(pending_id)
        return "已提交待确认。"
    before_compaction = None
    if _over_capacity(target, current, updated):
        compacted = _compact(student_id, target, current, updated)
        if compacted is None:
            return _capacity_error(target, updated)
        before_compaction, updated = updated, compacted
    source = "compaction" if before_compaction is not None else action
    version_id = store_content(db, student_id, target, updated, timestamp, source, before_compaction=before_compaction)
    if action in {"add", "patch"}:
        note_id = f"note-{uuid4().hex}"
        db.execute(
            "INSERT INTO memory_write_log "
            "(id,student_id,layer,content,conversation_id,message_id,created_at,compact_version_id) VALUES (?,?,?,?,?,?,?,?)",
            (note_id, student_id, target, piece, conversation_id, message_id, timestamp,
             version_id if before_compaction is not None else None),
        )
        if events is not None:
            events.append({
                "id": note_id,
                "layer": "USER" if target == "user" else "MEMORY",
                "content": piece,
            })
    label = "用户" if target == "user" else "笔记"
    return f"已更新{label}（{len(updated)}/{LIMITS[target]} 字）。写入在下一轮对话里生效。"


def revoke_applied_note(db: sqlite3.Connection, student_id: str, note_id: str, timestamp: str) -> bool:
    row = db.execute(
        "SELECT layer, content, compact_version_id FROM memory_write_log WHERE id=? AND student_id=?",
        (note_id, student_id),
    ).fetchone()
    if row is None:
        return False
    target = row["layer"]
    note = db.execute(
        "SELECT content FROM agent_memory WHERE student_id=? AND target=?",
        (student_id, target),
    ).fetchone()
    raw = note["content"] if note is not None else ""
    updated = None
    if row["compact_version_id"] is not None:
        updated = history.before_latest_compaction(db, student_id, target, row["compact_version_id"], raw)
    if updated is None:
        if row["compact_version_id"] is not None:
            from app.memory.promotion import PREFIX
            # Promotions survive compaction verbatim and can still be removed after later edits.
            if target != "memory" or not row["content"].startswith(PREFIX):
                return False
        entries = raw.split(SEP) if raw else []
        try:
            entries.remove(row["content"])
        except ValueError:
            return False
        updated = join_entries(entries)
    store_content(db, student_id, target, updated, timestamp, "revoke")
    db.execute(
        "DELETE FROM memory_write_log WHERE id=? AND student_id=?",
        (note_id, student_id),
    )
    return True


def pending(db: sqlite3.Connection, student_id: str) -> list[dict]:
    rows = db.execute(
        "SELECT * FROM agent_memory_pending WHERE student_id = ? ORDER BY created_at", (student_id,),
    ).fetchall()
    return [dict(row) for row in rows]


def decide(db: sqlite3.Connection, student_id: str, pending_id: str, allow: bool, timestamp: str) -> str | None:
    row = db.execute(
        "SELECT * FROM agent_memory_pending WHERE id = ? AND student_id = ?", (pending_id, student_id),
    ).fetchone()
    if row is None:
        return None
    result = "已拒绝。"
    if allow:
        result = apply(db, student_id, row["action"], row["target"], row["content"], row["old_text"], timestamp)
    if not allow or result.startswith(("已更新", "已存在")):
        db.execute("DELETE FROM agent_memory_pending WHERE id = ?", (pending_id,))
    return result


def bump_turns(db: sqlite3.Connection, student_id: str, reset: bool, conversation_id: str) -> int:
    if reset:
        db.execute("""
            INSERT INTO conversation_note_state VALUES (?, ?, 0)
            ON CONFLICT(student_id, conversation_id) DO UPDATE SET turns_since_note = 0
        """, (student_id, conversation_id))
        return 0
    db.execute("""
        INSERT INTO conversation_note_state VALUES (?, ?, 1)
        ON CONFLICT(student_id, conversation_id) DO UPDATE SET turns_since_note = turns_since_note + 1
    """, (student_id, conversation_id))
    return db.execute("SELECT turns_since_note FROM conversation_note_state WHERE student_id = ? AND conversation_id = ?",
                      (student_id, conversation_id)).fetchone()[0]


def onboarding_state(db: sqlite3.Connection, student_id: str) -> dict:
    row = db.execute(
        "SELECT onboarded, onboarding_conversation_id FROM agent_state WHERE student_id = ?",
        (student_id,),
    ).fetchone()
    user_note = (read_all(db, student_id).get("user") or "").strip()
    has_profile = bool(user_note)
    onboarded = bool(row["onboarded"]) if row else False
    conv_id = row["onboarding_conversation_id"] if row else None
    return {
        "onboarded": onboarded,
        "conversation_id": conv_id,
        "has_user_profile": has_profile,
    }


def set_onboarding_state(
    db: sqlite3.Connection,
    student_id: str,
    *,
    onboarded: bool | None = None,
    conversation_id: str | None = None,
) -> dict:
    current = db.execute(
        "SELECT onboarded, onboarding_conversation_id FROM agent_state WHERE student_id = ?",
        (student_id,),
    ).fetchone()
    next_onboarded = int(bool(onboarded)) if onboarded is not None else (int(current["onboarded"]) if current else 0)
    next_conv = conversation_id if conversation_id is not None else (current["onboarding_conversation_id"] if current else None)
    db.execute(
        """
        INSERT INTO agent_state(student_id, turns_since_note, onboarded, onboarding_conversation_id)
        VALUES (?, 0, ?, ?)
        ON CONFLICT(student_id) DO UPDATE SET
            onboarded = excluded.onboarded,
            onboarding_conversation_id = excluded.onboarding_conversation_id
        """,
        (student_id, next_onboarded, next_conv),
    )
    return onboarding_state(db, student_id)


def ensure_fts(db: sqlite3.Connection) -> None:
    tokenize = "trigram"
    try:
        db.execute(f"CREATE VIRTUAL TABLE IF NOT EXISTS message_fts USING fts5(body, message_id UNINDEXED, tokenize = '{tokenize}')")
    except sqlite3.OperationalError:
        db.execute("CREATE VIRTUAL TABLE IF NOT EXISTS message_fts USING fts5(body, message_id UNINDEXED)")
    db.executescript("""
        CREATE TRIGGER IF NOT EXISTS message_fts_ai AFTER INSERT ON conversation_messages BEGIN
            INSERT INTO message_fts(body, message_id) VALUES (new.content, new.id);
        END;
        CREATE TRIGGER IF NOT EXISTS message_fts_ad AFTER DELETE ON conversation_messages BEGIN
            DELETE FROM message_fts WHERE message_id = old.id;
        END;
        CREATE TRIGGER IF NOT EXISTS message_fts_au AFTER UPDATE OF content ON conversation_messages BEGIN
            DELETE FROM message_fts WHERE message_id = old.id;
            INSERT INTO message_fts(body, message_id) VALUES (new.content, new.id);
        END;
    """)
    indexed = db.execute("SELECT COUNT(*) AS n FROM message_fts").fetchone()["n"]
    if indexed == 0:
        db.execute("INSERT INTO message_fts(body, message_id) SELECT content, id FROM conversation_messages")


def search(db: sqlite3.Connection, student_id: str, query: str, limit: int, exclude_conversation_id: str | None = None) -> str:
    match = fts_query(query)
    if not match:
        return "查询太短。"
    limit = 5 if not isinstance(limit, int) or limit < 1 else min(limit, 8)
    exclude = exclude_conversation_id or ""
    try:
        rows = db.execute("""
            SELECT m.content AS content, m.role AS role, m.created_at AS created_at, c.title AS title, c.id AS conversation_id
            FROM message_fts
            JOIN conversation_messages m ON m.id = message_fts.message_id
            JOIN conversations c ON c.id = m.conversation_id
            WHERE message_fts MATCH ? AND c.student_id = ? AND m.status = 'complete'
              AND (? = '' OR c.id != ?)
              AND json_extract(m.meta_json, '$.system_event') IS NULL
            LIMIT ?
        """, (match, student_id, exclude, exclude, limit)).fetchall()
    except sqlite3.OperationalError:
        return "搜索语句无效。"
    if not rows:
        return "没有找到相关对话。"
    lines = []
    for row in rows:
        body = (row["content"] or "").strip().replace("\n", " ")
        if len(body) > 600:
            body = body[:600] + "…"
        lines.append(f"- [{(row['created_at'] or '')[:10]}] {row['title']}（conversation_id: {row['conversation_id']}）"
                     f" / {row['role']}: {body}")
    return "\n".join(lines)


def fts_query(text: str) -> str:
    cleaned = re.sub(r'["\']', " ", text or "").strip()
    if len(cleaned) < 2:
        return ""
    return f'"{cleaned[:80]}"'
