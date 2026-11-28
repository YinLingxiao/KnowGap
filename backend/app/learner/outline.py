"""Generate and confirm one knowledge outline in the owning space's main conversation."""

import asyncio
import json
import logging
from typing import Literal

from fastapi import HTTPException

from app.learner.store import name_key, owned_subject, write_outline_knowledge
from app.memory.store import now
from app.services.prompt import get_prompt_manager, prompt_text

MAX_CHAPTERS = 12
MAX_POINTS = 60
MAX_CHAPTER_LENGTH = 80
MAX_NAME_LENGTH = 120
MAX_DESCRIPTION_LENGTH = 300
MODEL_TIMEOUT_SECONDS = 90
IDLE_POLL_SECONDS = 0.25
OUTLINE_CONFIRMED = "outline_confirmed"
PROMPTS = get_prompt_manager().load_prompts("chat", "widgets")
logger = logging.getLogger(__name__)


def _text(value, limit: int) -> str:
    text = " ".join(value.split()) if isinstance(value, str) else ""
    return text if len(text) <= limit else ""


def validate_outline(raw, sources: dict[str, str]) -> list[dict]:
    chapters = raw.get("chapters") if isinstance(raw, dict) else None
    if not isinstance(chapters, list):
        return []
    validated, seen = [], set()
    for chapter in chapters[:MAX_CHAPTERS]:
        if not isinstance(chapter, dict) or not isinstance(chapter.get("points"), list):
            continue
        title = _text(chapter.get("title"), MAX_CHAPTER_LENGTH)
        if not title:
            continue
        points = []
        for point in chapter["points"][:MAX_POINTS]:
            if len(seen) >= MAX_POINTS:
                break
            if not isinstance(point, dict):
                continue
            name = _text(point.get("name"), MAX_NAME_LENGTH)
            description = _text(point.get("description"), MAX_DESCRIPTION_LENGTH)
            material_id = point.get("material_id")
            if sources:
                if not isinstance(material_id, str) or material_id not in sources:
                    continue
                source = {"id": material_id, "title": sources[material_id]}
            else:
                if material_id is not None:
                    continue
                source = None
            key = name_key(name)
            if not key or key in seen or not description:
                continue
            seen.add(key)
            points.append({"id": f"point-{len(seen)}", "name": name, "description": description, "source": source})
        if points:
            validated.append({"title": title, "points": points})
        if len(seen) >= MAX_POINTS:
            break
    return validated


def _subject(db, student_id: str, subject_id: str):
    subject = owned_subject(db, student_id, subject_id)
    if subject is None:
        raise HTTPException(404, "学习空间不存在或已删除。")
    return subject


def _saved(db, subject_id: str):
    row = db.execute("SELECT * FROM space_outlines WHERE subject_id = ?", (subject_id,)).fetchone()
    return row, json.loads(row["payload_json"]) if row else None


def get_outline(store, student_id: str, subject_id: str) -> dict | None:
    with store.connection() as db:
        _subject(db, student_id, subject_id)
        return _saved(db, subject_id)[1]


def outline_confirmed_event(store, student_id: str, subject_id: str) -> dict | None:
    """Read the durable confirmation event for this space."""
    with store.connection() as db:
        row = db.execute("""
            SELECT o.payload_json FROM space_outlines o JOIN subjects s ON s.id = o.subject_id
            WHERE s.student_id = ? AND o.subject_id = ? AND o.confirmed_at IS NOT NULL
            """, (student_id, subject_id)).fetchone()
        return json.loads(row["payload_json"])["confirmation_event"] if row else None


def is_outline_confirmed(store, student_id: str, subject_id: str) -> bool:
    return outline_confirmed_event(store, student_id, subject_id) is not None


def _scoped_materials(db, student_id: str, subject_id: str):
    return db.execute("""
        SELECT id, title, outline_json FROM course_materials
        WHERE student_id = ? AND subject_id = ? ORDER BY created_at, id
        """, (student_id, subject_id)).fetchall()


def _sample_headings(outline_json: str, budget: int) -> list[str]:
    headings = []
    for heading in json.loads(outline_json)[:24]:
        if budget <= 0:
            break
        text = heading[:min(160, budget)]
        headings.append(text)
        budget -= len(text)
    return headings


