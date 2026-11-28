"use client";

import { useState } from "react";
import { Milestone } from "lucide-react";
import { useI18n } from "@/components/LanguageProvider";
import { AGENDA_CHANGED_EVENT } from "@/lib/agenda/types";
import { chatApi } from "@/lib/chat/api";
import type { RouteDecision, RouteDraft, RouteItem } from "@/lib/chat/types";
import { localeOf } from "@/lib/i18n";
import agenda from "./AgendaToolCard.module.css";
import styles from "./ReviewProposalCard.module.css";

const adjustmentLabels = {
  mastery_changed: "route.masteryChanged",
  milestone_missed: "route.milestoneMissed",
} as const;

const suggestionLabels = {
  prerequisite: "route.keepPrerequisite",
  weak: "route.keepWeak",
  optional_review: "route.optionalReview",
  leaf: "route.optionalLeaf",
} as const;

const decisionLabels = {
  accepted: "route.accepted",
  rejected: "route.rejected",
} as const;

export function RouteDraftCard({ conversationId, messageId, draft, disabled }: {
  conversationId: string;
  messageId: string;
  draft: RouteDraft;
  disabled: boolean;
}) {
  const { lang, t } = useI18n();
  const [saved, setSaved] = useState<RouteDraft | null>(null);
  const [target, setTarget] = useState<string | null>(null);
  const [saving, setSaving] = useState(false);
  const [failed, setFailed] = useState(false);
  const card = saved && saved.revision > draft.revision ? saved : draft;
  const open = card.status === "draft";
  const locked = disabled || saving;
  const dateFormat = new Intl.DateTimeFormat(localeOf(lang), {
    year: "numeric", month: "short", day: "numeric", timeZone: "UTC",
  });
  const title = t(open ? card.adjustmentReasons.length ? "route.adjustment" : "route.draft" : "route.confirmed");

  const save = async (decision: RouteDecision) => {
    if (!open || locked) return;
    setSaving(true);
    setFailed(false);
    try {
      const result = await chatApi.decideRouteDraft(conversationId, messageId, decision);
      setSaved(result);
      if (decision.action === "target") setTarget(null);
      if (result.status === "confirmed") window.dispatchEvent(new Event(AGENDA_CHANGED_EVENT));
    } catch {
      setFailed(true);
    } finally {
      setSaving(false);
    }
  };

  const renderPoint = (item: RouteItem) => (
    <div className={styles.detail} key={item.knowledgeId}>
      <span><strong>{item.name}</strong>{" · "}{t(item.activity === "learn" ? "route.learn" : "route.review")}
        {" · "}{t("route.minutes", { count: item.minutes })}</span>
      <span className={styles.reason}>
        {t(item.activity === "review" ? "route.recall" : "route.explain")}
        {" · "}{item.activity === "review" ? t("route.reviewBasis")
          : item.prerequisites.length ? t("route.after", { names: item.prerequisites.join(" · ") })
          : item.level === "unmastered" ? t("route.keepWeak") : t("route.noPrerequisites")}
        {item.compressed && <>{" · "}{t("route.compressed")}</>}
      </span>
    </div>
  );

  return (
    <section className={agenda.card} aria-label={title} aria-busy={saving || undefined}>
      <div className={agenda.head}><Milestone size={15} aria-hidden />{title}</div>
      <div className={styles.reason}>
        {t("route.target")}{" "}<time dateTime={card.targetDate}>{dateFormat.format(new Date(card.targetDate))}</time>
        {" · "}{t("route.daily", { count: card.dailyMinutes })}{" · "}{t("route.total", { count: card.totalMinutes })}
      </div>
      {card.adjustmentReasons.map((reason) => <div className={styles.reason} key={reason}>{t(adjustmentLabels[reason])}</div>)}
      {card.milestones.length > 0 && (
        <ol className={styles.items}>
          {card.milestones.map((milestone) => (
            <li key={milestone.number} className={styles.detail}>
              <strong>{t("route.milestone", { count: milestone.number })}{" · "}
                <time dateTime={milestone.date}>{dateFormat.format(new Date(milestone.date))}</time>
                {" · "}{t("route.minutes", { count: milestone.minutes })}
              </strong>
              {milestone.items.map(renderPoint)}
            </li>
          ))}
        </ol>
      )}
      {card.shortfallMinutes > 0 && (
        <div className={styles.missed}>
          {t("route.shortfall", { count: card.shortfallMinutes })}
          {card.unscheduled.length > 0 && <div>{t("route.unscheduled", { names: card.unscheduled.map((item) => item.name).join(" · ") })}</div>}
        </div>
      )}
      {card.suggestions.length > 0 && (
        <ul className={styles.items} aria-label={t("route.tradeoffs")}>
          {card.suggestions.map((item) => (
            <li key={item.knowledgeId} className={styles.detail}>
              <strong>{t(item.kind === "compress" ? "route.compress" : "route.drop", { name: item.name })}</strong>
              <span className={styles.reason}>
                {t(suggestionLabels[item.reason])}{" · "}{t("route.saves", { count: item.savedMinutes })}
                {item.decision !== "pending" && <>{" · "}{t(decisionLabels[item.decision])}</>}
              </span>
              {open && <div className={styles.actions}>
                <button type="button" aria-label={t("route.acceptFor", { name: item.name })}
                  disabled={locked || item.decision === "accepted"} onClick={() => void save({
                    action: "tradeoff", revision: card.revision, knowledgeId: item.knowledgeId, accept: true,
                  })}>{t("route.accept")}</button>
                <button type="button" aria-label={t("route.rejectFor", { name: item.name })}
                  disabled={locked || item.decision === "rejected"} onClick={() => void save({
                    action: "tradeoff", revision: card.revision, knowledgeId: item.knowledgeId, accept: false,
                  })}>{t("route.reject")}</button>
              </div>}
            </li>
          ))}
        </ul>
      )}
      {open && (
        <form className={styles.actions} onSubmit={(event) => {
          event.preventDefault();
          void save({ action: "target", revision: card.revision, targetDate: target ?? card.targetDate });
        }}>
          <input type="date" aria-label={t("route.target")} required disabled={locked}
            value={target ?? card.targetDate} onChange={(event) => setTarget(event.currentTarget.value)} />
          <button type="submit" disabled={locked || target === ""}>{t("route.changeDate")}</button>
          <button type="button" className={styles.primary} disabled={locked || card.shortfallMinutes > 0
            || (target !== null && target !== card.targetDate)}
            onClick={() => void save({ action: "confirm", revision: card.revision })}>{t("route.confirm")}</button>
        </form>
      )}
      {failed && <div className={styles.missed} role="alert">{t("route.error")}</div>}
    </section>
  );
}
