"""Contracts for manual mode evaluation, using the normal chat API and a fake model."""

import asyncio
import hashlib
import json
import subprocess
import sys
from collections import Counter
from pathlib import Path

import httpx
import pytest
from pydantic import ValidationError
from pydantic_settings.sources import DotEnvSettingsSource

from app.agent_tools import problem_search, web_search
from app.agents.llm import ProviderError
from app.code_sandbox.router import ALLOW_REMOTE_ENV
from app.config import Settings
from app.evals import compare, run
from app.evals.cases import Checks, EvalCase, EvalContext, load_cases, reply_widgets
from app.evals.runtime import LIBRARY_ENV, ModelConfigError, resolve_model
from app.models.schemas import WebSearchResponse
from tests.test_chat import FakeChat


def case(case_id, **fields):
    return EvalCase.model_validate({"mode": "explain", "id": case_id, "prompt": case_id,
                                    "checks": {}, "rubric": "检查内容", **fields})


def test_fixed_cases_and_check_schema():
    cases = load_cases("all")
    assert Counter(c.mode for c in cases) == dict.fromkeys(
        ("explain", "solve", "practice", "research", "organize", "review"), 10) | {"plan": 11}
    assert len({c.id for c in cases}) == len(cases)
    assert {c.context.space for c in cases if c.context.space} == {"demo-ds", "demo-circuit"}
    assert any(c.context.history for c in cases) and any(c.context.material for c in cases)

    for invalid in ({"expect_widgets": ["unknown"]}, {"forbid_tools": ["unknown"]},
                    {"must_include": ["["]}, {"max_chars": True}, {"max_chars": 0}, {"typo": []}):
        with pytest.raises(ValidationError):
            Checks.model_validate(invalid)
    assert EvalContext(space="demo-ds", space_chat=True).space_chat
    assert not EvalContext(space="demo-ds").space_chat
    with pytest.raises(ValidationError, match="space_chat 需要指定演示空间"):
        EvalContext.model_validate({"space_chat": True})
    with pytest.raises(ValidationError, match="space_chat"):
        EvalContext.model_validate({"space": "demo-ds", "space_chat": "true"})


def test_widgets_ignore_examples_in_code_and_malformed_json():
    reply = "\n".join([
        "````md", "```knowgap-widget", '{"type":"gap"}', "```", "````",
        "```widget", "{", "```", "~~~widget", '{"type":"micro_quiz"}', "~~~",
        "```knowgap-visual", "<p>图</p>", "```",
    ])
    assert reply_widgets(reply) == ["micro_quiz", "knowgap-visual"]


@pytest.mark.parametrize(("opening", "invalid_close", "closing"), [
    ("```", "```~", "`````"), ("~~~", "~~~`", "~~~~"),
    ("````", "```", "````"), ("~~~", "```", "~~~"),
])
def test_widget_code_fences_reject_invalid_closers(opening, invalid_close, closing):
    inner = "~~~" if opening.startswith("`") else "```"
    reply = "\n".join([
        f"{opening}md", invalid_close, f"{inner}widget", '{"type":"gap"}', inner, closing,
        "```widget", '{"type":"micro_quiz"}', "```",
    ])
    assert reply_widgets(reply) == ["micro_quiz"]


def test_widgets_after_crlf_code_fences():
    reply = "\r\n".join([
        "  ```python", "print(1)", "  ```` \t", "", "~~~widget", '{"type":"micro_quiz"}', "~~~ \t",
        "```knowgap-visual", "<p>图</p>", "```", "",
    ])
    assert reply_widgets(reply) == ["micro_quiz", "knowgap-visual"]


class EvaluationChat(FakeChat):
    async def stream(self, messages, tools=None):
        self.calls.append(messages)
        yield "usage", {"prompt_tokens": 40, "completion_tokens": 6}
        if messages[-1]["role"] != "tool":
            yield "tool_calls", [{"id": "search", "name": "session_search",
                                  "arguments": '{"query":"合成凭证-secret-123"}'}]
        else:
            yield "text", '试答。\n\n```knowgap-widget\n{"type":"comparison_matrix","label":"卡片里的答案"}\n```'
        yield "finish", "stop"


