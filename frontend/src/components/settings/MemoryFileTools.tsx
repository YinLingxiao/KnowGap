import { useEffect, useRef, useState, type ChangeEvent } from "react";
import { useI18n } from "@/components/LanguageProvider";
import { toApiError } from "@/lib/api/errors";
import { chatApi, MEMORY_MARKDOWN_NAMES } from "@/lib/chat/api";
import { splitEntries } from "@/lib/chat/memoryGroups";
import type {
  CuratedMemoryNotes, CuratedMemoryTarget, MemoryImportPreview, MemoryMarkdownFiles, MemoryVersion, MemoryVersionSummary,
} from "@/lib/chat/types";
import styles from "./MemorySettingsPane.module.css";

const targets: CuratedMemoryTarget[] = ["user", "memory"];
const statuses = {
  add: "将新增",
  duplicate: "重复，跳过",
  overflow: "超出容量，跳过",
  blocked: "未通过检查",
};
const reasons = {
  injection: "疑似指令注入",
  secret: "疑似密钥",
  format: "条目格式无效",
};
const sources: Record<MemoryVersionSummary["source"], string> = {
  initial: "初始版本",
  migration: "画像分类迁移",
  add: "新增条目",
  patch: "修改条目",
  remove: "删除条目",
  edit: "编辑记忆",
  delete: "删除条目",
  revoke: "撤销写入",
  import: "导入 Markdown",
  restore: "恢复版本",
  before_compaction: "整理前原文",
  compaction: "合并整理",
};

interface Props {
  updatedAt: CuratedMemoryNotes["updatedAt"];
  onChange: (notes: CuratedMemoryNotes) => void;
}

