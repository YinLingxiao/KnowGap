"use client";

import { useEffect, useMemo, useRef, useState } from "react";
import { Brain, Cpu, FolderOpen, Gauge, Search, Settings, Sliders, Sparkles, User, X } from "lucide-react";
import { useI18n } from "@/components/LanguageProvider";
import type { MessageKey } from "@/lib/i18n";
import { cx } from "@/lib/cx";
import { AccountPane } from "./panes/AccountPane";
import { GeneralPane } from "./panes/GeneralPane";
import { MemorySettingsPane } from "./panes/MemorySettingsPane";
import { ModelsPane } from "./panes/ModelsPane";
import { PreferencesPane } from "./panes/PreferencesPane";
import { ReflectPane } from "./panes/ReflectPane";
import SkillsPane from "./panes/SkillsPane";
import { UsagePane } from "./panes/UsagePane";
import { WorkspacePane } from "./panes/WorkspacePane";
import styles from "./Settings.module.css";
import type { SettingsDialogProps, SettingsTab } from "./types";

export type { SettingsTab } from "./types";

const GROUPS: Array<{ titleKey: MessageKey; items: Array<{ key: SettingsTab; labelKey: MessageKey; icon: typeof Settings }> }> = [
  {
    titleKey: "settings.group.settings",
    items: [
      { key: "general", labelKey: "settings.tab.general", icon: Settings },
      { key: "account", labelKey: "settings.tab.account", icon: User },
      { key: "usage", labelKey: "settings.tab.usage", icon: Gauge },
      { key: "memory", labelKey: "settings.tab.memory", icon: Brain },
      { key: "preferences", labelKey: "settings.tab.preferences", icon: Sparkles },
      { key: "reflect", labelKey: "settings.tab.reflect", icon: Sparkles },
    ],
  },
  {
    titleKey: "settings.group.local",
    items: [
      { key: "models", labelKey: "settings.tab.models", icon: Cpu },
      { key: "workspace", labelKey: "settings.tab.workspace", icon: FolderOpen },
    ],
  },
  {
    titleKey: "settings.group.custom",
    items: [{ key: "skills", labelKey: "settings.tab.skills", icon: Sliders }],
  },
];

export function SettingsDialog({
  source, health, studentId, modelSignal, modelError = "", onCheckHealth, onConfigChange, onClose, user,
  initialTab = "general", onRename, onUploadAvatar, onRemoveAvatar, onRestartOnboarding,
}: SettingsDialogProps) {
  const ref = useRef<HTMLDialogElement>(null);
  const [tab, setTab] = useState<SettingsTab>(initialTab);
  const [query, setQuery] = useState("");
  const userId = user?.id || studentId;
  const { t } = useI18n();

  useEffect(() => {
    setTab(initialTab);
  }, [initialTab]);

  useEffect(() => {
    const dialog = ref.current;
    if (dialog && !dialog.open) dialog.showModal();
  }, []);

  const groups = useMemo(() => {
    const localized = GROUPS.map((group) => ({
      title: t(group.titleKey),
      items: group.items.map((item) => ({ ...item, label: t(item.labelKey) })),
    }));
    const needle = query.trim().toLowerCase();
    if (!needle) return localized;
    return localized.map((group) => ({
      ...group,
      items: group.items.filter(
        (item) => item.label.toLowerCase().includes(needle) || group.title.toLowerCase().includes(needle),
      ),
    })).filter((group) => group.items.length > 0);
  }, [query, t]);

  return (
    <dialog
      ref={ref}
      className={styles.dialog}
      aria-labelledby="settings-title"
      onClose={onClose}
      onClick={(event) => {
        if (event.target === ref.current) onClose();
      }}
    >
      <div className={styles.frame}>
        <h2 id="settings-title" className="sr-only">{t("settings.title")}</h2>
        <div className={styles.layout}>
          <aside className={styles.sidebar}>
            <label className={styles.searchBox}>
              <Search size={13} />
              <input
                value={query}
                onChange={(event) => setQuery(event.target.value)}
                placeholder={t("settings.searchPlaceholder")}
                aria-label={t("settings.searchAria")}
              />
            </label>
            {groups.map((group) => (
              <div key={group.title} className={styles.navGroup}>
                <p className={styles.groupTitle}>{group.title}</p>
                {group.items.map((item) => {
                  const Icon = item.icon;
                  return (
                    <button
                      key={item.key}
                      type="button"
                      className={cx(styles.navItem, tab === item.key && styles.navItemActive)}
                      onClick={() => setTab(item.key)}
                    >
                      <Icon size={15} />
                      {item.label}
                    </button>
                  );
                })}
              </div>
            ))}
          </aside>
          <div className={styles.content}>
            <button className={styles.closeBtn} onClick={onClose} aria-label={t("settings.close")}>
              <X size={16} />
            </button>
            <div className={styles.contentScroll}>
              <div key={tab} className={styles.tabPane}>
                {tab === "general" && <GeneralPane userId={userId} />}
                {tab === "account" && (
                  <AccountPane
                    user={user}
                    onRename={onRename}
                    onUploadAvatar={onUploadAvatar}
                    onRemoveAvatar={onRemoveAvatar}
                    onOpenPreferences={() => setTab("preferences")}
                    onRestartOnboarding={onRestartOnboarding}
                    onClose={onClose}
                  />
                )}
                {tab === "usage" && <UsagePane />}
                {tab === "memory" && <MemorySettingsPane />}
                {tab === "preferences" && <PreferencesPane />}
                {tab === "reflect" && <ReflectPane />}
                {tab === "models" && (
                  <ModelsPane
                    source={source}
                    health={health}
                    modelSignal={modelSignal}
                    modelError={modelError}
                    onCheckHealth={onCheckHealth}
                    onConfigChange={onConfigChange}
                  />
                )}
                {tab === "workspace" && <WorkspacePane />}
                {tab === "skills" && <SkillsPane />}
              </div>
            </div>
          </div>
        </div>
      </div>
    </dialog>
  );
}