def _save(store, db, draft: dict, row=None) -> None:
    payload = json.dumps(draft, ensure_ascii=False)
    # Keep material/model strings from creating Markdown fences in the stored message.
    content = "\n".join(("```knowgap-widget", payload.replace(chr(96), r"\u0060"), "```"))
    timestamp = (draft["confirmation_event"] or {}).get("confirmed_at")
    if row is None:
        message_id = store._insert(db, draft["conversation_id"], role="assistant", kind="text",
                                   content=content, status="complete", meta={"space_outline_card": True})
        db.execute("INSERT INTO space_outlines VALUES (?, ?, ?, ?, ?)",
                   (draft["subject_id"], message_id, draft["revision"], payload, timestamp))
    else:
        db.execute("UPDATE conversation_messages SET content = ?, updated_at = ? WHERE id = ?",
                   (content, now(), row["message_id"]))
        db.execute("UPDATE space_outlines SET revision = ?, payload_json = ?, confirmed_at = ? WHERE subject_id = ?",
                   (draft["revision"], payload, timestamp, draft["subject_id"]))


def _check_version(subject, draft, revision: int, conversation_id: str | None) -> None:
    if conversation_id != subject["main_conversation_id"]:
        raise HTTPException(404, "主线会话不存在。")
    if draft is None or draft["revision"] != revision:
        raise HTTPException(409, "大纲已更新，请重试。")


def edit_outline(store, student_id: str, subject_id: str, conversation_id: str, revision: int,
                 action: Literal["confirm", "rename", "delete"], point_id: str | None = None,
                 name: str | None = None) -> dict:
    with store.connection() as db:
        db.execute("BEGIN IMMEDIATE")
        subject = _subject(db, student_id, subject_id)
        row, draft = _saved(db, subject_id)
        if draft and draft["confirmed"] and action == "confirm" and conversation_id == subject["main_conversation_id"]:
            return draft
        _check_version(subject, draft, revision, conversation_id)
        if draft["confirmed"]:
            raise HTTPException(409, "大纲已确认。")
        points = [point for chapter in draft["chapters"] for point in chapter["points"]]
        if action == "confirm":
            if not points:
                raise HTTPException(422, "确认前需要至少一个知识点。")
            if draft["based_on_materials"]:
                sources = {item["id"] for item in _scoped_materials(db, student_id, subject_id)}
                if any(point["source"]["id"] not in sources for point in points):
                    raise HTTPException(409, "资料已变更，请重新生成大纲。")
            written = write_outline_knowledge(store, student_id, subject_id, points, db=db)
            draft.update(confirmed=True, can_generate_route=True, confirmation_event={
                "type": OUTLINE_CONFIRMED, "subject_id": subject_id, "conversation_id": conversation_id,
                "confirmed_at": now(), "knowledge_ids": [point["id"] for point in written],
            })
        else:
            point = next((item for item in points if item["id"] == point_id), None)
            if point is None:
                raise HTTPException(404, "知识点不存在。")
            if action == "rename":
                picked = _text(name, MAX_NAME_LENGTH)
                key = name_key(picked)
                if not key or any(item is not point and name_key(item["name"]) == key for item in points):
                    raise HTTPException(422, "知识点名称不能为空、超长或重复。")
                point["name"] = picked
            else:
                for chapter in draft["chapters"]:
                    chapter["points"] = [item for item in chapter["points"] if item is not point]
                draft["chapters"] = [chapter for chapter in draft["chapters"] if chapter["points"]]
        draft["revision"] += 1
        _save(store, db, draft, row)
        return draft