def test_runner_checks_both_outcomes_and_records_usage(tmp_path, monkeypatch):
    monkeypatch.setenv("LLM_API_KEY", "合成凭证-secret-123")
    expectations = {
        "expect_widgets": ["comparison_matrix", "micro_quiz"],
        "forbid_widgets": ["micro_quiz", "comparison_matrix"],
        "expect_tools": ["session_search", "update_plan"],
        "forbid_tools": ["update_plan", "session_search"],
        "must_include": ["试答", "卡片里的答案"], "must_not_include": ["卡片里的答案", "试答"],
    }
    output = tmp_path / "eval.jsonl"
    rows = asyncio.run(run.run_cases([
        case("checks-first", checks={**expectations, "max_chars": 300}),
        case("checks-next", checks={"max_chars": 2}),
    ], output, chat_model=EvaluationChat()))
    row, second = rows
    raw = output.read_text(encoding="utf-8")
    assert [json.loads(line) for line in raw.splitlines()] == rows
    assert "合成凭证-secret-123" not in raw
    assert row["reply"].startswith("试答。") and row["chars"] == len(row["reply"])
    assert row["widgets"] == ["comparison_matrix"]
    assert row["tools"] == [{"name": "session_search", "arguments": '{"query":"[redacted]"}', "ok": True}]
    assert row["usage"]["reported_requests"] == 2 and row["usage"]["input_tokens"] == 80
    assert row["error"] is None and row["passed"] is False and row["elapsed_ms"] >= 0
    assert [check["passed"] for check in row["checks"]] == [True, False] * 6 + [True]
    assert not second["checks"][0]["passed"]
    assert all(check["reason"] for check in row["checks"] + second["checks"])


def test_planning_routes_and_other_space_cases_record_model_calls(tmp_path, monkeypatch):
    targets = {c.id: c for c in load_cases("all") if c.context.space}
    assert set(targets) == {"plan-space-chat-no-calendar", "plan-main-outline-required",
                            "explain-ds-main", "organize-circuit-main", "review-queue-memory"}
    prepare_case = run.prepare_case

    async def check_conversation(app, client, target):
        conversation_id, prompt = await prepare_case(app, client, target)
        response = await client.get(f"/api/conversations/{conversation_id}")
        response.raise_for_status()
        conversation = response.json()
        assert conversation["subject_id"]
        assert conversation["kind"] == ("chat" if target.context.space_chat else "main")
        return conversation_id, prompt

    monkeypatch.setattr(run, "prepare_case", check_conversation)
    chat = FakeChat(replies=["先复盘循环队列的判满条件，再重做错题。"] * len(targets))
    output = tmp_path / "space.jsonl"
    rows = asyncio.run(run.run_cases(list(targets.values()), output, chat_model=chat))
    assert all(row["passed"] for row in rows), rows
    called_prompts = {next(msg["content"] for msg in reversed(call) if msg["role"] == "user") for call in chat.calls}
    fixed = targets["plan-main-outline-required"]
    assert called_prompts == {target.prompt for target in targets.values() if target != fixed}
    for row in rows:
        assert row["model_called"] is (row["id"] != fixed.id)
        assert row["usage"]["reported_requests"] == 0
    report = compare.render_report({}, compare.read_results(output))
    assert report.count("模型调用：未调用") == 1
    assert report.count("模型调用：已调用") == len(targets) - 1


