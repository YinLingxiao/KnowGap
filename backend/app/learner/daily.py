"""Build, audit and confirm a space's daily learning tasks."""

import asyncio
import json
import logging
from collections import Counter
from dataclasses import asdict, dataclass
from datetime import date, datetime, timedelta, timezone

from fastapi import HTTPException

from app.agenda import store as agenda
from app.chat.agent import daily_task_messages
from app.learner.query import subject_knowledge_mastery
from app.learner.review_store import _current_items, due_for_space
from app.learner.route import _current, _profile_time
from app.learner.store import name_key, owned_subject
from app.memory.store import new_id

logger = logging.getLogger(__name__)

LAYER_LIMITS = {"review": 2, "learn": 2, "apply": 2, "challenge": 1}
LAYER_MINUTES = {"learn": 10, "apply": 10, "challenge": 15}
REVIEW_BASIS = {
    "misconception": ("既有误区记录", "Recorded misconception"),
    "quiz_mistake": ("既有微测错题", "Previous quiz mistake"),
    "mastery": ("间隔复习到期", "Spaced review due"),
}
LAYER_BASIS = {
    "learn": ("待学知识点", "Knowledge point to learn"),
    "apply": ("已有掌握度证据", "Existing mastery evidence"),
    "challenge": ("已有掌握度证据", "Existing mastery evidence"),
}


@dataclass(frozen=True)
class DailySlot:
    id: str
    layer: str
    knowledge_id: str
    name: str
    description: str
    level: str
    basis: str
    duration_minutes: int
    difficulty: tuple[float, float] | None = None
    review: dict | None = None
    reschedule_task_id: str | None = None
    previous_content: dict | None = None


def _clock() -> datetime:
    return datetime.now(timezone.utc)


def difficulty_for(point: dict, layer: str) -> tuple[float, float] | None:
    if point["level"] == "insufficient_evidence" or point["score"] is None:
        return None
    # Within this planning heuristic, expected success is ability + .40 - task difficulty.
    ability = round(.45 + .50 * point["score"], 2)
    low, high = round(ability - .45, 2), round(ability - .30, 2)
    if layer == "challenge":
        low = round((low + high) / 2, 2)
    elif layer == "apply":
        high = round((low + high) / 2, 2)
    return low, high


def _identity(item: dict) -> tuple:
    layer = item.get("layer")
    if not layer and item.get("source") == agenda.KNOWLEDGE_REVIEW_SOURCE:
        layer = "review"
    return layer, item.get("knowledge_id")


def _duplicate(item: dict, rows: list[dict]) -> bool:
    for row in rows:
        if row["id"] == item.get("reschedule_task_id"):
            continue
        if (_identity(item) == _identity(row) or name_key(item["title"]) == name_key(row["title"])):
            return True
    return False


def _minutes_left(rows: list[dict], previous: list[dict], budget: int, day: str) -> int:
    scheduled = sum(row["duration_minutes"] or 0 for row in rows if row["scheduled_date"] == day)
    pending = sum(item["duration_minutes"] for item in previous if item["status"] == "pending")
    return max(0, budget - scheduled - pending)


def _layer_counts(items: list[dict]) -> Counter[str]:
    return Counter(item["layer"] for item in items if item["status"] in ("pending", "confirmed"))


