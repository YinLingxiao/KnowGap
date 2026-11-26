"use client";

import { useId, useState } from "react";
import { useI18n } from "@/components/LanguageProvider";
import type { SpaceMaterialDisposition } from "@/lib/chat/types";
import styles from "./SpaceDeleteConfirmation.module.css";

interface SpaceDeleteConfirmationProps {
  materialCount: number;
  warning: string;
  className: string;
  buttonsClassName?: string;
  dangerClassName: string;
  onCancel: () => void;
  onDelete: (materials?: SpaceMaterialDisposition) => Promise<boolean>;
}

export function SpaceDeleteConfirmation({
  materialCount, warning, className, buttonsClassName, dangerClassName, onCancel, onDelete,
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
    <div className={className} role="group" aria-label={t("space.deleteSpace")}>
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
        <button type="button" disabled={deleting} onClick={onCancel}>{t("common.cancel")}</button>
        <button type="button" disabled={deleting} className={dangerClassName} onClick={() => void confirm()}>
          {t("common.delete")}
        </button>
      </div>
    </div>
  );
}
