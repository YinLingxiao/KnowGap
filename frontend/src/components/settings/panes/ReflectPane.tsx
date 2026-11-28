"use client";

import { useEffect, useState } from "react";
import { useI18n } from "@/components/LanguageProvider";
import { chatApi } from "@/lib/chat/api";
import { splitEntries } from "@/lib/chat/memoryGroups";
import type { LearnerMemory } from "@/lib/chat/types";
import { SettingRow } from "../SettingsControls";
import styles from "../Settings.module.css";

function evolved(memory: LearnerMemory) {
  return memory.kind === "mastery" || memory.status === "improving" || memory.status === "resolved";
}

function evidenceLine(
  tx: (text: string, vars?: Record<string, string | number>) => string,
  item: LearnerMemory["evidence"][number] | undefined,
  slot: "first" | "latest" | "basis",
): string | null {
  if (!item?.quote) return null;
  if (item.source === "inferred") return tx("依据：{basis}", { basis: item.quote });
  if (slot === "first") return tx("最初原话：“{quote}”", { quote: item.quote });
  if (slot === "latest") return tx("最新原话：“{quote}”", { quote: item.quote });
  return tx("原话依据：“{quote}”", { quote: item.quote });
}

export function ReflectPane() {
  const { tx } = useI18n();
  const [items, setItems] = useState<LearnerMemory[]>([]);
  const [note, setNote] = useState("");
  const [busy, setBusy] = useState(false);
  useEffect(() => {
    void chatApi.listMemories().then(setItems).catch(() => setNote(tx("读不到学习记忆")));
  }, [tx]);

  const toReview = items.filter((m) => m.kind === "misconception" && (m.status === "suspected" || m.status === "needs_review"));
  const improving = items.filter((m) => m.status === "improving");
  const mastered = items.filter((m) => m.kind === "mastery" || m.status === "resolved");
  const evolvedRows = items.filter(evolved);

  return (
    <section>
      <h2 className={styles.sectionTitle}>{tx("复盘 (Reflect)")}</h2>
      <div className={styles.reflectStats}>
        <div className={styles.reflectStatCard}>
          <span className={styles.reflectStatValue}>{toReview.length}</span>
          <span className={styles.reflectStatLabel}>{tx("待巩固卡点")}</span>
        </div>
        <div className={styles.reflectStatCard}>
          <span className={styles.reflectStatValue}>{improving.length}</span>
          <span className={styles.reflectStatLabel}>{tx("改善演进中")}</span>
        </div>
        <div className={styles.reflectStatCard}>
          <span className={styles.reflectStatValue}>{mastered.length}</span>
          <span className={styles.reflectStatLabel}>{tx("已攻克掌握")}</span>
        </div>
      </div>

      <p className={styles.sectionLabel}>{tx("认知蜕变记录（Before vs. After 原话对比）")}</p>
      {evolvedRows.map((memory) => {
        const firstItem = memory.evidence[0];
        const latestItem = memory.evidence[memory.evidence.length - 1];
        const first = evidenceLine(tx, firstItem, "first");
        const latest = evidenceLine(tx, latestItem, "latest");
        return (
          <div key={memory.id} className={styles.settingRow}>
            <div className={styles.settingRowInfo}>
              <p className={styles.settingRowTitle}>
                {memory.topic}
                <span className={styles.reflectBadge}>
                  {memory.status === "improving" ? tx("改善中") : tx("已掌握")}
                </span>
              </p>
              <p className={styles.settingRowDesc}>{memory.summary}</p>
              {first && <p className={styles.quote}>{first}</p>}
              {latest && latestItem?.quote !== firstItem?.quote && <p className={styles.quoteAfter}>{latest}</p>}
            </div>
          </div>
        );
      })}
      {!evolvedRows.length && (
        <p className={styles.emptyLine}>
          {tx("当你在对话中攻克曾记录的误区或独立讲清概念时，这里会自动生成前后原话对比。")}
        </p>
      )}

      {toReview.length > 0 && (
        <>
          <p className={styles.sectionLabel}>{tx("当前待巩固盲区")}</p>
          {toReview.map((memory) => (
            <div key={memory.id} className={styles.settingRow}>
              <div className={styles.settingRowInfo}>
                <p className={styles.settingRowTitle}>{memory.topic}</p>
                <p className={styles.settingRowDesc}>{memory.summary}</p>
                {memory.evidence[0]?.quote && <p className={styles.quote}>{evidenceLine(tx, memory.evidence[0], "basis")}</p>}
              </div>
            </div>
          ))}
        </>
      )}

      <SettingRow title={tx("同步阶段复盘到用户画像")} desc={tx("将当前待巩固重点与已掌握进展浓缩同步至 USER 画像。")}>
        <button
          className={styles.rowBtn}
          type="button"
          disabled={busy || (evolvedRows.length === 0 && toReview.length === 0)}
          onClick={() => {
            setBusy(true);
            const parts: string[] = [];
            if (toReview.length > 0) {
              parts.push(`待巩固重点：${toReview.slice(0, 3).map((m) => m.topic).join("、")}`);
            }
            if (evolvedRows.length > 0) {
              parts.push(`近期已掌握：${evolvedRows.slice(0, 3).map((m) => m.topic).join("、")}`);
            }
            const line = `阶段复盘：${parts.join("；")}`;
            void chatApi
              .agentNotes()
              .then((notes) => {
                const kept = splitEntries(notes.user).filter((entry) => !entry.startsWith("阶段复盘："));
                return chatApi.saveAgentNote("user", [...kept, line].join("\n§\n"));
              })
              .then(() => setNote(tx("已将阶段复盘同步至 USER 画像")))
              .catch((error: unknown) => setNote(error instanceof Error ? error.message : tx("复盘同步失败")))
              .finally(() => setBusy(false));
          }}
        >
          {tx("同步复盘至画像")}
        </button>
      </SettingRow>
      {note && <p className={styles.emptyLine}>{note}</p>}
    </section>
  );
}
