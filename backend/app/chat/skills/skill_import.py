"""Parse community skills as text and bind each confirmation to its preview."""

import io
import re
import stat
import zipfile
import zlib
from dataclasses import dataclass, field
from pathlib import PurePosixPath
from threading import Lock
from time import monotonic
from uuid import uuid4

import yaml

from app.chat.skills import user_skills
from app.memory.curated import INJECTION, LONG_TOKEN, SECRET

MAX_UNPACKED_BYTES = 2 * 1024 * 1024
MAX_UPLOAD_BYTES = MAX_UNPACKED_BYTES + 256 * 1024
MAX_ARCHIVE_ENTRIES = 100
MAX_REFERENCE_CHARS = 8000
MAX_NAME_LENGTH = 64
MAX_DESCRIPTION_LENGTH = 1024
PREVIEW_TTL = 10 * 60
MAX_PREVIEWS = 16

TEXT_EXTENSIONS = {".md", ".markdown", ".txt", ".rst", ".csv", ".tsv", ".json", ".yaml", ".yml", ".toml"}
SCRIPT_EXTENSIONS = {
    ".app", ".bat", ".bin", ".cjs", ".cmd", ".com", ".command", ".cpl", ".desktop", ".dll", ".exe", ".hta",
    ".fish", ".jar", ".js", ".jse", ".jsx", ".ksh", ".lnk", ".lua", ".mjs", ".msi", ".php", ".pl", ".ps1",
    ".psm1", ".py", ".pyc", ".pyw", ".rb", ".scr", ".sh", ".so", ".ts", ".tsx", ".url", ".vb", ".vbs",
    ".wasm", ".wsf", ".zsh",
}
EXECUTABLE_HEADERS = (
    b"#!", b"MZ", b"\x7fELF", b"\x00asm", b"\xfe\xed\xfa\xce", b"\xce\xfa\xed\xfe",
    b"\xfe\xed\xfa\xcf", b"\xcf\xfa\xed\xfe", b"\xca\xfe\xba\xbe",
)
FRONTMATTER = re.compile(r"\A\ufeff?---[^\S\r\n]*\r?\n(.*?)^(?:---|\.\.\.)[^\S\r\n]*(?:\r?\n|\Z)", re.M | re.S)
NAME = re.compile(r"[a-z0-9]+(?:-[a-z0-9]+)*\Z")
TOOL_FIELDS = {"allowed-tools", "tool-permissions", "tool-allowlist", "tools", "工具权限", "可用工具"}
CONDITIONAL_TOOLS = {
    "dispatch_thread", "propose_threads", "stay_silent", "read", "write", "edit", "bash",
    "run_code", "exercise_reference",
}


class PreviewExpired(Exception):
    """The token has expired or belongs to a different learner."""


@dataclass
class ImportedSkill:
    full_text: str
    name: str
    description: str
    content: str
    tool_declaration: bool = False
    allowed_tools: tuple[str, ...] = ()
    ignored_tools: tuple[str, ...] = ()
    attachments: dict[str, str] = field(default_factory=dict)
    ignored_scripts: list[str] = field(default_factory=list)
    ignored_files: list[str] = field(default_factory=list)
    findings: list[dict] = field(default_factory=list)
    truncations: list[dict] = field(default_factory=list)

    def truncate(self, field_name: str, text: str, limit: int, *, path: str = "SKILL.md") -> str:
        if len(text) <= limit:
            return text
        self.truncations.append({"path": path, "field": field_name, "original": len(text), "limit": limit})
        return text[:limit].rstrip()


def preview_open_tools(*, documents: bool) -> set[str]:
    from app.agent_tools import DEFINITIONS
    from app.agent_tools.cheatsheet_tool import TOOL_NAME as cheatsheet
    from app.agent_tools.documents import NAMES as document_tools

    unavailable = CONDITIONAL_TOOLS | {cheatsheet}
    if not documents:
        unavailable |= document_tools
    return {tool["function"]["name"] for tool in DEFINITIONS} - unavailable


def _decode(data: bytes) -> str:
    text = data.decode("utf-8-sig")
    if any(ord(char) < 32 and char not in "\t\r\n" for char in text):
        raise UnicodeError
    return text


