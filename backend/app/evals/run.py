"""Run the fixed mode cases through the KnowGap chat API."""

import argparse
import asyncio
import json
import logging
import math
import os
import re
from datetime import datetime, timezone
from itertools import islice
from pathlib import Path
from tempfile import TemporaryDirectory
from time import perf_counter

import httpx
from pydantic import ValidationError

from app.agents.llm import ChatCompletionsChat, ChatModel
from app.config import Settings
from app.evals.cases import BACKEND, MODES, EvalCase, check_reply, load_cases, reply_widgets
from app.evals.runtime import ModelConfigError, isolated_environment, prepare_case, resolve_model
from app.main import create_app
from app.services.search.core import PROVIDERS

RESULTS = BACKEND / "evals" / "results"
EMPTY_USAGE = {"requests": 0, "reported_requests": 0, "input_tokens": 0,
               "output_tokens": 0, "cached_tokens": None}
REQUEST_ID = "mode-eval-target"


def _events(body: str):
    for block in body.split("\n\n"):
        fields = dict(line.split(": ", 1) for line in block.splitlines()
                      if not line.startswith(":") and ": " in line)
        if "event" in fields and "data" in fields:
            yield fields["event"], json.loads(fields["data"])


def _tool_summary(tool: dict) -> dict:
    arguments = tool.get("arguments") or "{}"
    summary = {
        "name": tool["name"], "ok": tool.get("ok"),
        "arguments": arguments if len(arguments) <= 320 else arguments[:320] + "…",
    }
    if tool["name"] == "web_search":
        output = _search_output(tool)
        if isinstance(provider := output.get("provider"), str) and provider in PROVIDERS:
            summary["provider"] = provider
    return summary


def _search_output(tool: dict) -> dict:
    try:
        output = json.loads(tool.get("output") or "")
    except (TypeError, ValueError):
        return {}
    return output if isinstance(output, dict) else {}


def _sources(message: dict, tools, research_sources: list[dict] | None = None) -> list[dict]:
    listed = message.get("sources")
    sources = [
        {key: source.get(key) for key in ("label", "title", "page")}
        for source in (listed if isinstance(listed, list) else []) if isinstance(source, dict)
    ]
    if research_sources is not None:
        return [*sources, *research_sources]
    for tool in tools:
        if tool["name"] != "web_search" or not tool.get("ok"):
            continue
        output = _search_output(tool)
        results = output.get("results") if output.get("status") == "ok" else None
        if isinstance(results, list):
            for source in results:
                if not isinstance(source, dict):
                    continue
                item = {key: source.get(key) for key in ("label", "title", "url")}
                if isinstance(provider := output.get("provider"), str) and provider in PROVIDERS:
                    item["provider"] = provider
                sources.append(item)
    return sources


def _redact(value, secrets: tuple[str, ...]):
    if isinstance(value, str):
        for secret in secrets:
            value = value.replace(secret, "[redacted]")
    elif isinstance(value, dict):
        return {key: _redact(item, secrets) for key, item in value.items()}
    elif isinstance(value, list):
        return [_redact(item, secrets) for item in value]
    return value


async def _recover_message(client, url: str, stop: bool) -> dict:
    if stop:
        response = await client.post(f"{url}/stop", json={"client_request_id": REQUEST_ID})
        response.raise_for_status()
    response = await client.get(url)
    response.raise_for_status()
    messages = response.json()["messages"]
    user_id = next((msg["id"] for msg in messages if msg.get("client_request_id") == REQUEST_ID), None)
    return next((msg for msg in reversed(messages) if user_id and msg.get("reply_to") == user_id), {})


def _error(kind: str, detail: str) -> dict:
    return {"kind": kind, "detail": detail}


