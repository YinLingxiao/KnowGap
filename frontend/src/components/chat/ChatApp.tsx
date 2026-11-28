"use client";

import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { BrandMark, BrandWordmark } from "@/components/Brand";
import {
  ArrowLeftRight, Brain, ChevronRight, CircleAlert, Dumbbell, FileText, Folder,
  Mic, PanelLeftOpen, RotateCcw, X,
} from "lucide-react";
import { useChat } from "@/hooks/useChat";
import { useQuickShortcut } from "@/hooks/useQuickShortcut";
import { uploadQueue } from "@/hooks/useUploads";
import { useI18n } from "@/components/LanguageProvider";
import type { HealthState } from "@/lib/types";
import { getAIConfig, testAIConfig, type AIConfigStatus } from "@/lib/api/ai-config";
import { API_BASE_URL, DATA_SOURCE } from "@/lib/config";
import { cx } from "@/lib/cx";
import { errorText } from "@/lib/i18n/errors";
import type { Translate } from "@/lib/i18n";
import type { Problem } from "@/lib/types";
import { chatApi } from "@/lib/chat/api";
import { whenOutlineReady } from "@/lib/chat/spaceOutline";
import type { SpaceInput, SpaceMaterialDisposition, Subject } from "@/lib/chat/types";
import type { AuthUser } from "@/lib/api/auth";
import { applyAppearance, readAppearance } from "@/lib/appearance";
import { useAuth } from "../auth/useAuth";
import { MaterialLibrary } from "../MaterialLibrary";
import { MaterialPreviewPanel } from "../MaterialPreviewPanel";
import type { CitationOpenRequest } from "./Markdown";
import type { ModelSignal } from "../settings/ModelAccessCard";
import { DesktopBridge } from "../desktop/DesktopBridge";
import { SettingsDialog, type SettingsTab } from "../settings/SettingsDialog";
import { Toaster, useToasts } from "../ui/Toaster";
import { COMPOSER_ID, Composer } from "./Composer";
import { OPEN_SETTINGS_EVENT } from "./ModelPicker";
import { ConversationSidebar, type SidebarMode } from "./ConversationSidebar";
import { MemoryDrawer } from "./MemoryDrawer";
import { UpdateIndicator } from "../desktop/UpdateIndicator";
import { MessageList } from "./MessageList";
import { SpaceOutlineMaterialCount } from "./widgets/SpaceOutlineCard";
import { CreateSpaceDialog } from "./CreateSpaceDialog";
import { SpaceSettingsDialog, type SpaceSettingsTab } from "./SpaceSettingsDialog";
import { CoachmarkHost } from "../onboarding/Coachmark";
import { GettingStarted } from "../onboarding/GettingStarted";
import { HelpCenter, type HelpAction } from "../onboarding/HelpCenter";
import { ModelGuide, StartupStatus, Welcome } from "../onboarding/Welcome";
import { CHEATSHEET_OPENED_EVENT, OPEN_SPACE_PANEL_EVENT, cheatsheetSeenKey } from "../onboarding/coach";
import { SpacesPage } from "./SpacesPage";
import { LearnHome } from "../learn/LearnHome";
import { AgendaPage } from "../agenda/AgendaPage";
import { ReminderScheduler } from "../agenda/ReminderScheduler";
import { TaskComposer } from "../agenda/TaskComposer";
import { OPEN_AGENDA_EVENT } from "./AgendaToolCard";
import { SubjectPage, rememberSpacePanel } from "./SubjectPage";
import { SubjectPicker } from "./SubjectPicker";
import { TodayPanel } from "../home/TodayPanel";
import todayStyles from "../home/TodayPanel.module.css";
import previewStyles from "../MaterialPreviewPanel.module.css";
import styles from "./ChatApp.module.css";

const NARROW = "(max-width: 860px)";
function viewKey(userId: string) {
  return `${userId}:knowgap.chat.view.v1:${API_BASE_URL}`;
}

function sidebarModeKey(userId: string) {
  return `${userId}:knowgap.sidebar.mode.v1`;
}

function readSidebarMode(userId: string): SidebarMode | null {
  try {
    const saved = localStorage.getItem(sidebarModeKey(userId));
    return saved === "learn" || saved === "chat" ? saved : null;
  } catch {
    return null;
  }
}

const STARTERS = [
  { icon: ArrowLeftRight, label: "对比着学", hint: "对比迁移学习", color: "#f43f5e", text: "我之前学过 [某基础]，请用对比迁移的方式帮我理解当前概念，并列出异同点：" },
  { icon: Mic, label: "讲给 AI 听", hint: "费曼反转自测", color: "#3b82f6", text: "我想用费曼学习法自测：请你扮演有疑惑的同桌听我讲，并在我讲漏边界条件时追问我：" },
  { icon: Dumbbell, label: "找真题练手", hint: "联网搜真题练习", color: "#10b981", text: "请帮我搜几道关于「在此填写知识点」的经典真题或母题来练手：" },
  { icon: FileText, label: "动手写代码", hint: "编程代码实验台", color: "#f59e0b", text: "请先讲清「在此填写编程/算法概念」的核心原理，然后给我一个带 TODO 挖空的 `code_playground` 代码实验台让我动手补全并运行：" },
];

/** 主区域显示什么：对话、学习空间总览、某个学习空间，或通用资料 */
type View = { type: "chat" } | { type: "learn" } | { type: "subject"; id: string } | { type: "materials" } | { type: "spaces" } | { type: "agenda" };

function readView(userId: string): View {
  try {
    const parsed: unknown = JSON.parse(localStorage.getItem(viewKey(userId)) ?? "null");
    if (parsed && typeof parsed === "object" && "type" in parsed) {
      if (parsed.type === "subject" && "id" in parsed && typeof parsed.id === "string") return { type: "subject", id: parsed.id };
      if (parsed.type === "materials") return { type: "materials" };
      if (parsed.type === "spaces") return { type: "spaces" };
      if (parsed.type === "agenda") return { type: "agenda" };
      if (parsed.type === "learn") return { type: "learn" };
    }
  } catch { /* unavailable storage falls back to the chat view */ }
  return { type: "chat" };
}

function greeting(t: Translate, name: string, hour = new Date().getHours()): string {
  if (hour < 5) return t("chat.greeting.late", { name });
  if (hour < 11) return t("chat.greeting.morning", { name });
  if (hour < 13) return t("chat.greeting.noon", { name });
  if (hour < 18) return t("chat.greeting.afternoon", { name });
  return t("chat.greeting.evening", { name });
}

function isTyping(target: EventTarget | null) {
  return target instanceof HTMLElement && (target.isContentEditable || ["INPUT", "TEXTAREA", "SELECT"].includes(target.tagName));
}

