"""Subjects: Project-like folders that own conversations, instructions, course files and memories."""

from datetime import date
from typing import Annotated, Literal

from fastapi import APIRouter, HTTPException, Response
from pydantic import BaseModel, Field
from starlette.concurrency import run_in_threadpool

from app.chat.cheatsheet import build_cheatsheet
from app.chat.concept_graph import build_concept_graph
from app.chat.insights import subject_insights

from app.chat.schemas import Conversation, ConversationSummary, CreateSubject, CreateThread, Subject, UpdateSubject
from app.chat.service import SpaceMemoryModelError
from app.chat.store import ChatStore
from app.learner.outline import MAX_NAME_LENGTH, edit_outline, get_outline
from app.learner.query import subject_knowledge_mastery
from app.memory import space_notes
from app.auth.deps import current_student
from app.services.materials import MaterialStore


class CheatSheetRequest(BaseModel):
    force: bool = False
    # The space's Pages notes live in the browser; the client may send them as extra source material.
    notes: str = Field(default="", max_length=20000)


class ConceptGraphRequest(BaseModel):
    force: bool = False


class MemoryNotesBody(BaseModel):
    content: str = Field(default="", max_length=8000)


class OutlineRequest(BaseModel):
    language: Literal["zh", "en"]
    revision: int | None = Field(default=None, ge=1)
    conversation_id: str | None = None


class _OutlineEdit(BaseModel):
    conversation_id: str
    revision: int = Field(ge=1)


class OutlineRename(_OutlineEdit):
    action: Literal["rename"]
    point_id: str
    name: str = Field(min_length=1, max_length=MAX_NAME_LENGTH)


class OutlineDelete(_OutlineEdit):
    action: Literal["delete"]
    point_id: str


class OutlineConfirm(_OutlineEdit):
    action: Literal["confirm"]


class DailyTaskConfirmation(BaseModel):
    day: date
    revision: int = Field(ge=1)
    selected_ids: list[str] = Field(min_length=1, max_length=7)


