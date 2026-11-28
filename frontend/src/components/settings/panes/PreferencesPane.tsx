"use client";

import { useEffect, useId, useState, type ReactNode } from "react";
import { useI18n } from "@/components/LanguageProvider";
import { chatApi } from "@/lib/chat/api";
import { SettingRow, SettingsGroup, SettingsSaveAction } from "../SettingsControls";
import styles from "../Settings.module.css";

const FIELDS = [
  ["background", "学习背景", "最近在学什么，学到哪了"],
  ["explanation", "讲解偏好", "先看例子，还是先看定义"],
  ["interaction", "互动偏好", "先给提示，还是直接解析"],
] as const;

export function PreferencesPane({ children }: {
  children: (fields: { preferences: ReactNode; background: ReactNode }) => ReactNode;
}) {
  const { tx } = useI18n();
  const form = useId();
  const [entries, setEntries] = useState({ background: "", explanation: "", interaction: "" });
  const [savedEntries, setSavedEntries] = useState(entries);
  const [note, setNote] = useState("");
  const [busy, setBusy] = useState(false);

  useEffect(() => {
    let live = true;
    chatApi.learningPreferences().then((next) => {
      if (!live) return;
      setEntries(next);
      setSavedEntries(next);
    }).catch(() => { if (live) setNote(tx("读不到已保存的偏好。")); });
    return () => { live = false; };
  }, [tx]);

  const dirty = FIELDS.some(([key]) => entries[key] !== savedEntries[key]);
  const [background, explanation, interaction] = FIELDS.map(([key, label, placeholder]) => (
    <label key={key} className={styles.fieldFull}>
      <span className={styles.fieldLabel}>{tx(label)}</span>
      <input
        form={form}
        className={styles.input}
        maxLength={220}
        aria-label={tx(label)}
        placeholder={tx(placeholder)}
        value={entries[key]}
        onChange={(event) => setEntries((current) => ({ ...current, [key]: event.target.value }))}
      />
    </label>
  ));

  return (
    <>
      <form
        id={form}
        onSubmit={(event) => {
          event.preventDefault();
          if (busy || !dirty) return;
          setBusy(true);
          setNote("");
          void chatApi.saveLearningPreferences(entries)
            .then((saved) => {
              setSavedEntries(saved);
              setEntries((current) => current === entries ? saved : current);
              setNote(tx("已记住"));
            })
            .catch((error: unknown) => setNote(error instanceof Error ? error.message : tx("没能保存")))
            .finally(() => setBusy(false));
        }}
      />
      {children({
        background: <div className={`${styles.fields} ${styles.subgroup}`}>{background}</div>,
        preferences: (
          <div className={styles.fields}>
            <p className={styles.fieldFull}>{tx("可选。写完才会记住，不填也能直接学。")}</p>
            {explanation}
            {interaction}
            {note && <p role="status" className={styles.fieldHint}>{note}</p>}
          </div>
        ),
      })}
      <SettingsSaveAction dirty={dirty}>
        <button className={styles.rowBtnPrimary} type="submit" form={form} disabled={busy}>{tx("记住这些偏好")}</button>
      </SettingsSaveAction>
    </>
  );
}

export function LocalDataPane() {
  const { tx } = useI18n();
  const [note, setNote] = useState("");
  const [busy, setBusy] = useState(false);
  return (
    <SettingsGroup id="data">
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
    </SettingsGroup>
  );
}
