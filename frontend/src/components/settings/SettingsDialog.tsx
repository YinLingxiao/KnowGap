"use client";

import { useEffect, useMemo, useRef, useState, type ReactNode } from "react";
import {
  Brain, Camera, Cpu, FolderOpen, Gauge, MessageSquarePlus, Monitor, Moon, Plus, Search, Settings, Sliders, Sparkles, Sun, Trash2, Upload, User, X,
} from "lucide-react";
import { chatApi, type SystemSkill } from "@/lib/chat/api";
import { useI18n } from "@/components/LanguageProvider";
import type { Language, MessageKey } from "@/lib/i18n";
import type { CustomSkill, CustomSkillDraft, CustomSkillVersion, LearnerMemory, SkillImportPreview, TokenUsage } from "@/lib/chat/types";
import type { AuthUser } from "@/lib/api/auth";
import type { HealthState } from "@/lib/types";
import {
  applyAppearance, readAppearance, writeAppearance,
  type Appearance, type ChatWidth, type MotionChoice, type TextSize,
} from "@/lib/appearance";
import type { DataSource } from "@/lib/config";
import { cx } from "@/lib/cx";
import { THEME_KEY, useThemeChoice, type ThemeChoice } from "../ThemeToggle";
import type { AIConfigStatus } from "@/lib/api/ai-config";
import { ModelAccessCard, type ModelSignal } from "./ModelAccessCard";
import { MemorySettingsPane } from "./MemorySettingsPane";
import { SearchKeyCard } from "./SearchKeyCard";
import { ServiceModelsSection } from "./ServiceModelsSection";
import { useDevMode, writeDevMode } from "@/lib/devMode";
import styles from "./Settings.module.css";
import { UpdateRows } from "./UpdateRows";
import { packSkillFolder } from "./skillImportFiles";

declare global {
  interface Window {
    knowgap?: {
      windowChrome?: { platform: "win32" | "darwin" | "linux" };
      selectFolder: (defaultPath?: string) => Promise<string | null>;
      setTheme?: (theme: "system" | "light" | "dark") => Promise<string>;
      /** 主窗口：快问浮窗请求打开某个对话；未订阅时桌面壳会刷新主窗口 */
      onOpenConversation?: (listener: (conversationId: string) => void) => () => void;
      /** 仅快问浮窗窗口使用 */
      quick?: {
        hide: () => Promise<void>;
        resize: (height: number) => Promise<void>;
        shortcut: () => Promise<string | null>;
        openInMain: (conversationId?: string) => Promise<void>;
        onShown: (listener: () => void) => () => void;
      };
      showMain?: () => void;
      setTrayStatus?: (status: { todayCount?: number }) => void;
      getDesktopSettings?: () => Promise<{ closeToTray: boolean; openAtLogin: boolean }>;
      setDesktopSettings?: (
        patch: Partial<{ closeToTray: boolean; openAtLogin: boolean }>,
      ) => Promise<{ closeToTray: boolean; openAtLogin: boolean }>;
    };
  }
}

export type SettingsTab = "general" | "account" | "usage" | "memory" | "preferences" | "reflect" | "models" | "workspace" | "skills";
type Tab = SettingsTab;
type Effort = "off" | "low" | "medium" | "high";

const EFFORT_STORAGE_KEY = "knowgap.thinking.effort.v1";
const EFFORT_EVENT = "knowgap:thinking-effort";

