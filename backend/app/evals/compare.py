"""Compare two fixed-mode JSONL runs and write a Markdown review."""

import argparse
import json
from collections import Counter
from pathlib import Path
from statistics import mean

SNAPSHOT_CHARS = 900
Key = tuple[str, str]


def read_results(path: Path) -> dict[Key, dict]:
    rows = {}
    with path.open(encoding="utf-8") as stream:
        for number, line in enumerate(stream, 1):
            if not line.strip():
                continue
            try:
                row = json.loads(line)
                key = (row["mode"], row["id"])
                if key in rows:
                    raise ValueError("模式和题目 ID 重复")
                rows[key] = row
            except (KeyError, TypeError, ValueError) as exc:
                raise ValueError(f"{path.name} 第 {number} 行无效（{exc}）") from None
    return rows


def _rate(flags):
    return 100 * mean(flags) if flags else None


def _usage_mean(rows, field):
    values = [row["usage"][field] for row in rows
              if row["usage"]["reported_requests"] and row["usage"].get(field) is not None]
    return mean(values) if values else None


def _stats(rows: list[dict]) -> dict:
    return {
        "cases": _rate([row["passed"] for row in rows]),
        "checks": _rate([c["passed"] for row in rows for c in row["checks"]]),
        "chars": mean([row["chars"] for row in rows]) if rows else None,
        "input": _usage_mean(rows, "input_tokens"),
        "output": _usage_mean(rows, "output_tokens"),
        "cached": _usage_mean(rows, "cached_tokens"),
        "reported_cases": sum(row["usage"]["reported_requests"] > 0 for row in rows),
        "reported_requests": sum(row["usage"]["reported_requests"] for row in rows),
        "requests": sum(row["usage"]["requests"] for row in rows),
        "widgets": Counter(name for row in rows for name in set(row["widgets"])),
        "tools": Counter(name for row in rows for name in {tool["name"] for tool in row["tools"]}),
    }


def _number(value, unit: str, delta: bool = False) -> str:
    if value is None:
        return "—"
    return f"{value:+.1f}{unit}" if delta else f"{value:.1f}{unit}"


def _inline(value: str) -> str:
    return value.replace("\n", " ").replace("\\", "\\\\").replace("|", "\\|").replace("<", "&lt;").replace(">", "&gt;")


def _snapshot(row: dict | None, label: str) -> list[str]:
    if row is None:
        return [f"**{label}** · 缺少结果", ""]
    model_status = {True: "已调用", False: "未调用"}.get(row.get("model_called"), "未知")
    lines = [f"**{label}** · {'通过' if row['passed'] else '失败'} · {row['chars']} 字符"
             f" · 模型调用：{model_status}", ""]
    if row.get("error"):
        lines += [f"- 错误 — {_inline(row['error']['detail'])}"]
    for check in row["checks"]:
        if not check["passed"]:
            lines.append(f"- {_inline(check['check'])} **{_inline(str(check['expected']))}** — {_inline(check['reason'])}")
    for source in row.get("sources", []):
        location = source.get("url") or (f"第 {source['page']} 页" if source.get("page") else "")
        lines.append(f"- 来源 [{_inline(source['label'])}] {_inline(source['title'])} {_inline(location)}".rstrip())
    reply = row["reply"]
    if len(reply) > SNAPSHOT_CHARS:
        reply = reply[:SNAPSHOT_CHARS] + "\n…（已截断）"
    lines += ["", *("    " + line for line in (reply or "（空回复）").splitlines()), ""]
    return lines