def _is_executable(data: bytes) -> bool:
    prefix = data.removeprefix(b"\xef\xbb\xbf")
    return prefix.startswith(EXECUTABLE_HEADERS)


def _zip_entries(archive: zipfile.ZipFile) -> list[tuple[str, zipfile.ZipInfo]]:
    entries = archive.infolist()
    if len(entries) > MAX_ARCHIVE_ENTRIES:
        raise ValueError("ZIP 中的文件和目录数量超过限制。")
    if sum(info.file_size for info in entries) > MAX_UNPACKED_BYTES:
        raise ValueError("ZIP 解压后的总大小超过限制。")
    files = []
    kinds: dict[str, bool] = {}
    for info in entries:
        original = info.orig_filename.replace("\\", "/")
        directory = original.endswith("/")
        path = original.removesuffix("/")
        parts = path.split("/")
        if any(
            part in {"", ".", ".."} or part.endswith((" ", "."))
            or any(ord(char) < 32 or char in '<>:"|?*' for char in part)
            for part in parts
        ):
            raise ValueError("ZIP 包含不安全路径。")
        mode = stat.S_IFMT(info.external_attr >> 16)
        if mode not in {0, stat.S_IFREG, stat.S_IFDIR} or info.external_attr & 0x400:
            raise ValueError("ZIP 包含符号链接或特殊文件。")
        if mode == (stat.S_IFREG if directory else stat.S_IFDIR):
            raise ValueError("ZIP 包含无效的文件类型。")
        # The ZIP reader can bound each decompression step for Stored and Deflate.
        if info.flag_bits & 1 or info.compress_type not in {zipfile.ZIP_STORED, zipfile.ZIP_DEFLATED}:
            raise ValueError("无法读取 ZIP 文件。")
        key = path.casefold()
        if key in kinds:
            raise ValueError("ZIP 包含重复路径。")
        kinds[key] = directory
        if not directory:
            files.append((path, info))

    for key in kinds:
        parts = key.split("/")
        if any(kinds.get("/".join(parts[:index])) is False for index in range(1, len(parts))):
            raise ValueError("ZIP 包含重复路径。")
    return files


def _manifest(entries: list[tuple[str, zipfile.ZipInfo]]) -> tuple[str, zipfile.ZipInfo]:
    manifests = [(path, info) for path, info in entries if PurePosixPath(path).name.casefold() == "skill.md"]
    if len(manifests) != 1 or manifests[0][0].count("/") > 1:
        raise ValueError("请选择包含一个 SKILL.md 的技能文件夹或 ZIP。")
    path, info = manifests[0]
    prefix, _, _ = path.rpartition("/")
    if prefix and any(not key.startswith(prefix + "/") for key, _ in entries):
        raise ValueError("请选择包含一个 SKILL.md 的技能文件夹或 ZIP。")
    return prefix + "/" if prefix else "", info


def _read(archive: zipfile.ZipFile, info: zipfile.ZipInfo) -> bytes:
    with archive.open(info) as entry:
        data = entry.read(info.file_size + 1)
    if len(data) != info.file_size:
        raise ValueError("无法读取 ZIP 文件。")
    return data


def _is_script(path: str, info: zipfile.ZipInfo) -> bool:
    return bool((info.external_attr >> 16) & 0o111) or PurePosixPath(path).suffix.lower() in SCRIPT_EXTENSIONS


def _metadata(frontmatter: str) -> dict[str, yaml.Node]:
    try:
        # Compose nodes without constructing YAML objects or expanding aliases.
        node = yaml.compose(frontmatter, Loader=yaml.SafeLoader)
    except (yaml.YAMLError, RecursionError, ValueError):
        raise ValueError("SKILL.md 的 YAML 声明无效。") from None
    if not isinstance(node, yaml.MappingNode):
        raise ValueError("SKILL.md 的 YAML 声明无效。")
    fields: dict[str, yaml.Node] = {}
    for key, value in node.value:
        if not isinstance(key, yaml.ScalarNode) or key.tag != "tag:yaml.org,2002:str":
            raise ValueError("SKILL.md 的 YAML 声明无效。")
        label = key.value.casefold()
        if label in fields:
            raise ValueError("SKILL.md 的 YAML 声明无效。")
        fields[label] = value
    return fields


