"""Markdown exchange for USER.md and MEMORY.md."""

from collections import defaultdict
import hashlib
import hmac
import json
import re
import secrets

from app.memory.curated import (
    ABOUT_ME, LIMITS, PROFILE_CATEGORIES, PROFILE_PREFIX_RE, SEP,
    join_entries, normalize_profile_entry, profile_category, scan_kind, split_entries,
)

FILENAMES = {"user": "USER.md", "memory": "MEMORY.md"}
MAX_MARKDOWN_CHARS = 128_000
_MARKER = "<!-- knowgap-curated:v1 -->"
_PREVIEW_KEY = secrets.token_bytes(32)
_NUMBERED = re.compile(r"^([1-9][0-9]{0,5})\. (.*)$")
_LIST_ITEM = re.compile(r"^(?:[-*+]|\d+[.)])[ \t]+(.+)$")
_HEADING = re.compile(r"^#{1,6}[ \t]+(.+?)\s*#*\s*$")


class StalePreview(ValueError):
    """The current notes or submitted files differ from the reviewed import."""


def _category(entry: str) -> str | None:
    prefix = PROFILE_PREFIX_RE.match(entry)
    if prefix is None:
        return None
    return "[Activity]" if prefix[1].lower() == "activity" else profile_category(prefix[1])


def export_markdown(target: str, content: str) -> str:
    lines = [f"# {FILENAMES[target]}", _MARKER, ""]
    groups = defaultdict(list)
    for index, entry in enumerate(split_entries(content), 1):
        category = (_category(entry) or ABOUT_ME) if target == "user" else ""
        prefix = f"{index}. "
        first, *rest = entry.split("\n")
        groups[category].append("\n".join([prefix + first, *(" " * len(prefix) + line for line in rest)]))
    sections = (*PROFILE_CATEGORIES, "[Activity]") if target == "user" else ("",)
    for category in sections:
        if category:
            lines.extend((f"## {category}", ""))
        lines.extend(groups[category])
        lines.append("")
    return "\n".join(lines)


def _exported_entries(lines: list[str]) -> list[tuple[str, str | None]]:
    records = {}
    plain_lines = []
    parts = []
    indent = 0
    blank_lines = 0
    category = None
    for line in lines:
        if indent:
            if line.startswith(" " * indent):
                parts.extend([""] * blank_lines)
                parts.append(line[indent:])
                blank_lines = 0
                continue
            if not line.strip():
                # Editors may strip the indentation from a blank continuation line.
                blank_lines += 1
                continue
            indent = blank_lines = 0
        if item := _NUMBERED.match(line):
            number = int(item[1])
            if number in records:
                raise ValueError("导出的记忆 Markdown 格式有误。")
            parts = [item[2]]
            records[number] = (parts, category)
            indent = len(item[1]) + 2
            plain_lines.append("")
        else:
            if heading := _HEADING.match(line):
                category = _heading_category(heading[1])
            plain_lines.append(line)
    numbered = [("\n".join(parts), group) for _, (parts, group) in sorted(records.items())]
    return numbered + _plain_entries(plain_lines)


def _heading_category(title: str) -> str | None:
    label = title.strip("[] \t")
    return "[Activity]" if label.lower() == "activity" else profile_category(label)


def _plain_entries(lines: list[str]) -> list[tuple[str, str | None]]:
    entries = []
    paragraph = []
    category = None
    for line in [*lines, ""]:
        heading = _HEADING.match(line)
        item = _LIST_ITEM.match(line)
        separator = line.strip() in {"", "§"}
        if (heading or item or separator) and paragraph:
            entries.append(("\n".join(paragraph), category))
            paragraph = []
        if heading:
            category = _heading_category(heading[1])
        elif item:
            paragraph.append(item[1])
        elif not separator:
            paragraph.append(line)
    return entries


def _parse(document: str) -> list[tuple[str, str | None]]:
    lines = [line.removesuffix("\r") for line in document.removeprefix("\ufeff").split("\n")]
    if len(lines) > 1 and lines[1] == _MARKER:
        return _exported_entries(lines[2:])
    return _plain_entries(lines)


def _normalize(target: str, text: str, category: str | None = None) -> str:
    if target != "user" or not text:
        return text
    if category and _category(text) is None:
        prefix = category if category == "[Activity]" else f"[{category}]"
        text = f"{prefix} {text}"
    return normalize_profile_entry(text)


def preview(student_id: str, current: dict[str, str], files: dict[str, str]) -> tuple[dict, dict[str, str]]:
    if not files or any(target not in FILENAMES or len(text) > MAX_MARKDOWN_CHARS for target, text in files.items()):
        raise ValueError("请选择 USER.md、MEMORY.md，或同时选择这两个文件。")
    payload = json.dumps([student_id, current, files], sort_keys=True).encode()
    token = hmac.new(_PREVIEW_KEY, payload, hashlib.sha256).hexdigest()
    items = []
    updates = {}
    for target in FILENAMES:
        if target not in files:
            continue
        seen = {_normalize(target, item) for item in split_entries(current[target])}
        additions = []
        size = len(current[target])
        for index, (raw, category) in enumerate(_parse(files[target]), 1):
            text = _normalize(target, raw.strip(), category)
            reason = scan_kind(text) or ("format" if not text or "§" in text else None)
            cost = len(text) + (len(SEP) if size else 0)
            if reason:
                status = "blocked"
            elif text in seen:
                status = "duplicate"
            elif size + cost > LIMITS[target]:
                status = "overflow"
            else:
                status = "add"
                seen.add(text)
                size += cost
                additions.append(text)
            items.append({
                "target": target, "index": index, "status": status,
                "text": "" if reason in {"injection", "secret"} else text, "reason": reason,
            })
        if additions:
            parts = [current[target]] if current[target] else []
            updates[target] = join_entries(parts + additions)
    return {"token": token, "items": items}, updates
