"use client";

import { useEffect, useState } from "react";
import { CalendarClock } from "lucide-react";
import { useI18n } from "@/components/LanguageProvider";
import { AGENDA_CHANGED_EVENT } from "@/lib/agenda/types";
import { chatApi } from "@/lib/chat/api";
import type { DailyTaskLayer, DailyTaskPlan } from "@/lib/chat/types";
import { API_BASE_URL } from "@/lib/config";
import agendaStyles from "./AgendaToolCard.module.css";
import styles from "./ReviewProposalCard.module.css";

const layers: Record<DailyTaskLayer, string> = { review: "复习", learn: "学新", apply: "应用", challenge: "挑战" };

export function DailyTasksCard({ subjectId }: { subjectId: string }) {
  const { lang } = useI18n();
  const [plan, setPlan] = useState<DailyTaskPlan | null>(null);

  function receive(next: DailyTaskPlan) {
    setPlan((current) => (
      !current || next.day > current.day || (next.day === current.day && next.revision > current.revision) ? next : current
    ));
  }

  useEffect(() => {
    let active = true;
    let timer: number;
    async function refresh() {
      try {
        const next = await chatApi.getDailyTasks(subjectId, lang);
        if (active) receive(next);
      } catch {
        // The next refresh can recover a temporarily unavailable connection.
      } finally {
        if (active) timer = window.setTimeout(() => void refresh(), 5000);
      }
    }
    void refresh();
    return () => {
      active = false;
      window.clearTimeout(timer);
    };
  }, [subjectId, lang]);

  return plan && <DailyTaskSelection key={plan.day} subjectId={subjectId} plan={plan} receive={receive} />;
}

function loadExclusions(key: string, day: string): string[] {
  try {
    const saved = JSON.parse(localStorage.getItem(key) ?? "null");
    if (saved?.day === day && Array.isArray(saved.ids)) {
      return saved.ids.filter((id: unknown) => typeof id === "string");
    }
  } catch { /* Fall back to selecting the new draft. */ }
  return [];
}

function DailyTaskSelection({ subjectId, plan, receive }: {
  subjectId: string; plan: DailyTaskPlan; receive: (plan: DailyTaskPlan) => void;
}) {
  const { tx } = useI18n();
  const { day, revision } = plan;
  const selectionKey = `knowgap.daily.selection:${API_BASE_URL}:${subjectId}`;
  const [excluded, setExcluded] = useState(() => loadExclusions(selectionKey, day));
  const [saving, setSaving] = useState(false);
  const [failedRevision, setFailedRevision] = useState<number | null>(null);
  const items = plan.items.filter((item) => item.status !== "excluded");
  if (items.length === 0) return null;
  const pending = items.filter((item) => item.status === "pending");
  const selected = pending.filter((item) => !excluded.includes(item.id)).map((item) => item.id);

  function toggle(id: string, checked: boolean) {
    const next = checked ? excluded.filter((previous) => previous !== id) : [...excluded, id];
    setExcluded(next);
    try {
      localStorage.setItem(selectionKey, JSON.stringify({ day, ids: next }));
    } catch { /* The current session can still submit its selection. */ }
  }

  async function confirm() {
    if (saving || !selected.length) return;
    setSaving(true);
    setFailedRevision(null);
    try {
      receive(await chatApi.confirmDailyTasks(subjectId, day, revision, selected));
      window.dispatchEvent(new Event(AGENDA_CHANGED_EVENT));
    } catch {
      setFailedRevision(revision);
    } finally {
      setSaving(false);
    }
  }

  return (
    <section className={agendaStyles.card} aria-label={tx("今日任务")}>
      <div className={agendaStyles.head}><CalendarClock size={15} aria-hidden />{tx("今日任务")}</div>
      <ul className={styles.items}>
        {items.map((item) => {
          const detail = (
            <span className={styles.detail}>
              <strong>{item.title}</strong>
              <span className={agendaStyles.when}>
                {tx(layers[item.layer])} · {tx("{count} 分钟", { count: item.durationMinutes })}
                {item.rescheduleTaskId && <> · {tx("重排建议")}</>}
              </span>
              <span className={styles.reason}>{tx("依据：{basis}", { basis: item.basis })}</span>
              <span className={styles.reason}>{tx("完成标准：{standard}", { standard: item.completionStandard })}</span>
              {item.status === "confirmed" && <span className={styles.reason}>{tx("已加入日程")}</span>}
            </span>
          );
          return (
            <li key={item.id}>
              {item.status === "pending" ? (
                <label className={styles.row}>
                  <input type="checkbox" checked={!excluded.includes(item.id)} disabled={saving}
                    onChange={(event) => toggle(item.id, event.currentTarget.checked)} />
                  {detail}
                </label>
              ) : detail}
            </li>
          );
        })}
      </ul>
      {pending.length > 0 && (
        <div className={styles.actions}>
          <button type="button" className={styles.primary} disabled={saving || !selected.length}
            onClick={() => void confirm()}>{tx("加入日程")}</button>
        </div>
      )}
      {failedRevision === revision && <div className={styles.missed} role="alert">{tx("保存今日任务失败")}</div>}
    </section>
  );
}
