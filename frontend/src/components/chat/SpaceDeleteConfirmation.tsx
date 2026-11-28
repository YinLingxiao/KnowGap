"use client";

import { useId, useState } from "react";
import { useI18n } from "@/components/LanguageProvider";
import type { SpaceMaterialDisposition } from "@/lib/chat/types";
import styles from "./SpaceDeleteConfirmation.module.css";

interface SpaceDeleteConfirmationProps {
  materialCount: number;
  warning: string;
  className: string;
  label?: string;
  buttonsClassName?: string;
  cancelClassName?: string;
  dangerClassName: string;
  confirmLabel?: string;
  onCancel: () => void;
  onDelete: (materials?: SpaceMaterialDisposition) => Promise<boolean>;
}

export function SpaceDeleteConfirmation({
  materialCount, warning, className, label, buttonsClassName, cancelClassName, dangerClassName, confirmLabel, onCancel, onDelete,
}: SpaceDeleteConfirmationProps) {
  const { t } = useI18n();
  const choiceName = useId();
  const [materials, setMaterials] = useState<SpaceMaterialDisposition>("general");
  const [deleting, setDeleting] = useState(false);
  const hasMaterials = materialCount > 0;

  async function confirm() {
    setDeleting(true);
    try {
      if (await onDelete(hasMaterials ? materials : undefined)) onCancel();
    } finally {
      setDeleting(false);
    }
  }

  return (
    <div className={className} role="group" aria-label={label ?? t("space.deleteSpace")}>
      <span>{warning}</span>
      {hasMaterials && (
        <fieldset className={styles.choices} disabled={deleting}>
          <legend>{t("space.materialDisposition")}</legend>
          <label>
            <input type="radio" name={choiceName} checked={materials === "general"} onChange={() => setMaterials("general")} />
            {t("space.materialsToGeneral")}
          </label>
          <label>
            <input type="radio" name={choiceName} checked={materials === "delete"} onChange={() => setMaterials("delete")} />
            {t("space.deleteMaterials")}
          </label>
        </fieldset>
      )}
      <div className={buttonsClassName}>
        <button type="button" disabled={deleting} className={cancelClassName} onClick={onCancel}>{t("common.cancel")}</button>
        <button type="button" disabled={deleting} className={dangerClassName} onClick={confirm}>
          {deleting ? t("common.processing") : (confirmLabel ?? t("common.delete"))}
        </button>
      </div>
    </div>
  );
}