def subject_router(store: ChatStore, service=None, *, library: MaterialStore) -> APIRouter:
    router = APIRouter(prefix="/api/subjects", tags=["Subject"])
    @router.get("", response_model=list[Subject])
    def list_subjects():
        return store.subjects(current_student())

    @router.post("", response_model=Subject, status_code=201)
    def create_subject(body: CreateSubject):
        return store.create_subject(
            current_student(), body.name, body.description, body.instructions,
            goal=body.goal, level=body.level, deadline=body.deadline, color=body.color, icon=body.icon,
        )

    @router.get("/{subject_id}", response_model=Subject)
    def get_subject(subject_id: str):
        subject = store.subject(subject_id, current_student())
        if subject is None:
            raise HTTPException(404, "Subject 不存在或已删除。")
        return subject

    @router.patch("/{subject_id}", response_model=Subject)
    def update_subject(subject_id: str, body: UpdateSubject):
        changes = body.model_dump(exclude_unset=True)
        if "thread_model_key" in changes:
            # 空白等于「跟随主线」
            changes["thread_model_key"] = (changes["thread_model_key"] or "").strip() or None
        library = getattr(service, "model_library", None)
        key = changes.get("thread_model_key")
        if key and library is not None and library.effective_key(key) != key:
            raise HTTPException(404, "这个模型不存在或未启用。")
        subject = store.update_subject(subject_id, current_student(), changes)
        if subject is None:
            raise HTTPException(404, "Subject 不存在或已删除。")
        return subject

    @router.get("/{subject_id}/usage")
    def subject_usage(subject_id: str):
        if store.subject(subject_id, current_student()) is None:
            raise HTTPException(404, "学习空间不存在。")
        return store.usage(current_student(), subject_id=subject_id)

    def _view_or_404(subject_id: str) -> dict:
        view = store.space_memory_view(current_student(), subject_id)
        if view is None:  # 例如刚好被并发删掉
            raise HTTPException(404, "学习空间不存在。")
        return view

    @router.get("/{subject_id}/memory-notes")
    def memory_notes(subject_id: str):
        """本空间的 Memory.md：条目、最近写入记录（来源：支线合并 / 主线整理 / 手动编辑）。"""
        return _view_or_404(subject_id)

    @router.put("/{subject_id}/memory-notes")
    def replace_memory_notes(subject_id: str, body: MemoryNotesBody):
        result = store.replace_space_memory(current_student(), subject_id, body.content)
        if result is None:
            raise HTTPException(404, "学习空间不存在。")
        if not result.startswith(space_notes.OK_PREFIX):
            raise HTTPException(400, result)
        return {"result": result, **_view_or_404(subject_id)}

    @router.post("/{subject_id}/memory-notes/consolidate")
    async def consolidate_memory_notes(subject_id: str):
        student_id = current_student()
        try:
            if service is None:
                _view_or_404(subject_id)
                raise SpaceMemoryModelError
            result = await service.consolidate_space_memory(student_id, subject_id)
        except SpaceMemoryModelError as exc:
            raise HTTPException(503, "整理 Memory.md 的模型暂时不可用，请稍后重试。已写入的条目会保留。") from exc
        except TimeoutError as exc:
            raise HTTPException(504, "整理 Memory.md 超时，请稍后重试。已写入的条目会保留。") from exc
        if result is None:
            raise HTTPException(404, "学习空间不存在。")
        return result

    @router.post("/{subject_id}/memory-notes/{log_id}/revoke")
    def revoke_memory_note(subject_id: str, log_id: str):
        result = store.revoke_space_memory(current_student(), subject_id, log_id)
        if result is None:
            raise HTTPException(404, "学习空间或这次写入不存在。")
        if not result.startswith(space_notes.OK_PREFIX):
            raise HTTPException(409, result)
        return {"result": result, **_view_or_404(subject_id)}

    @router.get("/{subject_id}/thread-notes")
    def thread_notes(subject_id: str):
        """已合并支线的小结卡：每条支线的记忆。"""
        notes = store.space_thread_notes(current_student(), subject_id)
        if notes is None:
            raise HTTPException(404, "学习空间不存在。")
        return notes

    @router.get("/{subject_id}/memory-sync")
    def memory_sync_state(subject_id: str):
        state = store.space_memory_sync_state(current_student(), subject_id)
        if state is None:
            raise HTTPException(404, "学习空间不存在。")
        return state

    @router.post("/{subject_id}/memory-sync")
    async def sync_memory_now(subject_id: str):
        """立即把这个空间的记忆摘要写进总记忆（USER 笔记），不等间隔。"""
        # 手动点「立即同步」本身就是确认：即使开了「写入前确认」也直接写，不排队。
        write = service.write_curated if service is not None else run_in_threadpool
        result = await write(store.sync_space_memory, current_student(), subject_id, force=True)
        if result is None:
            raise HTTPException(404, "学习空间不存在。")
        return result

    @router.get("/{subject_id}/insights")
    def get_insights(subject_id: str):
        insights = subject_insights(store, current_student(), subject_id)
        if insights is None:
            raise HTTPException(404, "学习空间不存在或已删除。")
        return insights

    @router.get("/{subject_id}/knowledge")
    def get_knowledge(subject_id: str):
        points = subject_knowledge_mastery(store, current_student(), subject_id)
        if points is None:
            raise HTTPException(404, "学习空间不存在或已删除。")
        return {"subject_id": subject_id, "knowledge": points}

    @router.get("/{subject_id}/daily-tasks")
    async def daily_tasks(subject_id: str, language: Literal["zh", "en"] = "zh"):
        if service is None:
            raise HTTPException(503, "模型服务不可用。")
        return service.daily.open(current_student(), subject_id, language)

    @router.post("/{subject_id}/daily-tasks/confirm")
    def confirm_daily_tasks(subject_id: str, body: DailyTaskConfirmation):
        if service is None:
            raise HTTPException(503, "模型服务不可用。")
        return service.daily.confirm(current_student(), subject_id, body.day, body.revision, body.selected_ids)

    @router.get("/{subject_id}/outline")
    def space_outline(subject_id: str):
        return get_outline(store, current_student(), subject_id)

    @router.post("/{subject_id}/outline")
    async def generate_space_outline(subject_id: str, body: OutlineRequest):
        if service is None:
            raise HTTPException(503, "模型服务不可用。")
        return await service.outlines.generate(current_student(), subject_id, body.language,
                                               revision=body.revision, conversation_id=body.conversation_id)

    @router.patch("/{subject_id}/outline")
    def edit_space_outline(subject_id: str, body: Annotated[
        OutlineRename | OutlineDelete | OutlineConfirm, Field(discriminator="action")
    ]):
        return edit_outline(store, current_student(), subject_id, **body.model_dump())

    @router.post("/{subject_id}/cheatsheet")
    async def cheatsheet(subject_id: str, body: CheatSheetRequest | None = None):
        body = body or CheatSheetRequest()
        sheet = await build_cheatsheet(store, service, current_student(), subject_id, notes=body.notes, force=body.force)
        if sheet is None:
            raise HTTPException(404, "学习空间不存在或已删除。")
        return sheet

    @router.post("/{subject_id}/concept-graph")
    async def concept_graph(subject_id: str, body: ConceptGraphRequest | None = None):
        body = body or ConceptGraphRequest()
        graph = await build_concept_graph(store, service, current_student(), subject_id, force=body.force)
        if graph is None:
            raise HTTPException(404, "学习空间不存在或已删除。")
        return graph

    @router.get("/{subject_id}/threads", response_model=list[ConversationSummary])
    def list_threads(subject_id: str):
        threads = store.threads(subject_id, current_student())
        if threads is None:
            raise HTTPException(404, "学习空间不存在或已删除。")
        if service is not None:
            for item in threads:
                item.generating = service.is_generating(item.id)
        return threads

    @router.post("/{subject_id}/threads", response_model=Conversation, status_code=201)
    def create_thread(subject_id: str, body: CreateThread):
        try:
            thread_id = store.create_thread(
                current_student(), subject_id, title=body.title, anchor_message_id=body.anchor_message_id,
                client_request_id=body.client_request_id,
            )
        except LookupError as exc:
            raise HTTPException(404, str(exc)) from None
        conversation = store.conversation(thread_id, current_student())
        if conversation is None:
            raise HTTPException(404, "支线不存在或已删除。")
        return conversation

    @router.delete("/{subject_id}", status_code=204)
    def delete_subject(subject_id: str, materials: Literal["general", "delete"] = "general"):
        cleanup = library.delete_for_subject if materials == "delete" else None
        if not store.delete_subject(subject_id, current_student(), delete_materials=cleanup,
                                    clear_folders=library.delete_folders_for_subject):
            raise HTTPException(404, "Subject 不存在或已删除。")
        return Response(status_code=204)

    return router
