"""Build and confirm an evidence-based route for a space's confirmed outline."""

import asyncio
import json
import logging
import re
import unicodedata
from collections import defaultdict
from datetime import date, timedelta
from decimal import Decimal

from fastapi import HTTPException

from app.agenda import store as agenda
from app.agents.llm import ProviderError
from app.chat.agent import route_planning_messages
from app.learner.outline import outline_confirmed_event
from app.learner.query import subject_knowledge_mastery
from app.memory.curated import GOALS_AND_HABITS, PROFILE_PREFIX_RE, split_entries
from app.memory.store import new_id, now

logger = logging.getLogger(__name__)
HIGH_CONFIDENCE = 0.75
MAX_POINT_MINUTES = 720
MAX_DAILY_MINUTES = 24 * 60
ROUTE_REQUEST = re.compile(
    r"(?:生成|制定|规划|重做|调整|更新|安排).{0,16}路线"
    r"|^(?:学习路线|路线规划)[。.!！]?$"
    r"|\b(?:generate|create|build|plan|make|revise|update)\b.{0,65}\b(?:learning (?:route|path)|study route|roadmap)\b",
    re.I,
)
YES = re.compile(r"(?:好(?:的|啊)?|是(?:的)?|可以|要|生成吧|行|yes(?: please)?|sure|okay|ok|go ahead)[.!。！\s]*", re.I)
ROUTE_CONFIRM = re.compile(
    r"(?:确认|同意|保存).{0,12}(?:路线|里程碑)|(?:路线|里程碑).{0,12}(?:写入|加入|排进).{0,8}日程"
    r"|\b(?:confirm|accept|save|schedule|add)\b.{0,30}\b(?:route|milestones?)\b",
    re.I,
)
DATE = re.compile(r"(?<!\d)(\d{4})\s*[-/年]\s*(\d{1,2})\s*[-/月]\s*(\d{1,2})(?:日|号)?(?!\d)")
DAILY = re.compile(r"每天|每日|每晚|一天|daily|nightly|(?:each|every|per|a)\s+(?:day|evening)\b", re.I)
LIMITED_DAYS = re.compile(r"每周|周末|工作日|星期[一二三四五六日天]|weekly|weekends?|weekdays?", re.I)
RELATIVE_DAY = r"今天|明天|(?<!大)后天|today\b|tomorrow\b"
RELATIVE_TARGET = re.compile(
    rf"(?:^|[，,。;；])\s*({RELATIVE_DAY})\s*(?=$|[，,。!！.;；])"
    rf"|(?:目标日期|截止(?:日期)?|完成日期|target date|deadline|\bby|\bdue)"
    rf"\s*(?:(?:是|为|定在|在|on\b|is\b)\s*)?[:=]?\s*({RELATIVE_DAY})"
    rf"|({RELATIVE_DAY})\s*(?:之前|前|完成|结束)",
    re.I,
)
TIME = re.compile(
    r"(?<![\d.])(?:(\d+(?:\.\d+)?)\s*(?:个?小时|hours?\b|hrs?\b|h\b)"
    r"(?:\s*(?:and\s+)?(\d+)\s*(?:分钟|分(?!钟)|minutes?\b|mins?\b|m\b))?"
    r"|(\d+)\s*(?:分钟|分(?!钟)|minutes?\b|mins?\b|m\b)"
    r"|(半(?:个)?小时|an hour\b|half an hour\b))", re.I,
)
PROFILE_TIME = re.compile(r"(?:可用时间|学习时间|Available (?:study )?time)\s*:\s*", re.I)
PROMPTS = {
    "outline": ("请先确认学习大纲，再生成学习路线。", "Confirm your outline to start planning a learning route."),
    "both": ("你的目标日期和每天可用的学习时长是多少？例如 2027-01-15，每天 45 分钟。",
             "What is your target date and how much study time do you have each day? For example, 2027-01-15 and 45 minutes per day."),
    "date": ("你希望哪天完成这条学习路线？请输入有效的目标日期（YYYY-MM-DD）。",
             "When do you want to finish this route? Enter a valid target date (YYYY-MM-DD)."),
    "minutes": ("你每天可以学习多长时间？例如每天 45 分钟。", "How much time can you study each day? For example, 45 minutes."),
    "ready": ("学习路线草稿已生成，请查看里程碑后确认。", "Review the milestones in your learning route draft before confirming."),
    "short": ("目标日期前的学习时间不足。请查看取舍建议，或调整目标日期。",
              "There is not enough study time before the target date. Review the suggested trade-offs or change the target date."),
    "failed": ("学习路线生成失败，请重试。", "Could not generate the learning route. Please try again."),
    "confirm": ("请在路线草稿上确认，里程碑会随路线加入日程。", "Confirm on the route draft to add its milestones to your agenda."),
}