def plan_slots(points, reviews, route_ids, missed, rows, previous, budget, day, *, english=False) -> list[DailySlot]:
    """Allocate time and layer counts before asking the model for any text."""
    opened = [row for row in rows if row["status"] == "open"]
    rows_by_id = {row["id"]: row for row in opened}
    used = {_identity(item) for item in previous}
    counts = _layer_counts(previous)
    left = _minutes_left(rows, previous, budget, day)
    options: dict[str, list[DailySlot]] = {layer: [] for layer in LAYER_LIMITS}
    reorders = []

    def propose(layer, point, minutes, *, review=None, original=None, content=None):
        point_id = point["id"]
        if (layer, point_id) in used or any(
            _identity(row) == (layer, point_id) and row["id"] != original for row in opened
        ):
            return
        difficulty = difficulty_for(point, layer) if layer in ("apply", "challenge") else None
        if layer in ("apply", "challenge") and difficulty is None:
            return
        if review:
            basis = REVIEW_BASIS[review["reason"]][english]
        elif point_id in route_ids and layer == "learn":
            basis = "Current route milestone" if english else "当前路线里程碑"
        else:
            basis = LAYER_BASIS[layer][english]
        row = rows_by_id.get(original)
        if row and row.get("basis"):
            basis_text = row["basis"]
        else:
            basis_text = f'{basis} · {point["name"]}'
        slot = DailySlot(new_id("daily"), layer, point_id, point["name"], point["description"],
                         point["level"], basis_text, minutes, difficulty, review, original, content)
        (reorders if original else options[layer]).append(slot)

    for review in reviews:
        point = points.get(review["knowledge_id"])
        if point is None:
            continue
        original = None
        content = None
        if review["missed"]:
            original = next((row["id"] for row in opened if _identity(row) == ("review", point["id"])), None)
            if original not in missed:
                continue
            content = missed[original]
        propose("review", point, review["duration_minutes"], review=review, original=original, content=content)
    for task_id, item in missed.items():
        row = rows_by_id[task_id]
        layer, point_id = _identity(row)
        if layer in LAYER_MINUTES and point_id in points:
            propose(layer, points[point_id], LAYER_MINUTES[layer], original=task_id, content=item)

    for point in points.values():
        if point["level"] != "mastered" and (not route_ids or point["id"] in route_ids):
            propose("learn", point, LAYER_MINUTES["learn"])
        propose("apply", point, LAYER_MINUTES["apply"])
        if point["level"] == "mastered" and point["confidence"] >= .50:
            propose("challenge", point, LAYER_MINUTES["challenge"])

    chosen = []

    def allocate(slot):
        nonlocal left
        key = (slot.layer, slot.knowledge_id)
        if key in used or counts[slot.layer] >= LAYER_LIMITS[slot.layer] or slot.duration_minutes > left:
            return False
        chosen.append(slot)
        used.add(key)
        counts[slot.layer] += 1
        left -= slot.duration_minutes
        return True

    for slot in reorders:
        allocate(slot)
    for _ in range(max(LAYER_LIMITS.values())):
        for layer in LAYER_LIMITS:
            while options[layer]:
                if allocate(options[layer].pop(0)):
                    break
    return chosen


def _read_content(slot, raw):
    if not isinstance(raw, dict) or raw.get("basis") != slot.knowledge_id:
        return "missing_or_invalid_basis"
    title, standard = raw.get("title"), raw.get("completion_standard")
    if not isinstance(title, str) or not title.strip() or len(title.strip()) > 200:
        return "invalid_title"
    if not isinstance(standard, str) or not standard.strip() or len(standard.strip()) > 1200:
        return "invalid_completion_standard"
    difficulty = raw.get("difficulty")
    if slot.difficulty and (type(difficulty) not in (int, float)
                            or not slot.difficulty[0] <= difficulty <= slot.difficulty[1]):
        return "invalid_difficulty"
    return {
        "id": slot.id, "layer": slot.layer, "knowledge_id": slot.knowledge_id,
        "title": title.strip(), "basis": slot.basis, "completion_standard": standard.strip(),
        "duration_minutes": slot.duration_minutes, "difficulty": difficulty if slot.difficulty else None,
        "review": slot.review, "reschedule_task_id": slot.reschedule_task_id, "status": "pending",
    }