def test_runner_uses_temporary_data_and_real_space_history(tmp_path, monkeypatch):
    user_db = tmp_path / "user-data" / "personal.sqlite3"
    user_db.parent.mkdir()
    monkeypatch.setenv("DATABASE_PATH", str(user_db))
    monkeypatch.setenv(ALLOW_REMOTE_ENV, "1")
    monkeypatch.setenv("ANYSEARCH_API_KEY", "sample-env-search-key")
    conf_files = {".env", "ai-settings.json", "model-library.json", "chatgpt-auth.json"}
    real_open = Path.open

    def no_dotenv(*args, **kwargs):
        pytest.fail("评估触发了 dotenv 读取")

    def guarded_open(path, *args, **kwargs):
        if path.name in conf_files:
            pytest.fail(f"评估打开了配置文件 {path.name}")
        return real_open(path, *args, **kwargs)

    monkeypatch.setattr(DotEnvSettingsSource, "_read_env_file", no_dotenv)
    monkeypatch.setattr(Path, "open", guarded_open)
    created = []
    factory = run.create_app

    def inspect_app(settings, chat_model):
        path = settings.resolved_database_path()
        assert path != user_db
        created.append(path)
        return factory(settings, chat_model=chat_model)

    monkeypatch.setattr(run, "create_app", inspect_app)

    class ContextChat(FakeChat):
        async def stream(self, messages, tools=None):
            text = str(messages)
            assert "已经记过预留一格" in text and "循环队列实验讲义.md" in text
            assert "main" in text and "file_id=material-" in text
            assert problem_search._env("ANYSEARCH_API_KEY") == "sample-env-search-key"
            assert problem_search._env("KNOWGAP_EVAL_TEST_MISSING_KEY") == ""
            assert "run_code" not in {tool["function"]["name"] for tool in tools}
            if messages[-1]["role"] == "tool":
                assert "队满条件" in messages[-1]["content"]
                yield "text", "根据讲义，这里采用预留一格。"
            else:
                file_id = messages[-1]["content"].split("file_id=")[-1].split("）")[0]
                yield "tool_calls", [{"id": "document", "name": "read_document",
                                      "arguments": json.dumps({"file_id": file_id})}]
            yield "finish", "stop"

    target = case("context-check", mode="organize", prompt="整理讲义",
                  context={"space": "demo-ds", "material": "demo-ds-queue",
                           "history": [{"user": "已经记过预留一格", "assistant": "接着看判满。"}]},
                  checks={"expect_tools": ["read_document"], "must_include": ["预留一格"]})
    first = asyncio.run(run.run_cases([target], tmp_path / "new.jsonl", chat_model=ContextChat()))
    assert first[0]["passed"] and first[0]["tools"][0]["ok"], first[0]
    assert not user_db.exists()
    user_db.write_bytes(b"unchanged-user-data")
    before = hashlib.sha256(user_db.read_bytes()).digest(), user_db.stat().st_mtime_ns
    second = asyncio.run(run.run_cases([target], tmp_path / "existing.jsonl", chat_model=ContextChat()))
    assert second[0]["passed"]
    assert (hashlib.sha256(user_db.read_bytes()).digest(), user_db.stat().st_mtime_ns) == before
    assert len(created) == 2 and all(not path.parent.parent.exists() for path in created)
    assert list(user_db.parent.iterdir()) == [user_db]


def test_runner_records_web_sources_for_manual_review(tmp_path, monkeypatch):
    class Search:
        async def search(self, query, limit):
            return WebSearchResponse(query=query, results=[{
                "id": "web-1", "label": "网页1", "title": "无权图讲义",
                "url": "https://example.test/graphs", "snippet": "按层探索。",
            }])

    class ResearchChat(FakeChat):
        async def stream(self, messages, tools=None):
            if messages[-1]["role"] == "tool":
                yield "text", "无权图可以按层探索 [网1]。"
            else:
                yield "tool_calls", [{"id": "web", "name": "web_search",
                                      "arguments": '{"query":"无权图层序"}'}]
            yield "finish", "stop"

    monkeypatch.setattr(web_search, "_client", lambda ctx: Search())
    target = case("research-source", mode="research", checks={"expect_tools": ["web_search"]})
    rows = asyncio.run(run.run_cases([target], tmp_path / "research.jsonl", chat_model=ResearchChat()))
    assert rows[0]["passed"]
    assert rows[0]["sources"] == [{"label": "网1", "title": "无权图讲义", "url": "https://example.test/graphs"}]
    report = compare.render_report({}, {(target.mode, target.id): rows[0]})
    assert "来源 [网1] 无权图讲义 https://example.test/graphs" in report