def _today() -> date:
    return date.today()


def validate_graph(raw, points: list[dict]) -> list[dict]:
    """Reject the entire response if it is incomplete or refers to an invalid graph."""
    ids = [point["id"] for point in points]
    expected = set(ids)
    entries = raw.get("points") if isinstance(raw, dict) else None
    if not expected or not isinstance(entries, list) or len(entries) != len(ids):
        raise ValueError("The route graph must include every confirmed point once.")
    graph = {}
    for entry in entries:
        if not isinstance(entry, dict):
            raise ValueError("Invalid route graph entry.")
        point_id, prerequisites, minutes = (entry.get(key) for key in ("id", "prerequisite_ids", "minutes"))
        if (not isinstance(point_id, str) or point_id not in expected or point_id in graph
                or not isinstance(prerequisites, list)
                or any(not isinstance(item, str) or item not in expected for item in prerequisites)
                or len(set(prerequisites)) != len(prerequisites)
                or type(minutes) is not int or not 5 <= minutes <= MAX_POINT_MINUTES):
            raise ValueError("Invalid point, prerequisite, or duration.")
        graph[point_id] = {"id": point_id, "prerequisite_ids": prerequisites, "minutes": minutes}

    ordered, visited = [], set()
    while len(ordered) < len(ids):
        picked = next((key for key in ids if key not in visited
                       and visited.issuperset(graph[key]["prerequisite_ids"])), None)
        if picked is None:
            raise ValueError("The route prerequisite graph is cyclic.")
        visited.add(picked)
        ordered.append(graph[picked])
    return ordered


def _review_only(point: dict) -> bool:
    return point["level"] == "mastered" and point["confidence"] >= HIGH_CONFIDENCE


