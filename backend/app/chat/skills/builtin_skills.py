"""Validation and loading for the Agent Skills bundled with KnowGap."""

from dataclasses import dataclass
from functools import lru_cache
from pathlib import Path, PurePosixPath
import re

import yaml

BUILTIN_DIR = Path(__file__).parent / "builtin"
CARD_KEYS = ("step_simulator", "comparison_matrix", "micro_quiz", "code_playground", "gap")
VISUAL_KEY = "knowgap-visual"
WIDGETS = frozenset((*CARD_KEYS, VISUAL_KEY))
KINDS = frozenset({"mode", "file", "thread", "guide"})
MAX_BODY = 8000
MAX_REFERENCE = 8000
MAX_FRONTMATTER = 4000
_ID = re.compile(r"[a-z0-9]+(?:[-_][a-z0-9]+)*")
_REQUIRED = {"name", "description", "kind", "tools", "widgets"}


def _read(path: Path, limit: int) -> str:
    try:
        with path.open("rb") as file:
            raw = file.read(limit * 4 + 1)
        if len(raw) > limit * 4:
            raise ValueError(f"{path.name} 超过 {limit} 字。")
        content = raw.decode("utf-8").replace("\r\n", "\n")
    except (OSError, UnicodeError) as exc:
        raise ValueError(f"无法读取内置技能文件 {path.name}。") from exc
    if len(content) > limit:
        raise ValueError(f"{path.name} 超过 {limit} 字。")
    return content


def _split(path: Path) -> tuple[str, str]:
    content = _read(path, MAX_FRONTMATTER + MAX_BODY + 64)
    if not content.startswith("---\n"):
        raise ValueError(f"{path.parent.name}: SKILL.md 必须以 YAML 声明开头。")
    header, ending, body = content[4:].partition("\n---\n")
    body = body.strip()
    if not ending or len(header) > MAX_FRONTMATTER or not body or len(body) > MAX_BODY:
        raise ValueError(f"{path.parent.name}: SKILL.md 的声明或正文无效（正文上限 {MAX_BODY} 字）。")
    return header, body


@dataclass(frozen=True)
class BuiltinSkill:
    name: str
    description: str
    kind: str
    tools: tuple[str, ...]
    widgets: tuple[str, ...]
    folder: Path
    title: str = ""
    title_en: str = ""
    description_en: str = ""
    display_summary: str = ""

    def body(self) -> str:
        return _split(self.folder / "SKILL.md")[1]

    def reference(self, name: str) -> str:
        from app.chat.skills.user_skills import references_attachment

        name = name.removeprefix("./")
        relative = PurePosixPath(name)
        if (not relative.parts or relative.parts[0] != "references" or len(relative.parts) < 2
                or ".." in relative.parts or "\\" in name or ":" in name or name != relative.as_posix()
                or not references_attachment(self.body(), name)):
            raise ValueError("没有找到该技能正文引用的可读取附件。")
        path = (self.folder / relative).resolve()
        if not path.is_relative_to(self.folder.resolve() / "references"):
            raise ValueError("没有找到该技能正文引用的可读取附件。")
        return _read(path, MAX_REFERENCE).strip()


def parse_skill(path: Path, known_tools: set[str]) -> BuiltinSkill:
    name = path.parent.name
    header, _ = _split(path)
    try:
        metadata = yaml.safe_load(header)
    except yaml.YAMLError as exc:
        raise ValueError(f"{name}: SKILL.md 的 YAML 声明无效。") from exc
    if not isinstance(metadata, dict):
        raise ValueError(f"{name}: SKILL.md 的 YAML 声明必须是键值映射。")
    if missing := _REQUIRED - metadata.keys():
        raise ValueError(f"{name}: SKILL.md 缺少必填字段 {sorted(missing)}。")
    if metadata["name"] != name or not _ID.fullmatch(name):
        raise ValueError(f"{name}: name 必须与技能文件夹名一致。")
    kind = metadata["kind"]
    if not isinstance(kind, str) or kind not in KINDS:
        raise ValueError(f"{name}: 未知技能类型 {kind}。")

    def line(key: str, *, required: bool = False) -> str:
        if not required and key not in metadata:
            return ""
        value = metadata.get(key)
        if not isinstance(value, str) or len(value.splitlines()) != 1 or not value.strip() or len(value) > 160:
            raise ValueError(f"{name}: {key} 必须是一行非空文本（最多 160 字）。")
        return value.strip()

    def names(key: str, known: set[str] | frozenset[str]) -> tuple[str, ...]:
        entries = metadata[key]
        if not isinstance(entries, list) or any(not isinstance(entry, str) for entry in entries):
            raise ValueError(f"{name}: {key} 必须是字符串列表。")
        if unknown := set(entries) - known:
            raise ValueError(f"{name}: {key} 包含未知项 {sorted(unknown)}。")
        if len(set(entries)) != len(entries):
            raise ValueError(f"{name}: {key} 包含重复项。")
        return tuple(entries)

    return BuiltinSkill(
        name, line("description", required=True), kind, names("tools", known_tools), names("widgets", WIDGETS),
        path.parent, line("title"), line("title_en"), line("description_en"),
        line("display_summary"),
    )


@lru_cache(maxsize=1)
def catalog() -> dict[str, BuiltinSkill]:
    # Tool registration itself needs the static load_skill definition, so resolve the registry on first use.
    from app.agent_tools import DEFINITIONS
    from app.chat.agent import PROPOSE_REVIEW_TOOL

    known_tools = {tool["function"]["name"] for tool in DEFINITIONS} | {PROPOSE_REVIEW_TOOL}
    skills = (parse_skill(folder / "SKILL.md", known_tools) for folder in sorted(BUILTIN_DIR.iterdir()) if folder.is_dir())
    return {skill.name: skill for skill in skills}


def get_mode(mode: str) -> BuiltinSkill:
    skill = catalog().get(mode)
    if skill is None or skill.kind != "mode":
        raise ValueError(f"未知模式：{mode}")
    return skill
