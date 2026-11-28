"use client";

import { createContext, useContext, useEffect, useId, useRef, useState } from "react";
import { ChevronRight, ListTree } from "lucide-react";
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

export function SpaceOutlineCard({ data, streaming = false }: { data: Record<string, unknown>; streaming?: boolean }) {
  const conversationId = useWidgetScope();
  if (!conversationId || data.conversation_id !== conversationId || typeof data.subject_id !== "string"
      || typeof data.revision !== "number" || !Array.isArray(data.chapters)) return null;
  return <OutlineActions saved={mapSpaceOutline(data)} streaming={streaming} />;
}

function OutlineActions({ saved, streaming }: { saved: SpaceOutline; streaming: boolean }) {
  const { t, lang } = useI18n();
  const materialCount = useContext(SpaceOutlineMaterialCount);
  const [updated, setUpdated] = useState<SpaceOutline | null>(null);
  const draft = updated && updated.revision > saved.revision ? updated : saved;
  const [editing, setEditing] = useState<{ id: string; name: string } | null>(null);
  const [expanded, setExpanded] = useState(false);
  const panelId = useId();
  const [busy, setBusy] = useState(false);
  const [failed, setFailed] = useState(false);
  const waiting = useRef<(() => void) | null>(null);
  useEffect(() => () => waiting.current?.(), []);

  const open = expanded && !streaming;
  const locked = streaming || editing !== null;
  const chapters = streaming
    ? draft.chapters.filter((chapter) => typeof chapter?.title === "string" && chapter.title.trim())
    : draft.chapters;
  const points = chapters.reduce((count, chapter) => {
    if (!streaming) return count + chapter.points.length;
    if (!Array.isArray(chapter.points)) return count;
    return count + chapter.points.filter((point) => typeof point?.id === "string" && point.id.trim()).length;
  }, 0);

  const update = (edit?: OutlineEdit) => {
    if (streaming || busy || draft.confirmed) return;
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
      <div>
        <header className={base.cardHead}>
          <button type="button" className={styles.toggle}
            aria-expanded={open} aria-controls={panelId} aria-disabled={locked || undefined}
            onPointerDown={(event) => { if (editing) event.preventDefault(); }}
            onClick={() => { if (!locked) setExpanded((value) => !value); }}>
            <span className={base.cardKind}>
              <span className={base.kindIcon}><ListTree size={14} aria-hidden /></span>
              <strong>{t("outline.title")}</strong>
              {!draft.basedOnMaterials && (!streaming || draft.basedOnMaterials === false)
                && <span className={base.cardAside}>{t("outline.general")}</span>}
            </span>
            <span className={styles.summaryRow}>
              <span>{t("outline.summary", { chapters: chapters.length, points })}</span>
              <span className={styles.toggleLabel}>
                {t(open ? "outline.collapse" : "outline.expand")}
                <ChevronRight size={13} className={styles.chevron} aria-hidden />
              </span>
            </span>
          </button>
        </header>
        <div id={panelId} className={cx(styles.panel, open && styles.panelOpen)} aria-hidden={!open} inert={!open}>
          <div className={styles.panelClip}>
            {!streaming && (
              <div className={styles.chapters}>
                {chapters.map((chapter, index) => (
                  <div className={styles.chapter} key={index}>
                    <h4>{chapter.title}</h4>
                    <ul>
                      {chapter.points.map((point) => (
                        <li className={styles.point} key={point.id}>
                          <div className={styles.pointHeading}>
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
                            {!draft.confirmed && (
                              <div className={styles.pointActions}>
                                <button type="button" className={base.textAction} disabled={busy || Boolean(editing)}
                                  aria-label={t("outline.renamePoint", { name: point.name })}
                                  onClick={() => setEditing({ id: point.id, name: point.name })}>{t("outline.rename")}</button>
                                <button type="button" className={base.textAction} disabled={busy || Boolean(editing)}
                                  aria-label={t("outline.deletePoint", { name: point.name })}
                                  onClick={() => update({ action: "delete", pointId: point.id })}>{t("common.delete")}</button>
                              </div>
                            )}
                          </div>
                          <p>{point.description}</p>
                          {point.source && <small>{point.source.title}</small>}
                        </li>
                      ))}
                    </ul>
                  </div>
                ))}
              </div>
            )}
          </div>
        </div>
      </div>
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
              disabled={busy || locked || !chapters.length}
              onClick={() => update({ action: "confirm" })}>{t("outline.confirm")}</button>
            <button type="button" className={base.ctrlBtn} disabled={busy || locked} onClick={() => update()}>
              {t(!draft.basedOnMaterials && materialCount > 0 ? "outline.regenerateWithMaterials" : "outline.regenerate")}
            </button>
          </>
        )}
      </footer>
    </section>
  );
}
