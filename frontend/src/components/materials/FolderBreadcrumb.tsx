"use client";

import { useState, type DragEvent } from "react";
import { ChevronRight, House } from "lucide-react";
import type { MaterialFolder } from "@/lib/types";
import { useI18n } from "@/components/LanguageProvider";
import styles from "./folders.module.css";

export const MATERIAL_DRAG_TYPE = "application/x-knowgap-material";

interface FolderBreadcrumbProps {
  path: MaterialFolder[];
  onNavigate: (folderId: string | null) => void;
  onDropItem: (folderId: string | null, event: DragEvent) => void;
}

/** 根目录 > 文件夹 > 子文件夹；每一段都能点，也能接收拖放。 */
export function FolderBreadcrumb({ path, onNavigate, onDropItem }: FolderBreadcrumbProps) {
  const { t } = useI18n();
  const [over, setOver] = useState<string | null | undefined>(undefined);

  const dropProps = (id: string | null) => ({
    onDragOver: (event: DragEvent) => {
      if (!event.dataTransfer.types.includes(MATERIAL_DRAG_TYPE)) return;
      event.preventDefault();
      event.stopPropagation();
      setOver(id);
    },
    onDragLeave: () => setOver((current) => (current === id ? undefined : current)),
    onDrop: (event: DragEvent) => {
      if (!event.dataTransfer.types.includes(MATERIAL_DRAG_TYPE)) return;
      event.preventDefault();
      event.stopPropagation();
      setOver(undefined);
      onDropItem(id, event);
    },
  });

  return (
    <nav className={styles.breadcrumb} aria-label={t("materials.folderPath")}>
      <button
        type="button"
        className={`${styles.crumb} ${path.length === 0 ? styles.crumbCurrent : ""} ${over === null ? styles.dropActive : ""}`}
        onClick={() => onNavigate(null)}
        {...dropProps(null)}
      >
        <House size={12} aria-hidden />
        <span>{t("materials.rootFolder")}</span>
      </button>
      {path.map((folder, index) => (
        <span key={folder.id} className={styles.crumbSep}>
          <ChevronRight size={12} aria-hidden />
          <button
            type="button"
            className={`${styles.crumb} ${index === path.length - 1 ? styles.crumbCurrent : ""} ${over === folder.id ? styles.dropActive : ""}`}
            onClick={() => onNavigate(folder.id)}
            {...dropProps(folder.id)}
          >
            {folder.name}
          </button>
        </span>
      ))}
    </nav>
  );
}