const GROUPS: Array<{ titleKey: MessageKey; items: Array<{ key: Tab; labelKey: MessageKey; icon: typeof Settings }> }> = [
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
const EFFORTS: Array<{ id: Effort; label: string }> = [
  { id: "off", label: "标准" },
  { id: "low", label: "低" },
  { id: "medium", label: "中" },
  { id: "high", label: "高" },
];
const INTEREST_DOMAINS = [
  "编程与计算机",
  "数学与统计",
  "物理与工程",
  "经济与金融",
  "语言与文学",
  "法学与社科",
  "设计与创意",
  "生物与医学",
  "考研与资格考",
  "科研与论文",
];
const SKILLS = [
  {
    key: "deep_explain",
    name: "深度原理精讲",
    role: "支线优先注入",
    desc: "一句话交代主线 → 列三步计划 → 构造贯穿全文的最小例子 → 根据用户偏好调整推导顺序",
  },
  {
    key: "socratic_practice",
    name: "启发式带练与诊断",
    role: "支线优先注入",
    desc: "结合校验过的练习判据与用户互动偏好，先确认正确部分，再用最小步进提示引导思考",
  },
  {
    key: "study_note_builder",
    name: "结构化图解讲义构建",
    role: "支线优先注入",
    desc: "梳理概念框架、编写贯穿示例与对比表，支持在工作区生成结构化文档或代码演练",
  },
  {
    key: "roadmap_planner",
    name: "学习路线规划",
    role: "项目主线专属",
    desc: "对齐空间目标和日程安排，跳过已掌握知识点，针对薄弱点拆解候选支线",
  },
];

interface SettingsDialogProps {
  source: DataSource;
  health: HealthState;
  studentId: string;
  modelSignal: ModelSignal;
  modelError?: string;
  onCheckHealth: () => void;
  onConfigChange: (config: AIConfigStatus, saved: boolean) => void;
  onClose: () => void;
  user?: AuthUser;
  initialTab?: SettingsTab;
  onRename?: (name: string) => Promise<void>;
  onUploadAvatar?: (file: File) => Promise<void>;
  onRemoveAvatar?: () => Promise<void>;
  onRestartOnboarding?: () => Promise<void>;
}

export function SettingsDialog({
  source, health, studentId, modelSignal, modelError = "", onCheckHealth, onConfigChange, onClose, user,
  initialTab = "general", onRename, onUploadAvatar, onRemoveAvatar, onRestartOnboarding,
}: SettingsDialogProps) {
  const ref = useRef<HTMLDialogElement>(null);
  const [tab, setTab] = useState<Tab>(initialTab);
  const [query, setQuery] = useState("");
  const userId = user?.id || studentId;
  const { t, tx } = useI18n();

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
                  <section>
                    <h2 className={styles.sectionTitle}>{tx("模型接入与服务模型分工")}</h2>
                    <ModelAccessCard
                      plain
                      source={source}
                      health={health}
                      signal={modelSignal}
                      setupError={modelError}
                      onCheckHealth={onCheckHealth}
                      onConfigChange={onConfigChange}
                      extraRows={<EffortRow />}
                    />
                    <div style={{ marginTop: 14 }}>
                      <ServiceModelsSection />
                    </div>
                    <SearchKeyCard />
                  </section>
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

function SettingRow({ title, desc, children }: { title: string; desc?: string; children: ReactNode }) {
  return (
    <div className={styles.settingRow}>
      <div className={styles.settingRowInfo}>
        <p className={styles.settingRowTitle}>{title}</p>
        {desc && <p className={styles.settingRowDesc}>{desc}</p>}
      </div>
      {children}
    </div>
  );
}

function Pills<T extends string>({
  label, value, options, onChange,
}: {
  label: string;
  value: T;
  options: Array<{ id: T; label: string; icon?: typeof Monitor }>;
  onChange: (id: T) => void;
}) {
  return (
    <div className={styles.pillGroup} role="radiogroup" aria-label={label}>
      {options.map((option) => {
        const Icon = option.icon;
        return (
          <button
            key={option.id}
            type="button"
            role="radio"
            aria-checked={value === option.id}
            className={cx(styles.pillOption, value === option.id && styles.pillOptionActive)}
            onClick={() => onChange(option.id)}
          >
            {Icon && <Icon size={13} />}
            {option.label}
          </button>
        );
      })}
    </div>
  );
}

function Toggle({ checked, label, onChange, disabled }: {
  checked: boolean; label: string; onChange: (value: boolean) => void; disabled?: boolean;
}) {
  return (
    <button
      type="button"
      role="switch"
      aria-checked={checked}
      aria-label={label}
      disabled={disabled}
      className={cx(styles.switch, checked && styles.switchOn)}
      onClick={() => onChange(!checked)}
    >
      <span className={styles.thumb} />
    </button>
  );
}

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

function GeneralPane({ userId }: { userId: string }) {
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

function PreferencesPane() {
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

function AccountPane({
  user, onRename, onUploadAvatar, onRemoveAvatar, onOpenPreferences, onRestartOnboarding, onClose,
}: {
  user?: AuthUser;
  onRename?: (name: string) => Promise<void>;
  onUploadAvatar?: (file: File) => Promise<void>;
  onRemoveAvatar?: () => Promise<void>;
  onOpenPreferences?: () => void;
  onRestartOnboarding?: () => Promise<void>;
  onClose: () => void;
}) {
  const { tx } = useI18n();
  const [name, setName] = useState(user?.displayName || "学习者");
  const [domains, setDomains] = useState<string[]>([]);
  const [note, setNote] = useState("");
  const [busy, setBusy] = useState(false);
  const [avatarBusy, setAvatarBusy] = useState(false);
  const [avatarFailed, setAvatarFailed] = useState(false);
  const [restarting, setRestarting] = useState(false);
  const fileRef = useRef<HTMLInputElement | null>(null);

  useEffect(() => {
    setName(user?.displayName || "学习者");
  }, [user?.displayName]);

  useEffect(() => {
    setAvatarFailed(false);
  }, [user?.avatarUrl]);

  useEffect(() => {
    void chatApi
      .agentNotes()
      .then((notes) => {
        const line = splitEntries(notes.user).find((item) => item.startsWith("常学领域："));
        if (line) {
          const parsed = line
            .replace(/^常学领域：/, "")
            .split(/[、，,\s]+/)
            .map((s) => s.trim())
            .filter(Boolean);
          setDomains(parsed);
        }
      })
      .catch(() => {});
  }, []);

  const toggleDomain = async (domain: string) => {
    const next = domains.includes(domain) ? domains.filter((d) => d !== domain) : [...domains, domain];
    setDomains(next);
    try {
      const notes = await chatApi.agentNotes();
      const kept = splitEntries(notes.user).filter((item) => !item.startsWith("常学领域："));
      const updated = next.length > 0 ? [...kept, `常学领域：${next.join("、")}`] : kept;
      await chatApi.saveAgentNote("user", updated.join("\n§\n"));
    } catch {
      setNote(tx("保存常学领域失败"));
    }
  };

  const handleAvatarFile = async (file: File | undefined) => {
    if (!file || !onUploadAvatar) return;
    if (file.size > 2 * 1024 * 1024) {
      setNote(tx("头像图片不能超过 2 MB。"));
      return;
    }
    setAvatarBusy(true);
    setNote("");
    try {
      await onUploadAvatar(file);
      setNote(tx("头像已更新"));
    } catch (error: unknown) {
      setNote(error instanceof Error ? error.message : tx("头像上传失败"));
    } finally {
      setAvatarBusy(false);
    }
  };

  const showPhoto = Boolean(user?.avatarUrl && !avatarFailed);

  return (
    <section>
      <h2 className={styles.sectionTitle}>{tx("个人资料")}</h2>
      <div className={styles.groupCard}>
        <div className={styles.groupCardHead}>{tx("本机学习档案")}</div>
        <div className={styles.groupCardBody}>
          <div className={styles.accountHead}>
            <button
              type="button"
              className={styles.avatarButton}
              disabled={avatarBusy || !onUploadAvatar}
              onClick={() => fileRef.current?.click()}
              title={tx("上传或更换头像")}
              aria-label={tx("上传或更换头像")}
            >
              <span className={cx(styles.accountAvatar, showPhoto && styles.accountAvatarPhoto)}>
                {showPhoto ? (
                  /* eslint-disable-next-line @next/next/no-img-element -- local backend avatar URL */
                  <img src={user?.avatarUrl} alt="" onError={() => setAvatarFailed(true)} />
                ) : (
                  user?.avatarText || name.slice(0, 1) || tx("学")
                )}
              </span>
              <span className={styles.avatarOverlay} aria-hidden>
                <Camera size={14} />
              </span>
            </button>
            <input
              ref={fileRef}
              type="file"
              hidden
              accept="image/png,image/jpeg,image/webp,image/gif"
              aria-label={tx("选择头像图片")}
              onChange={(event) => {
                const picked = event.target.files?.[0];
                event.target.value = "";
                void handleAvatarFile(picked);
              }}
            />
            <div className={styles.accountIdentity}>
              <p className={styles.settingRowTitle}>{user?.displayName || name}</p>
              <p className={styles.settingRowDesc}>{tx("本机学习档案 · 称呼与偏好自动同步至长期记忆")}</p>
              <div className={styles.avatarActions}>
                <button
                  type="button"
                  className={styles.rowBtn}
                  disabled={avatarBusy || !onUploadAvatar}
                  onClick={() => fileRef.current?.click()}
                >
                  {avatarBusy ? tx("上传中…") : showPhoto ? tx("更换头像") : tx("上传头像")}
                </button>
                {showPhoto && onRemoveAvatar && (
                  <button
                    type="button"
                    className={styles.rowBtn}
                    disabled={avatarBusy}
                    onClick={() => {
                      setAvatarBusy(true);
                      setNote("");
                      void onRemoveAvatar()
                        .then(() => setNote(tx("已恢复文字头像")))
                        .catch((error: unknown) => setNote(error instanceof Error ? error.message : tx("移除失败")))
                        .finally(() => setAvatarBusy(false));
                    }}
                  >
                    {tx("移除头像")}
                  </button>
                )}
              </div>
            </div>
          </div>

          <SettingRow title={tx("称呼")} desc={tx("AI 会按这个称呼和你交流，并自动同步到 USER 记忆。")}>
            <form
              className={styles.nameForm}
              onSubmit={(event) => {
                event.preventDefault();
                if (!onRename) return;
                setBusy(true);
                setNote("");
                void onRename(name)
                  .then(() => setNote(tx("称呼已保存并同步至记忆")))
                  .catch((error: unknown) => {
                    setNote(error instanceof Error ? error.message : tx("保存失败"));
                  })
                  .finally(() => setBusy(false));
              }}
            >
              <input value={name} maxLength={30} onChange={(event) => setName(event.target.value)} aria-label={tx("称呼")} />
              <button className={styles.rowBtn} type="submit" disabled={busy || !name.trim()}>
                {tx("保存")}
              </button>
            </form>
          </SettingRow>

          <div className={styles.domainRow}>
            <div className={styles.settingRowInfo}>
              <p className={styles.settingRowTitle}>{tx("常学与关注领域")}</p>
              <p className={styles.settingRowDesc}>{tx("点选后自动同步至 USER 画像，AI 举例时会优先贴合你的领域背景。")}</p>
            </div>
            <div className={styles.domainGrid} role="group" aria-label={tx("常学领域")}>
              {INTEREST_DOMAINS.map((domain) => {
                const active = domains.includes(domain);
                return (
                  <button
                    key={domain}
                    type="button"
                    aria-pressed={active}
                    className={cx(styles.domainTag, active && styles.domainTagActive)}
                    onClick={() => void toggleDomain(domain)}
                  >
                    <span>{tx(domain)}</span>
                  </button>
                );
              })}
            </div>
          </div>

          <SettingRow title={tx("学习偏好")} desc={tx("直接编辑背景、讲法与互动节奏，之后的讲解会按此调整。")}>
            <button className={styles.rowBtn} type="button" onClick={() => onOpenPreferences?.()}>
              {tx("去填写")}
            </button>
          </SettingRow>

          {onRestartOnboarding && (
            <SettingRow title={tx("初识引导对话")} desc={tx("重新和 AI 聊一轮近况、在学内容与偏好，刷新长期记忆。")}>
              <button
                className={styles.rowBtn}
                type="button"
                disabled={restarting}
                onClick={() => {
                  setRestarting(true);
                  void onRestartOnboarding()
                    .then(() => onClose())
                    .catch((error: unknown) => setNote(error instanceof Error ? error.message : tx("未能启动初识对话")))
                    .finally(() => setRestarting(false));
                }}
              >
                <MessageSquarePlus size={13} aria-hidden />
                <span>{restarting ? tx("正在开启…") : tx("重新进行初识对话")}</span>
              </button>
            </SettingRow>
          )}
        </div>
      </div>
      {note && <p className={styles.emptyLine}>{note}</p>}
    </section>
  );
}

function UsagePane() {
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

function splitEntries(content: string) {
  return content.split(/\s*§\s*/).map((item) => item.trim()).filter(Boolean);
}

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

function ReflectPane() {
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

function EffortRow() {
  const { tx } = useI18n();
  const [effort, setEffort] = useState<Effort>("medium");
  useEffect(() => {
    void chatApi.agentSettings().then((settings) => setEffort(settings.reasoningEffort)).catch(() => undefined);
  }, []);
  return (
    <SettingRow title={tx("默认思考深度")} desc={tx("控制模型在每轮回复前的推演深度，与聊天框右下角实时同步。")}>
      <Pills
        label={tx("默认思考深度")}
        value={effort}
        options={EFFORTS.map((item) => ({ ...item, label: tx(item.label) }))}
        onChange={(next) => {
          setEffort(next);
          try {
            localStorage.setItem(EFFORT_STORAGE_KEY, next);
          } catch { /* ignore */ }
          window.dispatchEvent(new CustomEvent<Effort>(EFFORT_EVENT, { detail: next }));
          void chatApi.saveReasoningEffort(next);
        }}
      />
    </SettingRow>
  );
}

function WorkspacePane() {
  const { tx } = useI18n();
  const [workspace, setWorkspace] = useState("");
  const [autoApprove, setAutoApprove] = useState(false);
  const [memoryApproval, setMemoryApproval] = useState(false);
  const [note, setNote] = useState("");
  const [saving, setSaving] = useState(false);
  const devMode = useDevMode();
  useEffect(() => {
    void chatApi
      .agentSettings()
      .then((settings) => {
        setWorkspace(settings.workspace);
        setAutoApprove(settings.autoApprove);
        setMemoryApproval(settings.memoryWriteApproval);
      })
      .catch(() => setNote(tx("读不到工作区设置")));
  }, [tx]);
  async function save(next = { workspace, autoApprove, memoryWriteApproval: memoryApproval }) {
    setSaving(true);
    try {
      const saved = await chatApi.saveAgentSettings(next);
      setWorkspace(saved.workspace);
      setAutoApprove(saved.autoApprove);
      setMemoryApproval(saved.memoryWriteApproval);
      setNote(tx("已保存"));
    } catch (error) {
      setNote(error instanceof Error ? error.message : tx("保存失败"));
    } finally {
      setSaving(false);
    }
  }
  return (
    <section>
      <h2 className={styles.sectionTitle}>{tx("开发者工具")}</h2>
      <SettingRow
        title={tx("开发者模式")}
        desc={tx("让 AI 读写你指定文件夹里的文件、执行终端命令，适合做编程项目。学习用不到，默认关闭；关闭时会解除工作区绑定和自动批准。")}
      >
        <Toggle
          checked={devMode || Boolean(workspace) || autoApprove}
          label={tx("开发者模式")}
          onChange={(value) => {
            writeDevMode(value);
            if (!value && (workspace || autoApprove)) {
              setWorkspace("");
              setAutoApprove(false);
              void save({ workspace: "", autoApprove: false, memoryWriteApproval: memoryApproval });
            }
          }}
        />
      </SettingRow>
      {(devMode || Boolean(workspace) || autoApprove) && (<>
      <SettingRow title={tx("信任的工作区文件夹")} desc={tx("Agent 的文件读写工具仅限在此目录内操作。")}>
        <div className={styles.pathRow}>
          <input
            className={styles.pathInput}
            value={workspace}
            onChange={(event) => setWorkspace(event.target.value)}
            placeholder={tx("选择或粘贴本地文件夹路径")}
          />
          <button
            className={styles.rowBtn}
            type="button"
            onClick={() =>
              void window.knowgap?.selectFolder().then((picked) => {
                if (picked) setWorkspace(picked);
              })
            }
          >
            {tx("选择文件夹")}
          </button>
          <button className={styles.rowBtn} type="button" disabled={saving} onClick={() => void save()}>
            {saving ? tx("保存中") : tx("保存")}
          </button>
        </div>
      </SettingRow>
      <SettingRow title={tx("文件写入自动批准")} desc={tx("开启后写文件无需逐次确认；终端命令仍始终需要确认。")}>
        <Toggle
          checked={autoApprove}
          label={tx("文件写入自动批准")}
          onChange={(value) => {
            setAutoApprove(value);
            void save({ workspace, autoApprove: value, memoryWriteApproval: memoryApproval });
          }}
        />
      </SettingRow>
      </>)}
      {note && <p className={styles.emptyLine}>{note}</p>}
    </section>
  );
}

const SKILL_ROLES: Array<{ id: "thread" | "chat" | "main"; label: string }> = [
  { id: "thread", label: "支线执行" },
  { id: "chat", label: "平行对话" },
  { id: "main", label: "空间主线" },
];

const ROLE_LABEL: Record<CustomSkillDraft["role"], string> = {
  thread: "支线执行",
  chat: "平行对话",
  main: "空间主线",
};

const EMPTY_SKILL: CustomSkillDraft = { name: "", role: "thread", triggerKeywords: "", description: "", content: "" };
const SKILL_VERSION_LABEL: Record<CustomSkillVersion["action"], string> = {
  legacy: "迁移基线",
  create: "新建技能",
  edit: "编辑技能",
  patch: "AI 修正",
  disable: "已停用",
  enable: "已启用",
  restore: "恢复版本",
  undo: "撤销技能写入",
};
const SKILL_SOURCE_LABEL: Record<CustomSkill["source"], string> = {
  manual: "手动创建",
  ai: "AI 创建",
  community: "社区导入",
};

/** 解析上传的 SKILL.md / .md / .txt 文件（支持可选 YAML frontmatter） */
function parseUploadedSkillFile(fileName: string, rawText: string): CustomSkillDraft {
  let name = fileName.replace(/\.(md|txt|markdown)$/i, "").trim() || "自定义技能";
  let role: CustomSkillDraft["role"] = "thread";
  let triggerKeywords = "";
  let description = "";
  let body = rawText.trim();

  const fmMatch = /^---\r?\n([\s\S]*?)\r?\n---\r?\n([\s\S]*)$/.exec(body);
  if (fmMatch) {
    const frontmatter = fmMatch[1];
    body = fmMatch[2].trim();
    for (const line of frontmatter.split(/\r?\n/)) {
      const idx = line.indexOf(":");
      if (idx < 0) continue;
      const key = line.slice(0, idx).trim().toLowerCase();
      const val = line.slice(idx + 1).trim().replace(/^["']|["']$/g, "");
      if (key === "name" && val) name = val.slice(0, 60);
      if (key === "role" && (val === "thread" || val === "chat" || val === "main")) role = val;
      if ((key === "trigger" || key === "triggers" || key === "keywords") && val) triggerKeywords = val.slice(0, 200);
      if (key === "description") description = val;
    }
  }
  return { name, role, triggerKeywords, description, content: body || rawText.trim() };
}

function SystemSkillsSection() {
  const { lang, tx } = useI18n();
  const [skills, setSkills] = useState<SystemSkill[] | null>(null);
  const [openId, setOpenId] = useState<string | null>(null);
  const [error, setError] = useState("");

  useEffect(() => {
    void chatApi.listSystemSkills().then(setSkills).catch(() => setError(tx("读不到系统技能列表")));
  }, [tx]);

  const groups: Array<{ category: SystemSkill["category"]; label: string }> = [
    { category: "read", label: tx("读文件") },
    { category: "make", label: tx("做文件") },
  ];
  return (
    <div className={styles.systemSkills}>
      <p className={styles.sectionLabel}>{tx("系统技能 · 读写常用文件")}</p>
      <p className={styles.settingRowDesc}>
        {tx("内置且始终可用：AI 读、总结、修改或生成这些文件时会自动调用对应的技能。")}
      </p>
      {error && <p className={styles.skillNotice}>{error}</p>}
      {skills && groups.map((group) => (
        <div key={group.category} className={styles.systemSkillGroup}>
          <p className={styles.systemSkillGroupTitle}>{group.label}</p>
          {skills.filter((skill) => skill.category === group.category).map((skill) => {
            const name = lang === "en" ? skill.nameEn : skill.name;
            const open = openId === skill.id;
            return (
              <div key={skill.id} className={styles.systemSkillItem}>
                <div className={styles.settingRow}>
                  <div className={styles.settingRowInfo}>
                    <p className={styles.settingRowTitle}>
                      {name}
                      <span className={styles.skillTriggerTag}>{skill.id}</span>
                    </p>
                    <p className={styles.settingRowDesc}>{lang === "en" ? skill.summaryEn : skill.summary}</p>
                  </div>
                  <div className={styles.skillRowControls}>
                    <button
                      type="button"
                      className={styles.textBtn}
                      aria-expanded={open}
                      onClick={() => setOpenId(open ? null : skill.id)}
                    >
                      {open ? tx("收起") : tx("查看")}
                    </button>
                  </div>
                </div>
                {open && <pre className={styles.skillContentFull}>{skill.content}</pre>}
              </div>
            );
          })}
        </div>
      ))}
    </div>
  );
}

function SkillImportReview({ preview, saving, onCancel, onConfirm }: {
  preview: SkillImportPreview;
  saving: boolean;
  onCancel: () => void;
  onConfirm: () => void;
}) {
  const { tx } = useI18n();
  const scanLabels = { injection: "提示注入", secret: "密钥", permissions: "工具权限声明" };
  const fieldLabels = { name: "技能名称", description: "技能说明", content: "技能正文", attachment: "附件正文" };
  return (
    <div className={styles.skillEditorCard}>
      <h3 className={styles.systemSkillGroupTitle}>{tx("导入预览")}</h3>
      <p className={styles.settingRowDesc}>{tx(preview.nameConflict
        ? "名称已存在，将以副本「{name}」导入。"
        : "导入名称为「{name}」。", { name: preview.targetName })}</p>
      <pre className={styles.skillContentFull} tabIndex={0} aria-label={tx("SKILL.md 全文")}>{preview.fullText}</pre>
      {([
        ["文本附件", preview.attachments],
        ["已忽略的脚本", preview.ignoredScripts],
        ["已忽略的其他文件", preview.ignoredFiles],
      ] as const).map(([label, paths]) => (
        <div key={label}>
          <h4 className={styles.systemSkillGroupTitle}>{tx(label)}</h4>
          {paths.length ? <ul className={styles.settingRowDesc}>{paths.map((path) => <li key={path}>{path}</li>)}</ul>
            : <p className={styles.settingRowDesc}>{tx("无")}</p>}
        </div>
      ))}
      {preview.toolDeclaration && (
        <div>
          <h4 className={styles.systemSkillGroupTitle}>{tx("工具声明")}</h4>
          <p className={styles.settingRowDesc}>{tx("保留的工具建议：{tools}", { tools: preview.allowedTools.join(", ") || tx("无") })}</p>
          <p className={styles.settingRowDesc}>{tx("已忽略的工具：{tools}", { tools: preview.ignoredTools.join(", ") || tx("无") })}</p>
          <p className={styles.settingRowDesc}>{tx("工具建议仅在当前会话已开放该工具时显示，仍适用原有审批规则。")}</p>
        </div>
      )}
      <div>
        <h4 className={styles.systemSkillGroupTitle}>{tx("安全扫描")}</h4>
        {preview.findings.length ? (
          <>
            <p className={styles.skillNotice} role="status">{tx("安全扫描命中，无法导入。")}</p>
            <ul className={styles.settingRowDesc}>
              {preview.findings.map(({ path, line, category }, index) => (
                <li key={index}>{tx("{path} 第 {line} 行：{category}", { path, line, category: tx(scanLabels[category]) })}</li>
              ))}
            </ul>
          </>
        ) : <p className={styles.settingRowDesc}>{tx("安全扫描未发现问题。")}</p>}
        {preview.truncations.length > 0 && (
          <ul className={styles.settingRowDesc}>
            {preview.truncations.map(({ path, field, original, limit }) => (
              <li key={`${path}:${field}`}>{tx("{path} 的{field}将从 {original} 字符截断至最多 {limit} 字符。", {
                path, field: tx(fieldLabels[field]), original, limit,
              })}</li>
            ))}
          </ul>
        )}
      </div>
      <div className={styles.skillEditorActions}>
        <button type="button" className={styles.rowBtn} disabled={saving} onClick={onCancel}>{tx("取消")}</button>
        <button type="button" className={styles.rowBtnPrimary}
          disabled={saving || !preview.token || preview.findings.length > 0} onClick={onConfirm}>
          {tx(saving ? "保存中…" : "确认导入")}
        </button>
      </div>
    </div>
  );
}

function SkillsPane() {
  const { lang, tx } = useI18n();
  const fileRef = useRef<HTMLInputElement>(null);
  const editorRef = useRef<HTMLDivElement>(null);
  const [customSkills, setCustomSkills] = useState<CustomSkill[]>([]);
  const [composerOpen, setComposerOpen] = useState(false);
  const [draft, setDraft] = useState<CustomSkillDraft>(EMPTY_SKILL);
  const [editing, setEditing] = useState<CustomSkill | null>(null);
  const [openId, setOpenId] = useState<string | null>(null);
  const [versions, setVersions] = useState<CustomSkillVersion[] | null>(null);
  const [historyError, setHistoryError] = useState(false);
  const [saving, setSaving] = useState(false);
  const [note, setNote] = useState("");
  const [importOpen, setImportOpen] = useState(false);
  const [importBusy, setImportBusy] = useState(false);
  const [importPreview, setImportPreview] = useState<SkillImportPreview | null>(null);
  const importFileRef = useRef<HTMLInputElement>(null);
  const importFolderRef = useRef<HTMLInputElement>(null);
  const openSkill = customSkills.find((skill) => skill.id === openId);

  useEffect(() => {
    void chatApi
      .listCustomSkills()
      .then(setCustomSkills)
      .catch(() => setNote(tx("读不到自定义技能列表")));
  }, [tx]);

  useEffect(() => {
    if (!openSkill) return;
    let current = true;
    setVersions(null);
    setHistoryError(false);
    void chatApi.listCustomSkillVersions(openSkill.id).then(
      (items) => { if (current) setVersions(items); },
      () => { if (current) setHistoryError(true); },
    );
    return () => { current = false; };
  }, [openSkill]);

  useEffect(() => {
    if (composerOpen && editing) editorRef.current?.scrollIntoView({ block: "nearest" });
  }, [composerOpen, editing]);

  const openEditor = (skill: CustomSkill | null, values: CustomSkillDraft = EMPTY_SKILL) => {
    setEditing(skill);
    setDraft(values);
    setComposerOpen(true);
    setNote("");
  };

  const handleFileUpload = async (file: File) => {
    setNote("");
    if (file.size > 512 * 1024) {
      setNote(tx("Skill 文件大小不能超过 512 KB。"));
      return;
    }
    try {
      const text = await file.text();
      openEditor(null, parseUploadedSkillFile(file.name, text));
      setNote(tx("已解析「{name}」，核对挂载角色后点击保存即可生效。", { name: file.name }));
    } catch {
      setNote(tx("读取 Skill 文件失败，请确认文件为 UTF-8 编码。"));
    }
  };

  const closeImport = () => {
    setImportOpen(false);
    setImportPreview(null);
    setNote("");
  };

  const handleImportFiles = async (files: File[], folder: boolean) => {
    if (!files.length || importBusy || saving) return;
    setImportOpen(true);
    setImportPreview(null);
    setImportBusy(true);
    setNote("");
    try {
      const file = files[0];
      const isZip = /\.zip$/i.test(file.name);
      if (!folder && !isZip && file.name.toLowerCase() !== "skill.md") {
        throw new Error("请选择 SKILL.md 或 ZIP 文件。");
      }
      const data = folder ? await packSkillFolder(files) : file;
      setImportPreview(await chatApi.previewSkillImport(folder || isZip ? "zip" : "markdown", data));
    } catch (error) {
      setNote(tx(error instanceof Error ? error.message : "读取技能预览失败。"));
    } finally {
      setImportBusy(false);
    }
  };

  const handleConfirmImport = async () => {
    const token = importPreview?.token;
    if (!token || importPreview.findings.length || saving) return;
    setSaving(true);
    setNote("");
    try {
      const created = await chatApi.confirmSkillImport(token);
      setCustomSkills((prev) => [created, ...prev.filter((skill) => skill.id !== created.id)]);
      closeImport();
      setNote(tx("已添加技能「{name}」。", { name: created.name }));
    } catch (error) {
      setNote(tx(error instanceof Error ? error.message : "导入技能失败。"));
    } finally {
      setSaving(false);
    }
  };

  const handleSaveSkill = async () => {
    if (!draft.name.trim() || !draft.content.trim() || saving) return;
    setSaving(true);
    setNote("");
    try {
      const fields = { ...draft, name: draft.name.trim(), description: draft.description.trim(),
        triggerKeywords: draft.triggerKeywords.trim(), content: draft.content.trim() };
      if (editing) {
        const patch = Object.fromEntries((Object.keys(EMPTY_SKILL) as (keyof CustomSkillDraft)[])
          .filter((key) => fields[key] !== editing[key]).map((key) => [key, fields[key]]));
        const saved = await chatApi.updateCustomSkill(editing.id, patch);
        setCustomSkills((prev) => prev.map((skill) => skill.id === saved.id ? saved : skill));
      } else {
        const created = await chatApi.createCustomSkill(fields);
        setCustomSkills((prev) => [created, ...prev]);
        setNote(tx("已添加技能「{name}」。", { name: created.name }));
      }
      setComposerOpen(false);
      setEditing(null);
    } catch (error) {
      setNote(error instanceof Error ? error.message : tx("保存技能失败"));
    } finally {
      setSaving(false);
    }
  };

  const changeSkill = async (id: string, operation: () => Promise<CustomSkill | void>) => {
    if (saving) return;
    setSaving(true);
    setNote("");
    try {
      const updated = await operation();
      setCustomSkills((prev) => updated
        ? prev.map((item) => item.id === id ? updated : item)
        : prev.filter((item) => item.id !== id));
      if (!updated && openId === id) setOpenId(null);
      if (!updated && editing?.id === id) setComposerOpen(false);
    } catch (error) {
      setNote(error instanceof Error ? error.message : tx("保存技能失败"));
    } finally {
      setSaving(false);
    }
  };

  return (
    <section>
      <div className={styles.skillHeadRow}>
        <div>
          <h2 className={styles.sectionTitle}>{tx("技能 (Skills)")}</h2>
          <p className={styles.settingRowDesc}>
            {tx("可导入 SKILL.md、技能文件夹或 ZIP。AI 会按对话角色查看目录，并在需要时加载技能。")}
          </p>
        </div>
        <div className={styles.skillHeadActions}>
          <input
            ref={fileRef}
            type="file"
            accept=".md,.txt,.markdown"
            hidden
            onChange={(event) => {
              const file = event.currentTarget.files?.[0];
              event.currentTarget.value = "";
              if (!file) return;
              if (file.name.toLowerCase() === "skill.md") void handleImportFiles([file], false);
              else void handleFileUpload(file);
            }}
          />
          <button type="button" className={styles.rowBtn} disabled={saving || importBusy} onClick={() => fileRef.current?.click()}>
            <Upload size={13} aria-hidden />
            <span>{tx("上传 Skill 文件")}</span>
          </button>
          <button type="button" className={styles.rowBtn} disabled={saving || importBusy} aria-expanded={importOpen}
            onClick={() => {
              if (importOpen) closeImport();
              else { setImportOpen(true); setNote(""); }
            }}>
            <span>{tx("导入技能")}</span>
          </button>
          <button
            type="button"
            className={styles.rowBtnPrimary}
            disabled={saving}
            onClick={() => {
              if (composerOpen && !editing) setComposerOpen(false);
              else openEditor(null);
            }}
          >
            <Plus size={13} aria-hidden />
            <span>{composerOpen && !editing ? tx("收起表单") : tx("新建技能")}</span>
          </button>
        </div>
      </div>

      {note && <p className={styles.skillNotice}>{note}</p>}

      {importOpen && (importPreview ? (
        <SkillImportReview preview={importPreview} saving={saving}
          onCancel={closeImport} onConfirm={() => void handleConfirmImport()} />
      ) : (
        <div className={styles.skillEditorCard}>
          <input ref={importFileRef} type="file" accept=".md,.zip" hidden onChange={(event) => {
            const files = Array.from(event.currentTarget.files ?? []);
            event.currentTarget.value = "";
            void handleImportFiles(files, false);
          }} />
          <input ref={importFolderRef} type="file" {...{ webkitdirectory: "" }} multiple hidden onChange={(event) => {
            const files = Array.from(event.currentTarget.files ?? []);
            event.currentTarget.value = "";
            void handleImportFiles(files, true);
          }} />
          <div className={styles.skillEditorActions}>
            <button type="button" className={styles.rowBtn} disabled={saving || importBusy} onClick={() => importFileRef.current?.click()}>
              {tx("选择 SKILL.md 或 ZIP")}
            </button>
            <button type="button" className={styles.rowBtn} disabled={saving || importBusy} onClick={() => importFolderRef.current?.click()}>
              {tx("选择技能文件夹")}
            </button>
          </div>
          {importBusy && <p className={styles.settingRowDesc} role="status">{tx("正在读取技能预览…")}</p>}
        </div>
      ))}

      {composerOpen && (
        <div className={styles.skillEditorCard} ref={editorRef}>
          <div className={styles.skillEditorGrid}>
            <label className={styles.skillField}>
              <span>{tx("技能名称")}</span>
              <input
                className={styles.noteInput}
                value={draft.name}
                maxLength={60}
                placeholder={tx("例如：费曼反转追问法、考研真题拆解器")}
                onChange={(e) => setDraft({ ...draft, name: e.target.value })}
              />
            </label>
            <div className={styles.skillField}>
              <span>{tx("挂载角色")}</span>
              <Pills label={tx("挂载角色")} value={draft.role} options={SKILL_ROLES.map((item) => ({ ...item, label: tx(item.label) }))} onChange={(role) => setDraft({ ...draft, role })} />
            </div>
          </div>

          <label className={styles.skillField}>
            <span>{tx("技能说明（可选，留空时从正文生成）")}</span>
            <input
              className={styles.noteInput}
              value={draft.description}
              maxLength={160}
              onChange={(e) => setDraft({ ...draft, description: e.target.value })}
            />
          </label>

          <label className={styles.skillField}>
            <span>{tx("目录关键词（可选，多个词用逗号分隔）")}</span>
            <input
              className={styles.noteInput}
              value={draft.triggerKeywords}
              maxLength={200}
              placeholder={tx("例如：费曼, 考考我, 挑刺")}
              onChange={(e) => setDraft({ ...draft, triggerKeywords: e.target.value })}
            />
          </label>

          <label className={styles.skillField}>
            <span>{tx("Skill 指令内容（可粘贴或上传 .md / .txt 文件）")}</span>
            <textarea
              className={styles.skillTextarea}
              rows={5}
              maxLength={4000}
              value={draft.content}
              placeholder={tx("编写该 Skill 的具体步骤规范、输出格式与教学策略…")}
              onChange={(e) => setDraft({ ...draft, content: e.target.value })}
            />
          </label>

          <div className={styles.skillEditorActions}>
            <button type="button" className={styles.rowBtn} onClick={() => setComposerOpen(false)}>
              {tx("取消")}
            </button>
            <button
              type="button"
              className={styles.rowBtnPrimary}
              disabled={!draft.name.trim() || !draft.content.trim() || saving}
              onClick={() => void handleSaveSkill()}
            >
              {saving ? tx("保存中…") : tx(editing ? "保存技能修改" : "保存并启用技能")}
            </button>
          </div>
        </div>
      )}

      <SystemSkillsSection />

      <p className={styles.sectionLabel}>{tx("用户技能 ({count})", { count: customSkills.length })}</p>
      {customSkills.length === 0 ? (
        <p className={styles.emptyLine}>
          {tx("还没有自定义技能。可导入社区技能或新建技能。")}
        </p>
      ) : (
        customSkills.map((sk) => (
          <div key={sk.id}>
            <div className={styles.settingRow}>
              <div className={styles.settingRowInfo}>
                <p className={styles.settingRowTitle}>
                  {sk.name}
                  <span className={styles.skillBadgeInline}>{tx(ROLE_LABEL[sk.role])}</span>
                  <span className={styles.skillTriggerTag} title={tx("技能来源")}>{tx(SKILL_SOURCE_LABEL[sk.source])}</span>
                  <span className={styles.skillTriggerTag}>{tx(sk.enabled ? "已启用" : "已停用")}</span>
                </p>
                <p className={styles.skillContentPreview}>{sk.description || sk.content}</p>
              </div>
              <div className={styles.skillRowControls}>
                <button
                  type="button"
                  className={styles.textBtn}
                  aria-expanded={openId === sk.id}
                  onClick={() => {
                    setVersions(null);
                    setHistoryError(false);
                    setOpenId(openId === sk.id ? null : sk.id);
                  }}
                >
                  {tx("技能详情")}
                </button>
                <Toggle
                  checked={sk.enabled}
                  disabled={saving}
                  label={tx("启用 {name}", { name: sk.name })}
                  onChange={(next) => void changeSkill(sk.id, () => chatApi.updateCustomSkill(sk.id, { enabled: next }))}
                />
                <button
                  type="button"
                  className={cx(styles.textBtn, styles.textBtnDanger)}
                  disabled={saving}
                  aria-label={tx("删除 {name}", { name: sk.name })}
                  onClick={() => void changeSkill(sk.id, () => chatApi.deleteCustomSkill(sk.id))}
                >
                  <Trash2 size={13} aria-hidden />
                </button>
              </div>
            </div>
            {openId === sk.id && (
              <div className={styles.skillEditorCard}>
                <div className={styles.skillHeadRow}>
                  {sk.triggerKeywords && <span className={styles.skillTriggerTag}>{tx("目录关键词：{words}", { words: sk.triggerKeywords })}</span>}
                  <button type="button" className={styles.rowBtn} disabled={saving} onClick={() => openEditor(sk, sk)}>
                    {tx("编辑技能")}
                  </button>
                </div>
                <pre className={styles.skillContentFull}>{sk.content}</pre>
                <h3 className={styles.systemSkillGroupTitle}>{tx("历史版本")}</h3>
                {historyError ? <p role="status" className={styles.emptyLine}>{tx("读不到技能历史")}</p>
                  : !versions ? <p className={styles.emptyLine}>{tx("正在读取技能历史…")}</p>
                  : versions.map((version, index) => (
                    <details key={version.id} className={styles.systemSkillItem}>
                      <summary className={styles.settingRowDesc}>
                        {tx(SKILL_VERSION_LABEL[version.action])} · {new Date(version.createdAt).toLocaleString(lang)}
                      </summary>
                      <p className={styles.settingRowDesc}>
                        {version.snapshot.name} · {tx(ROLE_LABEL[version.snapshot.role])} · {tx(version.snapshot.enabled ? "已启用" : "已停用")}
                      </p>
                      {version.snapshot.description && <p className={styles.settingRowDesc}>{version.snapshot.description}</p>}
                      {version.snapshot.triggerKeywords && (
                        <p className={styles.settingRowDesc}>{tx("目录关键词：{words}", { words: version.snapshot.triggerKeywords })}</p>
                      )}
                      <pre className={styles.skillContentFull}>{version.snapshot.content}</pre>
                      {index > 0 && (
                        <button type="button" className={styles.rowBtn} disabled={saving}
                          onClick={() => void changeSkill(sk.id, () => chatApi.restoreCustomSkillVersion(sk.id, version.id))}>
                          {tx("恢复此版本")}
                        </button>
                      )}
                    </details>
                  ))}
              </div>
            )}
          </div>
        ))
      )}

      <p className={styles.sectionLabel}>{tx("系统内置核心教学技能")}</p>
      {SKILLS.map((skill) => (
        <SettingRow key={skill.key} title={tx(skill.name)} desc={tx(skill.desc)}>
          <span className={styles.skillBadge}>{tx(skill.role)}</span>
        </SettingRow>
      ))}
    </section>
  );
}
