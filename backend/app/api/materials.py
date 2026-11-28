"""Course material endpoints for the current local student."""
import asyncio
from collections.abc import Awaitable, Callable
from contextlib import suppress
from typing import Annotated, Literal

from fastapi import APIRouter, File, HTTPException, Query, Request, Response, UploadFile
from pydantic import BaseModel, Field

from app.auth.deps import current_student
from app.models.schemas import SourceReference
from app.services.materials import MAX_UPLOAD_BYTES, Material, MaterialStore, UploadCancelled, UploadGuard


DISCONNECT_POLL_SECONDS = 0.5


class MoveMaterial(BaseModel):
    subject_id: str | None
    folder_id: str | None = None


class CreateFolder(BaseModel):
    name: str
    subject_id: str | None = None
    parent_id: str | None = None


class UpdateFolder(BaseModel):
    name: str | None = None
    parent_id: str | None = None


class BatchMove(BaseModel):
    material_ids: list[str] = Field(default_factory=list)
    folder_ids: list[str] = Field(default_factory=list)
    subject_id: str | None = None
    folder_id: str | None = None


async def unless_disconnected(library: MaterialStore, guard: UploadGuard, job: Awaitable[Material],
                              disconnected: Callable[[], Awaitable[bool]],
                              poll: float = DISCONNECT_POLL_SECONDS) -> Material:
    """解析可能要几分钟（识图）。前端取消上传就是断开连接：停掉解析，已经写进去的删掉，不留半截资料。"""
    task = asyncio.ensure_future(job)
    while True:
        done, _ = await asyncio.wait({task}, timeout=poll)
        if done:
            return task.result()
        if await disconnected():
            break
    guard.cancelled.set()
    task.cancel()
    with suppress(asyncio.CancelledError, UploadCancelled, HTTPException):
        await task
    if guard.inserted:
        library.delete(guard.inserted, guard.student_id)
    raise HTTPException(499, '上传已取消。')


def material_router(library: MaterialStore, subject_exists: Callable[[str, str], bool]) -> APIRouter:
    router = APIRouter(prefix='/api/materials', tags=['课程资料'])

    def owner(request: Request, student_id: str | None) -> str:
        student = current_student()
        if not request.headers.get("authorization") and student_id not in (None, student):
            raise HTTPException(422, 'student_id 无效。')
        return student

    @router.get('', response_model=list[Material])
    def list_materials(request: Request, student_id: str | None = None, subject_id: str | None = None, unassigned: bool = False):
        return library.list_materials(owner(request, student_id), subject_id, unassigned)

    @router.post('', response_model=Material, status_code=201)
    async def upload_material(request: Request, file: Annotated[UploadFile, File()], student_id: str | None = None,
                              subject_id: str | None = None, folder_id: str | None = None):
        scope = None
        try:
            student = owner(request, student_id)
            if subject_id is not None and not subject_exists(subject_id, student):
                raise HTTPException(404, 'Subject 不存在或已删除。')
            if subject_id is not None:
                scope = (student, subject_id)
                library.parsing[scope] = library.parsing.get(scope, 0) + 1
            data = await file.read(MAX_UPLOAD_BYTES + 1)
            if len(data) > MAX_UPLOAD_BYTES:
                raise HTTPException(413, '单份资料不能超过 100 MB。')
            guard = UploadGuard(student_id=student)
            return await unless_disconnected(
                library, guard, library.add_with_ocr(student, file.filename or '', data, subject_id, guard, folder_id),
                request.is_disconnected)
        finally:
            if scope is not None:
                remaining = library.parsing[scope] - 1
                if remaining:
                    library.parsing[scope] = remaining
                else:
                    del library.parsing[scope]
            await file.close()

    # /folders 与 /batch-move 必须写在 /{document_id} 前面，否则会被当成资料 id。
    @router.get('/folders')
    def list_folders(request: Request, student_id: str | None = None, subject_id: str | None = None,
                     general: bool = False):
        if not general and subject_id is None:
            raise HTTPException(422, '请指定 subject_id 或 general=true。')
        return library.list_folders(owner(request, student_id), subject_id, general)

    @router.post('/folders', status_code=201)
    def create_folder(body: CreateFolder, request: Request, student_id: str | None = None):
        return library.create_folder(owner(request, student_id), body.name, body.subject_id, body.parent_id)

    @router.patch('/folders/{folder_id}')
    def update_folder(folder_id: str, body: UpdateFolder, request: Request, student_id: str | None = None):
        student = owner(request, student_id)
        changes = body.model_fields_set
        folder = library.update_folder(folder_id, student, name=body.name, parent_id=body.parent_id,
                                       parent_given='parent_id' in changes)
        if folder is None:
            raise HTTPException(404, '文件夹不存在或已删除。')
        return folder

    @router.delete('/folders/{folder_id}', status_code=204)
    def delete_folder(folder_id: str, request: Request, mode: Literal['lift', 'all'] = 'lift',
                      student_id: str | None = None):
        if not library.delete_folder(folder_id, owner(request, student_id), mode):
            raise HTTPException(404, '文件夹不存在或已删除。')
        return Response(status_code=204)

    @router.post('/batch-move')
    def batch_move(body: BatchMove, request: Request, student_id: str | None = None):
        return library.batch_move(owner(request, student_id), body.material_ids, body.folder_ids,
                                  body.subject_id, body.folder_id)

    @router.get('/{document_id}/outline')
    def material_outline(document_id: str, request: Request, student_id: str | None = None):
        result = library.attachment(document_id, owner(request, student_id))
        if result is None:
            raise HTTPException(404, '资料不存在或已删除。')
        return {'outline': result['outline']}

    @router.get('/{document_id}/text')
    def material_text(document_id: str, request: Request, student_id: str | None = None):
        result = library.extracted_text(document_id, owner(request, student_id))
        if result is None:
            raise HTTPException(404, '资料不存在或已删除。')
        return result

    @router.get('/search', response_model=list[SourceReference])
    def search_materials(request: Request, q: Annotated[str, Query(min_length=1, max_length=600)],
                         limit: Annotated[int, Query(ge=1, le=10)] = 5,
                         student_id: str | None = None):
        query = q.strip()
        if not query:
            raise HTTPException(422, '搜索内容不能为空。')
        return library.search(owner(request, student_id), query, limit)

    @router.patch('/{document_id}', response_model=Material)
    def move_material(document_id: str, body: MoveMaterial):
        material = library.move(document_id, current_student(), body.subject_id, body.folder_id,
                                keep_folder='folder_id' not in body.model_fields_set)
        if material is None:
            raise HTTPException(404, '资料不存在或已删除。')
        return material

    @router.delete('/{document_id}', status_code=204)
    def delete_material(document_id: str, request: Request, student_id: str | None = None):
        if not library.delete(document_id, owner(request, student_id)):
            raise HTTPException(404, '资料不存在或已删除。')
        return Response(status_code=204)

    return router
