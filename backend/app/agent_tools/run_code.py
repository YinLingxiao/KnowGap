"""Run one educational snippet through the code playground sandbox."""

import json

from pydantic import ValidationError

from app.agent_tools.guard import ToolError
from app.code_sandbox.router import SandboxBusy, run_limited
from app.code_sandbox.runner import ToolchainMissing
from app.code_sandbox.schemas import MAX_CODE_CHARS, MAX_IO_CHARS, RunRequest

TOOL_NAME = "run_code"
DEFINITION = {
    "type": "function",
    "function": {
        "name": TOOL_NAME,
        "description": "在代码实验台沙盒中验证解题计算或检查代码，返回标准输出、错误输出、退出码及超时状态。用结果支撑讲解，不用运行结果代替推导或解释。",
        "parameters": {
            "type": "object",
            "properties": {
                "language": {"type": "string", "enum": ["python", "javascript", "c", "cpp"]},
                "code": {"type": "string", "minLength": 1, "maxLength": MAX_CODE_CHARS},
                "stdin": {"type": "string", "maxLength": MAX_IO_CHARS},
            },
            "required": ["language", "code"],
            "additionalProperties": False,
        },
    },
}


async def run(arguments: dict) -> str:
    if arguments.keys() - {"language", "code", "stdin"}:
        raise ToolError("run_code 仅接受 language、code 和 stdin。")
    try:
        request = RunRequest.model_validate(arguments)
    except ValidationError as exc:
        problems = "；".join(f"{item['loc'][0]}: {item['msg']}" for item in exc.errors())
        raise ToolError(f"代码沙盒参数无效：{problems}") from None
    try:
        result = await run_limited(request)
    except (SandboxBusy, ToolchainMissing) as exc:
        raise ToolError(str(exc)) from None
    except OSError:
        raise ToolError("代码沙盒暂时无法运行，请稍后重试。") from None
    return json.dumps({
        "ok": result.ok, "status": result.status, "message": result.message,
        "language": result.language, "code": request.code,
        "stdout": result.stdout, "stderr": result.stderr, "exit_code": result.exit_code,
        "timed_out": result.status == "timeout" or bool(result.compile and result.compile.timed_out),
    }, ensure_ascii=False)
