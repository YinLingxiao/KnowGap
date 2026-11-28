"use client";

import { useEffect, useMemo, useRef, useState } from "react";
import { Search, X } from "lucide-react";
import { useI18n } from "@/components/LanguageProvider";
import { cx } from "@/lib/cx";
import { AccountPane, InterestDomains } from "./panes/AccountPane";
import { GeneralPane } from "./panes/GeneralPane";
import { MemorySettingsPane } from "./panes/MemorySettingsPane";
import { ModelsPane } from "./panes/ModelsPane";
import { LocalDataPane, PreferencesPane } from "./panes/PreferencesPane";
import { ReflectPane } from "./panes/ReflectPane";
import SkillsPane from "./panes/SkillsPane";
import { UsagePane } from "./panes/UsagePane";
import { WorkspacePane } from "./panes/WorkspacePane";
import { SettingsSaveTarget } from "./SettingsControls";
import { SETTINGS_GROUP_LABELS, SETTINGS_PAGES, type SettingsGroupId } from "./settingsIA";
import styles from "./Settings.module.css";
import type { SettingsDialogProps, SettingsTab } from "./types";

export type { SettingsTab } from "./types";

export function SettingsDialog({
  source, health, studentId, modelSignal, modelError = "", onCheckHealth, onConfigChange, onClose, user,
  initialTab = "general", initialGroup, onRename, onUploadAvatar, onRemoveAvatar, onRestartOnboarding,
}: SettingsDialogProps) {
  const ref = useRef<HTMLDialogElement>(null);
  const scrollRef = useRef<HTMLDivElement>(null);
  const [target, setTarget] = useState<{ tab: SettingsTab; group?: SettingsGroupId }>({ tab: initialTab, group: initialGroup });
  const [saveTarget, setSaveTarget] = useState<HTMLElement | null>(null);
  const [query, setQuery] = useState("");
  const userId = user?.id || studentId;
  const { t, tx } = useI18n();
  const { tab } = target;
  const page = SETTINGS_PAGES.find((item) => item.id === tab) ?? SETTINGS_PAGES[0];

  const selectPage = (next: SettingsTab, group?: SettingsGroupId) => setTarget({ tab: next, group });

  useEffect(() => {
    setTarget({ tab: initialTab, group: initialGroup });
  }, [initialTab, initialGroup]);

  useEffect(() => {
    const dialog = ref.current;
    if (dialog && !dialog.open) dialog.showModal();
  }, []);

  useEffect(() => {
    const scroll = scrollRef.current;
    if (!scroll) return;
    scroll.scrollTop = 0;
    if (target.group) {
      scroll.querySelector(`[data-settings-group="${target.group}"]`)?.scrollIntoView({ block: "start" });
    }
  }, [target]);

  const pages = useMemo(() => {
    const needle = query.trim().toLowerCase();
    return SETTINGS_PAGES.filter((item) => !needle || t(item.label).toLowerCase().includes(needle)
      || item.groups.some((group) => tx(SETTINGS_GROUP_LABELS[group]).toLowerCase().includes(needle)));
  }, [query, t, tx]);

  return (
    <dialog
      ref={ref}
      className={styles.dialog}
      aria-labelledby="settings-title"
      onClose={(event) => {
        if (event.target === ref.current) onClose();
      }}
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
            <nav className={styles.navGroup} aria-label={t("settings.title")}>
              {pages.map(({ id, label, icon: Icon }) => (
                <button
                  key={id}
                  type="button"
                  aria-current={tab === id ? "page" : undefined}
                  className={cx(styles.navItem, tab === id && styles.navItemActive)}
                  onClick={() => selectPage(id)}
                >
                  <Icon size={15} aria-hidden />
                  {t(label)}
                </button>
              ))}
            </nav>
          </aside>
          <div className={styles.content}>
            <button className={styles.closeBtn} onClick={onClose} aria-label={t("settings.close")}>
              <X size={16} />
            </button>
            <header className={styles.pageHead}>
              <h2 id="settings-page-title" className={styles.sectionTitle}>{t(page.label)}</h2>
              <p className={styles.settingRowDesc}>{t(page.description)}</p>
            </header>
            <div ref={scrollRef} className={styles.contentScroll}>
              <SettingsSaveTarget.Provider value={saveTarget}>
                <section key={tab} className={styles.tabPane} aria-labelledby="settings-page-title" data-settings-page={tab}>
                  {tab === "general" && <GeneralPane userId={userId} />}
                  {tab === "account" && (
                    <div className={styles.pageGroups}>
                      <AccountPane
                        user={user}
                        onRename={onRename}
                        onUploadAvatar={onUploadAvatar}
                        onRemoveAvatar={onRemoveAvatar}
                        onOpenPreferences={() => selectPage("profile", "preferences")}
                        onRestartOnboarding={onRestartOnboarding}
                        onClose={onClose}
                      />
                      <UsagePane />
                      <LocalDataPane />
                    </div>
                  )}
                  {tab === "profile" && (
                    <PreferencesPane>
                      {({ preferences, background }) => (
                        <MemorySettingsPane
                          aboutExtra={<InterestDomains />}
                          preferencesExtra={preferences}
                          goalsExtra={background}
                          review={<ReflectPane />}
                        />
                      )}
                    </PreferencesPane>
                  )}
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
                  {tab === "advanced" && (
                    <div className={styles.pageGroups}>
                      <WorkspacePane />
                      <SkillsPane />
                    </div>
                  )}
                </section>
              </SettingsSaveTarget.Provider>
            </div>
            <footer ref={setSaveTarget} className={styles.saveBar} data-settings-save-bar />
          </div>
        </div>
      </div>
    </dialog>
  );
}
