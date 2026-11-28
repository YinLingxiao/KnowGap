"""Small local course library with Chinese/English lexical search and source snapshots."""
import io
import json
import re
import sqlite3
import threading
from dataclasses import dataclass, field
from pathlib import PurePosixPath
from typing import Literal

from fastapi import HTTPException
from pypdf import PdfReader

from app.agents.llm import ProviderError
from app.memory.store import Store, ensure_column, new_id, now
from app.models.schemas import DEMO_STUDENT, Material as BaseMaterial, SourceReference
from app.services.office_readers import (
    Reading, read_doc, read_docx, read_ppt, read_pptx, read_xls, read_xlsx,
)

MAX_UPLOAD_BYTES = 100 * 1024 * 1024
MAX_TEXT = 200_000
MAX_DOCUMENTS = 300  # 所有空间合计；每个空间放一门课的讲义，30 份很快就满
MAX_PAGES = 200
MAX_FOLDER_DEPTH = 5
MAX_FOLDER_NAME = 60


class UploadCancelled(Exception):
    """上传途中前端取消了（断开连接）：不再写入资料库。"""


@dataclass
class UploadGuard:
    """一次上传的取消开关。解析在后台线程里跑，写库前看一眼；已经写进去的由上传接口负责删掉。"""
    student_id: str = ''
    cancelled: threading.Event = field(default_factory=threading.Event)
    inserted: str | None = None


CHUNK_SIZE = 1000
UNIT_LABELS = {'pdf': '页', 'docx': '节', 'pptx': '张幻灯片', 'xlsx': '个工作表', 'text': '页'}
# 旧版二进制格式存成对应的新格式类型（界面、技能、检索都按新格式处理），文件名保留原样
LEGACY_KINDS = {'doc': 'docx', 'ppt': 'pptx', 'xls': 'xlsx'}
SUPPORTED = {'pdf', 'txt', 'md', 'csv', 'docx', 'pptx', 'xlsx', *LEGACY_KINDS}
SUPPORTED_HINT = 'PDF、Word（.docx / .doc）、PowerPoint（.pptx / .ppt）、Excel（.xlsx / .xls）、TXT、Markdown 或 CSV'


class ScannedPdfError(HTTPException):
    """PDF 没有文字层（扫描图片）。上传入口可以改走识图模型转写。"""


class Material(BaseMaterial):
    """Extended library wire model; preserve the existing fields and legacy text kinds."""
    kind: Literal['pdf', 'txt', 'md', 'csv', 'docx', 'pptx', 'xlsx']
    # 原始文件字节数：前端预览面板用它在拉取整份文件前决定要不要降级成「下载查看」
    size_bytes: int = 0


def outline_for(pages: list[tuple[int | None, str]]) -> list[str]:
    headings = [m.group(1).strip() for _, text in pages
                for m in re.finditer(r'^#{1,6}\s+(.+)$', text, re.M)]
    if not headings:
        headings = [text.strip().splitlines()[0] for _, text in pages if text.strip()]
    # 课件常有几十张幻灯片：大纲要能列到每一张的标题，模型才知道后面讲了什么
    return list(dict.fromkeys(h[:200] for h in headings))[:80]


def terms(text: str) -> list[str]:
    tokens = []
    for word in re.findall(r"[a-zA-Z][a-zA-Z0-9_]*|[\u3400-\u9fff]+", text.lower()):
        if '\u3400' <= word[0] <= '\u9fff':
            tokens.extend(word)
            tokens.extend(word[i:i + 2] for i in range(len(word) - 1))
        else:
            tokens.append(word)
    return list(dict.fromkeys(tokens))


def chunks(text: str):
    """Keep original line boundaries so TXT/Markdown citations are reproducible."""
    buffer, start, end = '', 1, 1
    for number, line in enumerate(text.splitlines(), 1):
        for offset in range(0, max(len(line), 1), CHUNK_SIZE):
            part = line[offset:offset + CHUNK_SIZE]
            if buffer and len(buffer) + len(part) + 1 > CHUNK_SIZE:
                yield buffer, start, end
                buffer = ''
            if not buffer:
                start = number
            buffer += ('\n' if buffer else '') + part
            end = number
    if buffer.strip():
        yield buffer, start, end


def _decode_text(data: bytes) -> str:
    """文本资料的编码：UTF-8（带或不带 BOM）、带 BOM 的 UTF-16，再退回 GB18030（国内导出的 CSV 常是 GBK）。"""
    if data[:2] in (b'\xff\xfe', b'\xfe\xff'):
        try:
            return data.decode('utf-16')
        except UnicodeError:
            pass
    try:
        return data.decode('utf-8-sig')
    except UnicodeError:
        pass
    try:
        return data.decode('gb18030')
    except UnicodeError:
        raise HTTPException(422, '无法识别文本编码，请另存为 UTF-8 后上传。') from None


