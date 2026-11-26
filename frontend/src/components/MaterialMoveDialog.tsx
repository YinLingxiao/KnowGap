"use client";

import { useState } from "react";
import { toApiError } from "@/lib/api/errors";
import type { Subject } from "@/lib/chat/types";
import { errorText } from "@/lib/i18n/errors";
import type { CourseMaterial } from "@/lib/types";
import { useI18n } from "./LanguageProvider";
import { EditorDialog } from "./settings/EditorDialog";
import { Button } from "./ui/Button";

interface MaterialMoveDialogProps {
  material: CourseMaterial;
  subjects: ReadonlyArray<Pick<Subject, "id" | "name">>;
  onMove: (subjectId: string | null) => Promise<void>;
  onClose: () => void;
}

export function MaterialMoveDialog({ material, subjects, onMove, onClose }: MaterialMoveDialogProps) {
  const { t, tx, lang } = useI18n();
  const [moving, setMoving] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const targets = [
    { id: null, name: tx("通用资料") },
    ...subjects,
  ].filter((target) => target.id !== material.subjectId);

  async function move(subjectId: string | null) {
    setMoving(true);
    setError(null);
    try {
      await onMove(subjectId);
      onClose();
    } catch (failure) {
      setError(errorText(toApiError(failure), t, lang));
    } finally {
      setMoving(false);
    }
  }

  return (
    <EditorDialog open title={t("materials.moveTitle", { title: material.title })} onClose={onClose}>
      {targets.map((target) => (
        <Button key={target.id ?? ""} disabled={moving} onClick={() => void move(target.id)}>{target.name}</Button>
      ))}
      {error && <p role="alert">{error}</p>}
    </EditorDialog>
  );
}