def audit(slots, raw, existing, minutes):
    """Enforce factual references and code-owned minutes before accepting model text."""
    rows = raw.get("items", []) if isinstance(raw, dict) else []
    candidates = {}
    for row in rows if isinstance(rows, list) else []:
        if isinstance(row, dict) and isinstance(row.get("id"), str):
            key = row["id"]
            candidates[key] = row if key not in candidates else None
    accepted, retry, dropped = [], {}, []
    for slot in slots:
        candidate = candidates.get(slot.id)
        item = _read_content(slot, candidate)
        if isinstance(item, str):
            retry[slot.id] = {"reason": item, "candidate": candidate}
        elif _duplicate(item, existing + accepted):
            if any(_identity(row) == _identity(item) and row["id"] != slot.reschedule_task_id
                   for row in existing + accepted):
                dropped.append((slot.id, "duplicate_knowledge_layer"))
            else:
                retry[slot.id] = {"reason": "duplicate_title", "candidate": candidate}
        elif item["duration_minutes"] > minutes:
            dropped.append((slot.id, "over_budget"))
        else:
            accepted.append(item)
            minutes -= item["duration_minutes"]
    return accepted, retry, dropped


def _snapshot(db, student, subject_id, day):
    row = db.execute("""
        SELECT snapshot_json FROM space_daily_plans WHERE student_id = ? AND subject_id = ? AND day = ?
        """, (student, subject_id, day)).fetchone()
    return json.loads(row["snapshot_json"]) if row else {
        "day": day, "revision": 0, "available_minutes": 0, "items": [], "events": [], "discarded": [],
    }


def _save(db, student, subject_id, snapshot):
    db.execute("""
        INSERT INTO space_daily_plans(student_id, subject_id, day, snapshot_json) VALUES (?, ?, ?, ?)
        ON CONFLICT(student_id, subject_id, day) DO UPDATE SET snapshot_json = excluded.snapshot_json
        """, (student, subject_id, snapshot["day"], json.dumps(snapshot, ensure_ascii=False)))


def _card(snapshot):
    return {key: snapshot[key] for key in ("day", "revision", "available_minutes", "items")}


def _agenda_rows(db, student, subject_id, day):
    return [dict(row) for row in db.execute("""
        SELECT id, title, source, layer, basis, knowledge_id, scheduled_date, duration_minutes, status
        FROM agenda_tasks WHERE student_id = ? AND subject_id = ?
          AND (status = 'open' OR (status = 'done' AND scheduled_date = ?))
        ORDER BY scheduled_date, created_at, id
        """, (student, subject_id, day))]


def _duplicates(rows, items):
    return [row for row in rows if row["status"] == "open"] + items


def _route_inputs(db, student, subject_id, profile_minutes):
    current = _current(db, student, subject_id)
    if not current:
        return profile_minutes, [], None
    route = json.loads(current["payload_json"])
    statuses = dict(db.execute("""
        SELECT id, status FROM agenda_tasks
        WHERE student_id = ? AND subject_id = ? AND id IN (SELECT value FROM json_each(?))
        """, (student, subject_id, current["task_ids_json"])))
    next_milestone = next((milestone for task_id, milestone in zip(
        json.loads(current["task_ids_json"]), route["draft"]["milestones"],
    ) if statuses.get(task_id) == "open"), None)
    active = [item["knowledge_id"] for item in next_milestone["items"]] if next_milestone else []
    return route["state"]["daily_minutes"], active, route["state"]["language"]


def _live_reason(db, student, subject_id, item, rows, duplicates, as_of):
    if not db.execute("SELECT 1 FROM knowledge_points WHERE id = ? AND student_id = ? AND subject_id = ?",
                      (item["knowledge_id"], student, subject_id)).fetchone():
        return "knowledge_point_removed"
    if item["review"] and not _current_items(db, student, subject_id, [item["review"]], as_of):
        return "stale_review"
    if original := item["reschedule_task_id"]:
        yesterday = (as_of.astimezone().date() - timedelta(days=1)).isoformat()
        if not any(row["id"] == original and row["status"] == "open" and row["scheduled_date"] == yesterday
                   and _identity(row) == _identity(item) for row in rows):
            return "original_task_changed"
    if _duplicate(item, duplicates):
        return "duplicate_open_task"
    return None