def _candidates(state: dict) -> list[dict]:
    prerequisites = {item for node in state["graph"] for item in node["prerequisite_ids"]}
    suggestions = []
    for node in state["graph"]:
        if node["id"] in state["completed_ids"]:
            continue
        point = state["points"][node["id"]]
        review = _review_only(point)
        minutes = min(15, node["minutes"]) if review else node["minutes"]
        reason = ("prerequisite" if point["id"] in prerequisites else "weak" if point["level"] == "unmastered"
                  else "optional_review" if review else "leaf")
        kind = "compress" if reason in {"prerequisite", "weak"} else "drop"
        saved = minutes if kind == "drop" else minutes - max(5, (minutes + 1) // 2)
        if saved:
            suggestions.append({
                "knowledge_id": point["id"], "name": point["name"], "kind": kind, "reason": reason,
                "saved_minutes": saved,
                "decision": state["decisions"].get(point["id"], "pending"),
            })
    rank = {"optional_review": 0, "leaf": 1, "prerequisite": 2, "weak": 3}
    return sorted(suggestions, key=lambda item: (rank[item["reason"]], -item["saved_minutes"]))


def calculate_route(state: dict, today: date) -> dict:
    """Pack ordered effort into daily slots, closing milestones at the last completion of each week."""
    points = state["points"]
    candidates = _candidates(state)
    cuts = {item["knowledge_id"]: item["saved_minutes"] for item in candidates if item["decision"] == "accepted"}
    items = []
    for node in state["graph"]:
        if node["id"] in state["completed_ids"]:
            continue
        point = points[node["id"]]
        review = _review_only(point)
        minutes = (min(15, node["minutes"]) if review else node["minutes"]) - cuts.get(point["id"], 0)
        if minutes:
            items.append({
                "knowledge_id": point["id"], "name": point["name"], "activity": "review" if review else "learn",
                "minutes": minutes, "prerequisites": [points[key]["name"] for key in node["prerequisite_ids"]],
                "level": point["level"], "compressed": point["id"] in cuts,
            })
    total = sum(item["minutes"] for item in items)
    target = date.fromisoformat(state["target_date"])
    daily = state["daily_minutes"]
    capacity = max(0, (target - today).days + 1) * daily
    shortfall = max(0, total - capacity)
    cursor = max(0, capacity - total)
    weeks: dict[int, list] = defaultdict(list)
    unscheduled = []
    for item in items:
        cursor += item["minutes"]
        if cursor > capacity:
            unscheduled.append(item)
            continue
        offset = (cursor - 1) // daily
        weeks[offset // 7].append(((today + timedelta(days=offset)).isoformat(), item))
    milestones = []
    for numbered, entries in enumerate(weeks.values(), 1):
        grouped = [item for _, item in entries]
        milestones.append({
            "number": numbered, "date": entries[-1][0], "items": grouped,
            "minutes": sum(item["minutes"] for item in grouped),
        })
    return {
        "id": state["id"], "revision": state["revision"], "status": "draft",
        "target_date": state["target_date"], "daily_minutes": daily, "total_minutes": total,
        "shortfall_minutes": shortfall, "milestones": milestones, "unscheduled": unscheduled,
        "suggestions": [item for item in candidates if shortfall or item["decision"] != "pending"],
        "adjustment_reasons": state["adjustment_reasons"],
    }


def _target(text: str, today: date) -> date | None:
    dates = set()
    for parts in DATE.findall(text):
        try:
            dates.add(date(*map(int, parts)))
        except ValueError:
            return None
    relative = {"今天": 0, "today": 0, "明天": 1, "tomorrow": 1, "后天": 2}
    text = re.sub(r"\b(?:the )?day after tomorrow\b", "后天", text, flags=re.I)
    for match in RELATIVE_TARGET.finditer(text):
        label = next(group for group in match.groups() if group)
        dates.add(today + timedelta(days=relative[label.lower()]))
    return next(iter(dates)) if len(dates) == 1 and min(dates) >= today else None


def _minutes(text: str) -> int | None:
    matches = list(TIME.finditer(text))
    if len(matches) != 1 or LIMITED_DAYS.search(text):
        return None
    match = matches[0]
    if re.search(r"(?:[-−]\s*|\d\s*(?:到|至|~|–|—|\bor\b|\bto\b)\s*)$", text[:match.start()], re.I):
        return None
    bare = re.sub(r"^(?:约|大约|大概|差不多|about\b|around\b)\s*", "", text.strip(" .。!！"), flags=re.I)
    if not (DAILY.search(text) or TIME.fullmatch(bare)):
        return None
    hours, extra, minutes, phrase = match.groups()
    if len(hours or "") > 7 or any(len(number or "") > 4 for number in (extra, minutes)):
        return None
    if phrase:
        return 60 if phrase.lower() == "an hour" else 30
    value = Decimal(hours or "0") * 60 + int(extra or minutes or 0)
    return int(value) if 1 <= value <= MAX_DAILY_MINUTES and value == int(value) else None


def _profile_time(notes: str) -> tuple[str | None, int | None]:
    for entry in reversed(split_entries(notes)):
        normalized = unicodedata.normalize("NFKC", entry)
        prefix = PROFILE_PREFIX_RE.match(normalized)
        if prefix and prefix[1] in {GOALS_AND_HABITS, "context", "activity"}:
            field = PROFILE_TIME.match(normalized, prefix.end())
            if field and (minutes := _minutes(normalized[field.end():])) is not None:
                return entry, minutes
    return None, None


def _points(store, student_id: str, subject_id: str, event: dict) -> dict:
    current = {item["id"]: item for item in subject_knowledge_mastery(store, student_id, subject_id) or []}
    return {
        key: {field: current[key][field] for field in ("id", "name", "description", "level", "confidence")}
        for key in event["knowledge_ids"] if key in current
    }


def _current(db, student_id: str, subject_id: str):
    return db.execute("""
        SELECT * FROM space_routes WHERE student_id = ? AND subject_id = ? AND superseded_at IS NULL
    """, (student_id, subject_id)).fetchone()


def _state(points, graph, target_date, daily_minutes, base_id, language, *, reasons=(), completed_ids=()) -> dict:
    return {
        "id": new_id("route"), "revision": 1, "base_id": base_id, "points": points, "graph": graph,
        "target_date": target_date, "daily_minutes": daily_minutes, "language": language,
        "adjustment_reasons": list(reasons), "decisions": {}, "completed_ids": list(completed_ids),
    }


def _previous_reply(history, user_row) -> dict:
    for row in reversed(history):
        if (row["role"] == "assistant" and row["reply_to"] != user_row["id"]
                and row["kind"] == "text" and row["status"] == "complete"):
            meta = json.loads(row["meta_json"])
            if not meta.get("space_outline_card") and not meta.get("system_event"):
                return meta
    return {}


class SpaceRoutes:
    def __init__(self, service):
        self.service = service
        self.store = service.store

    async def turn(self, student_id: str, subject_id: str, conversation_id: str, user_row, history: list,
                   assistant_id: str, mode: str | None) -> tuple[str, dict] | None:
        saved = self.store.message_meta(assistant_id)
        if "route_reply" in saved:
            return saved["route_reply"], {}
        prior_reply = _previous_reply(history, user_row)
        previous = prior_reply.get("route_input")
        event = outline_confirmed_event(self.store, student_id, subject_id)
        text = unicodedata.normalize("NFKC", user_row["content"]).strip()
        today = _today()
        target, supplied_minutes = _target(text, today), _minutes(text)
        if previous and target and supplied_minutes is None and DATE.search(text):
            supplied_minutes = _minutes(DATE.sub("", text).strip(" ，,。"))
        first_after_outline = event and not any(
            row["role"] == "user" and row["seq"] < user_row["seq"] and row["created_at"] >= event["confirmed_at"]
            and not json.loads(row["meta_json"]).get("system_event") for row in history
        )
        say_yes = YES.fullmatch(text)
        confirm = (event and ROUTE_CONFIRM.search(text)
                   or prior_reply.get("route_draft", {}).get("status") == "draft" and say_yes)
        requested = mode == "plan" or ROUTE_REQUEST.search(text) or (first_after_outline and say_yes)
        if not (confirm or requested or previous and (target or supplied_minutes or DATE.search(text) or DAILY.search(text))):
            return None
        previous = previous or {}
        language = "zh" if re.search(r"[\u3400-\u9fff]", text) else (
            previous.get("language", "zh") if re.fullmatch(r"[\d./\-:\s]+", text) else "en"
        )

        def reply(key: str, **meta) -> tuple[str, dict]:
            message = PROMPTS[key][language == "en"]
            return message, {"route_reply": message, **meta}

        if not event or not (points := _points(self.store, student_id, subject_id, event)):
            return reply("outline")
        if confirm:
            return reply("confirm")
        entry, profile_minutes = _profile_time(self.store.agent_notes(student_id).get("user", ""))
        minutes = supplied_minutes or (None if DAILY.search(text) else previous.get("daily_minutes") or profile_minutes)
        if supplied_minutes is not None and supplied_minutes != profile_minutes:
            await self.service.write_curated(
                self.store.apply_agent_memory, student_id, "patch" if entry else "add", "user",
                f"[{GOALS_AND_HABITS}] 可用时间：每天 {supplied_minutes} 分钟", entry,
                self.service._agent_flag("memory_write_approval"), conversation_id=conversation_id, message_id=assistant_id,
            )
        prior_target = previous.get("target_date")
        if target is None and not DATE.search(text) and prior_target and date.fromisoformat(prior_target) >= today:
            target = date.fromisoformat(prior_target)
        if not (target and minutes):
            missing = "both" if not target and not minutes else "date" if not target else "minutes"
            return reply(missing, route_input={
                "target_date": target.isoformat() if target else None, "daily_minutes": minutes, "language": language,
            })
        with self.store.connection() as db:
            base = _current(db, student_id, subject_id)
        try:
            task = self.service._spawn_background(self.service._complete_json(
                self.service._open_conversation_model(conversation_id),
                route_planning_messages(list(points.values())), conversation_id, assistant_id, "route-planning",
            ))
            raw = await asyncio.wait_for(task, timeout=90)
            graph = validate_graph(raw, list(points.values()))
        except (ValueError, TimeoutError, ProviderError) as exc:
            logger.warning("Route planning failed for space %s: %s", subject_id, type(exc).__name__)
            raise ProviderError(502, PROMPTS["failed"][language == "en"]) from exc
        state = _state(points, graph, target.isoformat(), minutes, base["id"] if base else None, language)
        draft = calculate_route(state, today)
        return reply("short" if draft["shortfall_minutes"] else "ready", route_state=state, route_draft=draft)

    def adjustment(self, student_id: str, subject_id: str, conversation_id: str) -> dict:
        today = _today()
        with self.store.connection() as db:
            current = _current(db, student_id, subject_id)
            if not current or db.execute("""
                SELECT 1 FROM conversation_messages
                WHERE conversation_id = ? AND status = 'complete'
                AND json_extract(meta_json, '$.route_state.base_id') = ?
                AND json_extract(meta_json, '$.route_draft.status') = 'draft'
                AND json_array_length(meta_json, '$.route_draft.adjustment_reasons') > 0
            """, (conversation_id, current["id"])).fetchone():
                return {}
            task_ids = json.loads(current["task_ids_json"])
            tasks = {row["id"]: row for row in db.execute("""
                SELECT id, deadline_date, status FROM agenda_tasks
                WHERE student_id = ? AND subject_id = ? AND source = ?
                AND id IN (SELECT value FROM json_each(?))
            """, (student_id, subject_id, agenda.ROUTE_MILESTONE_SOURCE, json.dumps(task_ids)))}
        missed = any(task["status"] == "open" and task["deadline_date"]
                     and task["deadline_date"] < today.isoformat() for task in tasks.values())
        snapshot = json.loads(current["payload_json"])
        previous = snapshot["state"]
        event = outline_confirmed_event(self.store, student_id, subject_id)
        points = _points(self.store, student_id, subject_id, event) if event else {}
        if set(points) != set(previous["points"]):
            return {}
        changed = {
            key for key, point in points.items()
            if _review_only(point) != _review_only(previous["points"][key])
            or point["level"] != previous["points"][key]["level"] and point["level"] != "insufficient_evidence"
        }
        reasons = [key for key, needed in (("mastery_changed", bool(changed)), ("milestone_missed", missed)) if needed]
        if not reasons:
            return {}
        completed = set(previous.get("completed_ids", ()))
        for task_id, milestone in zip(task_ids, snapshot["draft"]["milestones"]):
            if task_id in tasks and tasks[task_id]["status"] == "done":
                completed.update(item["knowledge_id"] for item in milestone["items"])
        state = _state(points, previous["graph"], current["target_date"], previous["daily_minutes"], current["id"],
                       previous["language"], reasons=reasons, completed_ids=sorted(completed - changed))
        previous_kinds = {item["knowledge_id"]: item["kind"] for item in _candidates(previous)}
        state["decisions"] = {
            item["knowledge_id"]: previous["decisions"][item["knowledge_id"]]
            for item in _candidates(state) if item["knowledge_id"] in previous["decisions"]
            and item["kind"] == previous_kinds.get(item["knowledge_id"])
        }
        return {"route_state": state, "route_draft": calculate_route(state, today)}


def decide_route(store, student_id: str, conversation_id: str, message_id: str, decision) -> dict:
    today = _today()
    if decision.action == "confirm":
        agenda.ensure(store)
    with store.connection() as db:
        db.execute("BEGIN IMMEDIATE")
        row = db.execute("""
            SELECT m.meta_json, m.status, c.subject_id, o.payload_json
            FROM conversation_messages m JOIN conversations c ON c.id = m.conversation_id
            JOIN subjects s ON s.id = c.subject_id AND s.student_id = c.student_id AND s.main_conversation_id = c.id
            JOIN space_outlines o ON o.subject_id = s.id AND o.confirmed_at IS NOT NULL
            WHERE m.id = ? AND c.id = ? AND c.student_id = ? AND c.kind = 'main' AND m.role = 'assistant'
        """, (message_id, conversation_id, student_id)).fetchone()
        meta = json.loads(row["meta_json"]) if row else {}
        if not (draft := meta.get("route_draft")):
            raise HTTPException(404, "学习路线草稿不存在。")
        if row["status"] != "complete":
            raise HTTPException(409, "请等路线草稿生成完毕。")
        if draft["status"] == "confirmed" and decision.action == "confirm":
            return draft
        state = meta["route_state"]
        subject_id = row["subject_id"]
        current = _current(db, student_id, subject_id)
        if (draft["status"] != "draft" or state["revision"] != decision.revision
                or state["base_id"] != (current["id"] if current else None)):
            raise HTTPException(409, "学习路线已更新，请重新生成或打开最新草稿。")
        live = {item[0] for item in db.execute(
            "SELECT id FROM knowledge_points WHERE student_id = ? AND subject_id = ?", (student_id, subject_id))}
        outline_ids = json.loads(row["payload_json"])["confirmation_event"]["knowledge_ids"]
        if set(state["points"]) != live.intersection(outline_ids):
            raise HTTPException(409, "已确认的知识点有变更，请重新生成路线。")
        if decision.action == "target":
            if date.fromisoformat(decision.target_date) < today:
                raise HTTPException(422, "目标日期须为今天或未来。")
            state["target_date"] = decision.target_date
        elif decision.action == "tradeoff":
            if not any(item["knowledge_id"] == decision.knowledge_id for item in draft["suggestions"]):
                raise HTTPException(422, "取舍建议不属于该草稿。")
            state["decisions"][decision.knowledge_id] = "accepted" if decision.accept else "rejected"

        state["revision"] += 1
        calculated = calculate_route(state, today)
        if decision.action == "confirm":
            if (calculated["shortfall_minutes"] or date.fromisoformat(state["target_date"]) < today
                    or calculated["milestones"] != draft["milestones"]):
                raise HTTPException(409, "请先重新计算路线并确保在目标日期前完成。")
            timestamp = now()
            if current:
                agenda.retire_route_milestones(db, student_id, subject_id, json.loads(current["task_ids_json"]))
                db.execute("UPDATE space_routes SET superseded_at = ? WHERE id = ?", (timestamp, current["id"]))
            tasks = agenda.insert_route_milestones(db, student_id, subject_id, calculated["milestones"], state["language"])
            calculated["status"] = "confirmed"
            db.execute("""
                INSERT INTO space_routes (id, student_id, subject_id, target_date, payload_json, task_ids_json, confirmed_at)
                VALUES (?, ?, ?, ?, ?, ?, ?)
            """, (state["id"], student_id, subject_id, state["target_date"],
                  json.dumps({"state": state, "draft": calculated}, ensure_ascii=False), json.dumps(tasks), timestamp))
        meta.update(route_state=state, route_draft=calculated)
        db.execute("UPDATE conversation_messages SET meta_json = ?, updated_at = ? WHERE id = ?",
                   (json.dumps(meta, ensure_ascii=False), now(), message_id))
        return calculated
