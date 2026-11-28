"use client";

import { useEffect, useRef, useState } from "react";
import { MoreHorizontal, Pencil, FolderInput, Trash2 } from "lucide-react";
import { useI18n } from "@/components/LanguageProvider";
import styles from "./folders.module.css";

interface FolderActionsProps {
  name: string;
  disabled?: boolean;
  onRename: () => void;
  onMove: () => void;
  onDelete: () => void;
}

/** 文件夹行右侧的「…」菜单：重命名、移动、删除。 */
export function FolderActions({ name, disabled = false, onRename, onMove, onDelete }: FolderActionsProps) {
  const { t } = useI18n();
  const [open, setOpen] = useState(false);
  const anchor = useRef<HTMLSpanElement>(null);

  useEffect(() => {
    if (!open) return;
    const onDown = (event: MouseEvent) => {
      if (!anchor.current?.contains(event.target as Node)) setOpen(false);
    };
    const onKey = (event: KeyboardEvent) => {
      if (event.key === "Escape") setOpen(false);
    };
    document.addEventListener("mousedown", onDown);
    document.addEventListener("keydown", onKey);
    return () => {
      document.removeEventListener("mousedown", onDown);
      document.removeEventListener("keydown", onKey);
    };
  }, [open]);

  const choose = (action: () => void) => {
    setOpen(false);
    action();
  };

  return (
    <span className={styles.menuAnchor} ref={anchor}>
      <button
        type="button"
        className={styles.menuTrigger}
        aria-label={t("materials.folderActions", { name })}
        aria-haspopup="menu"
        aria-expanded={open}
        disabled={disabled}
        onClick={() => setOpen((current) => !current)}
      >
        <MoreHorizontal size={14} aria-hidden />
      </button>
      {open && (
        <div className={styles.menu} role="menu">
          <button type="button" role="menuitem" className={styles.menuItem} onClick={() => choose(onRename)}>
            <Pencil size={12} aria-hidden />
            <span>{t("materials.renameFolder")}</span>
          </button>
          <button type="button" role="menuitem" className={styles.menuItem} onClick={() => choose(onMove)}>
            <FolderInput size={12} aria-hidden />
            <span>{t("materials.moveFolder")}</span>
          </button>
          <button type="button" role="menuitem" className={`${styles.menuItem} ${styles.menuItemDanger}`}
            onClick={() => choose(onDelete)}>
            <Trash2 size={12} aria-hidden />
            <span>{t("materials.deleteFolder")}</span>
          </button>
        </div>
      )}
    </span>
  );
}