class SpaceOutlines:
    def __init__(self, service):
        self.service = service
        self.store = service.store
        self.tasks: dict[tuple[str, str, int | None, str], asyncio.Task] = {}

    async def generate(self, student_id: str, subject_id: str, language: str, *,
                       revision: int | None = None, conversation_id: str | None = None) -> dict:
        with self.store.connection() as db:
            subject = _subject(db, student_id, subject_id)
            main_id = subject["main_conversation_id"]
            _, draft = _saved(db, subject_id)
        if revision is not None:
            _check_version(subject, draft, revision, conversation_id)
            if draft["confirmed"]:
                raise HTTPException(409, "大纲已确认。")
        elif draft is not None:
            return draft

        scope = (student_id, subject_id)
        key = (student_id, subject_id, revision, language)
        task = self.tasks.get(key)
        if task is None or task.done():
            task = self.service._spawn_background(self._generate(scope, main_id, language, revision))
            self.tasks[key] = task
            task.add_done_callback(lambda finished: self._settled(key, finished))
        return await asyncio.shield(task)

    def _settled(self, key: tuple[str, str, int | None, str], task: asyncio.Task) -> None:
        if self.tasks.get(key) is task:
            del self.tasks[key]
        if not task.cancelled():
            task.exception()  # The originating HTTP request may have disconnected.

    async def _wait_for_idle(self, scope: tuple[str, str], main_id: str) -> None:
        library = self.service.library
        while self.service.is_generating(main_id) or (library is not None and scope in library.parsing):
            await asyncio.sleep(IDLE_POLL_SECONDS)

    def _inputs(self, scope: tuple[str, str], language: str) -> dict:
        with self.store.connection() as db:
            db.execute("BEGIN")
            subject = _subject(db, *scope)
            rows = _scoped_materials(db, *scope) if self.service.library is not None else []
            per_material = 24000 // max(1, len(rows))
            excerpt_limit = min(1500, per_material)
            materials = []
            for row in rows:
                excerpts = db.execute("""
                    SELECT substr(content, 1, ?) FROM course_chunks WHERE document_id = ?
                    ORDER BY rowid LIMIT 3
                    """, (excerpt_limit, row["id"]))
                materials.append({
                    "id": row["id"], "title": row["title"],
                    "outline": _sample_headings(row["outline_json"], per_material),
                    "excerpt": "\n".join(chunk[0] for chunk in excerpts)[:excerpt_limit],
                })
            return {"name": subject["name"], "goal": subject["goal"], "language": language, "materials": materials}

    async def _generate(self, scope: tuple[str, str], main_id: str, language: str, revision: int | None) -> dict:
        system = prompt_text(PROMPTS, "space_outline", "generation").format(
            chapters=MAX_CHAPTERS, points=MAX_POINTS, chapter_length=MAX_CHAPTER_LENGTH,
            name_length=MAX_NAME_LENGTH, description_length=MAX_DESCRIPTION_LENGTH,
        )
        student_id, subject_id = scope
        while True:
            await self._wait_for_idle(scope, main_id)
            inputs = self._inputs(scope, language)
            sources = {item["id"]: item["title"] for item in inputs["materials"]}
            try:
                raw = await asyncio.wait_for(self.service._complete_json(
                    self.service._open_conversation_model(main_id),
                    [{"role": "system", "content": system},
                     {"role": "user", "content": json.dumps(inputs, ensure_ascii=False)}],
                    main_id, None, "space-outline",
                ), timeout=MODEL_TIMEOUT_SECONDS)
            except Exception as exc:
                logger.warning("Could not generate space outline for %s", subject_id, exc_info=True)
                raise HTTPException(502, "大纲生成失败，请重试。") from exc
            await self._wait_for_idle(scope, main_id)
            with self.store.connection() as db:
                db.execute("BEGIN IMMEDIATE")
                subject = _subject(db, *scope)
                row, saved = _saved(db, subject_id)
                if revision is None and saved:
                    return saved
                if revision is not None:
                    _check_version(subject, saved, revision, main_id)
                current = _scoped_materials(db, *scope) if self.service.library is not None else []
                if {item["id"]: item["title"] for item in current} != sources:
                    continue
                chapters = validate_outline(raw, sources)
                if not chapters:
                    raise HTTPException(502, "大纲生成失败，请重试。")
                draft = {
                    "type": "space_outline", "subject_id": subject_id, "conversation_id": main_id,
                    "revision": (revision or 0) + 1, "based_on_materials": bool(sources), "chapters": chapters,
                    "confirmed": False, "can_generate_route": False, "confirmation_event": None,
                }
                _save(self.store, db, draft, row)
                return draft