export function MemoryFileTools({ updatedAt, onChange }: Props) {
  const { lang, tx } = useI18n();
  const input = useRef<HTMLInputElement>(null);
  const [importing, setImporting] = useState<{ files: MemoryMarkdownFiles; preview: MemoryImportPreview } | null>(null);
  const [historyTarget, setHistoryTarget] = useState<CuratedMemoryTarget | null>(null);
  const [versions, setVersions] = useState<MemoryVersionSummary[] | "failed" | null>(null);
  const [selected, setSelected] = useState<MemoryVersion | null>(null);
  const [confirmRestore, setConfirmRestore] = useState(false);
  const [busy, setBusy] = useState(false);
  const [message, setMessage] = useState<{ text: string; error: boolean } | null>(null);
  const revision = historyTarget ? updatedAt[historyTarget] : null;

  useEffect(() => {
    if (!historyTarget) return;
    let active = true;
    setVersions(null);
    void chatApi.agentMemoryVersions(historyTarget).then((result) => {
      if (active) setVersions(result);
    }).catch(() => {
      if (active) setVersions("failed");
    });
    return () => { active = false; };
  }, [historyTarget, revision]);

  const run = async (task: () => Promise<void>, errorText: string) => {
    setBusy(true);
    setMessage(null);
    try {
      await task();
    } catch {
      setMessage({ text: errorText, error: true });
    } finally {
      setBusy(false);
    }
  };

  const selectFiles = async (event: ChangeEvent<HTMLInputElement>) => {
    const selectedFiles = Array.from(event.currentTarget.files ?? []);
    event.currentTarget.value = "";
    if (!selectedFiles.length) return;
    const fileTargets = selectedFiles.map((file) => targets.find((target) =>
      file.name.toLowerCase() === MEMORY_MARKDOWN_NAMES[target].toLowerCase(),
    ));
    setImporting(null);
    setHistoryTarget(null);
    if (fileTargets.some((target) => !target) || new Set(fileTargets).size !== selectedFiles.length) {
      setMessage({ text: "请选择 USER.md、MEMORY.md，或同时选择这两个文件。", error: true });
      return;
    }
    await run(async () => {
      const files = Object.fromEntries(await Promise.all(selectedFiles.map(async (file, index) =>
        [fileTargets[index], await file.text()],
      ))) as MemoryMarkdownFiles;
      setImporting({ files, preview: await chatApi.previewAgentMemoryImport(files) });
    }, "无法预览记忆文件，请检查 Markdown 格式。");
  };

  const confirmImport = () => {
    if (!importing) return;
    void run(async () => {
      try {
        onChange(await chatApi.importAgentMemory(importing.files, importing.preview.token));
      } catch (error) {
        if (toApiError(error).status !== 409) throw error;
        setImporting(null);
        setMessage({ text: "记忆已变化，请重新选择文件预览。", error: true });
        return;
      }
      setImporting(null);
      setMessage({ text: "记忆已导入。", error: false });
    }, "导入记忆失败。");
  };

  const showHistory = (target: CuratedMemoryTarget | null) => {
    setImporting(null);
    setSelected(null);
    setConfirmRestore(false);
    setMessage(null);
    if (target !== historyTarget) setVersions(null);
    setHistoryTarget(target);
  };

  const previewVersion = (target: CuratedMemoryTarget, id: number) => {
    setConfirmRestore(false);
    void run(async () => setSelected(await chatApi.agentMemoryVersion(target, id)), "读取记忆版本失败。");
  };

  const restoreVersion = () => {
    if (!historyTarget || !selected || !confirmRestore) return;
    void run(async () => {
      onChange(await chatApi.restoreAgentMemory(historyTarget, selected.id));
      setSelected(null);
      setConfirmRestore(false);
      setMessage({ text: "记忆版本已恢复。", error: false });
    }, "恢复记忆版本失败。");
  };

  const versionDate = (date: string) => new Date(date).toLocaleString(lang === "en" ? "en" : "zh-CN");

  return (
    <section className={styles.section} aria-label={tx("通用记忆")}>
      <h3 className={styles.sectionTitle}>{tx("通用记忆")}</h3>
      <div className={styles.fileActions}>
        {targets.map((target) => (
          <button key={target} type="button" className={styles.back} disabled={busy}
            onClick={() => void run(() => chatApi.exportAgentMemory(target), "导出记忆失败。")}>
            {tx("导出 {file}", { file: MEMORY_MARKDOWN_NAMES[target] })}
          </button>
        ))}
        <button type="button" className={styles.back} disabled={busy} onClick={() => input.current?.click()}>
          {tx("导入 Markdown")}
        </button>
        <input ref={input} type="file" accept=".md,text/markdown" multiple hidden onChange={(event) => void selectFiles(event)} />
        <button type="button" className={styles.back} disabled={busy} aria-expanded={historyTarget !== null}
          onClick={() => showHistory(historyTarget ? null : "user")}>
          {tx("历史版本")}
        </button>
      </div>
      {busy && <p className={styles.hint} role="status">{tx("正在处理记忆…")}</p>}
      {message && <p className={message.error ? styles.fileError : styles.hint} role="status">{tx(message.text)}</p>}
      {importing && (
        <div className={styles.filePanel}>
          <h4 className={styles.sectionTitle}>{tx("导入预览")}</h4>
          {importing.preview.items.length === 0 && <p className={styles.empty}>{tx("文件中没有条目。")}</p>}
          <ul className={styles.fileEntries}>
            {importing.preview.items.map((item) => (
              <li key={item.target + item.index}>
                <span className={styles.hint}>
                  {tx("{file} 第 {index} 条", { file: MEMORY_MARKDOWN_NAMES[item.target], index: item.index })}
                  {" · "}{tx(statuses[item.status])}{item.reason && <>{" · "}{tx(reasons[item.reason])}</>}
                </span>
                {item.text && <div>{item.text}</div>}
              </li>
            ))}
          </ul>
          <div className={styles.fileActions}>
            <button type="button" className={styles.back} disabled={busy || !importing.preview.items.some((item) => item.status === "add")}
              onClick={confirmImport}>{tx("确认导入")}</button>
            <button type="button" className={styles.back} disabled={busy} onClick={() => setImporting(null)}>{tx("取消")}</button>
          </div>
        </div>
      )}
      {historyTarget && (
        <div className={styles.filePanel}>
          <div className={styles.fileActions} role="group" aria-label={tx("历史版本")}>
            {targets.map((target) => (
              <button key={target} type="button" className={styles.back} aria-pressed={target === historyTarget}
                disabled={busy} onClick={() => showHistory(target)}>{MEMORY_MARKDOWN_NAMES[target]}</button>
            ))}
          </div>
          {versions === null && <p className={styles.empty}>{tx("正在读取记忆…")}</p>}
          {versions === "failed" && <p className={styles.fileError} role="status">{tx("读取记忆历史失败。")}</p>}
          {versions?.length === 0 && <p className={styles.empty}>{tx("暂无历史版本。")}</p>}
          {Array.isArray(versions) && versions.length > 0 && (
            <ul className={styles.fileVersions}>
              {versions.map((version) => (
                <li key={version.id}>
                  <button type="button" className={styles.versionRow} aria-pressed={selected?.id === version.id}
                    disabled={busy} onClick={() => previewVersion(historyTarget, version.id)}>
                    <span>{tx(sources[version.source])}</span>
                    <time dateTime={version.createdAt}>{versionDate(version.createdAt)}</time>
                  </button>
                </li>
              ))}
            </ul>
          )}
          {selected && (
            <div className={styles.filePanel}>
              <h4 className={styles.sectionTitle}>{tx("版本预览")}</h4>
              {selected.content ? (
                <ul className={styles.fileEntries}>
                  {splitEntries(selected.content).map((entry, index) => <li key={index}>{entry}</li>)}
                </ul>
              ) : <p className={styles.empty}>{tx("此版本为空。")}</p>}
              <div className={styles.fileActions}>
                <button type="button" className={confirmRestore ? styles.pendingAllow : styles.back} disabled={busy}
                  onClick={confirmRestore ? restoreVersion : () => setConfirmRestore(true)}>
                  {tx(confirmRestore ? "确认恢复" : "恢复到此版本")}
                </button>
                {confirmRestore && (
                  <button type="button" className={styles.back} disabled={busy} onClick={() => setConfirmRestore(false)}>{tx("取消")}</button>
                )}
              </div>
            </div>
          )}
        </div>
      )}
    </section>
  );
}