def _read_pdf(data: bytes) -> Reading:
    if not data.lstrip().startswith(b'%PDF-'):
        raise HTTPException(422, '文件不是有效的 PDF。')
    try:
        reader = PdfReader(io.BytesIO(data), strict=False)
        if reader.is_encrypted:
            try:
                unlocked = reader.decrypt('')  # 很多 PDF 只是限制编辑，没有打开密码
            except Exception:  # noqa: BLE001
                unlocked = 0
            if not unlocked:
                raise HTTPException(422, '这份 PDF 需要密码才能打开，请先解除密码。')
        if len(reader.pages) > MAX_PAGES:
            raise HTTPException(413, f'单份资料最多 {MAX_PAGES} 页，请按章节拆分。')
        pages, empty, length = [], [], 0
        for number, page in enumerate(reader.pages, 1):
            text = (page.extract_text() or '').replace('\x00', '')
            if not text.strip():
                empty.append(number)
            length += len(text)
            if length > MAX_TEXT:
                raise HTTPException(413, '资料文字过多，请按章节拆分。')
            pages.append((number, text))
    except HTTPException:
        raise
    except Exception:
        raise HTTPException(422, 'PDF 无法解析，请确认文件完整并包含可复制的文字。') from None
    notes = []
    if empty and len(empty) < len(pages):
        shown = '、'.join(str(n) for n in empty[:12])
        notes.append(f'第 {shown}{" 等" if len(empty) > 12 else ""} 页没有可读的文字（可能是扫描图片或纯图片页），这些页的内容没有读取。')
    return Reading(pages, notes)


_OFFICE_READERS = {'docx': read_docx, 'pptx': read_pptx, 'xlsx': read_xlsx,
                   'doc': read_doc, 'ppt': read_ppt, 'xls': read_xls}
_LEGACY_HINT = {'doc': 'Word', 'ppt': 'PowerPoint', 'xls': 'Excel'}


def extract_document(filename: str, data: bytes, *, allow_empty: bool = False) -> tuple[str, Reading]:
    """读取一份资料，返回 (类型, Reading)。旧版 doc / ppt / xls 的类型记作 docx / pptx / xlsx。"""
    if len(data) > MAX_UPLOAD_BYTES:
        raise HTTPException(413, '单份资料不能超过 100 MB。')
    ext = PurePosixPath(filename).suffix.lower().lstrip('.')
    if ext not in SUPPORTED:
        raise HTTPException(415, f'请上传 {SUPPORTED_HINT} 文件。')
    if not data:
        raise HTTPException(422, '文件为空，请选择包含文字的资料。')
    if ext == 'pdf':
        reading = _read_pdf(data)
    elif ext in _OFFICE_READERS:
        # 扩展名和内容对不上（有人直接改了后缀）时，按内容读：OLE 复合文档是旧格式，ZIP 是新格式
        if data.startswith(b'\xd0\xcf\x11\xe0'):
            ext = {'docx': 'doc', 'pptx': 'ppt', 'xlsx': 'xls'}.get(ext, ext)
        elif data.startswith(b'PK'):
            ext = {'doc': 'docx', 'ppt': 'pptx', 'xls': 'xlsx'}.get(ext, ext)
        legacy = ext in LEGACY_KINDS
        if not data.startswith((b'\xd0\xcf\x11\xe0', b'PK')):
            raise HTTPException(422, '文件无法解析：内容不是有效的 Office 文件，请确认文件完整，或另存为新格式后上传。')
        try:
            reading = _OFFICE_READERS[ext](data)
        except HTTPException:
            raise
        except Exception:
            if legacy:
                raise HTTPException(422, f'这份旧版文件没能解析（可能已损坏、加密或版本过旧）。请在 {_LEGACY_HINT[ext]} 或 WPS 里另存为新格式后上传。') from None
            raise HTTPException(422, '文件无法解析，请确认文件完整、未加密且格式正确。') from None
    else:
        text = _decode_text(data)
        text = text.replace('\x00', '')
        if len(text) > MAX_TEXT:
            raise HTTPException(413, '资料文字过多，请按章节拆分。')
        reading = Reading([(None, text)], [])
    if len(reading.pages) > MAX_PAGES:
        raise HTTPException(413, f'单份资料最多 {MAX_PAGES} 页/节/幻灯片/工作表，请按章节拆分。')
    if sum(len(text) for _, text in reading.pages) > MAX_TEXT:
        raise HTTPException(413, '资料文字过多，请按章节拆分。')
    if not allow_empty and not any(text.strip() for _, text in reading.pages):
        if ext == 'pdf':
            raise ScannedPdfError(422, '这份 PDF 是扫描图片，暂不支持识别文字')
        raise HTTPException(422, '没有提取到文字，请选择包含文字的资料。')
    return LEGACY_KINDS.get(ext, ext), reading


def extract(filename: str, data: bytes) -> tuple[str, list[tuple[int | None, str]]]:
    kind, reading = extract_document(filename, data)
    return kind, reading.pages


def folder_name(raw: str) -> str:
    """文件夹名：去首尾空白后 1～60 字，不含控制字符和路径分隔符。"""
    name = (raw or '').strip()
    if not name:
        raise HTTPException(409, '文件夹名不能为空。')
    if len(name) > MAX_FOLDER_NAME:
        raise HTTPException(409, f'文件夹名不能超过 {MAX_FOLDER_NAME} 个字符。')
    if '/' in name or '\\' in name:
        raise HTTPException(409, '文件夹名不能包含 / 或 \\。')
    if any(ord(ch) < 32 or ord(ch) == 127 for ch in name):
        raise HTTPException(409, '文件夹名不能包含控制字符。')
    return name


