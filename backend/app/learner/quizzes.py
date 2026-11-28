"""Attribute graded attempts within their original space."""

import json
import re

from app.learner.store import clean_name, drain_memory_links, ensure_point, match_name, name_key, points_by_name


def quiz_topic(*candidates: object) -> str:
    for candidate in candidates:
        if isinstance(candidate, str) and (topic := clean_name(candidate)):
            return topic
    return ""


def target_memory_ids(meta: dict, option_index: int, correct: bool) -> list[str]:
    if correct:
        targets = meta.get("target_misconceptions")
        return [m for m in targets if isinstance(m, str)] if isinstance(targets, list) else []
    mapping = meta.get("option_misconceptions")
    chosen = mapping[option_index] if isinstance(mapping, list) and 0 <= option_index < len(mapping) else None
    return [chosen] if isinstance(chosen, str) else []


def record_attempt(db, quiz, attempt_id: str, student_id: str, subject_id: str, *, option_index: int,
                   correct: bool, legacy_topic: str = "") -> None:
    meta = json.loads(quiz["meta_json"])
    topic = quiz_topic(meta.get("knowledge_topic"), meta.get("knowledge_point"), legacy_topic)
    # Explicit question topic wins. On older quizzes a chosen option's known
    # misconception is the next strongest signal, followed by the quiz targets.
    knowledge_ids = []
    if topic:
        knowledge_ids.append(ensure_point(db, student_id, subject_id, topic, source="quiz")["id"])
    else:
        targets = target_memory_ids(meta, option_index, correct)
        if not targets and not correct:
            targets = target_memory_ids(meta, option_index, True)
        drain_memory_links(db, student_id, subject_id)
        for target_id in dict.fromkeys(targets):
            row = db.execute("""
                SELECT p.id FROM knowledge_memory_links l JOIN knowledge_points p ON p.id = l.knowledge_id
                WHERE l.memory_id = ? AND p.student_id = ? AND p.subject_id = ?
                """, (target_id, student_id, subject_id)).fetchone()
            if row:
                knowledge_ids.append(row["id"])
        if not knowledge_ids:
            points = points_by_name(db, student_id, subject_id)
            question = name_key(quiz["question"])
            # Require Latin word boundaries. CJK concept names have no spaces.
            matches = [point["id"] for key, point in points.items() if len(key) > 1 and (
                re.search(r"(?<![a-z0-9])" + re.escape(key) + r"(?![a-z0-9])", question) if key.isascii()
                else key in question
            )]
            if len(matches) == 1:
                knowledge_ids = matches
            elif not matches and quiz["kind"] == "thread" and (point := match_name(quiz["title"], points)):
                knowledge_ids = [point["id"]]
    db.executemany("INSERT OR IGNORE INTO knowledge_quiz_links(attempt_id, knowledge_id) VALUES (?, ?)",
                   ((attempt_id, knowledge_id) for knowledge_id in knowledge_ids))
