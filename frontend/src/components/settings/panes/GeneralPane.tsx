"use client";

import { useEffect, useState } from "react";
import { Monitor, Moon, Sun } from "lucide-react";
import { useI18n } from "@/components/LanguageProvider";
import { chatApi } from "@/lib/chat/api";
import type { Language, MessageKey } from "@/lib/i18n";
import {
  applyAppearance, readAppearance, writeAppearance,
  type Appearance, type ChatWidth, type MotionChoice, type TextSize,
} from "@/lib/appearance";
import { THEME_KEY, useThemeChoice, type ThemeChoice } from "../../ThemeToggle";
import { Pills, SettingRow, Toggle } from "../SettingsControls";
import styles from "../Settings.module.css";
import { UpdateRows } from "../UpdateRows";

const THEME_OPTIONS: Array<{ id: ThemeChoice; icon: typeof Monitor }> = [
  { id: "system", icon: Monitor },
  { id: "light", icon: Sun },
  { id: "dark", icon: Moon },
];
const TEXT_SIZES: Array<{ id: TextSize; labelKey: MessageKey }> = [
  { id: "small", labelKey: "settings.textSize.small" },
  { id: "medium", labelKey: "settings.textSize.medium" },
  { id: "large", labelKey: "settings.textSize.large" },
];
const WIDTHS: Array<{ id: ChatWidth; labelKey: MessageKey }> = [
  { id: "narrow", labelKey: "settings.width.narrow" },
  { id: "medium", labelKey: "settings.width.medium" },
  { id: "wide", labelKey: "settings.width.wide" },
  { id: "full", labelKey: "settings.width.full" },
];
const MOTIONS: Array<{ id: MotionChoice; labelKey: MessageKey }> = [
  { id: "system", labelKey: "settings.motion.system" },
  { id: "reduced", labelKey: "settings.motion.reduced" },
];
const LANGUAGE_OPTIONS: Array<{ id: Language; label: string }> = [
  { id: "zh", label: "中文" },
  { id: "en", label: "English" },
];

function DesktopRows() {
  const { t } = useI18n();
  const [desktop, setDesktop] = useState<{ closeToTray: boolean; openAtLogin: boolean } | null>(null);
  useEffect(() => {
    const api = window.knowgap;
    if (!api?.getDesktopSettings) return;
    let cancelled = false;
    void api.getDesktopSettings().then((value) => {
      if (!cancelled && value && typeof value.closeToTray === "boolean" && typeof value.openAtLogin === "boolean") {
        setDesktop(value);
      }
    }).catch(() => undefined);
    return () => {
      cancelled = true;
    };
  }, []);
  if (!desktop) return null;
  const patch = (next: Partial<{ closeToTray: boolean; openAtLogin: boolean }>) => {
    setDesktop({ ...desktop, ...next });
    void window.knowgap?.setDesktopSettings?.(next).catch(() => {
      void window.knowgap?.getDesktopSettings?.().then((value) => {
        if (value && typeof value.closeToTray === "boolean" && typeof value.openAtLogin === "boolean") setDesktop(value);
      }).catch(() => undefined);
    });
  };
  return (
    <>
      <p className={styles.sectionLabel}>{t("settings.desktop.section")}</p>
      <SettingRow title={t("settings.desktop.closeToTray")} desc={t("settings.desktop.closeToTrayDesc")}>
        <Toggle checked={desktop.closeToTray} label={t("settings.desktop.closeToTray")} onChange={(closeToTray) => patch({ closeToTray })} />
      </SettingRow>
      <SettingRow title={t("settings.desktop.openAtLogin")} desc={t("settings.desktop.openAtLoginDesc")}>
        <Toggle checked={desktop.openAtLogin} label={t("settings.desktop.openAtLogin")} onChange={(openAtLogin) => patch({ openAtLogin })} />
      </SettingRow>
    </>
  );
}

export function GeneralPane({ userId }: { userId: string }) {
  const { lang, setLang, t } = useI18n();
  const [theme, setTheme] = useThemeChoice();
  const [look, setLook] = useState<Appearance>(() => readAppearance(userId));
  useEffect(() => {
    applyAppearance(look);
  }, [look]);
  function patch(next: Appearance) {
    setLook(next);
    writeAppearance(userId, next);
  }
  return (
    <section>
      <h2 className={styles.sectionTitle}>{t("settings.general.title")}</h2>
      <p className={styles.sectionLabel}>{t("settings.general.section")}</p>
      <SettingRow title={t("settings.general.language")} desc={t("settings.general.languageDesc")}>
        <Pills
          label={t("settings.general.languageAria")}
          value={lang}
          options={LANGUAGE_OPTIONS}
          onChange={setLang}
        />
      </SettingRow>
      <SettingRow title={t("settings.general.theme")} desc={t("settings.general.themeDesc")}>
        <Pills
          label={t("settings.general.theme")}
          value={theme}
          options={THEME_OPTIONS.map((item) => ({ ...item, label: t(THEME_KEY[item.id]) }))}
          onChange={setTheme}
        />
      </SettingRow>
      <SettingRow title={t("settings.general.textSize")} desc={t("settings.general.textSizeDesc")}>
        <Pills
          label={t("settings.general.textSize")}
          value={look.textSize}
          options={TEXT_SIZES.map((item) => ({ ...item, label: t(item.labelKey) }))}
          onChange={(textSize) => patch({ ...look, textSize })}
        />
      </SettingRow>
      <SettingRow title={t("settings.general.width")} desc={t("settings.general.widthDesc")}>
        <Pills
          label={t("settings.general.width")}
          value={look.width}
          options={WIDTHS.map((item) => ({ ...item, label: t(item.labelKey) }))}
          onChange={(width) => patch({ ...look, width })}
        />
      </SettingRow>
      <SettingRow title={t("settings.general.motion")} desc={t("settings.general.motionDesc")}>
        <Pills
          label={t("settings.general.motion")}
          value={look.motion}
          options={MOTIONS.map((item) => ({ ...item, label: t(item.labelKey) }))}
          onChange={(motion) => patch({ ...look, motion })}
        />
      </SettingRow>
      <RunCodeApprovalRow />
      <DesktopRows />
      <UpdateRows />
    </section>
  );
}

function RunCodeApprovalRow() {
  const { tx } = useI18n();
  const [enabled, setEnabled] = useState<boolean | null>(null);
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState("");
  useEffect(() => {
    let live = true;
    void chatApi.agentSettings()
      .then((settings) => { if (live) setEnabled(settings.runCodeApproval); })
      .catch(() => { if (live) setError(tx("读不到运行批准设置")); });
    return () => { live = false; };
  }, [tx]);

  async function save(next: boolean) {
    setSaving(true);
    setError("");
    try {
      setEnabled(await chatApi.saveRunCodeApproval(next));
    } catch {
      setError(tx("保存失败"));
    } finally {
      setSaving(false);
    }
  }

  return (
    <>
      <SettingRow title={tx("运行前批准")} desc={tx("开启后，AI 每次在代码沙盒运行代码前都会请你批准。")}>
        <Toggle checked={enabled ?? false} label={tx("运行前批准")} disabled={enabled === null || saving} onChange={save} />
      </SettingRow>
      {error && <p className={styles.emptyLine} role="alert">{error}</p>}
    </>
  );
}
