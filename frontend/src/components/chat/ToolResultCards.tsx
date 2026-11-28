"use client";

import { useI18n } from "@/components/LanguageProvider";
import { mapCheatSheet, type CheatSheet } from "@/lib/chat/insights";
import type { ToolCallView } from "@/lib/chat/types";
import { cx } from "@/lib/cx";
import { OPEN_SPACE_PANEL_EVENT } from "../onboarding/coach";
import { AGENDA_TOOLS, AgendaToolCard } from "./AgendaToolCard";
import { WEB_SEARCH_TOOL, WebSearchCard, parseWebSearch } from "./WebSearchCard";
import { LANGUAGE_LABELS, RUN_STATUS_LABELS, normalizeLanguage, type PlaygroundLanguage } from "./widgets/codePlaygroundModel";
import { WidgetStream } from "./widgets/WidgetStream";
import base from "./LearningWidget.module.css";
import styles from "./widgets/CodePlaygroundWidget.module.css";

export const RUN_CODE_TOOL = "run_code";
export const CHEATSHEET_TOOL = "generate_cheatsheet";

interface CodeRun {
  language: PlaygroundLanguage;
  status: keyof typeof RUN_STATUS_LABELS;
  ok: boolean;
  code: string;
  stdout: string;
  stderr: string;
  message: string;
  exit_code: number;
  timed_out: boolean;
}

function parseOutput(output: string): Record<string, unknown> | null {
  if (!output) return null;
  try {
    const data: unknown = JSON.parse(output);
    return data && typeof data === "object" && !Array.isArray(data) ? data as Record<string, unknown> : null;
  } catch {
    return null;
  }
}

export function parseCodeRun(output: string): CodeRun | null {
  const data = parseOutput(output);
  if (!data) return null;
  const { status, code, stdout, stderr, message, ok, exit_code, timed_out } = data;
  const language = normalizeLanguage(data.language);
  if (!language || typeof status !== "string" || !Object.hasOwn(RUN_STATUS_LABELS, status)
      || typeof code !== "string" || typeof stdout !== "string" || typeof stderr !== "string"
      || typeof message !== "string" || typeof ok !== "boolean" || typeof exit_code !== "number"
      || typeof timed_out !== "boolean") return null;
  return { language, status: status as CodeRun["status"], code, stdout, stderr, message, ok, exit_code, timed_out };
}

export function parseCheatSheetResult(output: string, subjectId: string | null | undefined): CheatSheet | null {
  const data = parseOutput(output);
  if (!data || !subjectId || data.subject_id !== subjectId || data.degraded !== false
      || typeof data.markdown !== "string" || !data.subject || !data.stats || !data.sections) return null;
  try {
    return mapCheatSheet(data);
  } catch {
    return null;
  }
}

function Output({ label, text }: { label: string; text: string }) {
  return (
    <div className={styles.output} data-widget-block="">
      <span className={styles.outputLabel}>{label}</span>
      <pre className={styles.pre}>{text}</pre>
    </div>
  );
}

export function CodeRunToolCard({ result }: { result: CodeRun }) {
  const { t, tx } = useI18n();
  const title = tx("运行结果");
  const status = result.timed_out ? "timeout" : result.status;
  const tone = result.ok ? styles.bannerGood : status === "blocked" ? styles.bannerWarn : styles.bannerBad;
  return (
    <section className={base.widgetCard} aria-label={title}>
      <header className={base.widgetHead} data-widget-block="">
        <strong className={base.widgetTitle}>{title}</strong>
        <span className={base.stepCounter}>{LANGUAGE_LABELS[result.language]}</span>
      </header>
      <Output label={t("common.code")} text={result.code} />
      <div className={cx(styles.banner, tone)} role={result.ok ? "status" : "alert"} data-widget-block="">
        <div className={styles.bannerText}>
          <strong>{tx(RUN_STATUS_LABELS[status])}</strong>
          {status === "blocked" && <p>{result.message}</p>}
        </div>
      </div>
      <Output label={tx("标准输出")} text={result.stdout || tx("（没有输出）")} />
      {result.stderr && <Output label={tx("错误输出")} text={result.stderr} />}
      <p className={styles.exit} data-widget-block="">{tx("退出码 {code}", { code: result.exit_code })}</p>
    </section>
  );
}

export function CheatSheetToolCard({ sheet }: { sheet: CheatSheet }) {
  const { tx } = useI18n();
  const title = tx("考前一页纸");
  return (
    <section className={base.widgetCard} aria-label={title}>
      <header className={base.widgetHead} data-widget-block="">
        <strong className={base.widgetTitle}>{title}</strong>
        <span>{sheet.subject.name}</span>
      </header>
      <button type="button" className={base.ctrlBtn} data-widget-block="" onClick={() => {
        window.dispatchEvent(new CustomEvent(OPEN_SPACE_PANEL_EVENT, {
          detail: { mode: "cheatsheet", subjectId: sheet.subjectId, sheet },
        }));
      }}>
        {tx("打开考前一页纸")}
      </button>
    </section>
  );
}

export function hasToolResultWidget(call: ToolCallView, live: boolean, subjectId?: string | null): boolean {
  if (call.name === WEB_SEARCH_TOOL) return !call.output || Boolean(parseWebSearch(call.output));
  if (call.name === RUN_CODE_TOOL) return call.output ? Boolean(parseCodeRun(call.output)) : live;
  if (call.name === CHEATSHEET_TOOL) return call.output ? Boolean(parseCheatSheetResult(call.output, subjectId)) : live && Boolean(subjectId);
  return AGENDA_TOOLS.has(call.name) && call.name !== "agenda_list";
}

export function isToolResultWidgetType(name: string): boolean {
  return name === RUN_CODE_TOOL || name === CHEATSHEET_TOOL || name === WEB_SEARCH_TOOL
    || (AGENDA_TOOLS.has(name) && name !== "agenda_list");
}

export function ToolResultWidget({ call, live, subjectId }: {
  call: ToolCallView;
  live: boolean;
  subjectId?: string | null;
}) {
  const pending = !call.output && live && isToolResultWidgetType(call.name)
    && (call.name !== CHEATSHEET_TOOL || Boolean(subjectId));
  let content;
  if (call.name === RUN_CODE_TOOL) {
    const result = parseCodeRun(call.output);
    if (result) content = <CodeRunToolCard result={result} />;
  } else if (call.name === CHEATSHEET_TOOL) {
    const sheet = parseCheatSheetResult(call.output, subjectId);
    if (sheet) content = <CheatSheetToolCard sheet={sheet} />;
  } else if (call.name === WEB_SEARCH_TOOL) {
    if (!call.output || parseWebSearch(call.output)) content = <WebSearchCard call={call} />;
  } else if (AGENDA_TOOLS.has(call.name) && call.name !== "agenda_list") {
    content = <AgendaToolCard call={call} />;
  }
  return (
    <WidgetStream type={call.name} live={pending} ready={Boolean(content)} confirm={Boolean(call.output)}>
      {content}
    </WidgetStream>
  );
}
