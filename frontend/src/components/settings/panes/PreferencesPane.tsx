"use client";

import { useEffect, useState } from "react";
import { useI18n } from "@/components/LanguageProvider";
import { chatApi } from "@/lib/chat/api";
import { SettingRow } from "../SettingsControls";
import styles from "../Settings.module.css";

export function PreferencesPane() {
  const { tx } = useI18n();
  const [entries, setEntries] = useState({ background: "", explanation: "", interaction: "" });
  const [note, setNote] = useState("");
  const [busy, setBusy] = useState(false);

  useEffect(() => {
    let live = true;
    chatApi.learningPreferences().then((next) => { if (live) setEntries(next); }).catch(() => { if (live) setNote(tx("读不到已保存的偏好。")); });
    return () => { live = false; };
  }, [tx]);

  const fields = [
    ["background", "学习背景", "最近在学什么，学到哪了"],
    ["explanation", "讲解偏好", "先看例子，还是先看定义"],
    ["interaction", "互动偏好", "先给提示，还是直接解析"],
  ] as const;

  return (
    <section>
      <h2 className={styles.sectionTitle}>{tx("学习偏好")}</h2>
      <p className={styles.settingRowDesc}>{tx("可选。写完才会记住，不填也能直接学。")}</p>
      <form
        className={styles.fields}
        onSubmit={(event) => {
          event.preventDefault();
          setBusy(true);
          setNote("");
          void chatApi.saveLearningPreferences(entries)
            .then((saved) => { setEntries(saved); setNote(tx("已记住")); })
            .catch((error: unknown) => setNote(error instanceof Error ? error.message : tx("没能保存")))
            .finally(() => setBusy(false));
        }}
      >
        {fields.map(([key, label, placeholder]) => (
          <label key={key} className={styles.fieldFull}>
            <span className={styles.fieldLabel}>{tx(label)}</span>
            <input
              className={styles.input}
              maxLength={220}
              aria-label={tx(label)}
              placeholder={tx(placeholder)}
              value={entries[key]}
              onChange={(event) => setEntries((current) => ({ ...current, [key]: event.target.value }))}
            />
          </label>
        ))}
        <button className={styles.rowBtnPrimary} type="submit" disabled={busy}>{tx("记住这些偏好")}</button>
      </form>
      <SettingRow title={tx("演示数据")} desc={tx("删掉本账号里导入的演示空间和日程。")}>
        <button
          className={styles.rowBtn}
          type="button"
          disabled={busy}
          onClick={() => {
            setBusy(true);
            setNote("");
            void chatApi.resetDemo()
              .then(() => setNote(tx("演示数据已清除")))
              .catch((error: unknown) => setNote(error instanceof Error ? error.message : tx("没能清除")))
              .finally(() => setBusy(false));
          }}
        >
          {tx("清除演示数据")}
        </button>
      </SettingRow>
      {note && <p className={styles.fieldHint}>{note}</p>}
    </section>
  );
}