async def run_case(case: EvalCase, path: Path, model: ChatModel, model_name: str,
                   timeout: float, secrets: tuple[str, ...], *, search_provider: str | None = None) -> dict:
    started = perf_counter()
    message, runs, usage = {}, {}, EMPTY_USAGE.copy()
    error, url = None, None
    model_called = None
    research_sources = [] if case.mode == "research" else None
    try:
        settings = Settings(_env_file=None, database_path=path, llm_api_key="", llm_base_url="",
                            llm_model="", llm_auth_mode="api_key")
        app = create_app(settings, chat_model=model, search_provider=search_provider)
        async with app.router.lifespan_context(app):
            async with httpx.AsyncClient(transport=httpx.ASGITransport(app=app),
                                         base_url="http://eval.local", timeout=None) as client:
                try:
                    conversation_id, prompt = await prepare_case(app, client, case)
                    url = f"/api/conversations/{conversation_id}"
                    response = await asyncio.wait_for(
                        client.post(
                            f"{url}/messages",
                            json={"content": prompt, "client_request_id": REQUEST_ID, "mode": case.mode},
                        ),
                        timeout=timeout,
                    )
                    response.raise_for_status()
                    for name, data in _events(response.text):
                        if name in {"tool_start", "tool_end"}:
                            runs[data["id"]] = data
                        elif name in {"done", "error", "cancelled"}:
                            message = data.get("message") or message
                            if name == "error":
                                error = _error("chat", data.get("detail") or "聊天生成失败")
                            elif name == "cancelled":
                                error = _error("cancelled", "聊天生成已取消")
                    if not error and message.get("status") != "complete":
                        error = _error("stream", "聊天流未返回完整回复")
                except asyncio.TimeoutError:
                    error = _error("timeout", f"单题超过 {timeout:g} 秒")
                except httpx.HTTPStatusError as exc:
                    error = _error("http", f"聊天 API HTTP {exc.response.status_code}")
                except Exception as exc:
                    error = _error("case", f"准备题目或处理聊天流失败（{type(exc).__name__}）")

                if url:
                    try:
                        if error and not message:
                            message = await asyncio.wait_for(_recover_message(client, url, stop=True), timeout=5)
                        if research_sources is not None and message.get("id"):
                            store = app.state.chat_service.store
                            research_sources = store.message_meta(message["id"]).get("research_sources", [])
                        response = await asyncio.wait_for(client.get(f"{url}/usage"), timeout=5)
                        response.raise_for_status()
                        usage = response.json()
                        model_called = usage["requests"] > 0
                    except Exception as exc:
                        if not error:
                            error = _error("usage", f"读取会话用量失败（{type(exc).__name__}）")
    except Exception as exc:
        error = error or _error("app", f"隔离应用启动或关闭失败（{type(exc).__name__}）")

    for tool in message.get("tool_calls", []):
        runs[tool["id"]] = tool
    full_reply = message.get("content", "")
    widgets = reply_widgets(full_reply)
    tools = [_tool_summary(_redact(tool, secrets)) for tool in runs.values()]
    checks = check_reply(case.checks, full_reply, widgets, tools)
    if error:
        for check in checks:
            check.update(passed=False, reason=f"{error['kind']}：{error['detail']}")
    return _redact({
        "mode": case.mode, "id": case.id, "prompt": case.prompt, "rubric": case.rubric,
        "model": model_name, "model_called": model_called,
        "reply": full_reply, "chars": len(full_reply), "widgets": widgets,
        "tools": tools, "sources": _sources(message, runs.values(), research_sources), "usage": usage,
        "elapsed_ms": round((perf_counter() - started) * 1000),
        "error": error, "checks": checks,
        "passed": not error and all(check["passed"] for check in checks),
    }, secrets)