/** 配置类的模型错误（没填、地址或密钥不对、被拒绝）：重试没有用，要带用户去接模型。
 *  限流、超时这类临时问题不算，仍然走普通的失败提示。按后端返回的中文原文判断。 */
const MODEL_SETUP_MARKS = ["模型未配置", "地址无效", "密钥", "拒绝访问", "认证方式", "API Key"];
function modelSetupIssue(message?: string | null) {
  return Boolean(message && MODEL_SETUP_MARKS.some((mark) => message.includes(mark)));
}

function AuthenticatedChat({ user, onRename, onUploadAvatar, onRemoveAvatar }: {
  user: AuthUser;
  onRename: (name: string) => Promise<void>;
  onUploadAvatar: (file: File) => Promise<void>;
  onRemoveAvatar: () => Promise<void>;
}) {
  const { lang, t, tx } = useI18n();
  const quickShortcut = useQuickShortcut();
  const { toasts, push, dismiss } = useToasts();
  const chat = useChat(push, user.id);
  // 后台上传：传完刷新空间列表（资料数），失败弹一条提示——用户可能已经去了别的页面
  const loadSubjectsRef = useRef(chat.loadSubjects);
  loadSubjectsRef.current = chat.loadSubjects;
  useEffect(() => uploadQueue.watch((event) => {
    if (event.type === "done") void loadSubjectsRef.current(event);
    else push({ tone: "error", title: t("chat.uploadFailed", { name: event.job.name }), description: event.job.error ?? undefined });
  }), [push, t]);
  const [narrow, setNarrow] = useState(false);
  const [sidebarOpen, setSidebarOpen] = useState(true);
  const [memoryOpen, setMemoryOpen] = useState(false);
  const [memoryFocus, setMemoryFocus] = useState<string[]>([]);
  const [settingsOpen, setSettingsOpen] = useState(false);
  const [settingsTab, setSettingsTab] = useState<SettingsTab>("general");
  const [settingsGroup, setSettingsGroup] = useState<"about" | "preferences">();
  const openSettings = useCallback((tab: SettingsTab = "general", group?: "about" | "preferences") => {
    setSettingsTab(tab);
    setSettingsGroup(group);
    setSettingsOpen(true);
  }, []);
  useEffect(() => {
    const onOpen = (event: Event) => {
      const tab = (event as CustomEvent<{ tab?: SettingsTab }>).detail?.tab;
      openSettings(tab ?? "models");
    };
    window.addEventListener(OPEN_SETTINGS_EVENT, onOpen);
    return () => window.removeEventListener(OPEN_SETTINGS_EVENT, onOpen);
  }, [openSettings]);
  const [view, setViewState] = useState<View>({ type: "chat" });
  const [citationPreview, setCitationPreview] = useState<{ conversationId: string; request: CitationOpenRequest } | null>(null);
  const [sidebarMode, setSidebarModeState] = useState<SidebarMode>("chat");
  const [spaceDialog, setSpaceDialog] = useState<null | { editId?: string; tab?: SpaceSettingsTab }>(null);
  const [viewRestored, setViewRestored] = useState(false);
  const [health, setHealth] = useState<HealthState>("checking");
  const [modelConfigured, setModelConfigured] = useState<boolean | null>(null);
  const [modelError, setModelError] = useState("");
  const [modelChecking, setModelChecking] = useState(true);
  const needsModelTest = useRef(false);
  const [gate, setGate] = useState<"checking" | "welcome" | "app">("checking");
  const [helpOpen, setHelpOpen] = useState(false);
  const [welcomeBusy, setWelcomeBusy] = useState(false);
  const [welcomeError, setWelcomeError] = useState("");
  const [hiddenModelFail, setHiddenModelFail] = useState<string | null>(null);
  /** 用户从引导卡片去接模型：接好后把刚才失败的那次自动重发 */
  const resumeAfterModel = useRef(false);
  const retryFailedRef = useRef<() => void>(() => undefined);

  useEffect(() => {
    const query = window.matchMedia(NARROW);
    const apply = () => {
      setNarrow(query.matches);
      setSidebarOpen(!query.matches);
    };
    apply();
    query.addEventListener("change", apply);
    return () => query.removeEventListener("change", apply);
  }, []);

  useEffect(() => {
    applyAppearance(readAppearance(user.id));
  }, [user.id]);

  const checkHealth = useCallback(async () => {
    setHealth("checking");
    try {
      const response = await fetch(`${API_BASE_URL}/health`, { cache: "no-store" });
      setHealth(response.ok ? "online" : "offline");
    } catch {
      setHealth("offline");
    }
  }, []);

  const checkModel = useCallback(async (fromSave = false) => {
    setModelChecking(true);
    setModelError("");
    try {
      const config = await getAIConfig();
      if (!config.configured) {
        needsModelTest.current = true;
        setModelConfigured(false);
        if (fromSave) setModelError(tx("默认模型还不可用。请确认服务商已启用，并且密钥或 ChatGPT 套餐已授权。"));
        return;
      }
      if (needsModelTest.current) {
        await testAIConfig({
          baseUrl: config.baseUrl, model: config.model, apiKey: "",
          authMode: config.authMode, projectId: config.projectId, location: config.location,
        });
        needsModelTest.current = false;
        setSettingsOpen(false);
      }
      setModelConfigured(true);
    } catch (error: unknown) {
      setModelError(error instanceof Error && error.message ? error.message : tx("无法确认模型连接，请检查后端是否启动、模型配置是否可用，然后重试。"));
    } finally {
      setModelChecking(false);
    }
  }, [tx]);

  useEffect(() => {
    void checkHealth();
    void checkModel();
  }, [checkHealth, checkModel]);

  const closeOverlays = useCallback(() => {
    if (narrow) setSidebarOpen(false);
  }, [narrow]);

  const setSidebarMode = useCallback((next: SidebarMode) => {
    setSidebarModeState(next);
    try {
      localStorage.setItem(sidebarModeKey(user.id), next);
    } catch { /* 存储不可用时只影响本次 */ }
  }, [user.id]);

  const resetChatMode = chat.setMode;
  const subjectViewId = view.type === "subject" ? view.id : null;
  useEffect(() => {
    resetChatMode(null);
  }, [resetChatMode, view.type, subjectViewId]);

  const setView = useCallback((next: View) => {
    setCitationPreview(null);
    setViewState(next);
    // 打开空间页时切到学习模式，回到对话时切回对话模式；资料/日程是公共入口，保持当前模式
    if (next.type === "learn" || next.type === "subject" || next.type === "spaces") setSidebarMode("learn");
    else if (next.type === "chat") setSidebarMode("chat");
    try {
      localStorage.setItem(viewKey(user.id), JSON.stringify(next));
    } catch { /* per-viewer convenience only */ }
  }, [setSidebarMode, user.id]);

  const { openConversation } = chat;
  const openSpace = useCallback((id: string) => {
    setView({ type: "subject", id });
  }, [setView]);

  function startNewChat() {
    setView({ type: "chat" });
    chat.newChat();
    closeOverlays();
  }

  function handleSidebarModeChange(next: SidebarMode) {
    if (next === sidebarMode) return;
    if (next === "chat") startNewChat();
    else setView({ type: "learn" });
  }

  useEffect(() => {
    const saved = readView(user.id);
    if (saved.type !== "chat") setViewState(saved);
    const savedMode = readSidebarMode(user.id);
    setSidebarModeState(saved.type === "learn" ? "learn"
      : savedMode ?? (saved.type === "subject" || saved.type === "spaces" ? "learn" : "chat"));
    setViewRestored(true);
  }, [user.id]);

  useEffect(() => {
    const mark = () => localStorage.setItem(cheatsheetSeenKey(user.id), "1");
    window.addEventListener(CHEATSHEET_OPENED_EVENT, mark);
    return () => window.removeEventListener(CHEATSHEET_OPENED_EVENT, mark);
  }, [user.id]);

  const checkOnboarding = useCallback(async () => {
    setWelcomeError("");
    try {
      const status = await chatApi.onboardingStatus();
      setGate(status.status === "not_started" ? "welcome" : "app");
    } catch {
      setWelcomeError(tx("无法读取学习进度，请检查后端是否启动，然后重试。"));
    }
  }, [tx, user.id]);

  useEffect(() => {
    if (DATA_SOURCE === "api") void checkOnboarding();
  }, [checkOnboarding]);

  const enterSpace = useCallback(async (subjectId: string, conversationId: string, opener?: string) => {
    await chat.loadSubjects();
    setView({ type: "subject", id: subjectId });
    setGate("app");
    if (!narrow) setSidebarOpen(true);
    await chat.openConversation(conversationId);
    if (opener) await chat.sendTo(conversationId, opener);
  }, [chat, narrow, setView]);

  const startOnboardingChat = useCallback(async (restart = false) => {
    if (welcomeBusy) return;
    setWelcomeBusy(true);
    setWelcomeError("");
    try {
      const started = await chatApi.startOnboarding(restart);
      await chat.refreshList();
      setView({ type: "chat" });
      setGate("app");
      if (!narrow) setSidebarOpen(true);
      await chat.openConversation(started.conversationId);
    } catch (error) {
      const message = error instanceof Error ? error.message : tx("没能开启首次对话，请重试。");
      setWelcomeError(message);
      if (restart) throw new Error(message);
    } finally {
      setWelcomeBusy(false);
    }
  }, [chat, narrow, setView, tx, welcomeBusy]);

  const browseDemo = useCallback(async () => {
    if (welcomeBusy) return;
    setWelcomeBusy(true);
    setWelcomeError("");
    try {
      const seeded = await chatApi.seedDemo();
      await chatApi.ackOnboarding();
      await enterSpace(seeded.subjectId, seeded.conversationId);
    } catch (error) {
      setWelcomeError(error instanceof Error ? error.message : tx("演示空间没能打开，请重试。"));
    } finally {
      setWelcomeBusy(false);
    }
  }, [enterSpace, tx, welcomeBusy]);

  const skipWelcome = useCallback(async () => {
    if (welcomeBusy) return;
    setWelcomeBusy(true);
    setWelcomeError("");
    try {
      await chatApi.skipOnboarding();
      setGate("app");
      if (!narrow) setSidebarOpen(true);
    } catch (error) {
      setWelcomeError(error instanceof Error ? error.message : tx("跳过失败，请重试。"));
    } finally {
      setWelcomeBusy(false);
    }
  }, [narrow, tx, welcomeBusy]);

  const subjectMissing = view.type === "subject" && viewRestored && !chat.listLoading
    && !chat.subjects.some((subject) => subject.id === view.id);
  useEffect(() => {
    if (!subjectMissing) return;
    const timer = window.setTimeout(() => setView({ type: "chat" }), 1500);
    return () => window.clearTimeout(timer);
  }, [subjectMissing, setView]);

  useEffect(() => {
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === "Escape") {
        setMemoryOpen(false);
        setCitationPreview(null);
        if (narrow) setSidebarOpen(false);
        return;
      }
      if (modelConfigured !== true || gate !== "app" || settingsOpen || event.metaKey || event.ctrlKey || event.altKey || isTyping(event.target)) return;
      if (event.key === "/") {
        event.preventDefault();
        document.getElementById(COMPOSER_ID)?.focus();
      }
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [narrow, settingsOpen, modelConfigured, gate]);

  const problemsById = useMemo(
    () => Object.fromEntries(chat.problems.map((problem) => [problem.id, problem])) as Record<string, Problem>,
    [chat.problems],
  );
  const memoriesById = useMemo(() => Object.fromEntries(chat.memories.map((memory) => [memory.id, memory])), [chat.memories]);
  const subjectNames = useMemo(
    () => Object.fromEntries(chat.subjects.map((subject) => [subject.id, subject.name])) as Record<string, string>,
    [chat.subjects],
  );
  const settingsSubject = spaceDialog?.editId ? chat.subjects.find((item) => item.id === spaceDialog.editId) ?? null : null;
  const conversationTitles = useMemo(
    () => Object.fromEntries(chat.conversations.map((item) => [item.id, item.title])),
    [chat.conversations],
  );
  const generatingIds = useMemo(
    () => Object.entries(chat.streams).filter(([, handle]) => handle.phase !== "analyzing").map(([id]) => id),
    [chat.streams],
  );

  const recentSpaces = useMemo(
    () => [...chat.subjects]
      .sort((a, b) => (b.progress.lastStudiedAt ?? b.updatedAt).localeCompare(a.progress.lastStudiedAt ?? a.updatedAt))
      .slice(0, 3),
    [chat.subjects],
  );

  const recentTopics = useMemo(
    () => chat.conversations
      .filter((c) => (c.kind ?? "chat") === "chat" && c.title !== "初识引导 · 定制你的学习画像")
      .slice(0, 5),
    [chat.conversations],
  );

  const reviewTarget = useMemo(
    () => chat.memories.find((m) => m.kind === "misconception" && (m.status === "suspected" || m.status === "needs_review")) ?? null,
    [chat.memories],
  );

  const messages = chat.activeThread?.messages ?? [];
  const lastAssistant = [...messages].reverse().find((message) => message.role === "assistant" && message.kind === "text");
  const signalAt = lastAssistant ? Date.parse(lastAssistant.createdAt) : 0;
  const modelSignal: ModelSignal = lastAssistant?.status === "failed"
    ? { state: "unavailable", at: signalAt, detail: lastAssistant.error ?? undefined }
    : lastAssistant?.status === "complete" ? { state: "ok", at: signalAt } : { state: "unknown" };

  const handleConfigChange = useCallback((config: AIConfigStatus, saved: boolean) => {
    if (!config.configured) {
      needsModelTest.current = true;
      setModelConfigured(false);
    } else if (saved) {
      void checkModel(true);
    }
  }, [checkModel]);

  useEffect(() => {
    if (!resumeAfterModel.current || modelChecking || modelError || modelConfigured !== true) return;
    resumeAfterModel.current = false;
    retryFailedRef.current();
  }, [modelChecking, modelConfigured, modelError]);

  const openMemories = (ids: string[] = []) => {
    setMemoryFocus(ids);
    setMemoryOpen(true);
    void chat.loadMemories();
  };

  const openCitationPreview = useCallback((request: CitationOpenRequest) => {
    if (chat.activeId) setCitationPreview({ conversationId: chat.activeId, request });
  }, [chat.activeId]);

  const showConversation = (id: string) => {
    setView({ type: "chat" });
    openConversation(id);
    closeOverlays();
  };
  // AI 回复里「已加入日程」卡片的「在日程中查看」
  useEffect(() => {
    const open = () => { setView({ type: "agenda" }); closeOverlays(); };
    window.addEventListener(OPEN_AGENDA_EVENT, open);
    return () => window.removeEventListener(OPEN_AGENDA_EVENT, open);
  });
  // 桌面端 Spotlight 快问浮窗「在主窗口打开」：主进程把对话 id 发到这里
  const showConversationRef = useRef(showConversation);
  showConversationRef.current = showConversation;
  useEffect(() => window.knowgap?.onOpenConversation?.((id) => showConversationRef.current(id)), []);

  const outlineRequests = useRef(new Map<string, () => void>());
  const liveStreams = useRef(chat.streams);
  liveStreams.current = chat.streams;
  const { loadConversation } = chat;
  const requestOutline = useCallback((subject: Subject) => {
    const mainId = subject.mainConversationId;
    const requests = outlineRequests.current;
    if (!mainId || modelConfigured !== true || requests.has(subject.id)) return;
    const cancel = whenOutlineReady(uploadQueue, subject.id, () => {
      void chatApi.generateSpaceOutline(subject.id, lang).then(() => {
        if (requests.has(subject.id) && !liveStreams.current[mainId]) void loadConversation(mainId);
      }).catch(() => requests.delete(subject.id));
    });
    requests.set(subject.id, cancel);
  }, [lang, loadConversation, modelConfigured]);

  const pageSubject = view.type === "subject" ? chat.subjects.find((subject) => subject.id === view.id) ?? null : null;
  const mainSubjectId = view.type === "chat" && chat.activeConversation?.kind === "main" ? chat.activeConversation.subjectId : null;
  const outlineSubject = pageSubject ?? chat.subjects.find((subject) => subject.id === mainSubjectId);
  useEffect(() => {
    if (DATA_SOURCE !== "api" || gate !== "app" || !outlineSubject) return;
    requestOutline(outlineSubject);
  }, [gate, outlineSubject, requestOutline]);
  useEffect(() => uploadQueue.watch(({ job }) => {
    const subject = chat.subjects.find((item) => item.id === job.subjectId);
    if (subject) requestOutline(subject);
  }), [chat.subjects, requestOutline]);
  useEffect(() => {
    const requests = outlineRequests.current;
    return () => {
      requests.forEach((cancel) => cancel());
      requests.clear();
    };
  }, []);

  if (DATA_SOURCE !== "api") {
    return (
      <div className={styles.mockNotice}>
        <h1>{t("chat.mockTitle")}</h1>
        <p>
          {t("chat.mockBefore")}<code>frontend/.env.local</code>{t("chat.mockMiddle")}<code>NEXT_PUBLIC_DATA_SOURCE=api</code>{t("chat.mockAfter")}
        </p>
      </div>
    );
  }

  const phase = chat.activeStream?.phase ?? null;
  const materialsOpen = view.type === "materials";
  const deleteSpace = async (id: string, materials?: SpaceMaterialDisposition) => {
    const ok = await chat.deleteSubject(id, materials);
    if (ok) {
      setSpaceDialog(null);
      if (view.type === "subject" && view.id === id) setView({ type: "spaces" });
    }
    return ok;
  };
  const contextSubjectId = view.type === "subject"
    ? view.id
    : chat.activeId ? chat.activeConversation?.subjectId ?? null : chat.draftSubjectId;
  const contextSubjectName = contextSubjectId ? subjectNames[contextSubjectId] ?? null : null;
  // 首页开始输入后只留问候和输入框
  const composing = chat.draft.length > 0;
  const title = chat.activeConversation?.title ?? (chat.activeId ? t("chat.loading") : t("chat.newChat"));
  const thread = chat.activeThread;
  const spaceMainId = pageSubject?.mainConversationId ?? null;
  const spaceMessages = spaceMainId ? chat.messagesFor(spaceMainId)?.messages ?? [] : [];
  const failure = chat.sendFailure && chat.sendFailure.conversationId === chat.activeId ? chat.sendFailure : null;
  const blankFailure = chat.sendFailure && !chat.activeId ? chat.sendFailure : null;
  const spaceFailure = spaceMainId && chat.sendFailure?.conversationId === spaceMainId ? chat.sendFailure : null;
  const shownFailure = failure ?? blankFailure ?? spaceFailure;
  const watched = view.type === "subject" ? spaceMessages : messages;
  const latestAssistant = [...watched].reverse().find((message) => message.role === "assistant");
  const failedReply = latestAssistant?.status === "failed" && modelSetupIssue(latestAssistant.error)
    && hiddenModelFail !== latestAssistant.id ? latestAssistant : null;
  const replyGap = !shownFailure ? failedReply : null;
  const failureMessage = shownFailure ? errorText(shownFailure.error, t, lang) : replyGap?.error ?? "";
  const needsModel = shownFailure ? modelSetupIssue(shownFailure.error.message) : Boolean(replyGap);
  const retryFailed = () => {
    if (replyGap) void chat.regenerate(replyGap.conversationId);
    else if (shownFailure) void chat.sendMessage(undefined, view.type === "chat" ? chat.mode : null);
  };
  retryFailedRef.current = retryFailed;
  const dismissFailure = () => {
    if (replyGap) setHiddenModelFail(replyGap.id);
    chat.dismissSendFailure();
  };
  const modelBanner = modelConfigured === false && !needsModel ? (
    <div className={styles.modelBanner} role="status">
      <span>{t("chat.modelMissing")}</span>
      <button type="button" onClick={() => openSettings("models")}>{t("chat.goSettings")}</button>
    </div>
  ) : null;
  const failureBar = needsModel ? (
    <div className={styles.modelGuide}>
      <ModelGuide
        detail={failureMessage}
        onConnect={() => {
          resumeAfterModel.current = true;
          openSettings("models");
        }}
        onRetry={retryFailed}
        onDismiss={dismissFailure}
      />
    </div>
  ) : (shownFailure || replyGap) && (
    <div className={styles.sendFailure} role="alert">
      <CircleAlert size={14} aria-hidden />
      <span className={styles.sendFailureText}>
        {t("chat.sendFailed")}{failureMessage}
        {shownFailure && shownFailure.error.kind !== "conflict" && t("chat.sendInputKept")}
      </span>
      {shownFailure?.error.kind === "conflict" && chat.activeId ? (
        <button onClick={() => { chat.dismissSendFailure(); void chat.loadConversation(chat.activeId!); }}>{t("chat.refreshConversation")}</button>
      ) : (
        <button onClick={retryFailed}>{t("common.retry")}</button>
      )}
      <button
        className={styles.dismiss}
        onClick={dismissFailure}
        aria-label={t("chat.dismissNotice")}
      >
        <X size={13} />
      </button>
    </div>
  );

  // 不设模型关卡：没接模型也能进引导和应用，调用失败时再由 ModelGuide 带用户去接
  const appBlocked = gate !== "app";

  return (
    <SpaceOutlineMaterialCount.Provider value={outlineSubject?.materialCount ?? 0}>
    <div className={cx(styles.app, (appBlocked || !sidebarOpen) && styles.sidebarClosed, narrow && styles.narrow)} data-coachmark="spotlight">
      <CoachmarkHost userId={user.id} enabled={!appBlocked} />
      <ReminderScheduler userId={user.id} subjects={chat.subjects} />
      <DesktopBridge />
      {narrow && (
        <button
          className={cx(styles.backdrop, sidebarOpen && styles.backdropOpen)}
          aria-label={t("chat.closeSidebar")}
          tabIndex={sidebarOpen ? 0 : -1}
          onClick={() => setSidebarOpen(false)}
        />
      )}
      <aside className={styles.sidebar} aria-hidden={appBlocked || !sidebarOpen || undefined} inert={appBlocked || !sidebarOpen || undefined}>
        <div className={styles.sidebarInner}>
          <ConversationSidebar
            conversations={chat.conversations}
            loading={chat.listLoading}
            error={chat.listError}
            subjects={chat.subjects}
            activeId={view.type === "chat" ? chat.activeId : null}
            activeSubjectId={view.type === "subject" ? view.id : null}
            generatingIds={generatingIds}
            modelIssue={modelConfigured === false}
            materialsActive={materialsOpen}
            onNewChat={startNewChat}
            onOpen={showConversation}
            onOpenSubject={(id) => { openSpace(id); closeOverlays(); }}
            onOpenThread={(subjectId, threadId) => {
              rememberSpacePanel(subjectId, threadId);
              openSpace(subjectId);
              closeOverlays();
            }}
            onOpenSpaces={() => { setView({ type: "spaces" }); closeOverlays(); }}
            onCreateSpace={() => setSpaceDialog({})}
            spacesActive={view.type === "spaces"}
            onOpenAgenda={() => { setView({ type: "agenda" }); closeOverlays(); }}
            agendaActive={view.type === "agenda"}
            onRename={chat.renameConversation}
            onDelete={chat.deleteConversation}
            onRetry={() => void chat.refreshList()}
            onOpenMemory={() => { openMemories(); closeOverlays(); }}
            onOpenMaterials={() => { setView({ type: "materials" }); closeOverlays(); }}
            onOpenSettings={(tab) => { openSettings(tab ?? (modelConfigured === false ? "models" : "general")); closeOverlays(); }}
            onOpenHelp={() => setHelpOpen((open) => !open)}
            helpOpen={helpOpen}
            onCollapse={() => setSidebarOpen(false)}
            displayName={user.displayName}
            avatarText={user.avatarText}
            avatarUrl={user.avatarUrl}
            mode={sidebarMode}
            onModeChange={handleSidebarModeChange}

          />
        </div>
      </aside>

      <main className={styles.main}>
        {gate === "checking" ? (
          <StartupStatus
            error={welcomeError}
            onRetry={() => { void checkModel(); void checkOnboarding(); }}
          />
        ) : gate !== "app" ? (
          <Welcome
            user={user}
            source={DATA_SOURCE}
            health={health}
            modelSignal={modelSignal}
            modelConfigured={modelConfigured}
            modelError={modelError}
            busy={welcomeBusy}
            error={welcomeError}
            onCheckHealth={() => void checkHealth()}
            onConfigChange={handleConfigChange}
            onRename={onRename}
            onUploadAvatar={onUploadAvatar}
            onRemoveAvatar={onRemoveAvatar}
            onStartInterview={() => void startOnboardingChat(false)}
            onDemo={() => void browseDemo()}
            onSkip={() => void skipWelcome()}
          />
        ) : materialsOpen ? (
          <MaterialLibrary
            enabled
            unassigned
            subjects={chat.subjects}
            onChange={() => void chat.loadSubjects()}
            sidebarOpen={sidebarOpen}
            onOpenSidebar={() => setSidebarOpen(true)}
            onBack={() => setView({ type: "chat" })}
          />
        ) : view.type === "agenda" ? (
          <AgendaPage
            subjects={chat.subjects}
            sidebarOpen={sidebarOpen}
            onOpenSidebar={() => setSidebarOpen(true)}
            onOpenThread={(threadId, subjectId) => {
              if (!subjectId) return showConversation(threadId);
              // 学习空间页挂载时会恢复上次打开的面板，预先写入即可直接打开这个支线
              try {
                localStorage.setItem(`knowgap.space.panel.v1:${API_BASE_URL}:${subjectId}`,
                  JSON.stringify({ mode: "thread", id: threadId }));
              } catch { /* 存储不可用时只打开空间 */ }
              openSpace(subjectId);
            }}
            onOpenSpace={(subjectId) => openSpace(subjectId)}
            onNotify={push}
          />
        ) : view.type === "learn" ? (
          <LearnHome
            displayName={user.displayName}
            subjects={chat.subjects}
            sidebarOpen={sidebarOpen}
            onOpenSidebar={() => setSidebarOpen(true)}
            onOpenSpace={openSpace}
          />
        ) : view.type === "spaces" ? (
          <SpacesPage
            subjects={chat.subjects}
            sidebarOpen={sidebarOpen}
            onOpenSidebar={() => setSidebarOpen(true)}
            onOpen={(id) => setView({ type: "subject", id })}
            onCreate={() => setSpaceDialog({})}
            onEdit={(id) => setSpaceDialog({ editId: id })}
            onDelete={chat.deleteSubject}
          />
        ) : view.type === "subject" ? (
          pageSubject ? (
            <>
            {(modelBanner || failureBar) && <div className={styles.spaceAlert}>{modelBanner}{failureBar}</div>}
            <SubjectPage
              subject={pageSubject}
              chat={chat}
              narrow={narrow}
              sidebarOpen={sidebarOpen}
              memoriesById={memoriesById}
              problemsById={problemsById}
              subjectNames={subjectNames}
              userId={user.id}
              onOpenSidebar={() => setSidebarOpen(true)}
              onEdit={(tab) => setSpaceDialog({ editId: pageSubject.id, tab })}
              onDelete={(materials) => deleteSpace(pageSubject.id, materials)}
            />
            </>
          ) : (
            <div className={styles.center}>
              <p className={styles.muted}>{subjectMissing ? t("chat.spaceMissing") : t("chat.spaceLoading")}</p>
            </div>
          )
        ) : chat.activeId ? (
          <div className={previewStyles.citationLayout}>
            <div className={previewStyles.conversationColumn}>
              <header className={styles.topbar}>
                {!sidebarOpen && (
                  <button className={styles.iconButton} onClick={() => setSidebarOpen(true)} aria-label={t("sidebar.expand")} title={t("sidebar.expand")}>
                    <PanelLeftOpen size={16} />
                  </button>
                )}
                {!sidebarOpen && <UpdateIndicator busy={generatingIds.length > 0} />}
                <h1 className={styles.title}>
                  {contextSubjectId && contextSubjectName && (
                    <>
                      <button className={styles.crumb} onClick={() => openSpace(contextSubjectId)} title={t("chat.openSpace")}>
                        <Folder size={13} aria-hidden />
                        {contextSubjectName}
                      </button>
                      <ChevronRight size={13} className={styles.crumbSep} aria-hidden />
                    </>
                  )}
                  <span className={styles.titleText}>{title}</span>
                </h1>
                <div className={styles.topbarActions}>
                  <button
                    className={cx(styles.iconButton, memoryOpen && styles.iconButtonOn)}
                    onClick={() => (memoryOpen ? setMemoryOpen(false) : openMemories())}
                    aria-expanded={memoryOpen}
                    aria-label={t("chat.memories")}
                    title={t("chat.memories")}
                  >
                    <Brain size={16} aria-hidden />
                  </button>
                </div>
              </header>
            {thread && (thread.messages.length > 0 || !thread.loading) ? (
              thread.error && thread.messages.length === 0 ? (
                <div className={styles.center}>
                  <p className={styles.loadError}>{errorText(thread.error, t, lang)}</p>
                  <button className={styles.textButton} onClick={() => void chat.loadConversation(chat.activeId!)}>
                    <RotateCcw size={13} aria-hidden />
                    {t("common.reload")}
                  </button>
                </div>
              ) : thread.messages.length === 0 ? (
                <div className={styles.center}>
                  <p className={styles.muted}>{t("chat.emptyConversation")}</p>
                </div>
              ) : (
                <MessageList
                  conversationId={chat.activeId}
                  messages={thread.messages}
                  contextSummary={thread.contextSummary}
                  problems={problemsById}
                  memoriesById={memoriesById}
                  conversationSubjectId={chat.activeConversation?.subjectId ?? null}
                  subjectNames={subjectNames}
                  phase={phase}
                  followNonce={chat.followNonceFor(chat.activeId)}
                  showNav
                  onRegenerate={() => void chat.regenerate(chat.activeId!)}
                  onStartExercise={(problemId) => void chat.startExercise(problemId)}
                  onOpenMemories={openMemories}
                  onDecideTool={(approvalId, allow) => void chat.decideTool(approvalId, allow)}
                  onSendText={(text) => chat.sendTo(chat.activeId!, text)}
                  onOpenCitation={openCitationPreview}
                  onOpenWeakPoints={chat.activeConversation?.subjectId ? () => {
                    const subjectId = chat.activeConversation?.subjectId;
                    if (!subjectId) return;
                    try {
                      localStorage.setItem(`knowgap.space.panel.v1:${API_BASE_URL}:${subjectId}`, JSON.stringify({ mode: "graph" }));
                    } catch { /* 面板打不开时仍进入空间 */ }
                    openSpace(subjectId);
                  } : undefined}
                />
              )
            ) : (
              <div className={styles.center}>
                <p className={styles.muted}>{t("chat.loadingConversation")}</p>
              </div>
            )}

            <div className={styles.dock}>
              {modelBanner}
              {failureBar}
                  <Composer
                    conversationId={chat.activeId}
                    acceptUnscoped
                    messages={thread?.messages}
                    generalChat={chat.activeConversation?.kind === "chat"}
                    value={chat.draft}
                    onChange={chat.setDraft}
                    quote={chat.quoteFor(chat.draftKey)}
                    onQuote={(text) => chat.setQuoteFor(chat.draftKey, text)}
                    onClearQuote={() => chat.clearQuote(chat.draftKey)}
                    onSend={(source) => void chat.sendMessage(undefined, source === "manual" ? chat.mode : null, source === "manual")}
                    onStop={() => chat.activeId && void chat.stop(chat.activeId)}
                    onRevise={() => chat.activeId ? chat.reviseTo(chat.activeId, chat.draft, chat.mode) : undefined}
                    phase={phase}
                    busy={chat.creating}
                    problems={chat.problems}
                    onStartExercise={(problemId) => void chat.startExercise(problemId)}
                    autoFocusKey={chat.activeId}
                    modelKey={chat.modelKeyFor(chat.activeId)}
                    onModelKeyChange={(key) => chat.setConversationModel(chat.activeId, key)}
                    mode={chat.mode}
                    onModeChange={chat.setMode}
                  />
            </div>
            </div>
            {citationPreview?.conversationId === chat.activeId && (
              <MaterialPreviewPanel
                citation={citationPreview.request}
                initialPage={citationPreview.request.page}
                quote={citationPreview.request.excerpt}
                onClose={() => setCitationPreview(null)}
              />
            )}
          </div>
        ) : (
          <div className={cx(styles.home, todayStyles.homeViewport)}>
            {!sidebarOpen && (
              <button className={cx(styles.iconButton, styles.floatingToggle)} onClick={() => setSidebarOpen(true)} aria-label={t("sidebar.expand")} title={t("sidebar.expand")}>
                <PanelLeftOpen size={16} />
              </button>
            )}
            <div className={styles.homeTopRight}>
              {!sidebarOpen && <UpdateIndicator busy={generatingIds.length > 0} />}
              <button
                type="button"
                className={cx(styles.iconButton, memoryOpen && styles.iconButtonOn)}
                onClick={() => (memoryOpen ? setMemoryOpen(false) : openMemories())}
                aria-label={t("chat.memories")}
                title={t("chat.memories")}
              >
                <Brain size={15} aria-hidden />
              </button>
            </div>

            <div className={cx(styles.homeInner, todayStyles.homeContent)}>
              <div className={styles.heroHead}>
                <div className={styles.brandLine}>
                  <BrandMark size={24} />
                  <BrandWordmark width={116} />
                </div>
                <h2 className={styles.greeting}>
                  <span>{greeting(t, user.displayName)}</span>
                </h2>
              </div>

              {modelBanner}
              {failureBar}
              <Composer
                hero
                acceptUnscoped
                value={chat.draft}
                onChange={chat.setDraft}
                quote={chat.quoteFor(chat.draftKey)}
                onQuote={(text) => chat.setQuoteFor(chat.draftKey, text)}
                onClearQuote={() => chat.clearQuote(chat.draftKey)}
                modelKey={chat.pendingModelKey}
                onModelKeyChange={(key) => chat.setConversationModel(null, key)}
                onSend={async (source) => {
                  const spaceId = chat.draftSubjectId;
                  const ok = await chat.sendMessage(undefined, source === "manual" ? chat.mode : null, source === "manual");
                  if (ok && spaceId) setView({ type: "subject", id: spaceId });
                }}
                onStop={() => undefined}
                phase={null}
                busy={chat.creating}
                problems={chat.problems}
                ensureConversation={chat.ensureUploadConversation}
                onFilesCleared={chat.discardDraftConversation}
                onStartExercise={async (problemId) => {
                  const spaceId = chat.draftSubjectId;
                  const ok = await chat.startExercise(problemId);
                  if (ok && spaceId) setView({ type: "subject", id: spaceId });
                }}
                autoFocusKey="new"
                placeholder={contextSubjectName ? t("chat.homePlaceholderInSpace", { name: contextSubjectName }) : t("chat.homePlaceholder")}
                mode={chat.mode}
                onModeChange={chat.setMode}
              />

              {/* 开始输入后收起下方内容，问候与输入框随之回到视口中央 */}
              <div className={cx(styles.homeBelow, composing && styles.homeBelowHidden)} inert={composing} aria-hidden={composing || undefined}>
              <div className={styles.homeBelowInner}>
              {/* LobeHub 风格：输入框正下方的细长水平快捷条 */}
              <div className={styles.lobeStrip}>
                <div className={styles.stripLeft}>
                  <span className={styles.stripLabel}>{t("chat.quick")}</span>
                  {STARTERS.map(({ icon: Icon, label, hint, color, text }) => (
                    <button
                      key={label}
                      type="button"
                      className={styles.stripItem}
                      title={tx(hint)}
                      onClick={() => {
                        chat.setDraft(tx(text));
                        document.getElementById(COMPOSER_ID)?.focus();
                      }}
                    >
                      <span className={styles.stripIconBadge} style={{ background: color }} aria-hidden>
                        <Icon size={10} />
                      </span>
                      <span>{tx(label)}</span>
                    </button>
                  ))}
                </div>
                <div className={styles.stripRight}>
                  <SubjectPicker
                    subjects={chat.subjects}
                    value={chat.draftSubjectId}
                    onChange={(subjectId) => chat.newChat(subjectId)}
                    onCreate={() => setSpaceDialog({})}
                  />
                </div>
              </div>

              <GettingStarted
                userId={user.id}
                hasSpace={chat.subjects.length > 0}
                onCreateSpace={() => setSpaceDialog({})}
                onExplain={() => {
                  const space = recentSpaces[0];
                  if (space?.mainConversationId) {
                    setView({ type: "subject", id: space.id });
                    void chat.sendTo(space.mainConversationId, tx("用一个具体例子讲清一个核心概念"));
                    return;
                  }
                  setView({ type: "chat" });
                  chat.setDraft(tx("用一个具体例子讲清一个核心概念"));
                  document.getElementById(COMPOSER_ID)?.focus();
                }}
                onQuiz={() => {
                  const space = recentSpaces[0];
                  if (space?.mainConversationId) {
                    setView({ type: "subject", id: space.id });
                    void chat.sendTo(space.mainConversationId, tx("考考我"));
                    return;
                  }
                  chat.setDraft(tx("考考我"));
                  document.getElementById(COMPOSER_ID)?.focus();
                }}
                onSchedule={() => setView({ type: "agenda" })}
                onSheet={() => {
                  const space = recentSpaces[0];
                  if (!space) {
                    setSpaceDialog({});
                    return;
                  }
                  setView({ type: "subject", id: space.id });
                  window.setTimeout(() => {
                    window.dispatchEvent(new CustomEvent(OPEN_SPACE_PANEL_EVENT, {
                      detail: { mode: "cheatsheet", subjectId: space.id },
                    }));
                  }, 60);
                }}
              />
              <TodayPanel
                conversations={chat.conversations}
                recentTopics={recentTopics}
                recentSpaces={recentSpaces}
                reviewTarget={reviewTarget}
                showReview={!chat.draft}
                onReview={() => {
                  if (!reviewTarget) return;
                  chat.setDraft(
                    tx("针对我之前在「{topic}」上的易错点（{summary}），请出 1 道简短的随堂微测题检验我是否已经想通。", { topic: reviewTarget.topic, summary: reviewTarget.summary }),
                  );
                  document.getElementById(COMPOSER_ID)?.focus();
                }}
                onPlanReview={() => {
                  chat.setDraft(tx("让 AI 帮我排这周的复习"));
                  document.getElementById(COMPOSER_ID)?.focus();
                }}
                onOpenConversation={showConversation}
                onOpenSpace={openSpace}
                onOpenSpaces={() => setView({ type: "spaces" })}
              />
              </div>
              </div>
            </div>
          </div>
        )}
      </main>

      {memoryOpen && (
        <>
          {narrow && <button className={cx(styles.backdrop, styles.backdropOpen)} aria-label={t("chat.closeMemories")} onClick={() => setMemoryOpen(false)} />}
          <aside className={styles.drawer}>
            <MemoryDrawer
              memories={chat.memories}
              subjects={chat.subjects}
              contextSubjectId={contextSubjectId}
              loading={chat.memoriesLoading}
              error={chat.memoriesError}
              focusIds={memoryFocus}
              conversationTitles={conversationTitles}
              onClose={() => setMemoryOpen(false)}
              onRefresh={() => void chat.loadMemories()}
              onUpdate={chat.updateMemory}
              onDelete={chat.deleteMemory}
              onOpenConversation={(id) => { showConversation(id); if (narrow) setMemoryOpen(false); }}
              onStartOnboarding={() => {
                setMemoryOpen(false);
                openSettings("profile", "preferences");
              }}
              onOpenNotes={() => {
                setMemoryOpen(false);
                openSettings("profile", "about");
              }}
              onPractice={() => {
                setMemoryOpen(false);
                const space = recentSpaces[0];
                if (space?.mainConversationId) {
                  setView({ type: "subject", id: space.id });
                  void chat.sendTo(space.mainConversationId, tx("用一个具体例子讲清一个核心概念"));
                  return;
                }
                chat.setDraft(tx("用一个具体例子讲清一个核心概念"));
                document.getElementById(COMPOSER_ID)?.focus();
              }}
            />
          </aside>
        </>
      )}

      {helpOpen && (
        <HelpCenter
          desktop={Boolean(window.knowgap)}
          userId={user.id}
          onClose={() => setHelpOpen(false)}
          onTry={(action: HelpAction) => {
            setHelpOpen(false);
            const space = recentSpaces[0];
            const openMain = (text: string) => {
              if (space?.mainConversationId) {
                setView({ type: "subject", id: space.id });
                chat.setDraftFor(space.mainConversationId, text);
                return;
              }
              setView({ type: "chat" });
              chat.setDraft(text);
              window.setTimeout(() => document.getElementById(COMPOSER_ID)?.focus(), 0);
            };
            if (action === "explain") openMain(tx("用一个具体例子讲清一个核心概念"));
            else if (action === "quiz" || action === "select") openMain(action === "quiz" ? tx("考考我") : tx("选中我回复里的一句话，再追问"));
            else if (action === "plan") openMain(tx("先列一个学习计划，再讲第一个概念"));
            else if (action === "agenda" || action === "schedule") setView({ type: "agenda" });
            else if (action === "graph" || action === "sheet") {
              if (!space) { setView({ type: "spaces" }); return; }
              setView({ type: "subject", id: space.id });
              window.setTimeout(() => {
                window.dispatchEvent(new CustomEvent(OPEN_SPACE_PANEL_EVENT, {
                  detail: { mode: action === "graph" ? "graph" : "cheatsheet", subjectId: space.id },
                }));
              }, 60);
            } else if (action === "spotlight") {
              push({ tone: "info", title: quickShortcut
                ? tx("{shortcut} 随时快问", { shortcut: quickShortcut }) : tx("从托盘打开快问") });
            }
          }}
        />
      )}

      {settingsOpen && (
        <SettingsDialog
          source={DATA_SOURCE}
          health={health}
          studentId={user.id}
          user={user}
          initialTab={settingsTab}
          initialGroup={settingsGroup}
          modelSignal={modelSignal}
          modelError={modelError}
          onCheckHealth={() => void checkHealth()}
          onConfigChange={handleConfigChange}
          onRename={onRename}
          onUploadAvatar={onUploadAvatar}
          onRemoveAvatar={onRemoveAvatar}
          onRestartOnboarding={() => startOnboardingChat(true)}
          onClose={() => setSettingsOpen(false)}
        />
      )}
      {settingsSubject && (
        <SpaceSettingsDialog
          key={settingsSubject.id}
          subject={settingsSubject}
          initialTab={spaceDialog?.tab}
          memories={chat.memories}
          subjects={chat.subjects}
          conversationTitles={conversationTitles}
          onClose={() => setSpaceDialog(null)}
          onUpdate={(id, input) => chat.updateSubject(id, input)}
          mainModelKey={settingsSubject.mainConversationId
            ? chat.modelKeyFor(settingsSubject.mainConversationId, settingsSubject.mainModelKey)
            : null}
          onMainModelChange={async (key) => (settingsSubject.mainConversationId
            ? chat.setConversationModel(settingsSubject.mainConversationId, key)
            : false)}
          onDelete={(materials) => deleteSpace(settingsSubject.id, materials)}
          onUpdateMemory={chat.updateMemory}
          onDeleteMemory={chat.deleteMemory}
          onOpenConversation={(id) => {
            setSpaceDialog(null);
            // 本空间的主线或支线：留在学习空间页里打开；别处的对话（比如记忆证据来自普通对话）照常打开
            const found = chat.conversations.find((item) => item.id === id);
            if (found && found.subjectId !== settingsSubject.id) return showConversation(id);
            rememberSpacePanel(settingsSubject.id, id === settingsSubject.mainConversationId ? null : id);
            setView({ type: "subject", id: settingsSubject.id });
          }}
          onPractice={settingsSubject.mainConversationId ? (memory) => {
            const mainId = settingsSubject.mainConversationId!;
            setSpaceDialog(null);
            setView({ type: "subject", id: settingsSubject.id });
            void chat.sendTo(mainId, tx("针对我之前在「{topic}」上的薄弱点（{summary}），请开启一个巩固支线，带我彻底搞懂并做一道题验证。", { topic: memory.topic, summary: memory.summary }));
          } : undefined}
        />
      )}
      {spaceDialog && !spaceDialog.editId && (
        <CreateSpaceDialog
          onClose={() => setSpaceDialog(null)}
          onCreate={async (input: SpaceInput & { name: string }, files: File[]) => {
            const subject = await chat.createSubject(input);
            if (!subject) return false;
            if (files.length) {
              // 不等解析：空间先建好，资料在后台传，新空间打开时右侧直接显示资料库和进度
              uploadQueue.enqueue(files, subject.id);
              try {
                localStorage.setItem(`knowgap.space.panel.v1:${API_BASE_URL}:${subject.id}`, JSON.stringify({ mode: "info", section: "files" }));
              } catch { /* 记不住面板也不影响上传 */ }
            }
            requestOutline(subject);
            setView({ type: "subject", id: subject.id });
            return true;
          }}
        />
      )}
      <Toaster toasts={toasts} onDismiss={dismiss} />
      {!appBlocked && <TaskComposer subjects={chat.subjects} />}
    </div>
    </SpaceOutlineMaterialCount.Provider>
  );
}

export function ChatApp() {
  const auth = useAuth();
  if (DATA_SOURCE === "api" && auth.status !== "ready") {
    return <StartupStatus error={auth.status === "error" ? auth.error : ""} onRetry={() => void auth.retry()} />;
  }
  if (!auth.user) return null;
  return (
    <AuthenticatedChat
      key={auth.user.id}
      user={auth.user}
      onRename={auth.rename}
      onUploadAvatar={auth.uploadAvatar}
      onRemoveAvatar={auth.removeAvatar}
    />
  );
}
