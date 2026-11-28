"use client";

import { createContext, useContext, useEffect, useRef, useState } from "react";
import { ListTree } from "lucide-react";
import { useI18n } from "@/components/LanguageProvider";
import { uploadQueue } from "@/hooks/useUploads";
import { chatApi, mapSpaceOutline } from "@/lib/chat/api";
import { OUTLINE_CONFIRMED_EVENT, whenOutlineReady } from "@/lib/chat/spaceOutline";
import type { OutlineEdit, SpaceOutline } from "@/lib/chat/types";
import { cx } from "@/lib/cx";
import base from "../LearningWidget.module.css";
import { useWidgetScope } from "./widgetEvents";
import styles from "./SpaceOutlineCard.module.css";

export const SpaceOutlineMaterialCount = createContext(0);

export function SpaceOutlineCard({ data }: { data: Record<string, unknown> }) {
  const conversationId = useWidgetScope();
  if (!conversationId || data.conversation_id !== conversationId || typeof data.subject_id !== "string"
      || typeof data.revision !== "number" || !Array.isArray(data.chapters)) return null;
  return <OutlineActions saved={mapSpaceOutline(data)} />;
}

function OutlineActions({ saved }: { saved: SpaceOutline }) {
  const { t, lang } = useI18n();
  const materialCount = useContext(SpaceOutlineMaterialCount);
  const [updated, setUpdated] = useState<SpaceOutline | null>(null);
  const draft = updated && updated.revision > saved.revision ? updated : saved;
  const [editing, setEditing] = useState<{ id: string; name: string } | null>(null);
  const [busy, setBusy] = useState(false);
  const [failed, setFailed] = useState(false);
  const waiting = useRef<(() => void) | null>(null);
  useEffect(() => () => waiting.current?.(), []);

  const update = (edit?: OutlineEdit) => {
    if (busy || draft.confirmed) return;
    setBusy(true);
    setFailed(false);
    const save = async () => {
      try {
        const result = edit
          ? await chatApi.editSpaceOutline(draft, edit)
          : await chatApi.generateSpaceOutline(draft.subjectId, lang, draft);
        setUpdated(result);
        if (edit?.action === "confirm" && result.confirmationEvent) {
          window.dispatchEvent(new CustomEvent(OUTLINE_CONFIRMED_EVENT, { detail: result.confirmationEvent }));
        }
      } catch {
        setFailed(true);
      } finally {
        setBusy(false);
      }
    };
    if (edit) void save();
    else waiting.current = whenOutlineReady(uploadQueue, draft.subjectId, () => void save());
  };

  const finishRename = () => {
    if (!editing) return;
    const name = editing.name.trim();
    const point = draft.chapters.flatMap((chapter) => chapter.points).find((item) => item.id === editing.id);
    setEditing(null);
    if (name && point && name !== point.name) update({ action: "rename", pointId: editing.id, name });
  };

  return (
    <section className={base.widgetCard} aria-label={t("outline.title")} aria-busy={busy || undefined}>
      <header className={base.cardHead}>
        <div className={base.cardKind}>
          <span className={base.kindIcon}><ListTree size={14} aria-hidden /></span>
          <strong>{t("outline.title")}</strong>
          {!draft.basedOnMaterials && <span className={base.cardAside}>{t("outline.general")}</span>}
        </div>
      </header>
      {draft.chapters.map((chapter, index) => (
        <div className={styles.chapter} key={index}>
          <h4>{chapter.title}</h4>
          <ul>
            {chapter.points.map((point) => (
              <li className={styles.point} key={point.id}>
                <div>
                  {!draft.confirmed && editing?.id === point.id ? (
                    <input
                      aria-label={t("outline.renamePoint", { name: point.name })}
                      autoFocus
                      maxLength={120}
                      value={editing.name}
                      onChange={(event) => setEditing({ id: point.id, name: event.target.value })}
                      onBlur={finishRename}
                      onKeyDown={(event) => {
                        if (event.nativeEvent.isComposing) return;
                        if (event.key === "Enter") event.currentTarget.blur();
                        if (event.key === "Escape") setEditing(null);
                      }}
                    />
                  ) : <strong>{point.name}</strong>}
                  <p>{point.description}</p>
                  {point.source && <small>{point.source.title}</small>}
                </div>
                {!draft.confirmed && (
                  <div className={styles.actions}>
                    <button type="button" className={base.textAction} disabled={busy || Boolean(editing)}
                      aria-label={t("outline.renamePoint", { name: point.name })}
                      onClick={() => setEditing({ id: point.id, name: point.name })}>{t("outline.rename")}</button>
                    <button type="button" className={base.textAction} disabled={busy || Boolean(editing)}
                      aria-label={t("outline.deletePoint", { name: point.name })}
                      onClick={() => update({ action: "delete", pointId: point.id })}>{t("common.delete")}</button>
                  </div>
                )}
              </li>
            ))}
          </ul>
        </div>
      ))}
      {failed && !draft.confirmed && <p className={base.cardSubtitle} role="alert">{t("outline.error")}</p>}
      <footer className={styles.actions}>
        {draft.confirmed ? (
          <span role="status">
            {t("outline.confirmed")}{draft.canGenerateRoute && ` · ${t("outline.routeReady")}`}
            {draft.canGenerateRoute && <span className={base.cardAside}> · {t("route.offer")}</span>}
          </span>
        ) : (
          <>
            <button type="button" className={cx(base.ctrlBtn, base.ctrlBtnPrimary)}
              disabled={busy || Boolean(editing) || !draft.chapters.length}
              onClick={() => update({ action: "confirm" })}>{t("outline.confirm")}</button>
            <button type="button" className={base.ctrlBtn} disabled={busy || Boolean(editing)} onClick={() => update()}>
              {t(!draft.basedOnMaterials && materialCount > 0 ? "outline.regenerateWithMaterials" : "outline.regenerate")}
            </button>
          </>
        )}
      </footer>
    </section>
  );
}
