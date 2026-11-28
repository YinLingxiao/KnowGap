import { Brain, Cpu, Settings, Sliders, User } from "lucide-react";
import type { MessageKey } from "@/lib/i18n";
import type { SettingsTab } from "./types";

export const SETTINGS_GROUP_LABELS = {
  appearance: "界面与排版",
  desktop: "桌面",
  updates: "软件更新",
  defaults: "默认对话模型",
  providers: "模型服务商",
  "provider-editor": "服务商编辑",
  "model-catalog": "模型列表",
  "model-create": "手动添加模型",
  "model-editor": "编辑模型参数",
  service: "服务模型分工",
  roles: "模型角色",
  vision: "视觉参数",
  "model-options": "可选功能",
  search: "联网搜索",
  about: "关于我",
  "memory-tools": "记忆管理",
  preferences: "学习偏好",
  goals: "目标与习惯",
  review: "复盘与证据",
  identity: "本机账号",
  usage: "用量",
  data: "本机数据",
  permissions: "运行权限与工作区",
  custom: "自定义技能",
  "skill-editor": "技能草稿",
  system: "系统文件技能",
  "system-read": "读文件",
  "system-make": "做文件",
  teaching: "核心教学技能",
} as const;

export type SettingsGroupId = keyof typeof SETTINGS_GROUP_LABELS;

export const SETTINGS_PAGES: ReadonlyArray<{
  id: SettingsTab;
  label: MessageKey;
  description: MessageKey;
  icon: typeof Settings;
  groups: readonly SettingsGroupId[];
}> = [
  { id: "general", label: "settings.page.general", description: "settings.page.generalDesc", icon: Settings,
    groups: ["appearance", "desktop", "updates"] },
  { id: "models", label: "settings.page.models", description: "settings.page.modelsDesc", icon: Cpu,
    groups: ["defaults", "providers", "provider-editor", "model-catalog", "model-create", "model-editor", "service",
      "roles", "vision", "model-options", "search"] },
  { id: "profile", label: "settings.page.profile", description: "settings.page.profileDesc", icon: Brain,
    groups: ["about", "memory-tools", "preferences", "goals", "review"] },
  { id: "account", label: "settings.page.account", description: "settings.page.accountDesc", icon: User,
    groups: ["identity", "usage", "data"] },
  { id: "advanced", label: "settings.page.advanced", description: "settings.page.advancedDesc", icon: Sliders,
    groups: ["permissions", "custom", "skill-editor", "system", "system-read", "system-make", "teaching"] },
];
