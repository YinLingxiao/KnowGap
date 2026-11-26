"""Generate the same pre-exam one-pager offered by the learning-space panel."""

import json

from app.agent_tools.guard import ToolError
from app.chat.cheatsheet import NOTICE_EMPTY, build_cheatsheet

TOOL_NAME = "generate_cheatsheet"
DEFINITION = {
    "type": "function",
    "function": {
        "name": TOOL_NAME,
        "description": "学习者要求出一页纸、整理考前速查纸时，生成当前学习空间的考前一页纸。成功后简述重点，提醒学习者可在结果卡打开面板。",
        "parameters": {"type": "object", "properties": {}, "additionalProperties": False},
    },
}


async def run(arguments: dict, ctx) -> str:
    if arguments:
        raise ToolError("generate_cheatsheet 自动使用当前学习空间，不接受参数。")
    if not getattr(ctx, "subject_id", None):
        raise ToolError("考前一页纸只能在学习空间内生成。")
    sheet = await build_cheatsheet(ctx.store, ctx.cheatsheet_service, ctx.student_id, ctx.subject_id)
    if sheet is None:
        raise ToolError("学习空间不存在或已删除。")
    if sheet["degraded"] or sheet["notice"] == NOTICE_EMPTY:
        reason = "模型结果未通过一页纸校验。" if sheet["notice"] == NOTICE_EMPTY else "一页纸生成失败。"
        raise ToolError(reason + sheet["notice"])
    return json.dumps(sheet, ensure_ascii=False)