def test_timeout_and_provider_error_do_not_stop_other_cases(tmp_path, monkeypatch):
    prepare_case = run.prepare_case

    async def check_client_timeout(app, client, target):
        assert client.timeout == httpx.Timeout(None)
        return await prepare_case(app, client, target)

    monkeypatch.setattr(run, "prepare_case", check_client_timeout)

    class UnreliableChat(FakeChat):
        async def stream(self, messages, tools=None):
            prompt = next(m["content"] for m in reversed(messages) if m["role"] == "user")
            if prompt == "with-timeout":
                yield "text", "部分"
                await asyncio.sleep(60)
            elif prompt == "with-error":
                raise ProviderError(503, "模拟服务失败")
            else:
                yield "text", "正常"
                yield "finish", "stop"

    rows = asyncio.run(run.run_cases([
        case("with-timeout", checks={"forbid_tools": ["agenda_add"]}),
        case("with-error"), case("with-success", checks={"must_include": ["正常"]}),
    ], tmp_path / "out.jsonl", chat_model=UnreliableChat(), timeout=0.8, concurrency=1))
    assert [r["passed"] for r in rows] == [False, False, True], rows
    assert all(r["model_called"] is True for r in rows)
    assert not rows[0]["checks"][0]["passed"] and rows[0]["error"]["kind"] == "timeout"
    assert rows[0]["reply"] == "部分"
    assert rows[1]["error"] == {"kind": "chat", "detail": "模拟服务失败"}
    assert rows[2]["reply"] == "正常"


def test_environment_default_and_explicit_model_resolution(tmp_path, monkeypatch):
    monkeypatch.delenv(LIBRARY_ENV, raising=False)
    settings = Settings(_env_file=None, database_path=tmp_path / "eval.sqlite3",
                        llm_base_url="https://example.test/v1", llm_model="env-default",
                        llm_api_key="fake-env-credential", llm_auth_mode="api_key")
    assert resolve_model(settings, None)[0].llm_model == "env-default"
    default, override = "prov-112233aa/default", "prov-112233aa/vendor/cheap"
    library = {"default_model": default, "providers": [{
        "id": "prov-112233aa", "name": "Fake", "preset": "custom",
        "base_url": "https://example.test/v1", "auth_mode": "api_key", "api_key": "fake-library-credential",
        "models": [{"id": "default", "name": "Default"}, {"id": "vendor/cheap", "name": "Second"}],
    }]}
    monkeypatch.setenv(LIBRARY_ENV, json.dumps(library))
    assert resolve_model(settings, None)[0].llm_model == "default"
    assert resolve_model(settings, override)[0].llm_model == "vendor/cheap"
    with pytest.raises(ModelConfigError, match="key 不可用"):
        resolve_model(settings, "prov-112233aa/missing")
    monkeypatch.setenv(LIBRARY_ENV, '{"bad": "sensitive-invalid-input"}')
    with pytest.raises(ModelConfigError) as failure:
        resolve_model(settings, None)
    assert "sensitive-invalid-input" not in str(failure.value)
    assert not list(tmp_path.iterdir())


def test_importing_factory_defers_default_app(tmp_path, monkeypatch):
    monkeypatch.setenv("DATABASE_PATH", str(tmp_path / "default.sqlite3"))
    source = """
from unittest.mock import patch
from app.config import Settings
from app.vision.settings import _VisionEnv
with patch.dict(Settings.model_config, {'env_file': None}), patch.dict(_VisionEnv.model_config, {'env_file': None}):
    import app.main as main
    assert 'app' not in vars(main)
    with patch.object(main, 'create_app', wraps=main.create_app) as create:
        from app.main import app
        assert app is main.app
        assert create.call_count == 1
"""
    for name in ("LLM_MODEL", "LLM_BASE_URL", "OPENAI_BASE_URL"):
        monkeypatch.delenv(name, raising=False)
    subprocess.run([sys.executable, "-c", source], cwd=run.BACKEND, check=True, capture_output=True)
    assert not list(tmp_path.iterdir())