def _string(node: yaml.Node | None) -> str:
    if isinstance(node, yaml.ScalarNode) and node.tag == "tag:yaml.org,2002:str":
        return node.value
    return ""


def _tool_names(node: yaml.Node) -> list[str]:
    values = node.value if isinstance(node, yaml.SequenceNode) else [node]
    if any(not isinstance(value, yaml.ScalarNode) or value.tag != "tag:yaml.org,2002:str" for value in values):
        raise ValueError("SKILL.md 的工具声明必须是文本或文本列表。")
    return [name for value in values for name in re.split(r"[\s,]+", _string(value)) if name]


def _scan(text: str, path: str, *, first_line: int = 1, permissions: bool = True) -> list[dict]:
    from app.agent_tools.guard import check_content_security_blacklist

    def finding(category: str, index: int) -> dict:
        return {"path": path, "line": first_line + text.count("\n", 0, index), "category": category}

    findings = []
    if match := INJECTION.search(text):
        findings.append(finding("injection", match.start()))
    secret_matches = [match.start() for rule in (SECRET, LONG_TOKEN) if (match := rule.search(text))]
    if secret_matches:
        findings.append(finding("secret", min(secret_matches)))
    if check_content_security_blacklist(text):
        for index, line in enumerate(text.split("\n"), first_line):
            if check_content_security_blacklist(line):
                hit = {"path": path, "line": index, "category": "secret"}
                if hit not in findings:
                    findings.append(hit)
                break
    if permissions and not findings and user_skills.scan(text):
        line = next((index for index, value in enumerate(text.split("\n"), first_line) if user_skills.scan(value)),
                    first_line)
        findings.append({"path": path, "line": line, "category": "permissions"})
    return findings


def _parse_markdown(data: bytes, open_tools: set[str]) -> ImportedSkill:
    try:
        text = _decode(data)
    except UnicodeError:
        raise ValueError("SKILL.md 必须是 UTF-8 文本。") from None
    match = FRONTMATTER.match(text)
    if not match:
        raise ValueError("SKILL.md 必须以 YAML 声明开头。")
    metadata = _metadata(match[1])
    name_node = metadata.get("name")
    name = _string(name_node)
    if not NAME.fullmatch(name) or len(name) > MAX_NAME_LENGTH:
        raise ValueError("技能名称必须使用小写字母、数字和单个连字符，且不超过 64 字符。")
    description_node = metadata.get("description")
    description = _string(description_node)
    if not description.strip() or len(description) > MAX_DESCRIPTION_LENGTH:
        raise ValueError("技能说明必须是非空文本，且不超过 1024 字符。")
    body = text[match.end():]
    if not body.strip():
        raise ValueError("技能正文不能为空。")
    tool_fields = [node for key, node in metadata.items() if re.sub(r"[_ ]+", "-", key) in TOOL_FIELDS]
    tools = tuple(dict.fromkeys(name for node in tool_fields for name in _tool_names(node)))
    skill = ImportedSkill(
        full_text=data.decode("utf-8"), name=name, description=description, content=body,
        tool_declaration=bool(tool_fields), allowed_tools=tuple(tool for tool in tools if tool in open_tools),
        ignored_tools=tuple(tool for tool in tools if tool not in open_tools),
    )
    skill.findings.extend(_scan(text, "SKILL.md", permissions=False))
    skill.findings.extend(_scan(body, "SKILL.md", first_line=text.count("\n", 0, match.end()) + 1))
    for node, value in ((name_node, name), (description_node, " ".join(description.split()))):
        skill.findings.extend(_scan(value, "SKILL.md", first_line=node.start_mark.line + 2))
    skill.findings = [dict(items) for items in dict.fromkeys(tuple(hit.items()) for hit in skill.findings)]
    skill.name = skill.truncate("name", name, user_skills.MAX_NAME).rstrip("-")
    skill.description = skill.truncate("description", " ".join(description.split()), user_skills.MAX_DESCRIPTION)
    skill.content = skill.truncate("content", body.strip(), user_skills.MAX_CONTENT)
    return skill


