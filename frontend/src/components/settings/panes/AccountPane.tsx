"use client";

import { useEffect, useRef, useState } from "react";
import { Camera, MessageSquarePlus } from "lucide-react";
import { useI18n } from "@/components/LanguageProvider";
import { chatApi } from "@/lib/chat/api";
import { splitEntries } from "@/lib/chat/memoryGroups";
import { cx } from "@/lib/cx";
import { SettingRow } from "../SettingsControls";
import styles from "../Settings.module.css";
import type { AccountPaneProps } from "../types";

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

export function AccountPane({
  user, onRename, onUploadAvatar, onRemoveAvatar, onOpenPreferences, onRestartOnboarding, onClose,
}: AccountPaneProps) {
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
