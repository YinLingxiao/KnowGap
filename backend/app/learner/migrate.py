"""Add the learner model and import existing evidence once per database."""

import json

from app.learner.quizzes import record_attempt
from app.learner.store import drain_memory_links, link_fog_nodes
from app.memory.store import now

VERSION = "knowledge-masteries-v1"


def initialize(store) -> None:
    with store.connection() as db:
        db.executescript("""
            BEGIN IMMEDIATE;
            CREATE TABLE IF NOT EXISTS learner_migrations (
                version TEXT PRIMARY KEY, applied_at TEXT NOT NULL
            );
            CREATE TABLE IF NOT EXISTS knowledge_points (
                id TEXT PRIMARY KEY,
                student_id TEXT NOT NULL,
                subject_id TEXT NOT NULL REFERENCES subjects(id) ON DELETE CASCADE,
                name TEXT NOT NULL,
                name_key TEXT NOT NULL,
                description TEXT NOT NULL DEFAULT '',
                source TEXT NOT NULL CHECK (source IN ('memory', 'concept_graph', 'outline', 'quiz')),
                sort_order INTEGER NOT NULL,
                parent_id TEXT REFERENCES knowledge_points(id) ON DELETE SET NULL,
                UNIQUE(student_id, subject_id, name_key)
            );
            CREATE TABLE IF NOT EXISTS space_outlines (
                subject_id TEXT PRIMARY KEY REFERENCES subjects(id) ON DELETE CASCADE,
                message_id TEXT NOT NULL UNIQUE REFERENCES conversation_messages(id) ON DELETE CASCADE,
                revision INTEGER NOT NULL,
                payload_json TEXT NOT NULL,
                confirmed_at TEXT
            );
            CREATE TABLE IF NOT EXISTS space_routes (
                id TEXT PRIMARY KEY,
                student_id TEXT NOT NULL,
                subject_id TEXT NOT NULL REFERENCES subjects(id) ON DELETE CASCADE,
                target_date TEXT NOT NULL,
                payload_json TEXT NOT NULL,
                task_ids_json TEXT NOT NULL,
                confirmed_at TEXT NOT NULL,
                superseded_at TEXT
            );
            CREATE UNIQUE INDEX IF NOT EXISTS current_space_route
                ON space_routes(student_id, subject_id) WHERE superseded_at IS NULL;
            CREATE TABLE IF NOT EXISTS space_daily_plans (
                student_id TEXT NOT NULL,
                subject_id TEXT NOT NULL REFERENCES subjects(id) ON DELETE CASCADE,
                day TEXT NOT NULL,
                snapshot_json TEXT NOT NULL,
                PRIMARY KEY(student_id, subject_id, day)
            );
            CREATE TABLE IF NOT EXISTS knowledge_memory_links (
                memory_id TEXT PRIMARY KEY REFERENCES learner_memories(id) ON DELETE CASCADE,
                knowledge_id TEXT REFERENCES knowledge_points(id) ON DELETE CASCADE
            );
            CREATE INDEX IF NOT EXISTS idx_knowledge_memory_point ON knowledge_memory_links(knowledge_id);
            CREATE TABLE IF NOT EXISTS knowledge_quiz_links (
                attempt_id TEXT NOT NULL REFERENCES quiz_attempts(id) ON DELETE CASCADE,
                knowledge_id TEXT NOT NULL REFERENCES knowledge_points(id) ON DELETE CASCADE,
                PRIMARY KEY(attempt_id, knowledge_id)
            );
            CREATE INDEX IF NOT EXISTS idx_knowledge_quiz_point ON knowledge_quiz_links(knowledge_id);
            CREATE TABLE IF NOT EXISTS knowledge_fog_links (
                fog_id TEXT NOT NULL,
                knowledge_id TEXT NOT NULL REFERENCES knowledge_points(id) ON DELETE CASCADE,
                PRIMARY KEY(knowledge_id, fog_id)
            );
            CREATE TABLE IF NOT EXISTS knowledge_review_completions (
                task_id TEXT PRIMARY KEY,
                knowledge_id TEXT NOT NULL REFERENCES knowledge_points(id) ON DELETE CASCADE,
                review_step INTEGER NOT NULL,
                completed_at TEXT NOT NULL
            );
            CREATE INDEX IF NOT EXISTS idx_knowledge_review_completions
                ON knowledge_review_completions(knowledge_id, completed_at);
            CREATE TABLE IF NOT EXISTS knowledge_review_deferrals (
                knowledge_id TEXT PRIMARY KEY REFERENCES knowledge_points(id) ON DELETE CASCADE,
                retry_at TEXT NOT NULL
            );
            CREATE TABLE IF NOT EXISTS knowledge_daily_completions (
                task_id TEXT PRIMARY KEY,
                knowledge_id TEXT NOT NULL REFERENCES knowledge_points(id) ON DELETE CASCADE,
                completed_at TEXT NOT NULL
            );
            CREATE INDEX IF NOT EXISTS idx_knowledge_daily_completions
                ON knowledge_daily_completions(knowledge_id);
            -- Preserve the existing memory writers. An explicit analysis can fill the
            -- link immediately. Other writers leave a space-scoped name to resolve.
            CREATE TRIGGER IF NOT EXISTS knowledge_track_memory_insert AFTER INSERT ON learner_memories
            WHEN NEW.subject_id IS NOT NULL AND NEW.kind IN ('misconception', 'mastery')
            BEGIN
                INSERT INTO knowledge_memory_links(memory_id) VALUES (NEW.id);
            END;
            CREATE TRIGGER IF NOT EXISTS knowledge_track_memory_move AFTER UPDATE OF subject_id, topic ON learner_memories
            WHEN NEW.subject_id IS NOT OLD.subject_id OR NEW.topic IS NOT OLD.topic
            BEGIN
                DELETE FROM knowledge_memory_links WHERE memory_id = NEW.id;
                INSERT INTO knowledge_memory_links(memory_id)
                SELECT NEW.id WHERE NEW.subject_id IS NOT NULL AND NEW.kind IN ('misconception', 'mastery');
            END;
            CREATE TRIGGER IF NOT EXISTS knowledge_track_memory_update AFTER UPDATE OF status ON learner_memories
            WHEN NEW.subject_id IS NOT NULL AND NEW.kind IN ('misconception', 'mastery')
            BEGIN
                INSERT OR IGNORE INTO knowledge_memory_links(memory_id) VALUES (NEW.id);
            END;
        """)
        db.execute("""
            UPDATE conversation_messages
            SET meta_json = json_set(meta_json, '$.space_outline_card', json('true'))
            WHERE id IN (SELECT message_id FROM space_outlines)
              AND json_extract(meta_json, '$.space_outline_card') IS NULL
        """)
        if db.execute("SELECT 1 FROM learner_migrations WHERE version = ?", (VERSION,)).fetchone():
            return
        db.execute("""
            INSERT OR IGNORE INTO knowledge_memory_links(memory_id)
            SELECT m.id FROM learner_memories m JOIN subjects s ON s.id = m.subject_id AND s.student_id = m.student_id
            WHERE m.kind IN ('misconception', 'mastery')
        """)
        drain_memory_links(db)
        if db.execute("SELECT 1 FROM sqlite_master WHERE name = 'subject_concept_graphs'").fetchone():
            for row in db.execute("""
                SELECT g.* FROM subject_concept_graphs g
                JOIN subjects s ON s.id = g.subject_id AND s.student_id = g.student_id
                """):
                nodes = json.loads(row["payload_json"]).get("nodes", [])
                link_fog_nodes(db, row["student_id"], row["subject_id"], nodes)
        _backfill_quizzes(db)
        db.execute("INSERT INTO learner_migrations VALUES (?, ?)", (VERSION, now()))


def _backfill_quizzes(db) -> None:
    from app.chat.quizzes import sealed_quiz_topics

    for row in db.execute("""
        SELECT a.id AS attempt_id, a.option_index, a.correct, q.*, c.student_id, c.subject_id, c.kind, c.title,
               m.content
        FROM quiz_attempts a JOIN quiz_items q ON q.quiz_id = a.quiz_id
        JOIN conversations c ON c.id = a.conversation_id AND c.id = q.conversation_id
        JOIN subjects s ON s.id = c.subject_id AND s.student_id = c.student_id
        LEFT JOIN conversation_messages m ON m.id = q.message_id AND m.conversation_id = c.id
        ORDER BY a.created_at, a.id
        """):
        topic = sealed_quiz_topics(row["content"] or "").get(row["quiz_id"], "")
        record_attempt(db, row, row["attempt_id"], row["student_id"], row["subject_id"],
                       option_index=row["option_index"], correct=bool(row["correct"]), legacy_topic=topic)
