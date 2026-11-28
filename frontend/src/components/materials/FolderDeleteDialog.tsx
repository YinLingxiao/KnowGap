"use client";

import { useId, useState } from "react";
import { toApiError } from "@/lib/api/errors";
import { errorText } from "@/lib/i18n/errors";
import type { MaterialFolder } from "@/lib/types";
import { useI18n } from "@/components/LanguageProvider";
import { EditorDialog } from "@/components/settings/EditorDialog";
import styles from "./folders.module.css";

interface FolderDeleteDialogProps {
  folder: MaterialFolder;
  materialCount: number;
  onCancel: () => void;
  onDelete: (mode: "lift" | "all") => Promise<void>;
}

/** 删除文件夹：默认把内容移到上一级，也可以连同整棵子树一起删。 */
export function FolderDeleteDialog({ folder, materialCount, onCancel, onDelete }: FolderDeleteDialogProps) {
  const { t, lang } = useI18n();
  const choice = useId();
  const [mode, setMode] = useState<"lift" | "all">("lift");
  const [deleting, setDeleting] = useState(false);
  const [error, setError] = useState<string | null>(null);

  async function confirm() {
    setDeleting(true);
    setError(null);
    try {
      await onDelete(mode);
    } catch (failure) {
      setError(errorText(toApiError(failure), t, lang));
    } finally {
      setDeleting(false);
    }
  }

  return (
    <EditorDialog open title={t("materials.folderDeleteTitle", { name: folder.name })} onClose={onCancel}>
      <fieldset className={styles.choices} disabled={deleting}>
        <legend className={styles.warning}>{t("materials.folderDeleteHint")}</legend>
        <label>
          <input type="radio" name={choice} checked={mode === "lift"} onChange={() => setMode("lift")} />
          {t("materials.folderDeleteLift")}
        </label>
        <label>
          <input type="radio" name={choice} checked={mode === "all"} onChange={() => setMode("all")} />
          {t("materials.folderDeleteAll")}
        </label>
      </fieldset>
      {mode === "all" && (
        <p className={styles.warning} role="alert">
          {t("materials.folderDeleteWarning", { count: materialCount })}
        </p>
      )}
      {error && <p className={styles.warning} role="alert">{error}</p>}
      <div className={styles.buttons}>
        <button type="button" disabled={deleting} onClick={onCancel}>{t("common.cancel")}</button>
        <button type="button" className={styles.danger} disabled={deleting} onClick={() => void confirm()}>
          {deleting ? t("common.processing") : t("common.delete")}
        </button>
      </div>
    </EditorDialog>
  );
}