async def run_cases(cases: list[EvalCase], output: Path, *, model_key: str | None = None,
                    chat_model: ChatModel | None = None, concurrency: int = 2,
                    timeout: float = 120.0, search_provider: str | None = None) -> list[dict]:
    if concurrency < 1 or timeout <= 0 or not math.isfinite(timeout):
        raise ValueError("并发数和单题超时必须为正数")
    with TemporaryDirectory(prefix="knowgap-mode-eval-") as directory, isolated_environment():
        root = Path(directory)
        names = (*(spec.env_field.upper() for provider, spec in PROVIDERS.items() if provider != "searxng"),
                 "VISION_API_KEY", "LLM_API_KEY", "OPENAI_API_KEY")
        raw = [os.environ.get(name) or "" for name in names]
        # Providers strip keys before use, so redact both the raw and the stripped value.
        secrets = tuple(dict.fromkeys(value for item in raw for value in (item, item.strip()) if value))
        model_name = "FakeChat"
        if chat_model is None:
            try:
                settings = Settings(_env_file=None, database_path=root / "model.sqlite3")
            except ValidationError:
                raise ModelConfigError("进程 AI 环境变量配置无效。") from None
            selected, model_secrets = resolve_model(settings, model_key)
            chat_model = ChatCompletionsChat(selected)
            model_name = selected.llm_model
            secrets += model_secrets
        secrets = tuple(sorted(set(filter(None, secrets)), key=len, reverse=True))
        semaphore = asyncio.Semaphore(concurrency)

        async def execute(index: int, case: EvalCase) -> dict:
            async with semaphore:
                path = root / f"case-{index:03}" / "eval.sqlite3"
                return await run_case(case, path, chat_model, model_name, timeout, secrets,
                                      search_provider=search_provider)

        rows = await asyncio.gather(*(execute(index, case) for index, case in enumerate(cases)))

    output.parent.mkdir(parents=True, exist_ok=True)
    with output.open("x", encoding="utf-8", newline="\n") as stream:
        for row in rows:
            stream.write(json.dumps(row, ensure_ascii=False) + "\n")
    return rows


def main(argv: list[str] | None = None) -> int:
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--mode", choices=(*MODES, "all"), required=True)
    parser.add_argument("--label", required=True)
    parser.add_argument("--model", help="进程模型库中的服务商 ID/模型 ID")
    parser.add_argument("--search", choices=tuple(PROVIDERS), help="仅使用指定联网搜索源")
    parser.add_argument("--limit", type=int, help="每个模式最多运行的题数")
    parser.add_argument("--concurrency", type=int, default=2)
    parser.add_argument("--timeout", type=float, default=120.0, help="单题超时秒数")
    args = parser.parse_args(argv)
    label = args.label.strip()
    if not label or re.search(r'[<>:"/\\|?*\x00-\x1f]', label):
        parser.error("--label 需要填写名称，且不能包含路径分隔符或文件名保留字符")
    if (args.limit is not None and args.limit < 1) or args.concurrency < 1:
        parser.error("--limit 和 --concurrency 必须为正整数")
    if args.timeout <= 0 or not math.isfinite(args.timeout):
        parser.error("--timeout 必须为有限正数")
    try:
        cases = load_cases(args.mode)
    except ValueError as exc:
        parser.error(str(exc))
    if args.limit is not None:
        cases = [case for mode in MODES for case in islice((c for c in cases if c.mode == mode), args.limit)]
    stamp = datetime.now(timezone.utc).strftime("%Y%m%dT%H%M%S%fZ")
    output = RESULTS / f"{label}-{stamp}.jsonl"
    # Provider and app tracebacks can contain request details; use the sanitized JSONL errors.
    previous = logging.root.manager.disable
    logging.disable(logging.CRITICAL)
    try:
        rows = asyncio.run(run_cases(cases, output, model_key=args.model,
                                     concurrency=args.concurrency, timeout=args.timeout, search_provider=args.search))
    except ModelConfigError as exc:
        parser.error(str(exc))
    except OSError:
        parser.error("无法创建或清理临时数据目录，或无法写入结果文件。")
    finally:
        logging.disable(previous)
    passed = sum(row["passed"] for row in rows)
    print(f"{output} ({passed}/{len(rows)} 题通过)")
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