def test_cli_limit_and_unicode_label(tmp_path, monkeypatch, capsys):
    captured = []

    async def capture_run(cases, output, **kwargs):
        captured.append((cases, output, kwargs))
        return [{"passed": True} for _ in cases]

    monkeypatch.setattr(run, "run_cases", capture_run)
    monkeypatch.setattr(run, "RESULTS", tmp_path)
    args = ["--mode", "all", "--limit", "2", "--label", "改动前 基线"]
    assert run.main(args) == 0
    cases, path, options = captured[0]
    assert len(cases) == 14 and set(Counter(case.mode for case in cases).values()) == {2}
    assert path.parent == tmp_path and path.name.startswith("改动前 基线-")
    assert options["concurrency"] == 2 and "14/14" in capsys.readouterr().out
    with pytest.raises(SystemExit) as error:
        run.main(["--mode", "explain", "--label", "../outside"])
    assert error.value.code == 2


def test_compare_highlights_regressions_and_usage(tmp_path):
    def row(case_id, passed, widgets=(), tools=(), reply="短回复", tokens=10):
        return {
            "id": case_id, "mode": "explain", "passed": passed, "widgets": list(widgets),
            "tools": [{"name": name} for name in tools], "reply": reply, "chars": len(reply),
            "prompt": "题目", "rubric": "人工评审要求",
            "usage": {"requests": 2, "reported_requests": 1, "input_tokens": tokens,
                      "output_tokens": 4, "cached_tokens": None},
            "checks": [{"check": "max_chars", "passed": passed, "reason": "长度", "expected": 1000}],
        }

    a, b, out = (tmp_path / name for name in ("a.jsonl", "b.jsonl", "report.md"))
    for path, rows in [
        (a, [row("case-aaa", True), row("case-zzz", True, ["micro_quiz"]), row("case-old", True)]),
        (b, [row("case-aaa", True), row("case-zzz", False, [], ["session_search"], "长" * 1200, 30)]),
    ]:
        path.write_text("".join(json.dumps(result) + "\n" for result in rows), encoding="utf-8")
    assert compare.main([str(a), str(b), "--out", str(out)]) == 0
    report = out.read_text(encoding="utf-8")
    assert report.index("## 退化题目") < report.index("## 各模式变化")
    assert report.index("### 退化 · explain / case-zzz") < report.index("### explain / case-aaa")
    assert "| 检查通过率 | 100.0% | 50.0% | -50.0 pp |" in report
    assert "| 卡片 | micro_quiz | 1 | 0 | -1 |" in report
    assert "| 工具 | session_search | 0 | 1 | +1 |" in report
    assert "| 平均输入 token | 10.0 | 20.0 | +10.0 |" in report
    assert "| 有用量的模型请求 | 2/4 | 2/4 | — |" in report
    assert "只有改动前 1 题" in report and "缺少结果" in report
    assert "模型调用：未知" in report
    assert "已截断" in report and "长" * 1200 not in report and "人工评审要求" in report


def test_visual_card_is_a_fence_language_not_a_widget_type():
    reply = '```knowgap-widget\n{"type": "knowgap-visual"}\n```\n\n```knowgap-visual\n<svg></svg>\n```\n'
    assert reply_widgets(reply) == ["knowgap-visual"]


def test_sources_tolerate_malformed_messages_and_search_output():
    tools = [
        {"name": "web_search", "ok": True, "output": json.dumps({"status": "ok", "results": "oops"})},
        {"name": "web_search", "ok": True, "output": json.dumps({"status": "ok", "results": [{"title": "T"}, "x"]})},
        {"name": "web_search", "ok": True, "output": json.dumps(["not", "a", "dict"])},
    ]
    assert run._sources({"sources": [{"title": "讲义"}, 3]}, tools) == [
        {"label": None, "title": "讲义", "page": None}, {"label": None, "title": "T", "url": None},
    ]
    assert run._sources({"sources": "bad"}, []) == []
