"""Built-in skill loading and the existing read-only file skills settings view."""

from app.chat.skills import builtin_skills

TOOL_NAME = "load_skill"
ORDER = ("read_pdf", "read_docx", "read_pptx", "read_xlsx", "make_docx", "make_pptx", "make_xlsx", "make_pdf")


def by_id(skill_id: str) -> dict | None:
    if skill_id not in ORDER:
        return None
    skill = builtin_skills.catalog()[skill_id]
    return {
        "id": skill_id, "category": skill_id.split("_", 1)[0], "name": skill.title,
        "name_en": skill.title_en, "summary": skill.display_summary, "summary_en": skill.description_en,
        "content": skill.body(),
    }


def catalog() -> tuple[dict, ...]:
    return tuple(by_id(skill_id) for skill_id in ORDER)


def definition(ids: list[str] | None = None) -> dict:
    return {
        "type": "function",
        "function": {
            "name": TOOL_NAME,
            "description": "按系统提示里的技能目录加载一个相关技能的全文；需要时，再读取该正文引用的附件。",
            "parameters": {
                "type": "object",
                "properties": {
                    "skill": {"type": "string", **({"enum": ids} if ids is not None else {})},
                    "reference": {"type": "string", "description": "技能正文引用的附件相对路径。"},
                },
                "required": ["skill"],
                "additionalProperties": False,
            },
        },
    }


def run(arguments: dict, _ctx=None) -> str:
    from app.agent_tools.guard import ToolError

    skills = builtin_skills.catalog()
    skill = skills.get(str(arguments.get("skill") or "").strip())
    if skill is None:
        return f"没有技能「{arguments.get('skill')}」。可用的技能：{'、'.join(skills)}。"
    reference = arguments.get("reference")
    if reference is None:
        return skill.body()
    if not isinstance(reference, str):
        raise ToolError("附件路径必须是文本。")
    try:
        return skill.reference(reference)
    except ValueError as exc:
        raise ToolError(str(exc)) from exc
