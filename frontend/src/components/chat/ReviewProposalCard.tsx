"use client";

import { useState } from "react";
import { CalendarClock } from "lucide-react";
import { useI18n } from "@/components/LanguageProvider";
import { AGENDA_CHANGED_EVENT } from "@/lib/agenda/types";
import { chatApi } from "@/lib/chat/api";
import type { ReviewProposal, ReviewProposalItem } from "@/lib/chat/types";
import { localeOf } from "@/lib/i18n";
import agendaStyles from "./AgendaToolCard.module.css";
import styles from "./ReviewProposalCard.module.css";

const reasons: Record<ReviewProposalItem["reason"], string> = {
  misconception: "之前记录过相关误区",
  quiz_mistake: "之前的微测答错过",
  mastery: "近期证据显示仍需巩固",
};

export function ReviewProposalCard({ conversationId, messageId, proposal, disabled }: {
  conversationId: string;
  messageId: string;
  proposal: ReviewProposal;
  disabled: boolean;
}) {
  const { lang, tx } = useI18n();
  const [excluded, setExcluded] = useState<string[]>([]);
  const [decision, setDecision] = useState<ReviewProposal | null>(null);
  const [saving, setSaving] = useState(false);
  const [failed, setFailed] = useState(false);
  const locked = disabled || saving;
  const card = proposal.status === "pending" ? decision ?? proposal : proposal;
  const pending = card.status === "pending";
  const items = card.status === "confirmed"
    ? card.items.filter((item) => card.selectedKnowledgeIds.includes(item.knowledgeId))
    : card.items;
  const selected = items.map((item) => item.knowledgeId).filter((id) => !excluded.includes(id));
  const dateFormat = new Intl.DateTimeFormat(localeOf(lang), {
    month: "short", day: "numeric", year: "numeric", timeZone: "UTC",
  });

  const save = async (knowledgeIds: string[] | null) => {
    if (locked) return;
    setSaving(true);
    setFailed(false);
    try {
      const result = await chatApi.decideReviewProposal(conversationId, messageId, knowledgeIds);
      setDecision(result);
      if (result.status === "confirmed") window.dispatchEvent(new Event(AGENDA_CHANGED_EVENT));
    } catch {
      setFailed(true);
    } finally {
      setSaving(false);
    }
  };

  return (
    <section className={agendaStyles.card} aria-label={tx("复习安排")}>
      <div className={agendaStyles.head}><CalendarClock size={15} aria-hidden />{tx("复习安排")}</div>
      <ul className={styles.items}>
        {items.map((item) => {
          const detail = (
            <span className={styles.detail}>
              <strong>{item.knowledgeName}</strong>
              <span className={styles.reason}>
                {item.missed && <span className={styles.missed}>{tx("已错过")} · </span>}
                {tx(reasons[item.reason])}
              </span>
              <span className={agendaStyles.when}>
                <time dateTime={item.scheduledDate}>{dateFormat.format(new Date(item.scheduledDate))}</time>
                {" · "}{tx("{count} 分钟", { count: item.durationMinutes })}
              </span>
            </span>
          );
          return (
            <li key={item.knowledgeId}>
              {pending
                ? <label className={styles.row}>
                    <input type="checkbox" checked={selected.includes(item.knowledgeId)} disabled={locked}
                      onChange={(event) => {
                        const checked = event.currentTarget.checked;
                        setExcluded((current) => checked
                          ? current.filter((id) => id !== item.knowledgeId) : [...current, item.knowledgeId]);
                      }} />
                    {detail}
                  </label>
                : detail}
            </li>
          );
        })}
      </ul>
      {pending
        ? <div className={styles.actions}>
            <button type="button" disabled={locked} onClick={() => void save(null)}>{tx("暂不安排")}</button>
            <button type="button" className={styles.primary} disabled={locked || selected.length === 0}
              onClick={() => void save(selected)}>{tx("加入日程")}</button>
          </div>
        : <div className={styles.reason} role="status">{tx(card.status === "confirmed" ? "已加入日程" : "已暂缓")}</div>}
      {failed && <div className={styles.missed} role="alert">{tx("保存复习安排失败")}</div>}
    </section>
  );
}