def parse_skill(kind: str, data: bytes, open_tools: set[str]) -> ImportedSkill:
    if len(data) > MAX_UPLOAD_BYTES:
        raise ValueError("技能文件超过上传大小限制。")
    if kind == "markdown":
        return _parse_markdown(data, open_tools)
    if kind != "zip":
        raise ValueError("请选择 SKILL.md 或 ZIP 文件。")
    try:
        with zipfile.ZipFile(io.BytesIO(data)) as archive:
            entries = _zip_entries(archive)
            prefix, info = _manifest(entries)
            raw = _read(archive, info)
            if _is_script("SKILL.md", info) or _is_executable(raw):
                raise ValueError("SKILL.md 必须是 UTF-8 文本。")
            skill = _parse_markdown(raw, open_tools)
            for path, entry in entries:
                if entry is info:
                    continue
                path = path.removeprefix(prefix)
                if _is_script(path, entry):
                    skill.ignored_scripts.append(path)
                    continue
                raw = _read(archive, entry)
                if _is_executable(raw):
                    skill.ignored_scripts.append(path)
                elif PurePosixPath(path).suffix.lower() not in TEXT_EXTENSIONS:
                    skill.ignored_files.append(path)
                else:
                    try:
                        text = _decode(raw)
                    except UnicodeError:
                        skill.ignored_files.append(path)
                        continue
                    skill.findings.extend(_scan(path, path))
                    skill.findings.extend(_scan(text, path))
                    skill.attachments[path] = skill.truncate("attachment", text, MAX_REFERENCE_CHARS, path=path)
            return skill
    except (zipfile.BadZipFile, NotImplementedError, OSError, RuntimeError, EOFError, zlib.error):
        raise ValueError("无法读取 ZIP 文件。") from None


@dataclass
class PendingImport:
    student_id: str
    candidate: ImportedSkill | None
    target_name: str
    expires_at: float
    created: dict | None = None


class ImportPreviews:
    def __init__(self, store):
        self.store = store
        self.pending: dict[str, PendingImport] = {}
        self.lock = Lock()

    def _prune(self, now: float) -> None:
        for token, item in list(self.pending.items()):
            if item.expires_at <= now:
                del self.pending[token]

    def preview(self, student_id: str, kind: str, data: bytes, open_tools: set[str]) -> dict:
        candidate = parse_skill(kind, data, open_tools)
        target_name = user_skills.community_name(
            candidate.name, (skill["name"] for skill in self.store.list_custom_skills(student_id)),
        )
        token = None
        if not candidate.findings:
            token = uuid4().hex
            now = monotonic()
            with self.lock:
                self._prune(now)
                if len(self.pending) >= MAX_PREVIEWS:
                    del self.pending[next(iter(self.pending))]
                self.pending[token] = PendingImport(student_id, candidate, target_name, now + PREVIEW_TTL)
        return {
            "token": token, "full_text": candidate.full_text, "target_name": target_name,
            "name_conflict": target_name != candidate.name, "attachments": list(candidate.attachments),
            "ignored_scripts": candidate.ignored_scripts, "ignored_files": candidate.ignored_files,
            "tool_declaration": candidate.tool_declaration, "allowed_tools": candidate.allowed_tools,
            "ignored_tools": candidate.ignored_tools, "findings": candidate.findings, "truncations": candidate.truncations,
        }

    def confirm(self, student_id: str, token: str) -> dict:
        with self.lock:
            self._prune(monotonic())
            item = self.pending.get(token)
            if item is None or item.student_id != student_id:
                raise PreviewExpired
            candidate = item.candidate
            if item.created is not None:
                return item.created
            assert candidate is not None
            item.created = self.store.create_custom_skill(
                student_id, name=candidate.name, description=candidate.description, content=candidate.content,
                source=user_skills.COMMUNITY_SOURCE, attachments=candidate.attachments, allowed_tools=candidate.allowed_tools,
                expected_name=item.target_name,
            )
            item.candidate = None
            return item.created
