"use client";

import { useEffect, useState } from "react";
import { useI18n } from "@/components/LanguageProvider";
import { chatApi } from "@/lib/chat/api";
import type { TokenUsage } from "@/lib/chat/types";
import { SettingRow } from "../SettingsControls";
import styles from "../Settings.module.css";

export function UsagePane() {
  const { tx } = useI18n();
  const [total, setTotal] = useState<TokenUsage | null>(null);
  const [spaces, setSpaces] = useState<Array<TokenUsage & { id: string; name: string }>>([]);
  const [note, setNote] = useState("");
  useEffect(() => {
    void chatApi
      .accountUsage()
      .then((data) => {
        setTotal(data.total);
        setSpaces(data.spaces);
      })
      .catch(() => setNote(tx("读不到用量")));
  }, [tx]);
  return (
    <section>
      <h2 className={styles.sectionTitle}>{tx("用量")}</h2>
      {total && (
        <SettingRow
          title={tx("当前账号总计")}
          desc={tx("共 {requests} 次请求 · 输入 {input} Tokens · 输出 {output} Tokens", {
            requests: total.requests,
            input: total.inputTokens.toLocaleString(),
            output: total.outputTokens.toLocaleString(),
          })}
        >
          <span className={styles.skillMeta}>{tx("缓存命中 {count}", { count: (total.cachedTokens ?? 0).toLocaleString() })}</span>
        </SettingRow>
      )}
      {spaces.length > 0 && <p className={styles.sectionLabel}>{tx("按学习空间拆分")}</p>}
      {spaces.map((space) => (
        <SettingRow
          key={space.id}
          title={space.name}
          desc={tx("{requests} 次请求 · 输入 {input} · 输出 {output}", {
            requests: space.requests,
            input: space.inputTokens.toLocaleString(),
            output: space.outputTokens.toLocaleString(),
          })}
        >
          <span className={styles.skillMeta}>{tx("缓存 {count}", { count: (space.cachedTokens ?? 0).toLocaleString() })}</span>
        </SettingRow>
      ))}
      {!total && !note && <p className={styles.emptyLine}>{tx("正在读取用量…")}</p>}
      {note && <p className={styles.emptyLine}>{note}</p>}
      {total && spaces.length === 0 && <p className={styles.emptyLine}>{tx("还没有按学习空间拆分的用量。")}</p>}
    </section>
  );
}