class SpaceDailyTasks:
    def __init__(self, service):
        self.service = service
        self.store = service.store
        self.jobs: dict[tuple[str, str], asyncio.Task] = {}
        self.queued: dict[tuple[str, str], dict[str, tuple[str | None, str | None]]] = {}

    def open(self, student_id, subject_id, language):
        day = _clock().astimezone().date().isoformat()
        with self.store.connection() as db:
            snapshot = _snapshot(db, student_id, subject_id, day)
            if snapshot.get("language") != language:
                db.execute("BEGIN IMMEDIATE")
                snapshot = _snapshot(db, student_id, subject_id, day)
            if not owned_subject(db, student_id, subject_id):
                raise HTTPException(404, "学习空间不存在。")
            if snapshot.get("language") != language:
                snapshot["language"] = language
                _save(db, student_id, subject_id, snapshot)
        if "open" not in snapshot["events"]:
            self.schedule(student_id, subject_id, "open", language)
        return _card(snapshot)

    def schedule(self, student_id, subject_id, event, language=None, *, conversation_id=None):
        if self.service.closing:
            return
        scope = (student_id, subject_id)
        self.queued.setdefault(scope, {})[event] = (language, conversation_id)
        if scope not in self.jobs:
            self.jobs[scope] = self.service._spawn_background(self._run(scope))

    def conversation_event(self, student_id, conversation_id, event):
        with self.store.connection() as db:
            row = db.execute("""
                SELECT s.id FROM conversations c
                JOIN subjects s ON s.id = c.subject_id AND s.student_id = c.student_id
                WHERE c.id = ? AND c.student_id = ?
                """, (conversation_id, student_id)).fetchone()
        if row:
            self.schedule(student_id, row["id"], event, conversation_id=conversation_id)

    def _milestone_events(self):
        today = _clock().astimezone().date()
        latest = today + timedelta(days=2)
        with self.store.connection() as db:
            if not db.execute("SELECT 1 FROM sqlite_master WHERE name = 'agenda_tasks'").fetchone():
                return []
            return db.execute("""
                SELECT r.student_id, r.subject_id, t.id FROM space_routes r, json_each(r.task_ids_json) ids
                JOIN agenda_tasks t ON t.id = ids.value AND t.student_id = r.student_id AND t.subject_id = r.subject_id
                WHERE r.superseded_at IS NULL AND t.source = ? AND t.status = 'open'
                  AND t.deadline_date BETWEEN ? AND ?
                """, (agenda.ROUTE_MILESTONE_SOURCE, today.isoformat(), latest.isoformat())).fetchall()

    async def watch_milestones(self):
        while not self.service.closing:
            try:
                for row in self._milestone_events():
                    self.schedule(row["student_id"], row["subject_id"], f'milestone:{row["id"]}')
            except Exception:
                logger.exception("Could not check for approaching learning milestones")
            await asyncio.sleep(60)

    async def _run(self, scope):
        try:
            while events := self.queued.pop(scope, {}):
                try:
                    await self._generate(*scope, events)
                except Exception:
                    logger.exception("Could not prepare daily tasks for %s", scope[1])
        finally:
            self.jobs.pop(scope, None)

    def _profile_minutes(self, student):
        return _profile_time(self.store.agent_notes(student).get("user", ""))[1]

    async def _model(self, main_id, slots, language, *, review=False):
        try:
            model = self.service._open_conversation_model(main_id)
            if review:
                model = self.service._background_model(model)
            return await asyncio.wait_for(self.service._complete_json(
                model, daily_task_messages(slots, language, review=review), main_id, None,
                "daily_task_review" if review else "daily_tasks",
            ), timeout=60)
        except Exception:
            logger.warning("Daily task %s model failed for %s", "audit" if review else "generation", main_id)
            return None

    async def _generate(self, student, subject_id, events):
        as_of = _clock()
        today = as_of.astimezone().date()
        day, yesterday = today.isoformat(), (today - timedelta(days=1)).isoformat()
        agenda.ensure(self.store)
        profile_minutes = self._profile_minutes(student)
        with self.store.connection() as db:
            subject = owned_subject(db, student, subject_id)
            if not subject or not subject["main_conversation_id"]:
                return
            main_id = subject["main_conversation_id"]
            snapshot = _snapshot(db, student, subject_id, day)
            events = {key: value for key, value in events.items() if key not in snapshot["events"]}
            if not events:
                return
            budget, route_ids, route_language = _route_inputs(db, student, subject_id, profile_minutes)
            if not budget:
                return
            rows = _agenda_rows(db, student, subject_id, day)
            past = {item.get("agenda_task_id"): item for item in _snapshot(db, student, subject_id, yesterday)["items"]}
            missed = {row["id"]: past.get(row["id"]) for row in rows if row["status"] == "open"
                      and row["scheduled_date"] == yesterday and _identity(row)[0] in LAYER_LIMITS}
            quiz_points = {row["knowledge_id"] for key in events if key.startswith("quiz:")
                           for row in db.execute("""
                               SELECT l.knowledge_id FROM knowledge_quiz_links l
                               JOIN knowledge_points p ON p.id = l.knowledge_id
                               WHERE l.attempt_id = ? AND p.student_id = ? AND p.subject_id = ?
                               """, (key[5:], student, subject_id))}
        points = subject_knowledge_mastery(self.store, student, subject_id, as_of=as_of) or []
        if not points:
            return
        thread_ids = {value[1] for key, value in events.items() if key.startswith("thread:")}
        route_order = {key: index for index, key in enumerate(route_ids)}
        points.sort(key=lambda point: (
            not (point["id"] in quiz_points or thread_ids.intersection(point["thread_ids"])),
            route_order.get(point["id"], len(route_order)),
        ))
        language = next((value[0] for value in events.values() if value[0]), None)
        language = language or route_language or snapshot.get("language") or "zh"
        reviews = due_for_space(self.store, student, subject_id, main_id, as_of=as_of)
        prior = snapshot["items"]
        slots = plan_slots({point["id"]: point for point in points}, reviews, route_ids, missed, rows,
                           prior, budget, day, english=language == "en")
        accepted, discarded = await self._fill(main_id, slots, _duplicates(rows, prior),
                                               _minutes_left(rows, prior, budget, day), language)
        self._publish(student, subject_id, day, set(events), accepted, discarded)

    async def _fill(self, main_id, slots, existing, minutes, language):
        if not slots:
            return [], []
        reused, fresh = [], []
        for slot in slots:
            if slot.previous_content:
                candidate = {**slot.previous_content, "id": slot.id, "basis": slot.knowledge_id}
                if isinstance(_read_content(slot, candidate), dict):
                    reused.append(candidate)
                    continue
            fresh.append(slot)
        raw = await self._model(main_id, [_model_slot(slot) for slot in fresh], language) if fresh else None
        generated = raw.get("items") if isinstance(raw, dict) else None
        accepted, retry, discarded = audit(slots, {
            "items": reused + (generated if isinstance(generated, list) else []),
        }, existing, minutes)
        if retry:
            repair = [slot for slot in slots if slot.id in retry]
            reviewed = await self._model(main_id, [
                {**_model_slot(slot), **retry[slot.id]} for slot in repair
            ], language, review=True)
            remaining = minutes - sum(item["duration_minutes"] for item in accepted)
            repaired, failed, dropped = audit(repair, reviewed, existing + accepted, remaining)
            accepted.extend(repaired)
            discarded.extend(dropped)
            discarded.extend((key, f'review_failed:{retry[key]["reason"]}:{info["reason"]}')
                             for key, info in failed.items())
        return accepted, discarded

    def _publish(self, student, subject_id, day, events, items, discarded):
        as_of = _clock()
        if as_of.astimezone().date().isoformat() != day:
            return
        profile_minutes = self._profile_minutes(student)
        with self.store.connection() as db:
            db.execute("BEGIN IMMEDIATE")
            if not owned_subject(db, student, subject_id):
                return
            snapshot = _snapshot(db, student, subject_id, day)
            if events.issubset(snapshot["events"]):
                return
            budget, _, _ = _route_inputs(db, student, subject_id, profile_minutes)
            budget = budget or 0
            rows = _agenda_rows(db, student, subject_id, day)
            prior = snapshot["items"]
            counts = _layer_counts(prior)
            left = _minutes_left(rows, prior, budget, day)
            valid = []
            for item in items:
                layer = item["layer"]
                reason = _live_reason(db, student, subject_id, item, rows, _duplicates(rows, prior + valid), as_of)
                if not reason and counts[layer] >= LAYER_LIMITS[layer]:
                    reason = "layer_limit"
                if not reason and item["duration_minutes"] > left:
                    reason = "over_budget"
                if reason:
                    discarded.append((item["id"], reason))
                    continue
                valid.append(item)
                counts[layer] += 1
                left -= item["duration_minutes"]
            if valid or budget != snapshot["available_minutes"]:
                snapshot["revision"] += 1
            snapshot["available_minutes"] = budget
            snapshot["items"].extend(valid)
            snapshot["events"] = sorted(set(snapshot["events"]) | events)
            snapshot["discarded"].extend(discarded)
            _save(db, student, subject_id, snapshot)
        if discarded:
            logger.info("Daily task audit discarded items for %s on %s: %s", subject_id, day, discarded)

    def confirm(self, student, subject_id, day: date, revision, selected_ids):
        as_of = _clock()
        day = day.isoformat()
        agenda.ensure(self.store)
        profile_minutes = self._profile_minutes(student)
        with self.store.connection() as db:
            db.execute("BEGIN IMMEDIATE")
            if not owned_subject(db, student, subject_id):
                raise HTTPException(404, "学习空间不存在。")
            if day != as_of.astimezone().date().isoformat():
                raise HTTPException(409, "今日任务日期已变化。")
            snapshot = _snapshot(db, student, subject_id, day)
            selected = set(selected_ids)
            by_id = {item["id"]: item for item in snapshot["items"]}
            if not selected or len(selected) != len(selected_ids) or not selected <= by_id.keys():
                raise HTTPException(422, "请选择此批任务中的有效条目。")
            if all(by_id[key]["status"] == "confirmed" for key in selected):
                return _card(snapshot)
            if revision != snapshot["revision"] or any(by_id[key]["status"] != "pending" for key in selected):
                raise HTTPException(409, "今日任务草稿已变化。")
            chosen = [item for item in snapshot["items"] if item["id"] in selected]
            budget, _, _ = _route_inputs(db, student, subject_id, profile_minutes)
            rows = _agenda_rows(db, student, subject_id, day)
            if sum(item["duration_minutes"] for item in chosen) > _minutes_left(rows, [], budget or 0, day):
                raise HTTPException(409, "可用学习时长已变化。")
            for item in chosen:
                if _live_reason(db, student, subject_id, item, rows, _duplicates(rows, []), as_of):
                    raise HTTPException(409, "所选任务的依据或日程已变化。")
                if original := item["reschedule_task_id"]:
                    agenda.update(db, student, original, {"status": "cancelled"})
                review = item["review"]
                task = agenda.insert(db, student, {
                    "title": item["title"], "notes": item["completion_standard"], "subject_id": subject_id,
                    "layer": item["layer"], "basis": item["basis"], "knowledge_id": item["knowledge_id"],
                    "scheduled_date": day, "duration_minutes": item["duration_minutes"],
                    "source": agenda.KNOWLEDGE_REVIEW_SOURCE if review else agenda.DAILY_TASK_SOURCE,
                    "review_step": review["review_step"] if review else None,
                })
                item.update(status="confirmed", agenda_task_id=task["id"])
            for item in snapshot["items"]:
                if item["status"] == "pending":
                    item["status"] = "excluded"
            snapshot["available_minutes"] = budget
            snapshot["revision"] += 1
            _save(db, student, subject_id, snapshot)
            return _card(snapshot)


def _model_slot(slot):
    fields = asdict(slot)
    return {key: fields[key] for key in ("id", "layer", "knowledge_id", "name", "description", "level",
                                         "duration_minutes", "difficulty", "basis")}
