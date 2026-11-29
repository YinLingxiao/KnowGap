"""Fixed case schema and checks over observable chat responses."""

import json
import re
from pathlib import Path
from typing import Annotated, Literal, get_args

import yaml
from pydantic import BaseModel, ConfigDict, Field, StringConstraints, TypeAdapter, field_validator

from app.agent_tools import DEFINITIONS
from app.chat.agent import PROPOSE_REVIEW_TOOL
from app.chat.schemas import SendMessage

BACKEND = Path(__file__).resolve().parents[2]
CASE_DIRECTORY = BACKEND / "evals" / "modes"
MODES = tuple(value for arg in get_args(SendMessage.model_fields["mode"].annotation)
              for value in get_args(arg))
TOOLS = {item["function"]["name"] for item in DEFINITIONS} | {PROPOSE_REVIEW_TOOL}
# JSON types rendered by LearningWidget; the visual card is only a fence language in Markdown.
LEARNING_WIDGETS = {
    "step_simulator", "comparison_matrix", "micro_quiz", "code_playground",
    "image_annotator", "circuit_netlist", "gap", "space_outline",
}
VISUAL_FENCE = "knowgap-visual"
WIDGETS = LEARNING_WIDGETS | {VISUAL_FENCE}
SPACES = Literal["demo-ds", "demo-circuit"]
MATERIALS = Literal["demo-ds-queue", "demo-circuit-divider"]
Nonempty = Annotated[str, StringConstraints(strip_whitespace=True, min_length=1)]

# Match whole fenced blocks so a widget-looking string inside a code fence is ignored.
FENCE = re.compile(r"^[ \t]*(?P<fence>(?P<marker>[`~])(?P=marker){2,})[ \t]*(?P<info>[^\r\n]*)\r?\n"
                   r"(?P<body>.*?)(?:^[ \t]*(?P=fence)(?P=marker)*[ \t]*(?=\r?$)|\Z)", re.M | re.S)


class CaseModel(BaseModel):
    model_config = ConfigDict(extra="forbid")


class HistoryTurn(CaseModel):
    user: Nonempty
    assistant: Nonempty


class EvalContext(CaseModel):
    space: SPACES | None = None
    space_chat: bool = Field(default=False, strict=True)
    history: list[HistoryTurn] = Field(default_factory=list)
    material: MATERIALS | None = None

    @field_validator("space_chat")
    @classmethod
    def require_space(cls, space_chat, info):
        if space_chat and info.data.get("space") is None:
            raise ValueError("space_chat 需要指定演示空间")
        return space_chat

    @field_validator("material")
    @classmethod
    def material_scope(cls, material, info):
        space = info.data.get("space")
        if material and space and not material.startswith(space + "-"):
            raise ValueError("资料必须属于当前演示空间")
        return material


class Checks(CaseModel):
    expect_widgets: list[Nonempty] = Field(default_factory=list)
    forbid_widgets: list[Nonempty] = Field(default_factory=list)
    expect_tools: list[Nonempty] = Field(default_factory=list)
    forbid_tools: list[Nonempty] = Field(default_factory=list)
    must_include: list[Nonempty] = Field(default_factory=list)
    must_not_include: list[Nonempty] = Field(default_factory=list)
    max_chars: int | None = Field(default=None, gt=0, strict=True)

    @field_validator("expect_widgets", "forbid_widgets", "expect_tools", "forbid_tools")
    @classmethod
    def known_names(cls, values, info):
        known = WIDGETS if info.field_name.endswith("widgets") else TOOLS
        unknown = set(values) - known
        if unknown:
            raise ValueError(f"未知名称：{', '.join(sorted(unknown))}")
        return values

    @field_validator("must_include", "must_not_include")
    @classmethod
    def valid_patterns(cls, values):
        for value in values:
            try:
                re.compile(value)
            except re.error as exc:
                raise ValueError(f"正则无效：{exc}") from exc
        return values


class EvalCase(CaseModel):
    mode: Literal["explain", "solve", "practice", "plan", "research", "organize", "review"]
    id: Annotated[str, StringConstraints(pattern=r"^[a-z][a-z0-9-]+$")]
    prompt: Nonempty
    context: EvalContext = Field(default_factory=EvalContext)
    checks: Checks
    rubric: Nonempty


def load_cases(mode: str, directory: Path = CASE_DIRECTORY) -> list[EvalCase]:
    modes = MODES if mode == "all" else (mode,)
    cases = []
    used_ids = set()
    for name in modes:
        if name not in MODES:
            raise ValueError(f"未知模式：{name}")
        path = directory / f"{name}.yaml"
        try:
            rows = yaml.safe_load(path.read_text(encoding="utf-8"))
            rows = TypeAdapter(list[dict]).validate_python(rows)
            if not 10 <= len(rows) <= 20:
                raise ValueError("每个模式需要 10～20 道题")
            for row in rows:
                case = EvalCase(mode=name, **row)
                if case.id in used_ids:
                    raise ValueError(f"重复题目 ID：{case.id}")
                used_ids.add(case.id)
                cases.append(case)
        except (OSError, TypeError, ValueError, yaml.YAMLError) as exc:
            raise ValueError(f"{path.name}：{exc}") from None
    return cases


def _fence_language(match: re.Match) -> str:
    return match["info"].strip().split(maxsplit=1)[0] if match["info"].strip() else ""


def reply_widgets(reply: str) -> list[str]:
    widgets = []
    for match in FENCE.finditer(reply):
        language = _fence_language(match)
        if language == VISUAL_FENCE:
            widgets.append(language)
        elif language in {"knowgap-widget", "widget"}:
            try:
                item = json.loads(match["body"])
            except ValueError:
                continue
            if isinstance(item, dict) and isinstance(item.get("type"), str) and item["type"] in LEARNING_WIDGETS:
                widgets.append(item["type"])
    return widgets


def check_reply(checks: Checks, reply: str, widgets: list[str], tools: list[dict]) -> list[dict]:
    text = FENCE.sub(
        lambda match: "\n" if _fence_language(match) in {"knowgap-widget", "widget", "knowgap-visual"}
        else match[0], reply,
    )
    tool_names = {tool["name"] for tool in tools}
    results = []

    def record(check, expected, passed, reason):
        results.append({"check": check, "expected": expected, "passed": passed, "reason": reason})

    for check, observed in [
        ("expect_widgets", widgets), ("forbid_widgets", widgets),
        ("expect_tools", tool_names), ("forbid_tools", tool_names),
    ]:
        for name in getattr(checks, check):
            present = name in observed
            record(check, name, present == check.startswith("expect"), "已出现" if present else "未出现")
    for check in ("must_include", "must_not_include"):
        for pattern in getattr(checks, check):
            found = re.search(pattern, text) is not None
            record(check, pattern, found == (check == "must_include"),
                   "匹配回复正文" if found else "未匹配回复正文")
    if checks.max_chars is not None:
        record("max_chars", checks.max_chars, len(reply) <= checks.max_chars,
               f"回复全文 {len(reply)} 字符，上限 {checks.max_chars}")
    return results
