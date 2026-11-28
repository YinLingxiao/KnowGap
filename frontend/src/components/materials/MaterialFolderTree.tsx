"use client";

import { Folder, House } from "lucide-react";
import type { MaterialFolder } from "@/lib/types";
import { useI18n } from "@/components/LanguageProvider";
import { folderChildren } from "@/lib/materials/folders";
import styles from "./folders.module.css";

interface MaterialFolderTreeProps {
  folders: MaterialFolder[];
  selectedId: string | null;
  onSelect: (folderId: string | null) => void;
  disabledIds?: ReadonlySet<string>;
}

/** 移动对话框里的文件夹树：根目录 + 逐层缩进；不选文件夹就是放到根目录。 */
export function MaterialFolderTree({ folders, selectedId, onSelect, disabledIds }: MaterialFolderTreeProps) {
  const { t } = useI18n();

  const renderLevel = (parentId: string | null, depth: number) => folderChildren(folders, parentId).map((folder) => (
    <div key={folder.id}>
      <button
        type="button"
        className={`${styles.treeButton} ${selectedId === folder.id ? styles.treeButtonOn : ""}`}
        style={{ paddingLeft: `${12 + depth * 16}px` }}
        disabled={disabledIds?.has(folder.id)}
        aria-pressed={selectedId === folder.id}
        onClick={() => onSelect(folder.id)}
      >
        <Folder size={13} className={styles.folderIcon} aria-hidden />
        <span>{folder.name}</span>
      </button>
      {renderLevel(folder.id, depth + 1)}
    </div>
  ));

  return (
    <div className={styles.tree} role="tree" aria-label={t("materials.folderTree")}>
      <button
        type="button"
        className={`${styles.treeButton} ${selectedId === null ? styles.treeButtonOn : ""}`}
        style={{ paddingLeft: "12px" }}
        aria-pressed={selectedId === null}
        onClick={() => onSelect(null)}
      >
        <House size={13} aria-hidden />
        <span>{t("materials.rootFolder")}</span>
      </button>
      {renderLevel(null, 0)}
    </div>
  );
}