def folder_wire(row: sqlite3.Row) -> dict:
    """文件夹接口的输出：平铺列表，前端自己拼树。"""
    return {'id': row['id'], 'name': row['name'], 'parentId': row['parent_id'],
            'subjectId': row['subject_id'], 'createdAt': row['created_at']}



class MaterialStore:
    def __init__(self, store: Store):
        self.store = store
        self.parsing: dict[tuple[str, str], int] = {}
        # FileStore：保存上传原件，让 AI 能在原件上修改（edit_document）。由 main.py 挂上
        self.originals = None
        # async (pdf 字节) -> Reading：扫描版 PDF 转写，由 main.py 挂上；没有时扫描件直接报错
        self.ocr = None
        # async (kind, 原件字节, Reading) -> Reading：把课件 / Word 文档里的图片交给识图模型，文字并回对应的页或节
        self.slide_ocr = None

    def initialize(self):
        with self.store.connection() as db:
            db.executescript('''
                CREATE TABLE IF NOT EXISTS course_materials (
                    id TEXT PRIMARY KEY, student_id TEXT NOT NULL, title TEXT NOT NULL,
                    kind TEXT NOT NULL, page_count INTEGER NOT NULL, chunk_count INTEGER NOT NULL,
                    created_at TEXT NOT NULL
                );
                CREATE TABLE IF NOT EXISTS course_chunks (
                    id TEXT PRIMARY KEY, document_id TEXT NOT NULL REFERENCES course_materials(id) ON DELETE CASCADE,
                    content TEXT NOT NULL, page INTEGER, start_line INTEGER, end_line INTEGER
                );
                CREATE VIRTUAL TABLE IF NOT EXISTS course_index USING fts5(chunk_id UNINDEXED, terms);
                CREATE TABLE IF NOT EXISTS material_folders (
                    id TEXT PRIMARY KEY, student_id TEXT NOT NULL, subject_id TEXT,
                    parent_id TEXT, name TEXT NOT NULL, created_at TEXT NOT NULL
                );
                CREATE INDEX IF NOT EXISTS material_folders_scope
                    ON material_folders(student_id, subject_id, parent_id);
            ''')
            # NULL = not filed under a Subject ("未归类").
            ensure_column(db, 'course_materials', 'subject_id', 'TEXT')
            # NULL = 所在空间（或通用资料库）的根目录；本卡只做数据库里的虚拟文件夹
            ensure_column(db, 'course_materials', 'folder_id', 'TEXT')
            ensure_column(db, 'course_materials', 'outline_json', "TEXT NOT NULL DEFAULT '[]'")
            ensure_column(db, 'course_materials', 'chars', 'INTEGER NOT NULL DEFAULT 0')
            # 读取说明：哪些内容没读到（图片里的字、隐藏页、扫描页……），交给模型如实告诉学生
            ensure_column(db, 'course_materials', 'notes_json', "TEXT NOT NULL DEFAULT '[]'")
            # 识图模型读出的文字（页码 → 文字）：原件里没有，read_document 重新解析原件时用它补回
            ensure_column(db, 'course_materials', 'ocr_json', "TEXT NOT NULL DEFAULT '{}'")
            # 原始文件字节数：预览面板用它判断要不要降级，历史记录没有这列时统一按 0（会直接尝试渲染，不影响正确性）
            ensure_column(db, 'course_materials', 'size_bytes', 'INTEGER NOT NULL DEFAULT 0')

    def migrate_legacy_owner(self, student_id: str) -> None:
        """Reassign uploads from the old fixed API identity to the local profile."""
        if student_id == DEMO_STUDENT:
            return
        with self.store.connection() as db:
            db.execute('BEGIN IMMEDIATE')
            db.execute('''
                UPDATE stored_files SET student_id = ?
                WHERE student_id = ? AND origin = 'upload'
                  AND id IN (SELECT id FROM course_materials WHERE student_id = ?)
            ''', (student_id, DEMO_STUDENT, DEMO_STUDENT))
            # Chunks and FTS entries follow the unchanged material and chunk IDs.
            db.execute('UPDATE course_materials SET student_id = ? WHERE student_id = ?',
                       (student_id, DEMO_STUDENT))

    async def add_with_ocr(self, student_id: str, filename: str, data: bytes, subject_id: str | None = None,
                           guard: UploadGuard | None = None, folder_id: str | None = None) -> Material:
        """上传入口用这个：扫描版 PDF 先尝试让识图模型转写，其余和 add 一样。"""
        from starlette.concurrency import run_in_threadpool

        extension = PurePosixPath(filename).suffix.lower()
        # 课件和 Word 文档里的图片交给识图模型（旧版 .doc 不读图片）
        if self.slide_ocr is not None and extension in ('.ppt', '.pptx', '.docx'):
            return await self._add_slides(student_id, filename, data, subject_id, guard, folder_id)
        try:
            return await run_in_threadpool(self.add, student_id, filename, data, subject_id, None, guard,
                                           validate_subject=True, folder_id=folder_id)
        except ScannedPdfError:
            if self.ocr is None:
                raise
            try:
                reading = await self.ocr(data)
            except ProviderError as exc:
                raise HTTPException(422 if exc.status_code == 503 else 502, exc.detail) from None
            return await run_in_threadpool(self.add, student_id, filename, data, subject_id, ('pdf', reading), guard,
                                           validate_subject=True, folder_id=folder_id)

    async def _add_slides(self, student_id: str, filename: str, data: bytes, subject_id: str | None,
                          guard: UploadGuard | None = None, folder_id: str | None = None) -> Material:
        """课件：先读文字，再让识图模型读幻灯片里的图片；图片读不了不影响文字。"""
        from starlette.concurrency import run_in_threadpool

        kind, reading = await run_in_threadpool(extract_document, filename, data, allow_empty=True)
        try:
            reading = await self.slide_ocr(kind, data, reading)
        except Exception:  # noqa: BLE001 - 图片只是增强，失败时保留已读到的文字
            pass
        if not any(text.strip() for _, text in reading.pages):
            raise HTTPException(422, '没有提取到文字，请选择包含文字的资料。')
        return await run_in_threadpool(self.add, student_id, filename, data, subject_id, (kind, reading), guard,
                                       validate_subject=True, folder_id=folder_id)

    @staticmethod
    def _check_subject(db: sqlite3.Connection, student_id: str, subject_id: str | None) -> None:
        if subject_id is not None and not db.execute(
            'SELECT 1 FROM subjects WHERE id = ? AND student_id = ?', (subject_id, student_id),
        ).fetchone():
            raise HTTPException(404, 'Subject 不存在或已删除。')

    @staticmethod
    def _folder_row(db: sqlite3.Connection, student_id: str, folder_id: str) -> sqlite3.Row | None:
        return db.execute('SELECT * FROM material_folders WHERE id = ? AND student_id = ?',
                          (folder_id, student_id)).fetchone()

    @classmethod
    def _folder_depth(cls, db: sqlite3.Connection, student_id: str, folder_id: str) -> int:
        """根目录下的文件夹算第 1 层。"""
        depth, seen, current = 0, set(), folder_id
        while current is not None and current not in seen:
            seen.add(current)
            row = db.execute('SELECT parent_id FROM material_folders WHERE id = ? AND student_id = ?',
                             (current, student_id)).fetchone()
            if row is None:
                break
            depth += 1
            current = row['parent_id']
        return depth

    @classmethod
    def _folder_subtree(cls, db: sqlite3.Connection, student_id: str, folder_id: str) -> list[sqlite3.Row]:
        found: list[sqlite3.Row] = []
        queue, seen = [folder_id], set()
        while queue:
            current = queue.pop(0)
            if current in seen:
                continue
            seen.add(current)
            row = cls._folder_row(db, student_id, current)
            if row is None:
                continue
            found.append(row)
            queue.extend(child['id'] for child in db.execute(
                'SELECT id FROM material_folders WHERE parent_id = ? AND student_id = ?', (current, student_id)))
        return found

    @classmethod
    def _folder_subtree_height(cls, db: sqlite3.Connection, student_id: str, folder_id: str) -> int:
        base = cls._folder_depth(db, student_id, folder_id)
        return max((cls._folder_depth(db, student_id, row['id']) - base + 1
                    for row in cls._folder_subtree(db, student_id, folder_id)), default=1)

    @classmethod
    def _folder_chain_contains(cls, db: sqlite3.Connection, student_id: str,
                               start_parent_id: str | None, folder_id: str) -> bool:
        """parent 链上是否出现 folder_id（用于禁止移进自己或子孙）。"""
        seen, current = set(), start_parent_id
        while current is not None and current not in seen:
            if current == folder_id:
                return True
            seen.add(current)
            row = db.execute('SELECT parent_id FROM material_folders WHERE id = ? AND student_id = ?',
                             (current, student_id)).fetchone()
            current = row['parent_id'] if row is not None else None
        return False

    @classmethod
    def _folder_name_taken(cls, db: sqlite3.Connection, student_id: str, subject_id: str | None,
                           parent_id: str | None, name: str, exclude_id: str | None = None) -> bool:
        sql = ('SELECT 1 FROM material_folders WHERE student_id = ? AND subject_id IS ? AND parent_id IS ? '
               'AND lower(name) = lower(?)')
        params: list[object] = [student_id, subject_id, parent_id, name]
        if exclude_id is not None:
            sql += ' AND id != ?'
            params.append(exclude_id)
        return db.execute(sql, params).fetchone() is not None

    @classmethod
    def _folder_free_name(cls, db: sqlite3.Connection, student_id: str, subject_id: str | None,
                          parent_id: str | None, name: str, exclude_id: str | None = None) -> str:
        """lift 删除时给同名子文件夹加「（2）」「（3）」后缀。"""
        if not cls._folder_name_taken(db, student_id, subject_id, parent_id, name, exclude_id=exclude_id):
            return name
        index = 2
        while True:
            suffix = f'（{index}）'
            candidate = name[:MAX_FOLDER_NAME - len(suffix)] + suffix
            if not cls._folder_name_taken(db, student_id, subject_id, parent_id, candidate, exclude_id=exclude_id):
                return candidate
            index += 1

    @classmethod
    def _check_folder(cls, db: sqlite3.Connection, student_id: str, folder_id: str,
                      subject_id: str | None) -> sqlite3.Row:
        row = cls._folder_row(db, student_id, folder_id)
        if row is None:
            raise HTTPException(404, '文件夹不存在或已删除。')
        if row['subject_id'] != subject_id:
            raise HTTPException(409, '文件夹和资料只能放进同一个空间的文件夹里。')
        return row

    def list_folders(self, student_id: str, subject_id: str | None = None, general: bool = False) -> list[dict]:
        """A space's folder tree, or the general library's when general=True."""
        scope = None if general else subject_id
        with self.store.connection() as db:
            if scope is not None:
                self._check_subject(db, student_id, scope)
            rows = db.execute('SELECT * FROM material_folders WHERE student_id = ? AND subject_id IS ? '
                              'ORDER BY created_at, name', (student_id, scope)).fetchall()
            return [folder_wire(row) for row in rows]

    def create_folder(self, student_id: str, name: str, subject_id: str | None,
                      parent_id: str | None = None) -> dict:
        name = folder_name(name)
        with self.store.connection() as db:
            db.execute('BEGIN IMMEDIATE')
            self._check_subject(db, student_id, subject_id)
            if parent_id is not None:
                parent = self._folder_row(db, student_id, parent_id)
                if parent is None:
                    raise HTTPException(404, '文件夹不存在或已删除。')
                if parent['subject_id'] != subject_id:
                    raise HTTPException(409, '文件夹和资料只能放进同一个空间的文件夹里。')
                if self._folder_depth(db, student_id, parent_id) >= MAX_FOLDER_DEPTH:
                    raise HTTPException(409, f'文件夹最多嵌套 {MAX_FOLDER_DEPTH} 层。')
            if self._folder_name_taken(db, student_id, subject_id, parent_id, name):
                raise HTTPException(409, '同一个位置已经有同名文件夹了。')
            folder_id = new_id('folder')
            db.execute('INSERT INTO material_folders(id, student_id, subject_id, parent_id, name, created_at) '
                       'VALUES (?, ?, ?, ?, ?, ?)',
                       (folder_id, student_id, subject_id, parent_id, name, now()))
            return folder_wire(self._folder_row(db, student_id, folder_id))

    def update_folder(self, folder_id: str, student_id: str, *, name: str | None = None,
                      parent_id: str | None = None, parent_given: bool = False) -> dict | None:
        with self.store.connection() as db:
            db.execute('BEGIN IMMEDIATE')
            row = self._folder_row(db, student_id, folder_id)
            if row is None:
                return None
            subject_id = row['subject_id']
            new_name = folder_name(name) if name is not None else row['name']
            if name is not None and self._folder_name_taken(
                db, student_id, subject_id, row['parent_id'], new_name, exclude_id=folder_id,
            ):
                raise HTTPException(409, '同一个位置已经有同名文件夹了。')
            new_parent = row['parent_id']
            if parent_given:
                new_parent = parent_id
                if parent_id is not None:
                    parent = self._folder_row(db, student_id, parent_id)
                    if parent is None:
                        raise HTTPException(404, '文件夹不存在或已删除。')
                    if parent['subject_id'] != subject_id:
                        raise HTTPException(409, '文件夹和资料只能放进同一个空间的文件夹里。')
                    if self._folder_chain_contains(db, student_id, parent_id, folder_id):
                        raise HTTPException(409, '不能把文件夹移动到它自己或它的子文件夹里。')
                    depth = self._folder_depth(db, student_id, parent_id)
                    height = self._folder_subtree_height(db, student_id, folder_id)
                    if depth + height > MAX_FOLDER_DEPTH:
                        raise HTTPException(409, f'文件夹最多嵌套 {MAX_FOLDER_DEPTH} 层。')
                if self._folder_name_taken(db, student_id, subject_id, new_parent, new_name, exclude_id=folder_id):
                    raise HTTPException(409, '同一个位置已经有同名文件夹了。')
            db.execute('UPDATE material_folders SET name = ?, parent_id = ? WHERE id = ? AND student_id = ?',
                       (new_name, new_parent, folder_id, student_id))
            return folder_wire(self._folder_row(db, student_id, folder_id))

    def delete_folder(self, folder_id: str, student_id: str, mode: Literal['lift', 'all'] = 'lift') -> bool:
        with self.store.connection() as db:
            db.execute('BEGIN IMMEDIATE')
            row = self._folder_row(db, student_id, folder_id)
            if row is None:
                return False
            if mode == 'all':
                subtree = self._folder_subtree(db, student_id, folder_id)
                ids = [item['id'] for item in subtree]
                placeholders = ','.join('?' for _ in ids)
                materials = [item['id'] for item in db.execute(
                    f'SELECT id FROM course_materials WHERE student_id = ? AND folder_id IN ({placeholders})',
                    [student_id, *ids],
                )]
                # 删资料必须走 _delete_records，索引和原件一起删掉。
                self._delete_records(db, student_id, materials)
                db.execute(f'DELETE FROM material_folders WHERE id IN ({placeholders})', ids)
            else:
                parent_id, subject_id = row['parent_id'], row['subject_id']
                children = db.execute('SELECT * FROM material_folders WHERE student_id = ? AND parent_id = ?',
                                      (student_id, folder_id)).fetchall()
                for child in children:
                    # 被删文件夹本身即将消失，不能在改名比较里算作同级冲突。
                    renamed = self._folder_free_name(db, student_id, subject_id, parent_id, child['name'],
                                                     exclude_id=folder_id)
                    db.execute('UPDATE material_folders SET parent_id = ?, name = ? WHERE id = ?',
                               (parent_id, renamed, child['id']))
                db.execute('UPDATE course_materials SET folder_id = ? WHERE folder_id = ? AND student_id = ?',
                           (parent_id, folder_id, student_id))
                db.execute('DELETE FROM material_folders WHERE id = ? AND student_id = ?', (folder_id, student_id))
            return True

    def delete_folders_for_subject(self, db: sqlite3.Connection, subject_id: str, student_id: str) -> None:
        """删除空间时一并删除该空间的文件夹（在调用方的事务里执行）。"""
        db.execute('DELETE FROM material_folders WHERE subject_id = ? AND student_id = ?', (subject_id, student_id))

    def batch_move(self, student_id: str, material_ids: list[str], folder_ids: list[str],
                   subject_id: str | None, folder_id: str | None) -> dict:
        material_ids = list(dict.fromkeys(material_ids))
        folder_ids = list(dict.fromkeys(folder_ids))
        with self.store.connection() as db:
            db.execute('BEGIN IMMEDIATE')
            self._check_subject(db, student_id, subject_id)
            if folder_id is not None:
                self._check_folder(db, student_id, folder_id, subject_id)
            for document_id in material_ids:
                if not db.execute('SELECT 1 FROM course_materials WHERE id = ? AND student_id = ?',
                                  (document_id, student_id)).fetchone():
                    raise HTTPException(404, '资料不存在或已删除。')
            seen_names: set[str] = set()
            for target_id in folder_ids:
                row = self._folder_row(db, student_id, target_id)
                if row is None:
                    raise HTTPException(404, '文件夹不存在或已删除。')
                if row['subject_id'] != subject_id:
                    raise HTTPException(409, '文件夹和资料只能放进同一个空间的文件夹里。')
                if folder_id == target_id or self._folder_chain_contains(db, student_id, folder_id, target_id):
                    raise HTTPException(409, '不能把文件夹移动到它自己或它的子文件夹里。')
                depth = self._folder_depth(db, student_id, folder_id) if folder_id is not None else 0
                if depth + self._folder_subtree_height(db, student_id, target_id) > MAX_FOLDER_DEPTH:
                    raise HTTPException(409, f'文件夹最多嵌套 {MAX_FOLDER_DEPTH} 层。')
                name_key = row['name'].lower()
                if name_key in seen_names or self._folder_name_taken(
                    db, student_id, subject_id, folder_id, row['name'], exclude_id=target_id,
                ):
                    raise HTTPException(409, '同一个位置已经有同名文件夹了。')
                seen_names.add(name_key)
            if material_ids:
                placeholders = ','.join('?' for _ in material_ids)
                db.execute(f'UPDATE course_materials SET subject_id = ?, folder_id = ? '
                           f'WHERE student_id = ? AND id IN ({placeholders})',
                           [subject_id, folder_id, student_id, *material_ids])
            if folder_ids:
                placeholders = ','.join('?' for _ in folder_ids)
                db.execute(f'UPDATE material_folders SET parent_id = ? '
                           f'WHERE student_id = ? AND id IN ({placeholders})',
                           [folder_id, student_id, *folder_ids])
            return {'materials': len(material_ids), 'folders': len(folder_ids)}

    def add(self, student_id: str, filename: str, data: bytes, subject_id: str | None = None,
            preread: tuple[str, Reading] | None = None, guard: UploadGuard | None = None,
            *, validate_subject: bool = False, folder_id: str | None = None) -> Material:
        if len(data) > MAX_UPLOAD_BYTES:
            raise HTTPException(413, '单份资料不能超过 100 MB。')
        title = PurePosixPath(filename.replace('\\', '/')).name
        title = ''.join(c for c in title if ord(c) >= 32 and ord(c) != 127)[:140] or '课程资料'
        kind, reading = preread if preread is not None else extract_document(title, data)
        pages = reading.pages
        document_id = new_id('material')
        records = [(new_id('source'), document_id, text, page,
                    start if page is None else None, end if page is None else None)
                   for page, content in pages for text, start, end in chunks(content) if text.strip()]
        material = Material(id=document_id, title=title, kind=kind,
                            page_count=len(pages) if kind in {'pdf', 'docx', 'pptx', 'xlsx'} else 0,
                            chunk_count=len(records), created_at=now(), subject_id=subject_id,
                            folder_id=folder_id, size_bytes=len(data))
        with self.store.connection() as db:
            db.execute('BEGIN IMMEDIATE')
            if guard is not None and guard.cancelled.is_set():
                raise UploadCancelled()
            if validate_subject:
                self._check_subject(db, student_id, subject_id)
            if folder_id is not None:
                self._check_folder(db, student_id, folder_id, subject_id)
            count = db.execute('SELECT COUNT(*) FROM course_materials WHERE student_id = ?', (student_id,)).fetchone()[0]
            if count >= MAX_DOCUMENTS:
                raise HTTPException(409, f'最多保存 {MAX_DOCUMENTS} 份资料，请删除不需要的资料后再上传。')
            db.execute('INSERT INTO course_materials(id, student_id, title, kind, page_count, chunk_count, created_at, '
                       'subject_id, outline_json, chars, notes_json, ocr_json, size_bytes, folder_id) '
                       'VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)',
                       (document_id, student_id, title, kind, material.page_count, len(records), material.created_at,
                        subject_id, json.dumps(outline_for(pages), ensure_ascii=False), sum(len(text) for _, text in pages),
                        json.dumps(reading.notes, ensure_ascii=False),
                        json.dumps({str(page): text for page, text in reading.extra.items()}, ensure_ascii=False),
                        len(data), folder_id))
            db.executemany('INSERT INTO course_chunks VALUES (?, ?, ?, ?, ?, ?)', records)
            db.executemany('INSERT INTO course_index(chunk_id, terms) VALUES (?, ?)',
                           [(record[0], ' '.join(terms(record[2]))) for record in records])
        if guard is not None:
            guard.inserted = document_id
        if self.originals is not None:
            try:
                self.originals.save_original(document_id, student_id, title, kind, data)
            except Exception:
                pass  # 原件只用于修改；保存不了不影响读取和检索
        return material

    def recognized_text(self, document_id: str, student_id: str) -> tuple[dict[int, str], list[str]]:
        """上传时由识图模型读出的文字（页码 → 文字），和当时的读取说明。没有就返回空。"""
        with self.store.connection() as db:
            row = db.execute('SELECT ocr_json, notes_json FROM course_materials WHERE id = ? AND student_id = ?',
                             (document_id, student_id)).fetchone()
        if row is None:
            return {}, []
        try:
            return {int(page): text for page, text in json.loads(row['ocr_json'] or '{}').items()}, json.loads(row['notes_json'] or '[]')
        except (ValueError, TypeError):
            return {}, []

    def attachment(self, document_id: str, student_id: str, *, excerpt: bool = False,
                   excerpt_limit: int = 3000) -> dict | None:
        """Owner-scoped attachment metadata, including a bounded first-turn preview."""
        with self.store.connection() as db:
            row = db.execute('SELECT * FROM course_materials WHERE id = ? AND student_id = ?',
                             (document_id, student_id)).fetchone()
            if row is None:
                return None
            kind = row['kind'] if row['kind'] in UNIT_LABELS else 'text'
            result = dict(id=row['id'], name=row['title'], kind=kind, units=row['page_count'] or 1,
                          unit_label=UNIT_LABELS[kind], chars=row['chars'],
                          outline=json.loads(row['outline_json']), subject_id=row['subject_id'],
                          notes=json.loads(row['notes_json'] or '[]'))
            if excerpt:
                # rowid preserves original extraction order, including chunks on the same page.
                preview = ''
                for chunk in db.execute('SELECT content FROM course_chunks WHERE document_id = ? ORDER BY rowid',
                                        (document_id,)):
                    preview += ('\n' if preview else '') + chunk['content']
                    if len(preview) >= excerpt_limit:
                        break
                result['excerpt'] = preview[:excerpt_limit]
                # 让模型知道这是不是全文：不是全文时只能据可见部分作答，并提示学生按页追问
                result['excerpt_complete'] = len(preview) <= excerpt_limit and len(preview) >= (row['chars'] or 0) * 0.9
            return result

    def extracted_text(self, document_id: str, student_id: str, limit: int = MAX_TEXT) -> dict | None:
        """上传时提取的正文，按页/节/幻灯片分组，给预览面板的「文字版」兜底。

        原件丢失、旧版 .doc / .ppt 无法做排版渲染、或浏览器渲染失败时，学生仍能在应用里读到内容。
        只返回去标识后的纯文本，不返回文件路径或原始字节。
        """
        with self.store.connection() as db:
            row = db.execute(
                'SELECT title, kind, notes_json FROM course_materials WHERE id = ? AND student_id = ?',
                (document_id, student_id),
            ).fetchone()
            if row is None:
                return None
            pages: list[tuple[int | None, list[str]]] = []
            total = 0
            truncated = False
            for chunk in db.execute(
                'SELECT page, content FROM course_chunks WHERE document_id = ? ORDER BY rowid',
                (document_id,),
            ):
                page = chunk['page']
                if not pages or pages[-1][0] != page:
                    pages.append((page, []))
                content = chunk['content']
                remaining = limit - total
                if remaining <= 0:
                    truncated = True
                    break
                if len(content) > remaining:
                    content = content[:remaining]
                    truncated = True
                if content:
                    pages[-1][1].append(content)
                    total += len(content)
                if truncated:
                    break
            try:
                notes = json.loads(row['notes_json'] or '[]')
            except (ValueError, TypeError):
                notes = []
            return {
                'title': row['title'],
                'kind': row['kind'],
                'truncated': truncated,
                'pages': [{'page': page, 'text': '\n'.join(parts)} for page, parts in pages if parts],
                'notes': [note for note in notes if isinstance(note, str)],
            }

    def list_materials(self, student_id: str, subject_id: str | None = None, unassigned: bool = False) -> list[Material]:
        """All materials by default; one Subject's, or only unassigned ones, when asked."""
        with self.store.connection() as db:
            rows = db.execute('''
                SELECT * FROM course_materials WHERE student_id = ?
                AND (? = 0 OR subject_id IS NULL) AND (? IS NULL OR subject_id = ?) ORDER BY created_at DESC
            ''', (student_id, int(unassigned), subject_id, subject_id)).fetchall()
            return [Material(**dict(row)) for row in rows]

    def move(self, document_id: str, student_id: str, subject_id: str | None,
             folder_id: str | None = None, *, keep_folder: bool = False) -> Material | None:
        with self.store.connection() as db:
            db.execute('BEGIN IMMEDIATE')
            row = db.execute('SELECT * FROM course_materials WHERE id = ? AND student_id = ?',
                             (document_id, student_id)).fetchone()
            if row is None:
                return None
            self._check_subject(db, student_id, subject_id)
            # 老调用只传 subject_id：同空间移动保持原来的 folder；跨空间移动落到目标根目录。
            target_folder = row['folder_id'] if keep_folder and subject_id == row['subject_id'] else folder_id
            if target_folder is not None:
                self._check_folder(db, student_id, target_folder, subject_id)
            db.execute('UPDATE course_materials SET subject_id = ?, folder_id = ? WHERE id = ?',
                       (subject_id, target_folder, document_id))
            return Material(**(dict(row) | {'subject_id': subject_id, 'folder_id': target_folder}))

    def _delete_records(self, db: sqlite3.Connection, student_id: str, document_ids: list[str]) -> None:
        if not document_ids:
            return
        placeholders = ','.join('?' for _ in document_ids)
        db.execute('DELETE FROM course_index WHERE chunk_id IN (SELECT id FROM course_chunks '
                   f'WHERE document_id IN ({placeholders}))', document_ids)
        # Foreign keys cascade the document deletion to the extracted chunks.
        db.execute(f'DELETE FROM course_materials WHERE id IN ({placeholders})', document_ids)
        if self.originals is not None:
            self.originals.delete_originals(db, student_id, document_ids)

    def delete_for_subject(self, db: sqlite3.Connection, subject_id: str, student_id: str) -> None:
        rows = db.execute('SELECT id FROM course_materials WHERE subject_id = ? AND student_id = ?',
                          (subject_id, student_id)).fetchall()
        self._delete_records(db, student_id, [row['id'] for row in rows])

    def delete(self, document_id: str, student_id: str) -> bool:
        with self.store.connection() as db:
            db.execute('BEGIN IMMEDIATE')
            if not db.execute('SELECT id FROM course_materials WHERE id = ? AND student_id = ?', (document_id, student_id)).fetchone():
                return False
            self._delete_records(db, student_id, [document_id])
        return True

    def search_scoped(self, student_id: str, query: str, limit: int, subject_id: str | None) -> list[SourceReference]:
        """A Subject's own knowledge first, then unassigned materials; other Subjects' files are never mixed in.

        Only Subject conversations get two numbered segments (空间资料N / 通用资料N). Free chats keep the
        neutral 资料N labels so attachments and the materials API do not change shape.
        """
        if subject_id is None:
            return self.search(student_id, query, limit, scope=None)
        space = self.search(student_id, query, limit, scope=subject_id)
        general = self.search(student_id, query, limit - len(space), scope=None) if len(space) < limit else []
        return ([source.model_copy(update={'label': f'空间资料{index}'}) for index, source in enumerate(space, 1)]
                + [source.model_copy(update={'label': f'通用资料{index}'}) for index, source in enumerate(general, 1)])

    def search(self, student_id: str, query: str, limit: int = 5, scope: str | None | bool = True,
               document_ids: list[str] | None = None) -> list[SourceReference]:
        """scope: True = every material (legacy behaviour), None = unassigned only, str = that Subject only."""
        tokens = terms(query)
        # Retain only useful single-character terms; bigrams cover normal Chinese text.
        tokens = [t for t in tokens if len(t) > 1 or t in {'栈', '图', '树'}][:64]
        if not tokens or document_ids == []:
            return []
        match = ' OR '.join('"' + token + '"' for token in tokens)
        with self.store.connection() as db:
            document_filter = (' AND d.id IN (' + ','.join('?' for _ in document_ids) + ')') if document_ids else ''
            rows = db.execute('''
                SELECT c.*, d.title, d.subject_id AS document_subject_id FROM course_index i
                JOIN course_chunks c ON c.id = i.chunk_id
                JOIN course_materials d ON d.id = c.document_id
                WHERE course_index MATCH ? AND d.student_id = ?
                AND (? = 1 OR (? IS NULL AND d.subject_id IS NULL) OR d.subject_id = ?)
            ''' + document_filter + ' ORDER BY bm25(course_index), c.id LIMIT ?',
                (match, student_id, int(scope is True), None if scope is True else scope,
                 None if scope is True else scope, *(document_ids or []), limit)).fetchall()
            return [SourceReference(id=row['id'], document_id=row['document_id'], title=row['title'],
                                    label=f'资料{index}',
                                    source='space' if row['document_subject_id'] else 'general',
                                    page=row['page'], start_line=row['start_line'],
                                    end_line=row['end_line'], excerpt=row['content'])
                    for index, row in enumerate(rows, 1)]