def render_report(before: dict[Key, dict], after: dict[Key, dict]) -> str:
    keys = sorted(before.keys() | after.keys())
    paired = before.keys() & after.keys()
    regressions = [key for key in keys if key in paired and before[key]["passed"] and not after[key]["passed"]]
    lines = ["# 模式评估对比", "", "## 退化题目", ""]
    if regressions:
        lines += [f"- {_inline(mode)} · {_inline(case_id)}" for mode, case_id in regressions]
    else:
        lines.append("共同题目中没有从通过变为失败的记录。")
    lines += ["", "## 各模式变化", "",
              "统计仅使用前后都有结果的题目。用量均值按至少报告一次 token 的题计算。", ""]
    metrics = [
        ("cases", "题目通过率", "%", " pp"), ("checks", "检查通过率", "%", " pp"),
        ("chars", "平均回复字符数", "", ""), ("input", "平均输入 token", "", ""),
        ("output", "平均输出 token", "", ""), ("cached", "平均缓存 token", "", ""),
    ]
    for mode in sorted({mode for mode, _ in keys}):
        common = [key for key in keys if key[0] == mode and key in paired]
        only_before = sum(key[0] == mode for key in before.keys() - after.keys())
        only_after = sum(key[0] == mode for key in after.keys() - before.keys())
        a, b = _stats([before[key] for key in common]), _stats([after[key] for key in common])
        lines += [f"### {_inline(mode)}", "",
                  f"共同 {len(common)} 题，只有改动前 {only_before} 题，只有改动后 {only_after} 题。", "",
                  "| 指标 | 改动前 | 改动后 | 变化 |", "| --- | ---: | ---: | ---: |"]
        for key, label, unit, delta_unit in metrics:
            x, y = a[key], b[key]
            delta = None if x is None or y is None else y - x
            lines.append(f"| {label} | {_number(x, unit)} | {_number(y, unit)} | {_number(delta, delta_unit, True)} |")
        for key, total, label in [("reported_cases", None, "有用量的题目"),
                                  ("reported_requests", "requests", "有用量的模型请求")]:
            x = f"{a[key]}/{a[total] if total else len(common)}"
            y = f"{b[key]}/{b[total] if total else len(common)}"
            lines.append(f"| {label} | {x} | {y} | — |")
        lines += ["", "| 类型 | 名称 | 改动前题数 | 改动后题数 | 变化 |",
                  "| --- | --- | ---: | ---: | ---: |"]
        for field, label in [("widgets", "卡片"), ("tools", "工具")]:
            for name in sorted(a[field].keys() | b[field].keys()):
                x, y = a[field][name], b[field][name]
                lines.append(f"| {label} | {_inline(name)} | {x} | {y} | {y - x:+d} |")
        if not (a["widgets"] or b["widgets"] or a["tools"] or b["tools"]):
            lines.append("| — | 无记录 | — | — | — |")
        lines.append("")

    lines += ["## 逐题人工评审", ""]
    for key in regressions + [key for key in keys if key not in regressions]:
        a, b = before.get(key), after.get(key)
        row = b or a
        tag = "退化 · " if key in regressions else ""
        lines += [f"### {tag}{_inline(key[0])} / {_inline(key[1])}", "",
                  f"- 题目 — {_inline(row['prompt'])}",
                  f"- 人工评审 — {_inline(row['rubric'])}", ""]
        if a and b and (a["prompt"], a["rubric"]) != (b["prompt"], b["rubric"]):
            lines += [f"- 改动前题目 — {_inline(a['prompt'])}",
                      f"- 改动前人工评审 — {_inline(a['rubric'])}", ""]
        lines += _snapshot(a, "改动前") + _snapshot(b, "改动后")
    return "\n".join(lines).rstrip() + "\n"


def main(argv: list[str] | None = None) -> int:
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("before", type=Path)
    parser.add_argument("after", type=Path)
    parser.add_argument("--out", type=Path)
    args = parser.parse_args(argv)
    try:
        report = render_report(read_results(args.before), read_results(args.after))
        if args.out:
            args.out.write_text(report, encoding="utf-8")
        else:
            print(report, end="")
    except (OSError, ValueError, KeyError, TypeError) as exc:
        parser.error(str(exc))
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
