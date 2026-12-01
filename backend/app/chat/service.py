"""One in-flight generation per conversation, streamed to the client as Server-Sent Events.

Message lifecycle:
- The user message is stored before the model is called, so a failure never loses the input.
- The assistant reply starts as `streaming` and ends as exactly one of:
  `complete`  - the model finished; full text stored.
  `cancelled` - explicitly stopped by the user; disconnecting only detaches the reader.
  `failed`    - the provider failed; partial text (if any) and the error are stored, excluded from model history.
- Retrying (same client_request_id) or regenerating replaces the previous reply to that user message.
- Learning analysis runs after the reply completes. It cannot alter the reply, and it runs at most once per user message.
"""

import asyncio
import json
import re
import logging
import time
from collections.abc import AsyncIterator, Callable
from datetime import datetime, timedelta, timezone
from sqlite3 import Row

from app.agent_tools import (
    DEFINITIONS, NEEDS_APPROVAL, SPACE_MEMORY_TOOL, parse_arguments, preflight_blacklist, run as run_tool, workspace_of,
)
from app.agent_tools.guard import ToolError
from app.agent_tools import skill_manage
from app.agent_tools.cheatsheet_tool import TOOL_NAME as CHEATSHEET_TOOL
from app.agent_tools.run_code import TOOL_NAME as RUN_CODE_TOOL
from app.agents.llm import ChatCompletionsChat, ChatModel, ProviderError
from app.chat.agent import (
    PROPOSE_REVIEW_DEFINITION, PROPOSE_REVIEW_TOOL, SUMMARY_SECTIONS,
    active_exercise, analysis_messages, chat_messages, compact_tool_results,
    compress_history_messages, compression_transcript, context_budget, context_window, deterministic_compress_fallback,
    dialogue, estimate_context_tokens, format_context_summary, instruct_memory_messages,
    promotion_messages, resolution_messages, review_messages, space_merge_messages, space_review_messages, summary_covers,
    turn_sequences, validate_analysis, validate_resolution,
)
from app.chat.store import (
    ChatStore, INTERRUPTED, PROPOSAL_TASK_PREFIX, is_system_event, is_system_event_row, learner_rows,
)
from app.chat.attachments import attachment_query, prepare_attachment_history
from app.chat.plan import PlanStore, brief
from app.chat.checkpoints import MAX_TOOL_ROUNDS, resume_state
from app.chat import research
from app.chat.usage import normalize_usage
from app.chat.streaming import StreamStore
from app.chat.schemas import DispatchThread, ProposeThreads, ReportProgress
from app.chat.playgrounds import PlaygroundStore, seal_cards
from app.chat.quizzes import QuizStore, guard_gaps
from app.chat.skills import WIDGET_RETRY_NOTICE, mode_widgets, refuses_widget
from app.chat.skills import builtin_skills, system_skills, user_skills
from app.chat.skills.problem_drill_skill import DRILL_TOOLS, SEARCH_TOOL, drill_plan, guard_reply, wants_problems
from app.agent_tools.web_search import TOOL_NAME as WEB_SEARCH_TOOL
from app.agent_tools.problem_search import WEB_FETCH_TOOL_NAME
from app.chat.coordination import cancel_deliveries, dispatch, next_delivery
from app.learner.review_store import due_for_space
from app.learner.outline import SpaceOutlines
from app.learner.route import YES, SpaceRoutes
from app.learner.daily import SpaceDailyTasks
from app.learner.store import analysis_knowledge_context, link_observation, scoped_memory_id
from app.memory import promotion, space_notes
from app.memory.compaction import run_with_compaction
from app.memory.curated import (
    LEARNING_PREFERENCES, join_entries, normalize_profile_entry, profile_category, split_entries, strip_profile_prefix,
)
from app.memory.store import new_id
from app.services.materials import MaterialStore
from app.services.prompt import get_prompt_manager, prompt_text
from app.vision.pipeline import analyze_image_for_relay
from app.vision.schemas import VisionAnalyzeRequest
from app.vision.settings import ServiceModels

IMAGE_MARKER = re.compile(r"\[\[kg-image:(img_[A-Za-z0-9_-]{16,40})\]\]")
MAX_TURN_IMAGES = 3
IMAGE_FAILED = ("【图片读取失败】学生发了一张图片，但识图没有成功：{reason}。请如实告诉学生图片没能读取，并说明可以怎么做："
                "用文字把题目描述一遍，或在「设置 → 模型接入」里开启支持图片的视觉模型。不要假装看到了图片内容。")

logger = logging.getLogger(__name__)
ANALYSIS_TIMEOUT = 60
# 整理 Memory.md 的后台模型调用最多等这么久，超时下次再整理。
SPACE_MEMORY_TIMEOUT = 60
SPACE_MEMORY_REVIEW_TURNS = 20
SPACE_MEMORY_NAME = re.compile(r"(?<![a-z0-9_])memory\s*\.\s*md(?![a-z0-9_])", re.I)
# Explicit requests to save into this space's memory without naming Memory.md, such as 「记到空间记忆里」.
SPACE_MEMORY_PHRASE = re.compile(r"空间记忆|(?:记|写|整理|存|放|补)(?:到|进|入)[^。！？\n]{0,6}记忆")
PROMOTION_TIMEOUT = 20
APPROVAL_TIMEOUT_SECONDS = 600
# Memory review runs once a conversation goes quiet (or the user moves to another one) with at least
# REVIEW_MIN_TURNS new turns; a long conversation is also reviewed every REVIEW_MAX_TURNS turns.
REVIEW_MIN_TURNS = 3
REVIEW_MAX_TURNS = 10
REVIEW_IDLE_SECONDS = 300
REVIEW_STARTUP_DELAY = 60
THREAD_CONCURRENCY = 2
LEARNING_TOOL_PROMPTS = get_prompt_manager().load_prompts("chat", "learning_tools")
BASE_MODE_TOOLS = frozenset({"load_skill", "session_search", "memory", "dispatch_thread", "propose_threads", "report_progress"})


MAX_REASONING_CHARS = 20_000
EMPTY_REPLY_RETRIES = 2

# Coordinator wake-up after a delegated Thread reports back. Times are seconds; tests patch
# these to 0 so a quiet period does not slow the suite down.
WAKE_QUIET_SECONDS = 20
WAKE_MAX_BATCH = 5
WAKE_MAX_ATTEMPTS = 3
WAKE_DAILY_CAP = 20
WAKE_RETRY_SECONDS = 60


def flatten_tool_history(messages: list[dict]) -> list[dict]:
    """工具调用与结果改写成普通对话文字，不修改传入的列表。"""
    flat: list[dict] = []
    for message in messages:
        if message.get("role") == "tool":
            flat.append({"role": "user", "content": f"（工具返回）{str(message.get('content') or '')[:1500]}"})
        elif message.get("tool_calls"):
            names = "、".join(str((call.get("function") or {}).get("name") or "") for call in message["tool_calls"])
            flat.append({"role": message["role"], "content": f"{message.get('content') or ''}（已调用工具：{names}）".strip()})
        else:
            flat.append(message)
    return flat


def _reasoning_meta(thoughts: list[str]) -> dict:
    """The model's visible thinking is stored for display only; it is never sent back to the model."""
    text = "".join(thoughts).strip()
    return {"reasoning": text[:MAX_REASONING_CHARS]} if text else {}


def sse(event: str, data: dict) -> str:
    return f"event: {event}\ndata: {json.dumps(data, ensure_ascii=False)}\n\n"


def _seconds_until(value: str) -> float:
    """Seconds from now until an ISO timestamp; negative once it has passed."""
    try:
        moment = datetime.fromisoformat(value)
    except (TypeError, ValueError):
        return 0.0
    if moment.tzinfo is None:
        moment = moment.replace(tzinfo=timezone.utc)
    return (moment - datetime.now(timezone.utc)).total_seconds()


def _iso_offset(**delta) -> str:
    return (datetime.now(timezone.utc) + timedelta(**delta)).isoformat()


def close_tool_batch(messages: list[dict]) -> None:
    """Keep a cancelled batch valid without claiming unfinished operations succeeded."""
    last_call = next((i for i in range(len(messages) - 1, -1, -1) if messages[i].get("tool_calls")), None)
    if last_call is None:
        return
    finished = {m["tool_call_id"] for m in messages[last_call + 1:] if m["role"] == "tool"}
    for call in messages[last_call]["tool_calls"]:
        if call["id"] not in finished:
            messages.append({"role": "tool", "tool_call_id": call["id"],
                             "content": "本轮操作已中断，未取得此工具的结果；不能据此判断操作是否完成。"})


class Generation:
    def __init__(self, conversation_id: str, user_message_id: str, assistant_message_id: str):
        self.conversation_id = conversation_id
        self.user_message_id = user_message_id
        self.assistant_message_id = assistant_message_id
        self.queue: asyncio.Queue[tuple[str, dict] | None] = asyncio.Queue()
        self.streaming = True
        self.task: asyncio.Task | None = None
        self.detached = False
        self.student_id = ""
        self.parent_id: str | None = None
        self.checkpoint: dict | None = None
        self.model_notice: str | None = None
        self.notice_resolved = False
        # Coordinator wake turns: stay_silent, and whether a learner preempted the turn.
        self.silent = False
        self.preempted = False
        self.mode: str | None = None
        self.allow_run_code = False
        self.memory_tasks: list[asyncio.Task] = []


class SpaceMemoryModelError(Exception):
    """The model could not supply an operation list for a manual consolidation."""


class ToolContext:
    def __init__(self, workspace, store: ChatStore, student_id: str, conversation_id: str, approve_memory: bool = False,
                 *, subject_id: str | None = None):
        self.workspace = workspace
        self.store = store
        self.student_id = student_id
        self.conversation_id = conversation_id
        self.approve_memory = approve_memory
        self.subject_id = subject_id
        self.dispatch_thread = None
        self.propose_threads = None
        self.space_memory = None
        self.report_progress = None
        self.stay_silent = None
        self.exercise = None
        self.web_search_calls = 0


