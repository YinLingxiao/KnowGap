import type { AIConfigStatus } from "@/lib/api/ai-config";
import type { AuthUser } from "@/lib/api/auth";
import type { DataSource } from "@/lib/config";
import type { HealthState } from "@/lib/types";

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

export type ModelSignal =
  | { state: "unknown" }
  | { state: "ok"; at: number }
  | { state: "unavailable"; at: number; detail?: string };

export interface SettingsDialogProps {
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

export type AccountPaneProps = Pick<
  SettingsDialogProps,
  "user" | "onRename" | "onUploadAvatar" | "onRemoveAvatar" | "onRestartOnboarding" | "onClose"
> & {
  onOpenPreferences?: () => void;
};

export type ModelsPaneProps = Pick<
  SettingsDialogProps,
  "source" | "health" | "modelSignal" | "onCheckHealth" | "onConfigChange"
> & {
  modelError: string;
};