class ChatService:
    def __init__(self, store: ChatStore, model: Callable[[], ChatModel], library: MaterialStore | None = None, settings=None, *, model_library=None, chatgpt_auth=None, model_factory: Callable | None = None, search_settings=None):
        self.store = store
        self.model = model
        self.library = library
        self.settings = settings
        self.model_library = model_library
        self.chatgpt_auth = chatgpt_auth
        self.model_factory = model_factory
        self.search_settings = search_settings
        self.web_search_client = None
        self.web_fetcher = None
        # (VisionStore, ServiceModels)，由 main.py 在视觉服务创建后挂上；没有时图片按「读取失败」处理
        self.vision = None
        # FileStore，由 main.py 挂上；没有时不提供文件生成工具
        self.files = None
        self.active: dict[str, Generation] = {}
        self.approvals: dict[str, tuple[str, asyncio.Future]] = {}
        self.reviews: set[asyncio.Task] = set()
        self._manual_space_memory: dict[str, asyncio.Task] = {}
        self.tasks: set[asyncio.Task] = set()
        # One pending quiet-period timer per main conversation; replaced on every re-schedule.
        self.wake_handles: dict[str, asyncio.TimerHandle] = {}
        # Pending idle memory reviews: conversation id -> (student id, conversation family root, timer).
        self.review_handles: dict[str, tuple[str, str, asyncio.TimerHandle]] = {}
        self.closing = False
        self.streams = StreamStore(store)
        self.outlines = SpaceOutlines(self)
        self.routes = SpaceRoutes(self)
        self.daily = SpaceDailyTasks(self)

    async def close(self) -> None:
        self.closing = True
        for handle in self.wake_handles.values():
            handle.cancel()
        self.wake_handles.clear()
        for _, _, handle in self.review_handles.values():
            handle.cancel()
        self.review_handles.clear()
        tasks = [*self.tasks, *self.reviews]
        for task in tasks:
            task.cancel()
        await asyncio.gather(*tasks, return_exceptions=True)

    def recover(self) -> None:
        self.streams.recover()
        with self.store.connection() as db:
            interrupted = db.execute(
                "SELECT m.id FROM conversation_messages m "
                "JOIN conversations c ON c.id = m.conversation_id WHERE c.kind = 'thread' AND m.status = 'failed' "
                "AND m.error = ?", ("服务重启，生成被中断。可以重新生成这条回复。",),
            ).fetchall()
            queued = db.execute(
                "SELECT DISTINCT c.id, c.student_id FROM conversations c JOIN thread_dispatches d ON d.thread_id = c.id "
                "WHERE c.kind = 'thread'",
            ).fetchall()
        for row in interrupted:
            self.store.merge_meta(row["id"], {"pending_approval": None})
        for row in queued:
            self._start_delivery(row["student_id"], row["id"])
        # A wake turn that died with the process is rolled back before pending reports are retried.
        # The event message is already gone when a silent turn cleaned up, so only events that still
        # exist and have no complete reply are undone.
        for event in self.store.delivered_events():
            if event["reply_status"] == "complete":
                continue
            try:
                self.store.rollback_wake(event["event_id"], event["reply_id"], preempted=False,
                                         base_delay=WAKE_RETRY_SECONDS, max_attempts=WAKE_MAX_ATTEMPTS)
            except Exception:
                logger.exception("Could not roll back an interrupted coordinator wake turn")
        for main_id in self.store.pending_report_mains():
            student_id = self.store.conversation_student(main_id)
            if student_id:
                self._schedule_wake(student_id, main_id)
        # Conversations left with unreviewed turns when the app last closed are reviewed shortly after start.
        for student_id, conversation_id in self.store.conversations_awaiting_review(REVIEW_MIN_TURNS):
            family = self._thread_parent_id(student_id, conversation_id) or conversation_id
            self._schedule_review(student_id, conversation_id, family, REVIEW_STARTUP_DELAY)

    def is_generating(self, conversation_id: str) -> bool:
        return conversation_id in self.active

    def resolve_approval(self, approval_id: str, allow: bool, *, allow_run_code: bool = True) -> bool:
        pending = self.approvals.get(approval_id)
        if pending is None:
            return False
        name, future = pending
        if future.done() or (name == RUN_CODE_TOOL and not allow_run_code):
            return False
        future.set_result(allow)
        return True

    def _agent_flag(self, key: str) -> bool:
        if self.settings is None:
            return False
        return bool(self.settings.agent_config().get(key))

    def _build_chat(self, settings) -> ChatModel:
        if self.model_factory is not None:
            return self.model_factory(settings)
        return ChatCompletionsChat(settings, chatgpt_auth=self.chatgpt_auth)

    def default_model(self) -> ChatModel:
        """设置里选的默认模型（模型服务商）；没有配置服务商时退回旧的单模型设置。

        不属于某个对话的功能（知识图谱、考前一页纸、按一句话建空间）都用它，
        否则只在「模型服务商」里配了模型的用户会被告知「模型未配置」。
        """
        library = self.model_library
        if library is not None and library.effective_key(None) is not None:
            return self._build_chat(library.resolve(None))
        return self.model()

    def _open_conversation_model(self, conversation_id: str) -> ChatModel:
        library = self.model_library
        if library is None:
            return self.model()
        requested = self.store.conversation_model_key(conversation_id)
        if library.effective_key(requested) is None:
            return self.model()
        return self._build_chat(library.resolve(requested))

    def _fallback_notice(self, conversation_id: str) -> str | None:
        library = self.model_library
        if library is None:
            return None
        requested = self.store.conversation_model_key(conversation_id)
        effective = library.effective_key(requested)
        if not requested or effective == requested:
            self.store.clear_model_notice(conversation_id)
            return None
        if effective and self.store.claim_model_notice(conversation_id, requested):
            return "原模型不可用，已改用默认模型"
        return None

    def _background_model(self, model):
        """Analysis, review, compression, suggestions and naming use the memory model."""
        if self.model_library is not None:
            try:
                return self._build_chat(self.model_library.service_settings("memory"))
            except ProviderError:
                pass
        if model is None:
            model = self.model()
        if self.settings is None or not hasattr(model, "settings"):
            return model
        try:
            memory = ServiceModels(self.settings).config().memory_model
        except Exception:
            return model
        if not (memory.enabled and memory.model) or memory.model == model.settings.llm_model:
            return model
        return type(model)(model.settings.model_copy(update={"llm_model": memory.model}),
                           getattr(model, "transport", None))

    def _auto_approve(self) -> bool:
        return self._agent_flag("auto_approve")

    async def write_curated(self, write, *args, model=None, **kwargs):
        return await run_with_compaction(
            write, lambda messages: self._compact_memory(messages, model), *args, **kwargs,
        )

    async def _compact_memory(self, messages, model=None, conversation_id=None, message_id=None):
        return await self._complete_json(
            self._background_model(model), messages, conversation_id, message_id, "memory_compaction",
        )

    def _usage(self, request_id, model, conversation_id, message_id, purpose, raw=None) -> None:
        usage = normalize_usage(raw)
        if raw is not None and usage is None:
            return  # A malformed later chunk must not erase a valid earlier usage record.
        self.store.record_usage(request_id, conversation_id, message_id, purpose,
                                getattr(getattr(model, "settings", None), "llm_model", "unknown"), usage)

    async def _complete_json(self, model, messages, conversation_id, message_id, purpose):
        request_id = new_id("usage")
        self._usage(request_id, model, conversation_id, message_id, purpose)
        try:
            if hasattr(model, "complete_json_with_usage"):
                result, raw = await model.complete_json_with_usage(messages)
                self._usage(request_id, model, conversation_id, message_id, purpose, raw)
                return result
            return await model.complete_json(messages)
        except ProviderError as exc:
            if exc.usage is not None:
                self._usage(request_id, model, conversation_id, message_id, purpose, exc.usage)
            raise

    async def _await_approval(self, generation: Generation, name: str, arguments: str) -> bool:
        # A working directory is not a shell sandbox. Commands always require consent.
        if name not in {"bash", RUN_CODE_TOOL} and self._auto_approve():
            return True
        approval_id = new_id("approval")
        future: asyncio.Future = asyncio.get_running_loop().create_future()
        self.approvals[approval_id] = (name, future)
        approval = {"id": approval_id, "name": name, "arguments": arguments}
        self.store.merge_meta(generation.assistant_message_id, {"pending_approval": approval})
        generation.queue.put_nowait(("tool_approval", {"id": approval_id, "name": name, "arguments": arguments}))
        try:
            return bool(await asyncio.wait_for(future, APPROVAL_TIMEOUT_SECONDS))
        except asyncio.TimeoutError:
            return False
        finally:
            self.approvals.pop(approval_id, None)
            self.store.merge_meta(generation.assistant_message_id, {"pending_approval": None})

    def _start_delivery(self, student_id: str, thread_id: str) -> None:
        if self.closing or self.is_generating(thread_id):
            return
        # Enforce per-space concurrency limit: max 2 threads running at once
        thread = self.store.conversation(thread_id, student_id)
        if thread and thread.parent_id:
            running = self._count_running_threads(student_id, thread.parent_id)
            if running >= THREAD_CONCURRENCY:
                return  # Stay queued until a slot opens
        user_id = next_delivery(self.store, thread_id)
        if user_id:
            allow_run_code = self.store.message_meta(user_id).get("allow_run_code") is True
            self.begin(student_id, thread_id, user_id, [], detached=True, allow_run_code=allow_run_code)

    def _thread_parent_id(self, student_id: str, conversation_id: str) -> str | None:
        # Bind the scheduler to its space before deletion can remove the worker's row.
        with self.store.connection() as db:
            row = db.execute(
                "SELECT parent_id FROM conversations WHERE id = ? AND student_id = ? AND kind = 'thread'",
                (conversation_id, student_id),
            ).fetchone()
        return row["parent_id"] if row else None

    def _count_running_threads(self, student_id: str, main_id: str) -> int:
        # The single-process runtime is authoritative. A persisted streaming row is the same
        # generation, not another slot (and may be stale after a crash).
        with self.store.connection() as db:
            ids = {row["id"] for row in db.execute(
                "SELECT id FROM conversations WHERE student_id = ? AND parent_id = ? AND kind = 'thread'",
                (student_id, main_id),
            )}
        return sum(cid in ids and gen.streaming for cid, gen in self.active.items())

    def has_thread_slot(self, student_id: str, conversation_id: str) -> bool:
        with self.store.connection() as db:
            row = db.execute("SELECT kind, parent_id FROM conversations WHERE id = ? AND student_id = ?",
                             (conversation_id, student_id)).fetchone()
        return not row or row["kind"] != "thread" or not row["parent_id"] or (
            self._count_running_threads(student_id, row["parent_id"]) < THREAD_CONCURRENCY)

    def _start_next_queued_thread(self, student_id: str, main_id: str, exclude: str | None = None) -> None:
        """Fill all free slots, oldest undelivered input first; skip already-running workers."""
        with self.store.connection() as db:
            queued = db.execute("""
                SELECT c.id, MIN(m.created_at) AS oldest FROM conversations c
                JOIN thread_dispatches d ON d.thread_id = c.id
                JOIN conversation_messages m ON m.id = d.message_id
                WHERE c.student_id = ? AND c.parent_id = ? AND c.kind = 'thread'
                  AND NOT EXISTS (SELECT 1 FROM conversation_messages r WHERE r.reply_to = m.id)
                GROUP BY c.id ORDER BY oldest, c.id
            """, (student_id, main_id)).fetchall()
        for row in queued:
            if row["id"] != exclude:
                self._start_delivery(student_id, row["id"])
        with self.store.connection() as db:
            pending = db.execute("SELECT DISTINCT c.id FROM conversations c JOIN chat_outbox q ON q.conversation_id = c.id "
                                 "WHERE c.student_id = ? AND c.parent_id = ? AND q.status = 'pending'", (student_id, main_id)).fetchall()
        for row in pending:
            if row["id"] != exclude:
                self.drain_outbox(student_id, row["id"])

    def _dispatch_thread(self, student_id: str, generation: Generation, arguments: dict) -> str:
        body = DispatchThread(**arguments)
        researching = generation.mode == "research"
        thread_id, message_id = dispatch(
            self.store, student_id, generation.conversation_id, generation.user_message_id,
            body.title, body.task, body.thread_id, skill=body.skill, mode="research" if researching else body.mode,
            task_key="mode:research" if researching else None,
            allow_run_code=generation.allow_run_code,
        )
        self._start_delivery(student_id, thread_id)
        generation.queue.put_nowait(("thread_dispatched", {"thread_id": thread_id}))
        return json.dumps({"thread_id": thread_id, "delivered": True,
                           "status": "queued" if not self.store.replies(message_id) else
                           self.store.conversation(thread_id, student_id).execution_status}, ensure_ascii=False)

    def _propose_threads(self, student_id: str, generation: Generation, arguments: dict) -> str:
        """Suggest threads to the user without creating them immediately."""
        body = ProposeThreads(**arguments)
        proposals = self.store.message_meta(generation.assistant_message_id).get("thread_proposals", [])
        for item in body.proposals:
            data = item.model_dump()
            if not any(p["title"] == item.title and p["task"] == item.task for p in proposals):
                if len(proposals) >= 8:
                    raise ValueError("每条回复最多建议 8 个支线。")
                proposals.append({"id": new_id("proposal"), **data, "thread_id": None})
        self.store.merge_meta(generation.assistant_message_id, {"thread_proposals": proposals})
        return "已展示建议卡片，尚未创建或执行支线；等待用户选择。"

    def confirm_proposal(self, student_id: str, conversation_id: str, message_id: str, proposal_id: str, *,
                         allow_run_code: bool = True) -> str:
        # Never trust client-supplied titles/tasks or the *latest* user input. Older cards stay
        # tied to their original source. dispatch's durable task_key also makes crash retries safe.
        message = self.store.message(message_id, student_id)
        if message is None or message.conversation_id != conversation_id:
            raise LookupError("建议不存在或不属于当前对话。")
        if self.store.role_context(conversation_id)["role"] != "main":
            raise ValueError("只有学习空间主线可以确认建议。")
        if message.role != "assistant" or message.status != "complete" or not message.reply_to:
            raise ValueError("请等待建议回复完成后再确认。")
        proposals = self.store.message_meta(message_id).get("thread_proposals", [])
        proposal = next((p for p in proposals if p["id"] == proposal_id), None)
        if proposal is None:
            raise LookupError("建议不存在。")
        if proposal.get("thread_id"):
            if not self.store.conversation(proposal["thread_id"], student_id):
                raise ValueError("这个建议对应的支线已删除，请重新规划。")
            return proposal["thread_id"]
        thread_id, _ = dispatch(
            self.store, student_id, conversation_id, message.reply_to, proposal["title"], proposal["task"], None,
            task_key=f"{PROPOSAL_TASK_PREFIX}{proposal_id}", allow_run_code=allow_run_code,
        )
        proposal["thread_id"] = thread_id
        self.store.merge_meta(message_id, {"thread_proposals": proposals})
        self._start_delivery(student_id, thread_id)
        return thread_id

    def _progress(self, student_id: str, generation: Generation, ctx: ToolContext, arguments: dict) -> str:
        body = ReportProgress(**arguments)
        self.store.merge_meta(generation.assistant_message_id, {"needs_user": body.needs_user,
                                                               "progress_summary": body.summary})
        return "已记录本轮进展。"

    def _stay_silent(self, generation: Generation) -> str:
        generation.silent = True
        return "已保持沉默；学习者看不到这一轮。"

    # ------------------------------------------------------- coordinator wake-up

    def thread_resolved(self, student_id: str, conversation_id: str, title: str, summary: str,
                        takeaways: list[str], message_id: str) -> None:
        """时机一：支线被标记已解决。重复 resolve 由 source_message_id 的唯一约束挡住。"""
        # 与协调者唤醒无关：合并回来的支线由主线整理进本空间的 Memory.md。
        self._schedule_thread_consolidation(student_id, conversation_id, title, summary, takeaways, message_id)
        self.daily.conversation_event(student_id, conversation_id, f"thread:{message_id}")
        try:
            if not self._agent_flag("coordinator_wakeup"):
                return
            main_id = self._thread_parent_id(student_id, conversation_id)
            if not main_id:
                return
            text = summary if not takeaways else "\n".join([summary, *[f"- {item}" for item in takeaways]])
            self.store.record_thread_report(main_id, conversation_id, message_id, "resolved", text)
            self._schedule_wake(student_id, main_id)
        except Exception:
            logger.exception("Could not record the resolved Thread report")

    def _spawn_background(self, coro) -> asyncio.Task:
        task = asyncio.create_task(coro)
        self.reviews.add(task)
        task.add_done_callback(self.reviews.discard)
        return task

    def _space_memory_lock(self, subject_id: str) -> asyncio.Lock:
        """同一个空间的 Memory.md 一次只整理一份：读条目、调模型、写回三步不被别的整理插队。"""
        locks = self.__dict__.setdefault("_space_memory_locks", {})
        return locks.setdefault(subject_id, asyncio.Lock())

    async def _write_space_memory(self, student_id: str, subject_id: str, conversation_id: str,
                                  arguments: dict) -> dict:
        ops = arguments.get("ops")
        if not isinstance(ops, list) or len(ops) > space_notes.MAX_OPS:
            raise ToolError(f"ops 必须是列表，最多 {space_notes.MAX_OPS} 条。")
        async with self._space_memory_lock(subject_id):
            subject = self.store.subject(subject_id, student_id)
            if subject is None or subject.main_conversation_id != conversation_id:
                raise ToolError("只有学习空间主线可以写入本空间的 Memory.md。")
            results = self.store.apply_space_memory_ops(
                student_id, subject_id, ops, source="main", source_id=conversation_id, strict=True,
            )
            entries = self.store.space_memory_entries(student_id, subject_id)
        return {
            "results": [{"ok": result.startswith(space_notes.OK_PREFIX), "message": result} for result in results],
            "count": len(entries), "size": space_notes.size(entries), "limit": space_notes.LIMIT,
        }

    async def consolidate_space_memory(self, student_id: str, subject_id: str) -> dict | None:
        subject = self.store.subject(subject_id, student_id)
        if subject is None:
            return None
        task = self._manual_space_memory.get(subject_id)
        if task is None:
            async def run():
                try:
                    return await asyncio.wait_for(
                        self._consolidate_space_memory(student_id, subject), SPACE_MEMORY_TIMEOUT,
                    )
                finally:
                    self._manual_space_memory.pop(subject_id, None)

            task = self._spawn_background(run())
            self._manual_space_memory[subject_id] = task
        return await asyncio.shield(task)

    async def _consolidate_space_memory(self, student_id: str, subject) -> dict | None:
        subject_id = subject.id
        counts = dict.fromkeys(("added", "modified", "deleted"), 0)
        async with self._space_memory_lock(subject_id):
            main_id = subject.main_conversation_id
            cards = self.store.space_thread_notes(student_id, subject_id)
            if cards is None:
                return None
            pending = [card for card in reversed(cards) if card["status"] == "resolved"
                       and not self.store.space_memory_merged(card["message_id"])]
            model = None
            for card in pending:
                if model is None:
                    model = self._space_memory_background_model()
                thread_card = {key: card[key] for key in ("title", "summary", "takeaways")}
                changes = await self._consolidate_thread_locked(
                    student_id, model, subject, main_id, card["thread_id"], thread_card, card["message_id"],
                )
                for key, value in changes.items():
                    counts[key] += value
            if main_id and self.store.conversation_student(main_id) == student_id:
                rows = learner_rows(self.store.history(main_id))
                user_rows = [row for row in rows if row["role"] == "user"]
                counted = {row["id"] for row in user_rows if json.loads(row["meta_json"]).get("note_counted")}
                user_ids = {row["id"] for row in user_rows[-SPACE_MEMORY_REVIEW_TURNS:]}
                selected = [row for row in rows if row["id"] in user_ids or (
                    row["role"] == "assistant" and row["reply_to"] in user_ids
                    and row["status"] in {"complete", "cancelled"}
                )]
                sequences = turn_sequences(selected)
                selected.sort(key=lambda row: (sequences[row["id"]], row["seq"]))
                turns = dialogue(selected)
                if turns:
                    if model is None:
                        model = self._space_memory_background_model()
                    message_id = next((row["id"] for row in reversed(selected) if row["role"] == "assistant"), None)
                    changes = await self._review_space_memory_locked(
                        student_id, model, subject, turns, main_id, message_id, local_only=True,
                    )
                    for key, value in changes.items():
                        counts[key] += value
                if self.store.conversation_student(main_id) == student_id:
                    new_counted = sum(
                        row["role"] == "user" and row["id"] not in counted
                        and bool(json.loads(row["meta_json"]).get("note_counted"))
                        for row in learner_rows(self.store.history(main_id))
                    )
                    remaining = self.store.retain_note_turns(student_id, main_id, new_counted)
                    if remaining < REVIEW_MIN_TURNS:
                        handle = self.review_handles.pop(main_id, None)
                        if handle is not None:
                            handle[2].cancel()
            view = self.store.space_memory_view(student_id, subject_id)
            return {**view, **counts} if view is not None else None

    def _space_memory_background_model(self):
        try:
            return self._background_model(None)
        except ProviderError as exc:
            if exc.status_code == 504:
                raise TimeoutError from exc
            raise SpaceMemoryModelError from exc
        except TimeoutError:
            raise
        except Exception as exc:
            raise SpaceMemoryModelError from exc

    def _schedule_thread_consolidation(self, student_id: str, thread_id: str, title: str, summary: str,
                                       takeaways: list[str], message_id: str) -> None:
        if self.closing:
            return
        running = self.__dict__.setdefault("_merging_cards", set())
        if message_id in running:
            return  # 同一张小结卡正在整理
        try:
            asyncio.get_running_loop()
            if self.store.space_memory_merged(message_id):
                return  # 已经整理过（重复点合并、服务重启后重试）
            subject = self.store.conversation_subject(thread_id)
            main_id = self._thread_parent_id(student_id, thread_id)
            if subject is None or not main_id:
                return
            model = self._background_model(None)
        except RuntimeError:
            logger.warning("No running event loop; Thread %s is not consolidated into Memory.md", thread_id)
            return
        except Exception:
            logger.exception("Could not start the Memory.md consolidation for Thread %s", thread_id)
            return
        card = {"title": title, "summary": summary, "takeaways": list(takeaways)}
        running.add(message_id)
        task = self._spawn_background(self._consolidate_thread(
            student_id, model, subject, main_id, thread_id, card, message_id,
        ))
        task.add_done_callback(lambda _task: running.discard(message_id))

    def _log_space_memory_results(self, results: list[str], where: str) -> None:
        for result in results:
            if not result.startswith(space_notes.OK_PREFIX):
                logger.info("Memory.md op skipped (%s): %s", where, result)

    def _apply_space_memory_counts(self, student_id, subject_id, ops, *, source, source_id,
                                   merged_message_id=None) -> dict[str, int]:
        ops = [op for op in ops[:space_notes.MAX_OPS] if isinstance(op, dict)]
        results = self.store.apply_space_memory_ops(
            student_id, subject_id, ops, source=source, source_id=source_id, merged_message_id=merged_message_id,
        )
        self._log_space_memory_results(results, source_id)
        actions = {"add": "added", "patch": "modified", "remove": "deleted"}
        counts = dict.fromkeys(actions.values(), 0)
        for op, result in zip(ops, results):
            if result.startswith(space_notes.OK_PREFIX):
                counts[actions[op["action"]]] += 1
        return counts

    async def _space_memory_model_ops(self, model, messages, conversation_id, message_id) -> list:
        try:
            raw = await asyncio.wait_for(
                self._complete_json(model, messages, conversation_id, message_id, "space_memory"),
                SPACE_MEMORY_TIMEOUT,
            )
        except ProviderError as exc:
            if exc.status_code == 504:
                raise TimeoutError from exc
            raise SpaceMemoryModelError from exc
        except TimeoutError:
            raise
        except Exception as exc:
            raise SpaceMemoryModelError from exc
        ops = raw.get("ops") if isinstance(raw, dict) else None
        if not isinstance(ops, list):
            raise SpaceMemoryModelError("Memory.md model output is missing the ops list")
        return ops

    async def _consolidate_thread(self, student_id: str, model, subject, main_id: str, thread_id: str,
                                  card: dict, message_id: str) -> None:
        """主线把刚合并的支线小结卡整理进 Memory.md（重新合并时改它上次写的条目）。

        只有成功写回后才记为已整理；模型失败或超时，下次再点合并会重试。
        """
        try:
            async with self._space_memory_lock(subject.id):
                await self._consolidate_thread_locked(
                    student_id, model, subject, main_id, thread_id, card, message_id,
                )
        except Exception:
            logger.exception("Could not consolidate Thread %s into Memory.md", thread_id)

    async def _consolidate_thread_locked(self, student_id: str, model, subject, main_id: str,
                                         thread_id: str, card: dict, message_id: str) -> dict[str, int]:
        if self.store.space_memory_merged(message_id):
            return {}
        entries = self.store.space_memory_entries(student_id, subject.id)
        previous = self.store.space_memory_entries_from(student_id, subject.id, thread_id)
        ops = await self._space_memory_model_ops(
            model, space_merge_messages(subject, entries, card, previous), main_id, message_id,
        )
        if not self.store.thread_is_resolved(thread_id):
            # 整理期间重新打开了支线，旧小结不再写入。
            return {}
        return self._apply_space_memory_counts(
            student_id, subject.id, ops, source="thread", source_id=thread_id, merged_message_id=message_id,
        )

    async def _review_space_memory(self, student_id: str, model, subject, turns: list[dict],
                                   conversation_id: str, message_id: str | None, generation=None) -> None:
        try:
            async with self._space_memory_lock(subject.id):
                await self._review_space_memory_locked(
                    student_id, model, subject, turns, conversation_id, message_id, generation,
                )
        except Exception:
            logger.exception("Space Memory.md review failed for %s", conversation_id)

    async def _review_space_memory_locked(self, student_id: str, model, subject, turns: list[dict],
                                         conversation_id: str, message_id: str | None, generation=None, *,
                                         local_only: bool = False) -> dict[str, int]:
        if self.store.conversation_student(conversation_id) != student_id:
            return {}
        entries = self.store.space_memory_entries(student_id, subject.id)
        notes = {} if local_only else {
            layer: join_entries([entry for entry in split_entries(content)
                                 if not strip_profile_prefix(entry).startswith(("[Activity]", promotion.PREFIX))])
            for layer, content in self.store.agent_notes(student_id).items()
        }
        ops = await self._space_memory_model_ops(
            model, space_review_messages(subject, entries, turns, notes, local_only=local_only),
            conversation_id, message_id,
        )
        if self.store.conversation_student(conversation_id) != student_id:
            return {}
        local_ops, events = [], []
        approve = self._agent_flag("memory_write_approval")
        user_turns = [turn["content"] for turn in turns if turn["role"] == "user"]
        for op in ops[:space_notes.MAX_OPS]:
            if not isinstance(op, dict):
                continue
            if op.get("scope") in (None, "space") and op.get("target") in (None, "space"):
                local_ops.append(op)
                continue
            if local_only or op.get("scope") != "global" or op.get("target") not in ("user", "memory"):
                continue
            evidence = op.get("evidence")
            if not isinstance(evidence, list):
                continue
            quotes = {quote.strip() for quote in evidence if isinstance(quote, str) and quote.strip()}
            if not quotes or any(not any(quote in turn for turn in user_turns) for quote in quotes):
                continue
            content = op.get("content")
            if isinstance(content, str) and content.rstrip().endswith("（推断）"):
                if len(quotes) < 2 or sum(any(quote in turn for quote in quotes) for turn in user_turns) < 2:
                    continue
            old_text = op.get("old_text")
            values = [value for value in (content, old_text) if isinstance(value, str)]
            if any(strip_profile_prefix(value).startswith("[Activity]") for value in values):
                continue
            if op["target"] == "user" and any(normalize_profile_entry(value).startswith(
                f"[{LEARNING_PREFERENCES}]") for value in values):
                continue
            await self.write_curated(
                self.store.apply_agent_memory,
                student_id, str(op.get("action") or ""), op["target"], content, old_text, approve,
                conversation_id=conversation_id, message_id=message_id, events=events, model=model,
            )
        counts = self._apply_space_memory_counts(
            student_id, subject.id, local_ops, source="main", source_id=conversation_id,
        )
        if events and generation is not None:
            generation.queue.put_nowait(("memory_write", {"items": events}))
        return counts

    def schedule_promotion(self, student_id: str, memory_ids: list[str], conversation_id: str | None,
                           message_id: str | None, *, model=None, generation=None) -> asyncio.Task | None:
        if self.closing or not memory_ids:
            return None
        return self._spawn_background(self._promote_misconceptions(
            student_id, memory_ids, conversation_id, message_id, model=model, generation=generation,
        ))

    async def _promote_misconceptions(self, student_id: str, memory_ids: list[str], conversation_id: str | None,
                                     message_id: str | None, *, model=None, generation=None) -> None:
        try:
            async with asyncio.timeout(PROMOTION_TIMEOUT):
                for memory_id in dict.fromkeys(memory_ids):
                    while True:
                        with self.store.connection() as db:
                            candidate_set = promotion.candidates(db, student_id, memory_id)
                            if candidate_set is None:
                                break
                            anchor, offered = candidate_set
                            prior = promotion.previous_groups(db, student_id)
                        if model is None:
                            model = self._background_model(None)
                        raw = await self._complete_json(
                            model, promotion_messages(anchor.for_model(), [source.for_model() for source in offered], prior),
                            conversation_id, message_id, "memory_promotion",
                        )
                        events = await self.write_curated(
                            self.store.promote_weakness, student_id, anchor, offered, prior, raw,
                            conversation_id=conversation_id, message_id=message_id,
                            approve=self._agent_flag("memory_write_approval"), model=model,
                        )
                        if events is None:
                            continue
                        if events and generation is not None:
                            generation.queue.put_nowait(("memory_write", {"items": events}))
                        break
        except Exception:
            logger.exception("Weakness promotion failed")

    def thread_reopened(self, conversation_id: str) -> None:
        """时机一的反向：重新打开支线后，还没投递的「已解决」汇报作废。"""
        try:
            self.store.skip_pending_resolved(conversation_id)
        except Exception:
            logger.exception("Could not skip the pending resolved Thread report")

    def _report_wake(self, student_id: str, generation: Generation, role: str) -> None:
        """时机二：主线交办的支线回合失败。完成、等待作答、停止、用户直接聊都不写。

        失败只记日志：释放槽位与启动排队任务不能依赖这次记账。
        """
        if role != "thread" or not generation.parent_id:
            return
        if not self._agent_flag("coordinator_wakeup"):
            return
        if not self.store.message_meta(generation.user_message_id).get("delegated_task"):
            return
        result = self.store.message(generation.assistant_message_id, student_id)
        if result is None or result.status != "failed":
            return
        if self.store.thread_resolved(generation.conversation_id):
            return
        meta = self.store.message_meta(generation.assistant_message_id)
        # 摘要顺序：错误 → 进展摘要 → 正文节选
        summary = result.error or meta.get("progress_summary") or f"本轮回复节选：{result.content[:500]}"
        self.store.record_thread_report(generation.parent_id, generation.conversation_id,
                                        generation.assistant_message_id, "failed", summary)
        self._schedule_wake(student_id, generation.parent_id)

    def _schedule_wake(self, student_id: str, main_id: str, delay: float | None = None) -> None:
        if self.closing or not self._agent_flag("coordinator_wakeup"):
            return
        handle = self.wake_handles.pop(main_id, None)
        if handle is not None:
            handle.cancel()
        loop = asyncio.get_running_loop()
        self.wake_handles[main_id] = loop.call_later(
            WAKE_QUIET_SECONDS if delay is None else delay, self._wake_tick, student_id, main_id)

    def _wake_tick(self, student_id: str, main_id: str) -> None:
        self.wake_handles.pop(main_id, None)
        if self.closing:
            return
        task = asyncio.create_task(self._deliver_reports(student_id, main_id))
        self.tasks.add(task)
        task.add_done_callback(self.tasks.discard)

    async def _deliver_reports(self, student_id: str, main_id: str) -> None:
        """Deliver pending reports once the main line is idle and quiet; otherwise try later."""
        if self.closing or not self._agent_flag("coordinator_wakeup"):
            return
        if not self.store.pending_thread_reports(main_id):
            return
        if self.is_generating(main_id):
            return
        latest = self.store.last_message_at(main_id)
        if latest and _seconds_until(latest) > -WAKE_QUIET_SECONDS:
            self._schedule_wake(student_id, main_id)
            return
        if self.store.delivered_event_count(main_id, _iso_offset(hours=-24)) >= WAKE_DAILY_CAP:
            self.store.skip_pending_reports(main_id)
            return
        delivered = self.store.deliver_pending_reports(main_id, WAKE_MAX_BATCH, self._system_event_payload)
        if delivered is None:
            earliest = self.store.earliest_pending_not_before(main_id)
            self._schedule_wake(student_id, main_id, max(WAKE_QUIET_SECONDS, _seconds_until(earliest) + 1)
                                if earliest else None)
            return
        event_id, _rows = delivered
        try:
            # 与派发支线同构：插入一条隐藏的用户消息，再由服务端发起协调者回合
            self.begin(student_id, main_id, event_id, [], detached=True)
        except Exception:
            logger.exception("Could not start the coordinator wake turn")
            self.store.rollback_wake(event_id, None, preempted=False, base_delay=WAKE_RETRY_SECONDS,
                                     max_attempts=WAKE_MAX_ATTEMPTS)
            generation = self.active.get(main_id)
            if generation is not None and generation.user_message_id == event_id:
                del self.active[main_id]
            self._schedule_wake(student_id, main_id)

    def _system_event_payload(self, rows) -> tuple[str, dict]:
        lines = ["【系统事件 · 支线汇报】以下内容不是学习者说的话。"]
        for row in rows[:WAKE_MAX_BATCH]:
            label = "已解决" if row["outcome"] == "resolved" else "执行失败"
            lines.append(f"- 支线「{row['thread_title']}」（id: {row['thread_id']}）：{label}")
            lines.append(f"  小结或错误：{row['summary']}")
        meta = {"system_event": {
            "type": "thread_report",
            "report_ids": [row["id"] for row in rows],
            "thread_ids": [row["thread_id"] for row in rows],
        }}
        return "\n".join(lines), meta

    def _settle_wake(self, generation: Generation) -> None:
        """失败、停止或抢占的唤醒回合：一个事务里恢复汇报并删除回复与事件。"""
        try:
            self.store.rollback_wake(generation.user_message_id, generation.assistant_message_id,
                                     preempted=generation.preempted, base_delay=WAKE_RETRY_SECONDS,
                                     max_attempts=WAKE_MAX_ATTEMPTS)
        except Exception:
            logger.exception("Could not settle the coordinator wake turn")

    def _finish_wake(self, generation: Generation, text: str) -> bool:
        """A silent or empty wake turn leaves nothing behind; plan changes or proposals keep it."""
        meta = self.store.message_meta(generation.assistant_message_id)
        if not (generation.silent or not text.strip()):
            return False
        if meta.get("plan_changes") or meta.get("thread_proposals"):
            return False
        self.store.discard_system_event(generation.user_message_id, generation.assistant_message_id)
        return True

    async def preempt_system_turn(self, conversation_id: str) -> bool:
        """The learner sent a message while a wake turn was running: they win, the reports go back."""
        generation = self.active.get(conversation_id)
        if generation is None or not is_system_event(self.store.message_meta(generation.user_message_id)):
            return False
        generation.preempted = True
        if generation.task and not generation.task.done():
            generation.task.cancel()
            done, _ = await asyncio.wait({generation.task}, timeout=5)
            if not done:
                logger.warning("Coordinator wake turn did not stop within 5s")
        if self.active.get(conversation_id) is generation:
            self._release(generation)
            # 任务在首次执行前被取消时 _run 的 finally 不会跑，这里补上恢复汇报
            self._settle_wake(generation)
        return True

    def stop(self, conversation_id: str, run_id: str | None = None, request_id: str | None = None) -> bool:
        generation = self.active.get(conversation_id)
        if request_id:
            self.streams.cancel_request(conversation_id, request_id)
            if generation and self.store.find_request(conversation_id, request_id) != generation.user_message_id:
                return False
        if run_id and (not generation or generation.assistant_message_id != run_id):
            return False  # A delayed Stop must never cancel the next queued turn.
        self.streams.pause(conversation_id)
        with self.store.connection() as db:
            exists = db.execute("SELECT 1 FROM conversations WHERE id = ?", (conversation_id,)).fetchone()
        pending = cancel_deliveries(self.store, conversation_id) if exists else []
        if generation and generation.streaming and generation.task and not generation.task.done():
            generation.task.cancel()
            return True
        return bool(pending) or bool(request_id)

    def _message(self, student_id: str, message_id: str) -> dict | None:
        message = self.store.message(message_id, student_id)
        return message.model_dump(mode="json") if message else None

    def _conversation(self, student_id: str, conversation_id: str) -> dict | None:
        conversation = self.store.conversation(conversation_id, student_id)
        return conversation.model_dump(mode="json", exclude={"messages", "context_summary"}) if conversation else None

    def begin(self, student_id: str, conversation_id: str, user_message_id: str, discard: list[str], *,
              detached: bool = False, allow_run_code: bool = True) -> Generation:
        # Called without awaiting in between the caller's is_generating() check, so registration is atomic.
        assistant_id = self.store.start_reply(conversation_id, user_message_id, discard)
        generation = Generation(conversation_id, user_message_id, assistant_id)
        generation.allow_run_code = allow_run_code
        generation.mode = self.store.message_meta(user_message_id).get("mode")
        generation.queue = self.streams.journal(conversation_id, generation.assistant_message_id)
        if not self.streams.listing(conversation_id)["items"]:
            self.streams.pause(conversation_id, False)
        generation.student_id = student_id
        generation.parent_id = self._thread_parent_id(student_id, conversation_id)
        generation.detached = detached
        generation.model_notice = self._fallback_notice(conversation_id)
        generation.notice_resolved = True
        self.active[conversation_id] = generation
        start = {
            "conversation": self._conversation(student_id, conversation_id),
            "user_message": self._message(student_id, user_message_id),
            "assistant_message": self._message(student_id, assistant_id),
            "discarded_ids": discard,
        }
        if generation.model_notice:
            start["model_notice"] = generation.model_notice
        generation.queue.put_nowait(("start", start))
        generation.task = asyncio.create_task(self._run(student_id, generation))
        self.tasks.add(generation.task)
        generation.task.add_done_callback(self.tasks.discard)
        generation.task.add_done_callback(lambda task: self._finish_unstarted(generation))
        return generation

    def _finish_unstarted(self, generation: Generation) -> None:
        if not generation.streaming:
            return
        # Cancellation before the coroutine's first step does not enter its finally block.
        saved = self.store.message(generation.assistant_message_id, generation.student_id)
        self.store.finish_reply(generation.assistant_message_id, content=saved.content if saved else "", status="failed" if self.closing else "cancelled",
                                error=INTERRUPTED if self.closing else None)
        generation.queue.put_nowait(("cancelled", {"message": self._message(generation.student_id, generation.assistant_message_id)}))
        generation.queue.put_nowait(None)
        self._release(generation)
        if is_system_event(self.store.message_meta(generation.user_message_id)):
            self._settle_wake(generation)

    def resume(self, student_id: str, conversation_id: str, message_id: str, *, allow_run_code: bool = True) -> Generation:
        message = self.store.message(message_id, student_id)
        if message is None or message.conversation_id != conversation_id:
            raise LookupError("断点不存在或不属于当前对话。")
        if self.store.role_context(conversation_id)["role"] != "thread":
            raise ValueError("目前仅执行支线支持从断点继续。")
        existing = self.active.get(conversation_id)
        if existing:
            if existing.assistant_message_id == message_id:
                return existing  # A lost HTTP response must not launch a second worker.
            raise ValueError("支线正在执行，请稍候。")
        if self.closing or not self.has_thread_slot(student_id, conversation_id):
            raise ValueError("当前没有空闲执行槽位，请稍候。")
        checkpoint = self.store.message_meta(message_id).get("last_checkpoint")
        available, blocked = resume_state(checkpoint, message.status)
        if not available:
            raise ValueError(blocked or "此回复没有可以继续的断点。")
        latest, intervening = self.store.last_user_message(conversation_id)
        if message.reply_to != latest or intervening:
            raise ValueError("这条回复之后已有新内容，请在最新对话中继续。")
        workspace = workspace_of(self.settings)
        if checkpoint.get("workspace") != (str(workspace) if workspace else None):
            raise ValueError("工作区设置已变化，请恢复原设置后再从断点继续。")
        mode = self.store.message_meta(message.reply_to).get("mode")
        legacy_research = mode == "research" and "research_ready" not in checkpoint
        self.store.finish_reply(
            message_id, content="" if legacy_research else "".join(checkpoint["parts"]), status="streaming",
            meta={"pending_approval": None, **(
                {"tool_calls": [], "tool_messages": [], "last_checkpoint": None} if legacy_research else {}
            )},
        )
        generation = Generation(conversation_id, message.reply_to, message_id)
        generation.allow_run_code = allow_run_code
        generation.mode = mode
        generation.queue = self.streams.journal(conversation_id, generation.assistant_message_id)
        generation.student_id = student_id
        generation.parent_id = self._thread_parent_id(student_id, conversation_id)
        generation.detached = True
        generation.checkpoint = None if legacy_research else checkpoint
        generation.queue.put_nowait(("start", {
            "conversation": self._conversation(student_id, conversation_id),
            "user_message": self._message(student_id, message.reply_to),
            "assistant_message": self._message(student_id, message_id), "discarded_ids": [],
        }))
        self.active[conversation_id] = generation
        generation.task = asyncio.create_task(self._run(student_id, generation))
        self.tasks.add(generation.task)
        generation.task.add_done_callback(self.tasks.discard)
        generation.task.add_done_callback(lambda task: self._finish_unstarted(generation))
        return generation

    def _save_checkpoint(self, generation: Generation, state: dict, **meta) -> None:
        self.store.merge_meta(generation.assistant_message_id, {"last_checkpoint": state, **meta})

    async def _execute_tools(self, generation, state, definitions, ctx) -> None:
        # Commit the intent before external execution, then commit each result before proceeding.
        # If a crash lands between a write and its result commit, resume_state rejects replay.
        queue = generation.queue
        pending = state["pending"]
        for index in range(state["next_call"], len(pending)):
            call = pending[index]
            name, raw_args = call.get("name") or "", call.get("arguments") or "{}"
            state.update(next_call=index, in_flight=False)
            self._save_checkpoint(generation, state)
            supported = any(t["function"]["name"] == name for t in definitions) or (
                name == "plan_steps" and generation.checkpoint is not None)
            allowed, blocked = True, None
            if name in NEEDS_APPROVAL and supported:
                # The blacklist is checked before asking, so the user is never asked to approve `rm -rf /`.
                blocked = preflight_blacklist(name, raw_args)
                if not blocked:
                    allowed = await self._await_approval(generation, name, raw_args)
            elif name == RUN_CODE_TOOL and supported and self._agent_flag("run_code_approval"):
                allowed = await self._await_approval(generation, name, raw_args)
            output, ok = "用户拒绝了这次操作。", False
            if blocked:
                output = blocked
            elif allowed:
                queue.put_nowait(("tool_start", {"id": call["id"], "name": name, "arguments": raw_args}))
                try:
                    if not supported:
                        raise ToolError("当前对话不支持这个工具。")
                    arguments = parse_arguments(raw_args)
                    if name == skill_manage.TOOL_NAME:
                        ctx.skill_tool_calls = ctx.skill_prior_tool_calls + skill_manage.count_calls(state["tool_log"])
                    state["in_flight"] = True
                    self._save_checkpoint(generation, state)
                    if name == PROPOSE_REVIEW_TOOL:
                        if arguments:
                            raise ToolError("复习安排工具不接受参数。")
                        state["review_requested"] = True
                        output = "复习安排将在本轮定稿后展示，等待学生确认。"
                    else:
                        output = await run_tool(name, arguments, ctx)
                    ok = (output.startswith(("已更新", "已存在")) if name == "memory" else True)
                    if name == RUN_CODE_TOOL:
                        ok = json.loads(output)["ok"]
                except (ToolError, json.JSONDecodeError, ValueError) as exc:
                    output = str(exc) or "工具参数无效。"
            record = {"id": call["id"], "name": name, "arguments": raw_args, "output": output, "ok": ok}
            state["tool_log"].append(record)
            result = {"role": "tool", "tool_call_id": call["id"], "content": output}
            state["messages"].append(result)
            state["tool_messages"].append(result)
            state.update(next_call=index + 1, in_flight=False)
            self._save_checkpoint(generation, state)
            self.store.merge_meta(generation.assistant_message_id, {"tool_calls": state["tool_log"]})
            queue.put_nowait(("tool_end", record))
        state.update(phase="model", pending=[], next_call=0, in_flight=False)
        self._save_checkpoint(generation, state)

    async def events(self, generation: Generation) -> AsyncIterator[str]:
        async for event in generation.queue.read():
            yield event

    async def subscribe(self, conversation_id: str, run_id: str, after: int = 0) -> AsyncIterator[str]:
        journal = self.streams.find_run(run_id, conversation_id)
        if journal is None:
            return
        async for event in journal.read(after):
            yield event

    def drain_outbox(self, student_id: str, conversation_id: str) -> None:
        if self.closing or self.is_generating(conversation_id):
            return
        queue = self.streams.listing(conversation_id)
        if queue["paused"] or not queue["items"]:
            return
        if self.store.role_context(conversation_id)["role"] == "thread" and not self.has_thread_slot(student_id, conversation_id):
            return
        item = queue["items"][0]
        user_id = self.store.find_request(conversation_id, item["client_request_id"])
        if not user_id:
            user_id = self.store.add_user_message(conversation_id, item["content"], item["client_request_id"],
                                                  mode=item["mode"])
        # If the process died between starting and recording the receipt, do not rerun tools.
        replies = self.store.replies(user_id)
        if replies:
            self.streams.dispatched(item["id"], replies[-1]["id"])
            self.streams.pause(conversation_id)
            return
        generation = self.begin(student_id, conversation_id, user_id, [], allow_run_code=bool(item["allow_run_code"]))
        self.streams.dispatched(item["id"], generation.assistant_message_id)

    async def replay(self, student_id: str, conversation_id: str, user_id: str, assistant_id: str) -> AsyncIterator[str]:
        """A retried request whose reply already completed: return the stored result, do not call the model."""
        yield sse("start", {
            "conversation": self._conversation(student_id, conversation_id),
            "user_message": self._message(student_id, user_id),
            "assistant_message": self._message(student_id, assistant_id), "discarded_ids": [], "replayed": True,
        })
        yield sse("done", {"message": self._message(student_id, assistant_id)})
        yield sse("analysis", {
            "user_message": self._message(student_id, user_id),
            "assistant_message": self._message(student_id, assistant_id),
        })

    async def _read_images(self, student_id: str, history: list[dict], user_message_id: str) -> tuple[list[dict], str]:
        """把 [[kg-image:...]] 换成对话模型能读的文字；返回新的历史和要放在回复开头的识图卡片。

        只识别本轮学生消息里的图片（最多 3 张）；更早的图片只留一句占位，不重复调视觉模型。
        """
        cards: list[str] = []
        result: list[dict] = []
        for original in history:
            if original["role"] != "user" or not IMAGE_MARKER.search(original["content"]):
                result.append(original)
                continue
            row = dict(original)
            question = IMAGE_MARKER.sub("", row["content"]).strip()
            if row["id"] != user_message_id:
                row["content"] = f"（学生发了一张图片）\n{question}".strip()
                result.append(row)
                continue
            blocks: list[str] = []
            for image_id in list(dict.fromkeys(IMAGE_MARKER.findall(row["content"])))[:MAX_TURN_IMAGES]:
                try:
                    if self.vision is None:
                        raise RuntimeError("视觉服务没有启动")
                    vision_store, service_models = self.vision
                    analysis = await analyze_image_for_relay(
                        VisionAnalyzeRequest(image_id=image_id, prompt=question[:2000], mode="auto"),
                        service_models, store=vision_store, student_id=student_id,
                    )
                except asyncio.CancelledError:
                    raise
                except Exception as exc:  # 识图失败也要让学生知道原因，而不是让模型凭空作答
                    reason = str(getattr(exc, "detail", "") or exc or type(exc).__name__)
                    logger.warning("vision analysis failed for %s: %s", image_id, reason)
                    blocks.append(IMAGE_FAILED.format(reason=reason[:200]))
                    if question:
                        blocks.append(f"【学生的提问】\n{question}")
                    continue
                blocks.append(analysis["relay_prompt"])
                if analysis.get("widget_markdown"):
                    cards.append(analysis["widget_markdown"])
            row["content"] = "\n\n".join(blocks)
            result.append(row)
        return result, "\n\n".join(cards)

    def _release(self, generation: Generation) -> None:
        generation.streaming = False
        if self.active.get(generation.conversation_id) is generation:
            del self.active[generation.conversation_id]
            message = self.store.message(generation.assistant_message_id, generation.student_id)
            if message and message.status == "complete" and not self.closing:
                asyncio.get_running_loop().call_soon(self.drain_outbox, generation.student_id, generation.conversation_id)

    async def _run_research(self, generation, ctx, plans, state, model, definitions, question, attached_files,
                            deadline: float, thoughts: list[str]) -> tuple[str, str]:
        cid, mid, queue = generation.conversation_id, generation.assistant_message_id, generation.queue

        def on_tool(event, record):
            if event == "tool_end":
                state["tool_log"].append(record)
                self.store.merge_meta(mid, {"tool_calls": state["tool_log"]})
            queue.put_nowait((event, record))

        def on_plan(steps):
            ctx.on_plan(plans.set_research_progress(cid, ctx.student_id, mid, steps))

        prepared = state.get("research_ready")
        if prepared is None:
            state.update(phase="research")
            self.store.merge_meta(mid, {"research": True})
            self._save_checkpoint(generation, state)
            turn = research.ResearchTurn(
                ctx, question, definitions, attached_files, deadline=deadline,
                complete=lambda messages, purpose: self._complete_json(model, messages, cid, mid, purpose),
                on_tool=on_tool, on_plan=on_plan,
            )
            prepared = await turn.prepare()
            state.update(phase="model", research_ready=prepared)
            self._save_checkpoint(generation, state, research_sources=prepared["pages"])

        prompt, data = research.answer_prompt(prepared)
        messages = state["messages"]
        sent = [messages[0], prompt, *messages[1:], data]
        request_id = new_id("usage")
        text: list[str] = []
        finish = "stop"
        limited = False
        try:
            async with asyncio.timeout_at(deadline):
                self._usage(request_id, model, cid, mid, "chat")
                try:
                    stream = model.stream(sent, [])
                except TypeError:
                    stream = model.stream(sent)
                async for kind, value in stream:
                    if kind == "text":
                        text.append(value)
                    elif kind == "reasoning":
                        thoughts.append(value)
                        queue.put_nowait(("reasoning", {"text": value}))
                    elif kind == "usage":
                        self._usage(request_id, model, cid, mid, "chat", value)
                    elif kind == "finish":
                        finish = value
        except TimeoutError:
            limited = True
        except ProviderError:
            if not prepared["pages"] and not prepared["local"]:
                raise
            limited = True
        return research.finalize("".join(text), prepared, question, timed_out=limited), finish

    async def _run(self, student_id: str, generation: Generation) -> None:
        queue = generation.queue
        assistant_id = generation.assistant_message_id
        parts: list[str] = []
        thoughts: list[str] = []
        tool_log: list[dict] = []
        tool_messages: list[dict] = []
        last_flush = 0.0
        role_name: str | None = None
        event_turn = False
        finished = False
        wake_discarded = False
        online_review = None
        research_deadline = None
        research_main = False

        def reply_so_far():
            draft = "".join(parts)
            return research.coordinator_reply(draft, user_text, False) if research_main else draft

        user_text = ""
        try:
            # 必须在 try 内、打开模型之前确定：模型不可用或读历史失败时，finally 也要能回滚唤醒回合
            event_turn = is_system_event(self.store.message_meta(generation.user_message_id))
            role_name = self.store.conversation_role(generation.conversation_id)
            if not event_turn and generation.mode == "research":
                research_main = role_name == "main"
                if not research_main:
                    research_deadline = asyncio.get_running_loop().time() + research.TURN_TIMEOUT
            await asyncio.sleep(0)  # let the queued "start" event reach the client before any blocking work
            if not generation.notice_resolved:
                generation.model_notice = self._fallback_notice(generation.conversation_id)
                generation.notice_resolved = True
            if generation.model_notice:
                queue.put_nowait(("model_notice", {"detail": generation.model_notice}))
            history = [row for row in self.store.history(generation.conversation_id) if row["id"] != assistant_id]
            user_row = next(row for row in history if row["id"] == generation.user_message_id)
            # Queued inputs can be inserted before an earlier turn's reply. Keep those
            # replies with their own user turn, while excluding later queued inputs.
            sequences = turn_sequences(history)
            history = [row for row in history if sequences[row["id"]] <= user_row["seq"]]
            history.sort(key=lambda row: (sequences[row["id"]], row["seq"]))
            subject = self.store.conversation_subject(generation.conversation_id)
            subject_id = subject.id if subject else None
            if subject_id and role_name == "main" and not event_turn:
                current = user_row["content"].strip()
                memory_turn = bool(SPACE_MEMORY_NAME.search(current) or SPACE_MEMORY_PHRASE.search(current))
                if not memory_turn and YES.fullmatch(current):
                    prior = next((row for row in reversed(history) if row["role"] == "assistant"
                                  and row["reply_to"] and row["status"] == "complete"
                                  and not is_system_event_row(row)), None)
                    # A "yes" to a pending route draft always confirms the route, whatever the draft text says.
                    draft = (self.store.message_meta(prior["id"]).get("route_draft") or {}) if prior is not None else {}
                    pending_route = isinstance(draft, dict) and draft.get("status") == "draft"
                    memory_turn = (prior is not None and not pending_route
                                   and bool(SPACE_MEMORY_NAME.search(prior["content"])))
                if memory_turn:
                    research_main = False
                elif not generation.checkpoint:
                    route = await self.routes.turn(student_id, subject_id, generation.conversation_id, user_row, history,
                                                   assistant_id, generation.mode)
                    if route is not None:
                        text, meta = route
                        if not self.store.finish_reply(assistant_id, content=text, status="complete", meta=meta,
                                                       route_scope=(student_id, subject_id)):
                            raise ProviderError(409, "学习空间已删除。")
                        finished = True
                        self._release(generation)
                        queue.put_nowait(("done", {"message": self._message(student_id, assistant_id)}))
                        queue.put_nowait(("analysis", {"skipped": True}))
                        return
            model = self._open_conversation_model(generation.conversation_id)
            skill_user_rows = [
                row for row in learner_rows(history) if row["role"] == "user"
                and not json.loads(row["meta_json"]).get("source_conversation_id")
            ]
            skill_user_ids = {row["id"] for row in skill_user_rows}
            skill_prior_tool_calls = sum(
                skill_manage.count_calls(json.loads(row["meta_json"]).get("tool_calls", []))
                for row in history if row["role"] == "assistant" and row["reply_to"] in skill_user_ids
            )
            history, attached_files = prepare_attachment_history(history, self.library, student_id)
            own_words = next(row["content"] for row in history if row["id"] == generation.user_message_id)
            image_question = IMAGE_MARKER.sub("", own_words).strip() if IMAGE_MARKER.search(own_words) else None
            image_card = ""
            if not generation.checkpoint:
                # 续跑时上下文已在检查点里，不再重复调视觉模型
                try:
                    async with asyncio.timeout_at(research_deadline):
                        history, image_card = await self._read_images(student_id, history, generation.user_message_id)
                except TimeoutError:
                    if research_deadline is None:
                        raise
            user_text = next(row['content'] for row in history if row['id'] == generation.user_message_id)
            role = self.store.role_context(generation.conversation_id)
            user_meta = self.store.message_meta(generation.user_message_id)
            exercise = None if event_turn else active_exercise(history)
            memories = [] if event_turn else self.store.relevant_memories(
                student_id, user_text, None, subject_id,
            )
            if event_turn:
                sources = []
            elif self.library and attached_files:
                sources = self.library.search(student_id, attachment_query(user_text)[:600], 8,
                                              document_ids=[item['id'] for item in attached_files])
            else:
                sources = self.library.search_scoped(student_id, user_text[:600], 5, subject_id) if self.library else []
            finish = "stop"
            role["delegated_task"] = user_meta.get("delegated_task")
            role["delegated_skill"] = user_meta.get("delegated_skill")
            snapshot = self.store.frozen_notes(generation.conversation_id, student_id)
            thinking_depth = (self.settings.agent_config().get("reasoning_effort", "medium")
                              if self.settings is not None else "medium")
            compressed_summary, compressed_seq = self.store.get_context_summary(generation.conversation_id)
            plans = PlanStore(self.store)
            plan_at_start = plans.read(generation.conversation_id, student_id)
            learning_plan, plan_user_events = (
                plans.context(generation.conversation_id, student_id, consume=not event_turn)
                if not generation.checkpoint else (None, []))
            quiz_attempts = (
                QuizStore(self.store).attempt_context(
                    generation.conversation_id, student_id,
                    message_ids={row["id"] for row in history if row["role"] == "assistant"},
                )
                if not event_turn and not generation.checkpoint else []
            )
            code_runs = (
                PlaygroundStore(self.store).run_context(
                    generation.conversation_id, student_id,
                    message_ids={row["id"] for row in history if row["role"] == "assistant"},
                )
                if not event_turn and not generation.checkpoint else []
            )
            onboarding_interview = (
                False if event_turn else self.store.is_active_onboarding_conversation(student_id, generation.conversation_id)
            )
            mode = None if event_turn else generation.mode
            mode_skill = builtin_skills.get_mode(mode) if mode is not None else None
            skill_catalog = [] if event_turn else user_skills.catalog(self.store.list_custom_skills(student_id), role["role"])
            # 普通对话和主线每轮带上最近的其他对话（标题和时间），「上个对话」这类说法才有据可查
            recent_conversations = [] if event_turn or onboarding_interview or role["role"] == "thread" else (
                self.store.recent_conversations(student_id, generation.conversation_id)
            )
            review_items = []
            if (subject_id and role["role"] == "main" and not event_turn
                    and (mode_skill is None or PROPOSE_REVIEW_TOOL in mode_skill.tools)):
                review_items = (
                    generation.checkpoint.get("review_items", []) if generation.checkpoint
                    else due_for_space(self.store, student_id, subject_id, generation.conversation_id)
                )
            def build_messages(summary: str, up_to_seq: int) -> list[dict]:
                return chat_messages(
                    history, memories, exercise, sources, subject, role, snapshot, thinking_depth,
                    compressed_summary=summary, compressed_up_to_seq=up_to_seq,
                    learning_plan=learning_plan, plan_user_events=plan_user_events,
                    attached_files=attached_files, system_turn=event_turn, image_question=image_question,
                    mode=mode, user_skill_catalog=skill_catalog,
                    quiz_attempts=quiz_attempts,
                    code_runs=code_runs,
                    onboarding_interview=onboarding_interview,
                    recent_conversations=recent_conversations,
                    review_items=review_items,
                )

            ctx = ToolContext(
                workspace_of(self.settings), self.store, student_id, generation.conversation_id,
                self._agent_flag("memory_write_approval") and not onboarding_interview,
                subject_id=subject_id,
            )
            ctx.exercise = exercise
            ctx.search_settings = self.search_settings
            ctx.original_question = "" if event_turn else (image_question if image_question is not None else own_words)
            if research_deadline is not None:
                ctx.research = True
                ctx.web_search_client = self.web_search_client
                ctx.web_fetcher = self.web_fetcher
            ctx.assistant_message_id = assistant_id
            ctx.user_message_id = generation.user_message_id
            ctx.plan_version = plans.read(generation.conversation_id, student_id)["version"]
            ctx.on_plan = lambda plan: queue.put_nowait(("plan", plan))
            ctx.on_memory_write = lambda items: queue.put_nowait(("memory_write", {"items": items}))
            ctx.compact_memory = lambda messages: self._compact_memory(
                messages, model, generation.conversation_id, assistant_id,
            )
            # search_good_problems 用当前对话的模型抽题、用讲义库做本地检索
            ctx.model = model
            ctx.cheatsheet_service = self
            ctx.library = self.library
            ctx.sources = sources  # search_materials 追加的片段续编号，引用过滤时一并保存
            ctx.files = self.files
            ctx.generated = []

            def on_file(file: dict) -> None:
                self.store.merge_meta(assistant_id, {"files": list(ctx.generated)})
                queue.put_nowait(("file", file))
            ctx.on_file = on_file
            if role["role"] == "main" and not event_turn:
                ctx.dispatch_thread = lambda arguments: self._dispatch_thread(student_id, generation, arguments)
            if role["role"] == "main":
                ctx.propose_threads = lambda arguments: self._propose_threads(student_id, generation, arguments)
                if subject_id and not event_turn:
                    ctx.space_memory = lambda arguments: self._write_space_memory(
                        student_id, subject_id, generation.conversation_id, arguments,
                    )
            if role["role"] == "thread":
                ctx.report_progress = lambda arguments: self._progress(student_id, generation, ctx, arguments)
            if event_turn:
                ctx.stay_silent = lambda arguments: self._stay_silent(generation)
                # 唤醒回合只保留建议、计划、检索与沉默：不能派发支线，防止「完成 → 派发 → 完成」循环
                allowed = {"propose_threads", "update_plan", "session_search", "stay_silent"}
                definitions = [tool for tool in DEFINITIONS if tool["function"]["name"] in allowed]
            else:
                ctx.user_skill_ids = {skill["id"] for skill in skill_catalog}
                ctx.skill_role = role["role"]
                ctx.skill_prior_tool_calls = skill_prior_tool_calls
                ctx.skill_feedback = [{"id": row["id"], "content": row["content"]}
                                      for row in skill_user_rows[-skill_manage.RECENT_USER_MESSAGES:]]
                ctx.check_skill_feedback = lambda messages: self._complete_json(
                    self._background_model(model), messages, generation.conversation_id, assistant_id, "skill_feedback",
                )
                main_tools = {"dispatch_thread", "propose_threads", "session_search", "memory", "update_plan",
                              "agenda_list", "agenda_add", "agenda_update", "search_materials",
                              "create_document", "edit_document", "read_document", "load_skill",
                              RUN_CODE_TOOL, CHEATSHEET_TOOL, SPACE_MEMORY_TOOL, skill_manage.TOOL_NAME}
                if mode_skill is not None:
                    available = BASE_MODE_TOOLS.union(mode_skill.tools)
                    if role["role"] == "main":
                        # 主线始终是协调者：模式只在主线原有工具里收窄，联网检索和搜题仍派给支线。
                        available = (available | {SPACE_MEMORY_TOOL}) & main_tools
                    coordinated = {
                        "dispatch_thread": ctx.dispatch_thread,
                        "propose_threads": ctx.propose_threads,
                        "report_progress": ctx.report_progress,
                        SPACE_MEMORY_TOOL: ctx.space_memory,
                    }
                    available = available.difference(name for name, callback in coordinated.items() if callback is None)
                    definitions = [tool for tool in DEFINITIONS if tool["function"]["name"] in available]
                else:
                    definitions = [tool for tool in DEFINITIONS if (
                        tool["function"]["name"] in main_tools
                        if role["role"] == "main" else tool["function"]["name"] not in {
                            "dispatch_thread", "propose_threads", "stay_silent", SPACE_MEMORY_TOOL}
                        and (role["role"] == "thread" or tool["function"]["name"] != "report_progress")
                    )]
                definitions = [
                    user_skills.definition(skill_catalog) if tool["function"]["name"] == system_skills.TOOL_NAME else tool
                    for tool in definitions
                ]
            if not generation.allow_run_code:
                definitions = [tool for tool in definitions if tool["function"]["name"] != RUN_CODE_TOOL]
            if subject_id is not None:
                definitions = [tool for tool in definitions if tool["function"]["name"] != "memory"]
            if subject_id is None or role["role"] == "chat":
                definitions = [tool for tool in definitions if tool["function"]["name"] != CHEATSHEET_TOOL]
            if exercise is None:
                definitions = [tool for tool in definitions if tool["function"]["name"] != "exercise_reference"]
            if self.files is None:
                definitions = [tool for tool in definitions if tool["function"]["name"] not in
                               {"create_document", "edit_document", "read_document"}]
            if ctx.workspace is None:
                # 读写文件与终端命令属于开发者模式：没有绑定工作区时不提供给模型
                definitions = [tool for tool in definitions if tool["function"]["name"] not in {"read", "write", "edit", "bash"}]
            if role["role"] == "chat" and mode_skill is None:
                blocked = DRILL_TOOLS | {WEB_SEARCH_TOOL, WEB_FETCH_TOOL_NAME}
                definitions = [tool for tool in definitions if tool["function"]["name"] not in blocked]
            if research_deadline is not None and subject_id is None:
                definitions = [tool for tool in definitions if tool["function"]["name"] != "search_materials"]
            if review_items:
                definitions.append(PROPOSE_REVIEW_DEFINITION)
            ctx.available_tool_names = {tool["function"]["name"] for tool in definitions}

            def with_tool_prompts(built: list[dict]) -> list[dict]:
                for tool in definitions:
                    name = tool["function"]["name"]
                    if name in LEARNING_TOOL_PROMPTS:
                        built[0]["content"] += "\n\n" + prompt_text(LEARNING_TOOL_PROMPTS, name)
                return built

            definition_tokens = estimate_context_tokens(definitions)
            budget = context_budget(model) - definition_tokens
            # A checkpoint already carries the tool prompts appended when it was first built.
            messages = generation.checkpoint["messages"] if generation.checkpoint else with_tool_prompts(build_messages(
                compressed_summary, compressed_seq,
            ))
            if not generation.checkpoint and not event_turn and estimate_context_tokens(messages) > budget:
                compression_deadline = None if research_deadline is None else min(
                    research_deadline - research.ANSWER_RESERVE, asyncio.get_running_loop().time() + research.PLAN_TIMEOUT,
                )
                try:
                    async with asyncio.timeout_at(compression_deadline):
                        folded = await self.compress_conversation(
                            student_id, generation.conversation_id, model=self._background_model(model), history=history,
                        )
                except TimeoutError:
                    if research_deadline is None:
                        raise
                    folded = None
                if folded and folded["up_to_seq"] > compressed_seq:
                    messages = with_tool_prompts(build_messages(folded["summary"], folded["up_to_seq"]))
                    queue.put_nowait(("context_compressed", {
                        "summary": folded["summary"], "up_to_seq": folded["up_to_seq"],
                    }))
            state = generation.checkpoint or {
                "version": 1, "role": role["role"], "phase": "model", "rounds": 0, "messages": messages,
                "parts": parts, "tool_log": tool_log, "tool_messages": tool_messages,
                "pending": [], "next_call": 0, "in_flight": False,
                **({"review_items": review_items} if review_items else {}),
                "workspace": str(ctx.workspace) if ctx.workspace else None,
            }
            drill_active, forced = drill_plan(
                role["role"], user_text, role.get("delegated_task"), role.get("delegated_skill"),
                [row["content"] for row in history if row["role"] == "assistant"], memories, mode=mode,
            )
            if generation.checkpoint:
                messages, parts = state["messages"], state["parts"]
                tool_log, tool_messages = state["tool_log"], state["tool_messages"]
                if research_deadline is None and state["phase"] == "tools":
                    await self._execute_tools(generation, state, definitions, ctx)
            else:
                # 出题轮：知识点明确时，服务端先替模型调用一次搜题，模型直接拿结果出题。
                # 小模型经常只说「我去搜一下」就结束，不真正调用工具。
                if research_deadline is None and forced and any(t["function"]["name"] == SEARCH_TOOL for t in definitions):
                    call = {"id": new_id("tool"), "name": SEARCH_TOOL,
                            "arguments": json.dumps(forced, ensure_ascii=False)}
                    batch = [{"role": "assistant", "content": "", "tool_calls": [{
                        "id": call["id"], "type": "function",
                        "function": {"name": call["name"], "arguments": call["arguments"]},
                    }]}]
                    messages.extend(batch)
                    tool_messages.extend(batch)
                    state.update(phase="tools", pending=[call], next_call=0, in_flight=False)
                    self._save_checkpoint(generation, state)
                    await self._execute_tools(generation, state, definitions, ctx)
            if image_card:
                # 识图卡片（原图圈画 / 电路网表）由服务端放在回复开头，模型只看文字结果
                parts.append(image_card + "\n\n")
                queue.put_nowait(("delta", {"text": image_card + "\n\n"}))
            empty_retries = 0
            round_text: list[str] = []
            if research_deadline is not None:
                answer, finish = await self._run_research(
                    generation, ctx, plans, state, model, definitions, image_question or user_text, attached_files,
                    research_deadline, thoughts,
                )
                parts.append(answer)
                queue.put_nowait(("delta", {"text": answer}))
            rounds = range(state["rounds"], MAX_TOOL_ROUNDS) if research_deadline is None else ()
            for round_index in rounds:
                nudged = empty_retries > 0 and not "".join(parts).strip()
                # An empty retry carries a fresh hint without adding it to checkpoints or history.
                nudge = [{"role": "user", "content": "（系统提示：上一次没有给出任何文字，请直接回答学生。）"}] if nudged else []
                nudge_tokens = estimate_context_tokens(nudge)
                summaries = compact_tool_results(
                    messages, tool_messages, budget - nudge_tokens,
                    newest_budget=context_window(model) - definition_tokens - nudge_tokens,
                ) if tool_messages else {}
                state.update(phase="model", rounds=round_index)
                if summaries:
                    stored = state.setdefault("tool_context_summaries", {})
                    stored.update({str(index): summary for index, summary in summaries.items()})
                    summary = "\n\n".join(stored[key] for key in sorted(stored, key=int))
                    self._save_checkpoint(generation, state, tool_context_summary=summary)
                    queue.put_nowait(("context_compressed", {"summary": summary, "message_id": assistant_id}))
                else:
                    self._save_checkpoint(generation, state)
                request_id = new_id("usage")
                self._usage(request_id, model, generation.conversation_id, assistant_id, "chat")
                calls = None
                round_text = []
                # 最后一次重试：把历史里的工具调用压成普通文字再问，绕开个别模型对工具历史的挑剔
                sent = flatten_tool_history(messages) if nudged and empty_retries >= EMPTY_REPLY_RETRIES else messages
                if nudged:
                    sent = [*sent, *nudge]
                try:
                    stream = model.stream(sent, definitions)
                except TypeError:
                    stream = model.stream(sent)
                async for kind, value in stream:
                    if kind == "text":
                        parts.append(value)
                        round_text.append(value)
                        if not research_main and not generation.silent:
                            queue.put_nowait(("delta", {"text": value}))
                            if time.monotonic() - last_flush >= 0.3:
                                self.store.finish_reply(assistant_id, content="".join(parts), status="streaming", meta=_reasoning_meta(thoughts))
                                last_flush = time.monotonic()
                    elif kind == "reasoning":
                        thoughts.append(value)
                        queue.put_nowait(("reasoning", {"text": value}))
                    elif kind == "usage":
                        self._usage(request_id, model, generation.conversation_id, assistant_id, "chat", value)
                    elif kind == "tool_calls":
                        calls = value
                    elif kind == "finish":
                        finish = value
                if not calls and not "".join(parts).strip() and empty_retries < EMPTY_REPLY_RETRIES and not event_turn:
                    # 个别模型偶尔只吐出思考、既没有正文也没有工具调用：自动再问几次，不让学生白等
                    # 唤醒回合允许完全沉默，不能因此再追问一次
                    empty_retries += 1
                    continue
                if not calls:
                    break
                assistant_calls = []
                for call in calls:
                    if not call.get("id"):
                        call["id"] = new_id("tool")
                    if call.get("name") == skill_manage.TOOL_NAME:
                        skill_manage.sanitize_call(call, parse_arguments)
                    assistant_calls.append({
                        "id": call["id"], "type": "function",
                        "function": {"name": call.get("name") or "", "arguments": call.get("arguments") or "{}"},
                        **({"gemini_part": call["gemini_part"]} if isinstance(call.get("gemini_part"), dict) else {}),
                    })
                batch = [{"role": "assistant", "content": "".join(round_text), "tool_calls": assistant_calls}]
                messages.extend(batch)
                tool_messages.extend(batch)
                state.update(phase="tools", pending=calls, next_call=0, in_flight=False, rounds=round_index + 1)
                self._save_checkpoint(generation, state)
                await self._execute_tools(generation, state, definitions, ctx)
                ctx.workspace = workspace_of(self.settings)
                if generation.silent:
                    break
            else:
                if research_deadline is None and not research_main:
                    raise ProviderError(502, "工具调用已达到本轮上限，请缩小任务范围后重试。")
            last_reply = "".join(round_text)
            allow_widget_retry = (
                role["role"] != "main"
                and not event_turn
                and research_deadline is None
                and (generation.mode is None or bool(mode_widgets(generation.mode)))
            )
            if allow_widget_retry and refuses_widget(last_reply, user_text):
                # 小模型偶尔仍说「嵌不了」或把整页 HTML 丢给用户：只重试一次，不流式输出，
                # 替换后的正文由 done 事件覆盖已显示的原文，历史里也不留下错误示范。
                retry = [*flatten_tool_history(messages), {"role": "assistant", "content": last_reply},
                         {"role": "user", "content": WIDGET_RETRY_NOTICE}]
                request_id = new_id("usage")
                self._usage(request_id, model, generation.conversation_id, assistant_id, "chat")
                rewritten: list[str] = []
                async for kind, value in model.stream(retry):
                    if kind == "text":
                        rewritten.append(value)
                    elif kind == "usage":
                        self._usage(request_id, model, generation.conversation_id, assistant_id, "chat", value)
                    elif kind == "finish":
                        finish = value
                if "".join(rewritten).strip() and not refuses_widget("".join(rewritten), user_text):
                    del parts[len(parts) - len(round_text):]
                    parts.extend(rewritten)
            text = "".join(parts)
            if research_main:
                dispatched = any(row["name"] == "dispatch_thread" and row["ok"] for row in tool_log)
                wrote_memory = any(row["name"] == SPACE_MEMORY_TOOL for row in tool_log)
                if not dispatched and not wrote_memory:
                    call = {"id": new_id("tool"), "name": "dispatch_thread", "arguments": json.dumps({
                        "title": " ".join(user_text.split())[:60] or "研究",
                        "task": user_text[:12000].strip() or "研究当前问题",
                        "mode": "research",
                    }, ensure_ascii=False)}
                    batch = {"role": "assistant", "content": "", "tool_calls": [{
                        "id": call["id"], "type": "function",
                        "function": {"name": call["name"], "arguments": call["arguments"]},
                    }]}
                    messages.append(batch)
                    tool_messages.append(batch)
                    state.update(phase="tools", pending=[call], next_call=0, in_flight=False)
                    await self._execute_tools(generation, state, definitions, ctx)
                    dispatched = tool_log[-1]["ok"]
                text = research.coordinator_reply(text, user_text, dispatched)
                queue.put_nowait(("delta", {"text": text}))
            if not text.strip() and not event_turn:
                # 唤醒回合的沉默是合法结果；普通回合空回复按失败处理
                raise ProviderError(502, "模型返回了空回复，请重试。")
            # 逐题核对 micro_quiz：来源不明或被改动的题隐藏，meta.source 按检索记录重写。
            # 流式阶段已显示的原文会在 done 事件里被存储的核对结果替换。
            text, quiz_report = guard_reply(
                text, tool_log, allowed_misconceptions={m.id for m, _ in memories if m.kind == "misconception"},
                drill_active=drill_active and wants_problems(user_text),
                # history 含本轮用户消息；只有这一条时，「你之前提到」之类的说法一定是编的
                # 隐藏事件不是学习者发言，不参与这个计数
                first_turn=sum(1 for row in history
                               if row["role"] == "user" and not is_system_event_row(row)) <= 1,
            )
            if any(quiz_report.values()):  # 有任何核对、替换或清理动作就记一笔
                # warning 级别：uvicorn 默认不输出应用自己的 info 日志
                logger.warning("problem_drill quiz check: %s", quiz_report)
            text = guard_gaps(text, {m.id for m, _ in memories if m.kind == "misconception"})
            # 定稿前封存题目：存库并抹掉正文里的答案与解析，done 事件和之后的读取都不含答案
            text = seal_cards(text, assistant_id, generation.conversation_id, self.store)
            cited = [source.model_dump() for source in sources if f"[{source.label}]" in text]
            route_adjustment = {}
            if (subject_id and role_name == "main" and not event_turn
                    and not self.store.message_meta(assistant_id).get("route_draft")):
                route_adjustment = self.routes.adjustment(student_id, subject_id, generation.conversation_id)
            self.store.finish_reply(assistant_id, content=text, status="complete", meta={
                "context_memory_ids": [m.id for m, _ in memories], "sources": cited, "truncated": finish == "length",
                "tool_calls": tool_log, "tool_messages": tool_messages, **_reasoning_meta(thoughts),
                "last_checkpoint": {"version": 1, "phase": "done"},
                **route_adjustment,
            }, review_items=review_items if state.get("review_requested") else None,
                route_scope=(student_id, subject_id) if subject_id and role_name == "main" else None)
            if onboarding_interview and not event_turn:
                wrote_memory = any(item["name"] == "memory" and item["ok"] for item in tool_log)
                learner_turns = sum(1 for row in history if row["role"] == "user" and not is_system_event_row(row))
                if wrote_memory or learner_turns >= 2:
                    self.store.mark_onboarding(student_id, "completed")
            if event_turn:
                # 沉默（或没有可见副作用）的唤醒回合不留任何消息；汇报保持「已投递」
                try:
                    wake_discarded = self._finish_wake(generation, text)
                except Exception:
                    logger.exception("Could not finish the coordinator wake turn")
            finished = True
            self._release(generation)
            done_payload: dict = {"message": self._message(student_id, assistant_id)}
            if wake_discarded:
                done_payload["discarded_ids"] = [generation.user_message_id, assistant_id]
            queue.put_nowait(("done", done_payload))
            if generation.parent_id and not self.closing:
                # The slot is free once the reply is stored; queued Threads need not wait for analysis.
                # This Thread's own next input still starts in `finally`, after its status report.
                try:
                    self._start_next_queued_thread(student_id, generation.parent_id,
                                                   exclude=generation.conversation_id)
                except Exception:
                    logger.exception("Could not start the next queued thread")
            if text.strip() and not event_turn:
                # A regenerated reply must not count the same user turn twice.
                already_counted = self.store.message_meta(generation.user_message_id).get("note_counted")
                # A mid-conversation memory note does not replace the periodic review;
                # only the review below resets the counter.
                count = 0 if already_counted else self.store.bump_note_turns(
                    student_id, False, generation.conversation_id,
                )
                self.store.merge_meta(generation.user_message_id, {"note_counted": True})
                family = self._thread_parent_id(student_id, generation.conversation_id) or generation.conversation_id
                # Moving on to another conversation ends the previous one: review it now instead of waiting.
                for other, (owner, root, _) in list(self.review_handles.items()):
                    if owner == student_id and root != family:
                        self._start_review(student_id, other)
                if count >= REVIEW_MAX_TURNS:
                    online_review = self._start_review(
                        student_id, generation.conversation_id, model, generation=generation,
                    )
                elif count >= REVIEW_MIN_TURNS:
                    self._schedule_review(student_id, generation.conversation_id, family, REVIEW_IDLE_SECONDS)
            await asyncio.sleep(0)
            try:
                if event_turn:
                    # 事件文本不是学习内容：不写学情、不记笔记、不触发压缩
                    queue.put_nowait(("analysis", {"skipped": True}))
                elif role["role"] == "main" and any(item["name"] == "dispatch_thread" and item["ok"] for item in tool_log):
                    queue.put_nowait(("analysis", {"skipped": True}))
                else:
                    await self._analyze(student_id, generation, history, user_text, text, memories, exercise,
                                        self._background_model(model),
                                        subject_id, plan_at_start, quiz_attempts=quiz_attempts,
                                        code_runs=code_runs)
            except Exception:
                # The reply is already complete and stored; note-taking problems must not mark it failed.
                logger.exception("Learning analysis failed")
                queue.put_nowait(("analysis", {"skipped": True}))
        except asyncio.CancelledError:
            if generation.streaming:
                if event_turn:
                    wake_discarded = True
                    queue.put_nowait(("cancelled", {
                        "message": None,
                        "discarded_ids": [generation.user_message_id, assistant_id],
                    }))
                else:
                    close_tool_batch(tool_messages)
                    self.store.finish_reply(assistant_id, content=seal_cards(reply_so_far(), assistant_id, generation.conversation_id, self.store),
                                            status="failed" if self.closing else "cancelled",
                                            error=INTERRUPTED if self.closing else None,
                                            meta={"tool_calls": tool_log, "tool_messages": tool_messages, **_reasoning_meta(thoughts)})
                    queue.put_nowait(("cancelled", {"message": self._message(student_id, assistant_id)}))
        except ProviderError as exc:
            if event_turn:
                wake_discarded = True
                queue.put_nowait(("error", {
                    "detail": exc.detail, "status_code": exc.status_code,
                    "message": None, "discarded_ids": [generation.user_message_id, assistant_id],
                }))
            else:
                close_tool_batch(tool_messages)
                self.store.finish_reply(assistant_id, content=seal_cards(reply_so_far(), assistant_id, generation.conversation_id, self.store), status="failed", error=exc.detail,
                                        meta={"tool_calls": tool_log, "tool_messages": tool_messages, **_reasoning_meta(thoughts)})
                queue.put_nowait(("error", {
                    "detail": exc.detail, "status_code": exc.status_code,
                    "message": self._message(student_id, assistant_id),
                }))
        except Exception:
            logger.exception("Chat generation failed")
            detail = "生成回复时发生内部错误，请重试。"
            failed_message = None
            if event_turn:
                wake_discarded = True
                queue.put_nowait(("error", {
                    "detail": detail, "status_code": 500,
                    "message": None, "discarded_ids": [generation.user_message_id, assistant_id],
                }))
            else:
                try:
                    close_tool_batch(tool_messages)
                    self.store.finish_reply(assistant_id, content=seal_cards(reply_so_far(), assistant_id, generation.conversation_id, self.store), status="failed", error=detail,
                                            meta={"tool_calls": tool_log, "tool_messages": tool_messages, **_reasoning_meta(thoughts)})
                    failed_message = self._message(student_id, assistant_id)
                except Exception:
                    logger.exception("Could not record the failed reply")
                queue.put_nowait(("error", {"detail": detail, "status_code": 500, "message": failed_message}))
        finally:
            self._release(generation)
            if event_turn and not finished:
                # 失败、被停止或被抢占的唤醒回合：恢复待投递状态并丢弃回复与事件
                wake_discarded = True
                self._settle_wake(generation)
            if role_name == "thread" and not event_turn:
                try:
                    self._report_wake(student_id, generation, role_name)
                except Exception:
                    logger.exception("Could not record the Thread report")
            try:
                # A deleted worker must still release its space's slot.
                if generation.parent_id and not self.closing:
                    self._start_next_queued_thread(student_id, generation.parent_id)
            except Exception:
                logger.exception("Could not start the next queued thread")
            if role_name == "main":
                try:
                    self._schedule_wake(student_id, generation.conversation_id)
                except Exception:
                    logger.exception("Could not schedule the coordinator wake")
            if online_review is not None:
                review_outcome = await asyncio.gather(online_review, return_exceptions=True)
                # 已在这里等完；不等下一轮事件循环的 done 回调，避免 reviews 里残留已完成的任务
                self.reviews.discard(online_review)
                if isinstance(review_outcome[0], Exception):
                    logger.error("Background memory review failed during stream finalization: %s", review_outcome[0])
            pending_notes = [task for task in generation.memory_tasks if not task.done()]
            if pending_notes and not self.closing:
                # The reply slot and outbox are independent of the journal's trailing write notices.
                async def finish_notices():
                    try:
                        await asyncio.gather(*pending_notes, return_exceptions=True)
                    finally:
                        queue.put_nowait(None)

                self._spawn_background(finish_notices())
            else:
                queue.put_nowait(None)
            if wake_discarded:
                self.streams.drop(assistant_id)
            if not finished:
                self.streams.pause(generation.conversation_id)
            elif not self.closing:
                self.drain_outbox(student_id, generation.conversation_id)

    def _schedule_review(self, student_id: str, conversation_id: str, family: str, delay: float) -> None:
        if self.closing:
            return
        try:
            loop = asyncio.get_running_loop()
        except RuntimeError:
            return
        pending = self.review_handles.pop(conversation_id, None)
        if pending is not None:
            pending[2].cancel()
        handle = loop.call_later(delay, self._idle_review, student_id, conversation_id)
        self.review_handles[conversation_id] = (student_id, family, handle)

    def _idle_review(self, student_id: str, conversation_id: str) -> None:
        if self.is_generating(conversation_id):
            # The reply in progress counts its turn and schedules the review again when it ends.
            self.review_handles.pop(conversation_id, None)
            return
        self._start_review(student_id, conversation_id)

    def _start_review(self, student_id: str, conversation_id: str, model=None, *, generation=None):
        """Review the turns counted since this conversation's last review, then reset its counter."""
        pending = self.review_handles.pop(conversation_id, None)
        if pending is not None:
            pending[2].cancel()
        if self.closing:
            return
        try:
            count = self.store.note_turns(student_id, conversation_id)
            history = self.store.history(conversation_id)
            counted = [row for row in history if row["role"] == "user" and not is_system_event_row(row)
                       and self.store.message_meta(row["id"]).get("note_counted")]
            if count < 1 or not counted:
                return
            reviewer = self._background_model(model)
            self.store.bump_note_turns(student_id, True, conversation_id)
            # Long messages are included in full.
            start_seq = counted[-min(count, len(counted))]["seq"]
            turns = dialogue([row for row in history if row["seq"] >= start_seq
                              and not is_system_event_row(row)])
            message_id = next((row["id"] for row in reversed(history) if row["role"] == "assistant"), None)
        except Exception:
            logger.exception("Could not start the memory review")
            return
        task = asyncio.create_task(self._review(
            student_id, reviewer, turns, conversation_id, message_id, generation=generation,
        ))
        self.reviews.add(task)
        task.add_done_callback(self.reviews.discard)
        return task

    async def _review(self, student_id: str, model: ChatModel, turns: list[dict],
                      conversation_id: str, message_id: str | None, *, generation=None) -> None:
        if self.store.conversation_student(conversation_id) != student_id:
            return
        subject = self.store.conversation_subject(conversation_id)
        if subject is not None:
            logger.info("Skipping general memory review: conversation %s belongs to Subject %s",
                        conversation_id, subject.id)
            if subject.main_conversation_id == conversation_id:
                task = self._spawn_background(
                    self._review_space_memory(student_id, model, subject, turns, conversation_id, message_id, generation))
                if generation is not None:
                    generation.memory_tasks.append(task)
            # 对话原文不进总记忆，但空间记忆的一行摘要每天汇总进 USER 笔记一次。
            # 开了「写入前确认」时不自动写：只在用户手动点「立即同步」时写（那次点击就是确认）。
            try:
                if not self._agent_flag("memory_write_approval"):
                    await self.write_curated(self.store.sync_space_memory, student_id, subject.id, model=model)
            except Exception:
                logger.exception("Could not sync Subject %s memories into USER notes", subject.id)
            return
        try:
            raw = await self._complete_json(model, review_messages(self.store.agent_notes(student_id), turns),
                                            conversation_id, message_id, "review")
        except Exception:
            logger.exception("Background memory review failed")
            return
        ops = raw.get("ops") if isinstance(raw, dict) else None
        approve = self._agent_flag("memory_write_approval")
        events = []
        for op in ops if isinstance(ops, list) else []:
            if not isinstance(op, dict):
                continue
            await self.write_curated(
                self.store.apply_agent_memory,
                student_id, str(op.get("action") or ""), str(op.get("target") or ""),
                op.get("content"), op.get("old_text"), approve,
                conversation_id=conversation_id, message_id=message_id, events=events, model=model,
            )
        if events and generation is not None:
            generation.queue.put_nowait(("memory_write", {"items": events}))

    async def _analyze(
        self, student_id, generation, history, user_text, reply, memories, exercise, model, subject_id=None,
        plan_at_start=None, *, quiz_attempts: list[dict] | None = None, code_runs: list[dict] | None = None,
    ) -> None:
        user_id = generation.user_message_id
        if self.store.message_meta(user_id).get("analyzed"):
            # Regenerated reply: the learning evidence in this user message was already recorded once.
            generation.queue.put_nowait(("analysis", {
                "user_message": self._message(student_id, user_id),
                "assistant_message": self._message(student_id, generation.assistant_message_id),
            }))
            return
        given = [m.id for m, _ in memories]
        role_name = self.store.role_context(generation.conversation_id)["role"]
        is_thread = role_name == "thread"
        # 普通对话照常记学习记忆、画像和计划进度，但没有「考考我」「看看薄弱点」这类下一步
        tutoring = role_name != "chat"
        learning_plan = brief(PlanStore(self.store).read(generation.conversation_id, student_id))
        knowledge_points = analysis_knowledge_context(self.store, student_id, subject_id) if subject_id else None
        try:
            raw = await asyncio.wait_for(
                self._complete_json(model, analysis_messages(learner_rows(history), user_text, reply, memories, given, exercise, is_thread,
                                    learning_plan, quiz_attempts=quiz_attempts, code_runs=code_runs,
                                    knowledge_points=knowledge_points, in_space=subject_id is not None),
                                    generation.conversation_id, generation.assistant_message_id, "analysis"),
                ANALYSIS_TIMEOUT,
            )
        except (ProviderError, TimeoutError) as exc:
            # The reply is already delivered; failing to take notes must not turn it into an error.
            logger.warning("Learning analysis skipped: %s", getattr(exc, "detail", type(exc).__name__))
            generation.queue.put_nowait(("analysis", {"skipped": True}))
            return
        result = validate_analysis(raw, user_text, exercise, given, learning_plan, in_space=subject_id is not None)
        plan, plan_changes = PlanStore(self.store).apply_analysis(
            generation.conversation_id, student_id, result["plan_updates"], generation.assistant_message_id, user_id,
        )
        if plan_changes:
            generation.queue.put_nowait(("plan", plan))
        if is_thread and isinstance(raw, dict) and isinstance(raw.get("thread_report"), dict):
            try:
                summary = ReportProgress(**raw["thread_report"])
            except ValueError:
                logger.warning("Ignored invalid thread report")
            else:
                self.store.merge_meta(generation.assistant_message_id, {
                    "progress_summary": summary.summary, "needs_user": summary.needs_user,
                })
        topic_key = exercise.topic_key if exercise and result["attempt"] else None
        changes = []
        misconceptions = []
        for observation in result["observations"]:
            related_id = observation["related_id"]
            memory_scope = subject_id if observation["kind"] != "preference" else None
            if related_id:
                with self.store.connection() as db:
                    related_id = scoped_memory_id(db, student_id, memory_scope, related_id)
            recorded = self.store.record_observation_changes(
                student_id, kind=observation["kind"], topic=observation["topic"], topic_key=topic_key,
                summary=observation["summary"], quote=observation["quote"], reason=observation["reason"],
                signal=observation["signal"], related_id=related_id,
                conversation_id=generation.conversation_id, message_id=user_id,
                subject_id=subject_id, tags=observation["tags"], source=observation["source"],
            )
            if memory_scope:
                link_observation(self.store, student_id, memory_scope, [change.memory.id for change in recorded],
                                 observation["knowledge_point"])
            changes += [{"action": change.action, "memory_id": change.memory.id} for change in recorded]
            misconceptions += [change.memory.id for change in recorded if change.memory.kind == "misconception"
                               and change.memory.subject_id is not None and change.memory.status != "resolved"]
        task = self.schedule_promotion(student_id, misconceptions, generation.conversation_id,
                                       generation.assistant_message_id, model=model, generation=generation)
        if task is not None:
            generation.memory_tasks.append(task)
        self.store.merge_meta(user_id, {"analyzed": True, "attempt": result["attempt"], "memory_changes": changes})
        user_turns = sum(1 for row in history if row["role"] == "user" and not is_system_event_row(row))
        prompt = await self._record_profile(
            student_id, result.get("profile_ops") or [], generation.assistant_message_id, generation=generation,
        ) if subject_id is not None or user_turns <= 3 else None
        from app.chat.next_actions import choose
        actions = choose(
            reply=reply, started=plan_at_start, after=plan,
            repeated=self._repeated_misconception(student_id, generation.conversation_id, result["observations"]),
        )
        if not tutoring:
            actions = [action for action in actions if action in ("schedule", "save_note")]
        assistant_meta = {
            "used_memory_ids": result["used_memory_ids"],
            # 普通对话只在用户自己开始练习后推荐下一题
            "suggested_problem_id": result["suggested_problem_id"] if tutoring or exercise is not None else None,
            "next_actions": actions,
        }
        if prompt:
            assistant_meta["preference_prompt"] = prompt
        self.store.merge_meta(generation.assistant_message_id, assistant_meta)
        # Topic naming: once on the first turn, or later while the title is still a fallback/marker.
        # Manual renames and exercise titles stay untouched.
        if result.get("topic_title") and exercise is None and (
            user_turns == 1 or self.store.has_fallback_title(generation.conversation_id)
        ):
            self.store.set_auto_title(generation.conversation_id, result["topic_title"])
        generation.queue.put_nowait(("analysis", {
            "conversation": self._conversation(student_id, generation.conversation_id),
            "user_message": self._message(student_id, user_id),
            "assistant_message": self._message(student_id, generation.assistant_message_id),
        }))

    async def start_from_topic(self, student_id: str, text: str) -> dict:
        from app.chat.onboarding import INFER_PROMPT, fallback_space, opener_for, parse_inference
        cleaned = " ".join((text or "").split()).strip()
        if not cleaned or len(cleaned) > 200:
            raise ValueError("请用一句话说明你最近在学什么。")
        guessed = fallback_space(cleaned)
        try:
            raw = await asyncio.wait_for(self.default_model().complete_json([
                {"role": "system", "content": INFER_PROMPT},
                {"role": "user", "content": json.dumps({"text": cleaned}, ensure_ascii=False)},
            ]), 15)
            guessed = parse_inference(raw, cleaned)
        except Exception:
            logger.info("Space inference used the original wording")
            guessed = fallback_space(cleaned)
        subject = self.store.create_subject(student_id, guessed["name"], "", "", goal=guessed["goal"])
        self.store.mark_onboarding(student_id, "completed")
        return {
            "subject_id": subject.id,
            "conversation_id": subject.main_conversation_id,
            "name": subject.name,
            "goal": subject.goal,
            "opener": opener_for(subject.name),
        }

    def _repeated_misconception(self, student_id: str, conversation_id: str, observations: list[dict]) -> bool:
        topics = [item["topic"] for item in observations if item.get("kind") == "misconception" and item.get("signal") == "supports"]
        if not topics:
            return False
        with self.store.connection() as db:
            rows = db.execute(
                "SELECT m.topic AS topic, COUNT(*) AS n FROM learner_memory_evidence e "
                "JOIN learner_memories m ON m.id = e.memory_id "
                "WHERE m.student_id = ? AND m.kind = 'misconception' AND e.conversation_id = ? AND e.signal = 'supports' "
                "GROUP BY m.id",
                (student_id, conversation_id),
            ).fetchall()
        counts: dict[str, int] = {}
        for row in rows:
            counts[row["topic"]] = counts.get(row["topic"], 0) + row["n"]
        return any(counts.get(topic, 0) >= 2 for topic in topics)

    async def _record_profile(self, student_id: str, ops: list[dict], message_id: str, *, generation=None) -> dict | None:
        if not ops:
            return None
        existing = [" ".join(strip_profile_prefix(entry).split())
                    for entry in split_entries(self.store.agent_notes(student_id).get("user", ""))]
        approve = self._agent_flag("memory_write_approval")
        events = []
        prompt = None
        for op in ops:
            category = profile_category(op["layer"])
            content = " ".join(strip_profile_prefix(op["content"]).split())
            if not category or not content:
                continue
            # Exact-match dedup is not enough: the same fact comes back reworded on every turn.
            if any(content in old or old in content for old in existing if old):
                continue
            if category == LEARNING_PREFERENCES:
                if prompt is None:
                    prompt = self.store.queue_preference(student_id, message_id, content, existing)
                continue
            await self.write_curated(
                self.store.apply_agent_memory,
                student_id, "add", "user", f"[{category}] {content}", None, approve,
                conversation_id=generation.conversation_id if generation is not None else None,
                message_id=message_id, events=events,
            )
            existing.append(content)
        if events and generation is not None:
            generation.queue.put_nowait(("memory_write", {"items": events}))
        return prompt

    async def compress_conversation(
        self, student_id: str, conversation_id: str, *, model: ChatModel | None = None, history: list[Row] | None = None,
    ) -> dict:
        if self.store.conversation_student(conversation_id) != student_id:
            raise LookupError("会话不存在或已删除。")
        if history is None:
            history = self.store.history(conversation_id)
        prev_summary, prev_seq = self.store.get_context_summary(conversation_id)
        learner = learner_rows(history)
        sequences = turn_sequences(history)
        user_seqs = sorted(row["seq"] for row in learner if row["role"] == "user" and row["status"] != "failed")
        # The two latest user turns and their replies always stay verbatim.
        cutoff = user_seqs[-2] - 1 if len(user_seqs) >= 3 else prev_seq
        rows = sorted(
            (row for row in learner if cutoff > prev_seq and sequences[row["id"]] <= cutoff
             and row["kind"] != "exercise" and row["status"] in {"complete", "cancelled"}
             and not summary_covers(row, sequences[row["id"]], prev_summary, prev_seq)),
            key=lambda row: (sequences[row["id"]], row["seq"]),
        )
        turns = list(compression_transcript(rows))
        if not turns:
            return {"conversation_id": conversation_id, "summary": prev_summary, "compressed_turns": 0,
                    "up_to_seq": prev_seq}
        summary_text = ""
        try:
            compressor = model if model is not None else self._background_model(None)
            prompt = compress_history_messages(turns, prev_summary)
            if estimate_context_tokens(prompt) <= context_budget(compressor):
                raw = await asyncio.wait_for(self._complete_json(compressor, prompt, conversation_id, None, "compress"), 20)
                if (isinstance(raw, dict) and all(isinstance(raw.get(key), str) for key in SUMMARY_SECTIONS)
                        and any(raw[key].strip() for key in SUMMARY_SECTIONS)):
                    summary_text = format_context_summary(raw)
        except Exception:
            logger.warning("LLM compression failed; using deterministic summary")
        if not summary_text:
            summary_text = deterministic_compress_fallback(turns, prev_summary)
        saved = self.store.save_context_summary(conversation_id, summary_text, cutoff, expected_up_to_seq=prev_seq)
        if not saved:
            summary_text, cutoff = self.store.get_context_summary(conversation_id)
        return {"conversation_id": conversation_id, "summary": summary_text, "compressed_turns": len(turns) if saved else 0,
                "up_to_seq": cutoff}

    async def draft_resolution(self, student_id: str, conversation_id: str) -> dict:
        conversation = self.store.conversation(conversation_id, student_id)
        if conversation is None:
            raise LookupError("会话不存在或已删除。")
        if conversation.kind != "thread":
            raise ValueError("只有支线可以整理成小结。")
        subject = self.store.conversation_subject(conversation_id)
        role = self.store.role_context(conversation_id)
        model = self._open_conversation_model(conversation_id)
        raw = await self._complete_json(
            model, resolution_messages(subject, role.get("anchor"), dialogue(
                self.store.history(conversation_id), max_tokens=context_budget(model),
            )),
            conversation_id, None, "resolution",
        )
        return validate_resolution(raw)

    async def instruct_memory(self, student_id: str, instruction: str) -> dict:
        text = " ".join((instruction or "").split()).strip()
        if not text or len(text) > 500:
            raise ValueError("请输入 1 到 500 字的记忆指令。")
        notes = self.store.agent_notes(student_id)
        model = self._background_model(None)
        raw = await asyncio.wait_for(
            self._complete_json(model, instruct_memory_messages(notes, text), None, None, "memory_instruct"),
            25,
        )
        ops = raw.get("ops") if isinstance(raw, dict) and isinstance(raw.get("ops"), list) else []
        changes: list[dict] = []
        failed: list[str] = []
        for op in ops[:8]:
            if not isinstance(op, dict):
                continue
            action = str(op.get("action") or "").strip()
            target = str(op.get("target") or "").strip()
            if action not in {"add", "patch", "remove"} or target not in {"user", "memory"}:
                failed.append("模型给出了无法执行的操作。")
                continue
            outcome = await self.write_curated(
                self.store.apply_agent_memory, student_id, action, target, op.get("content"), op.get("old_text"),
                approve=False, model=model,
            )
            if outcome.startswith("已更新"):
                text = op.get("old_text") if action == "remove" else op.get("content")
                changes.append({"action": action, "target": target, "text": str(text or "")})
            elif not outcome.startswith("已存在"):
                failed.append(outcome)
        applied = len(changes)
        # 反馈以实际执行结果为准：只有全部成功时才用模型写的那句话
        raw_summary = raw.get("summary") if isinstance(raw, dict) else None
        model_summary = " ".join(raw_summary.split())[:180] if isinstance(raw_summary, str) else ""
        if applied and not failed and model_summary:
            summary = model_summary
        else:
            counts = [
                f"{label} {n} 条" for label, n in (
                    ("已添加", sum(c["action"] == "add" for c in changes)),
                    ("已修改", sum(c["action"] == "patch" for c in changes)),
                    ("已删除", sum(c["action"] == "remove" for c in changes)),
                ) if n
            ]
            done = "、".join(counts) if counts else "没有改动"
            summary = f"{done}；有 {len(failed)} 条没改成：{failed[0]}" if failed else (
                f"{done}。" if counts else (model_summary or "没有找到需要修改的记忆条目。"))
        return {
            "summary": summary,
            "applied": applied,
            "changes": changes,
            "failed": failed,
            **self.store.agent_notes_view(student_id),
        }
