"use client";

import { useEffect, useMemo, useState } from "react";
import { PanelLeftOpen } from "lucide-react";
import { useI18n } from "@/components/LanguageProvider";
import { chatApi } from "@/lib/chat/api";
import { studiedLabel } from "@/lib/chat/space";
import type { LearningActivity, Subject } from "@/lib/chat/types";
import { cx } from "@/lib/cx";
import { localeOf } from "@/lib/i18n";
import { SpaceIcon } from "../chat/SpaceIcon";
import spaceStyles from "../chat/SpacesPage.module.css";
import styles from "./LearnHome.module.css";

const WEEKS = 26;
const DAYS = WEEKS * 7;

interface LearnHomeProps {
  displayName: string;
  subjects: Subject[];
  sidebarOpen: boolean;
  onOpenSidebar: () => void;
  onOpenSpace: (id: string) => void;
}

function dateKey(date: Date): string {
  const month = String(date.getMonth() + 1).padStart(2, "0");
  const day = String(date.getDate()).padStart(2, "0");
  return `${date.getFullYear()}-${month}-${day}`;
}

function levelClass(count: number): string {
  if (count >= 11) return styles.level4;
  if (count >= 6) return styles.level3;
  if (count >= 3) return styles.level2;
  if (count >= 1) return styles.level1;
  return styles.level0;
}

function lastStudied(subject: Subject): number {
  return Date.parse(subject.progress.lastStudiedAt ?? "") || 0;
}

export function LearnHome({ displayName, subjects, sidebarOpen, onOpenSidebar, onOpenSpace }: LearnHomeProps) {
  const { lang, t } = useI18n();
  const locale = localeOf(lang);
  const [today] = useState(() => new Date());
  const [activity, setActivity] = useState<LearningActivity | null>(null);

  useEffect(() => {
    const controller = new AbortController();
    void chatApi.learningActivity(DAYS, today.getTimezoneOffset(), controller.signal).then((result) => {
      if (!controller.signal.aborted) setActivity(result);
    }).catch(() => {
      // Keep the activity figures unavailable when the local service cannot provide them.
    });
    return () => controller.abort();
  }, [today]);

  const calendar = useMemo(() => {
    const formatter = new Intl.DateTimeFormat(locale, { month: "short", day: "numeric" });
    const daysSinceMonday = (today.getDay() + 6) % 7;
    const start = today.getDate() - daysSinceMonday - (WEEKS - 1) * 7;
    return Array.from({ length: DAYS }, (_, index) => {
      const date = new Date(today.getFullYear(), today.getMonth(), start + index, 12);
      return { key: dateKey(date), label: formatter.format(date) };
    });
  }, [locale, today]);

  const counts = new Map(activity?.days.map(({ date, count }) => [date, count]));
  const activeDays = activity?.days.filter(({ count }) => count > 0).length;
  const mastered = subjects.reduce((sum, subject) => sum + subject.progress.mastered, 0);
  const recentSpaces = [...subjects].sort((a, b) => lastStudied(b) - lastStudied(a)).slice(0, 4);
  const stats = [
    { label: t("spaces.title"), value: subjects.length },
    { label: t("learnHome.activeDays"), value: activeDays },
    { label: t("learnHome.totalMessages"), value: activity?.total },
    { label: t("learnHome.mastered"), value: mastered },
  ];
  const numbers = new Intl.NumberFormat(locale);
  const todayKey = dateKey(today);

  return (
    <div className={styles.page}>
      {!sidebarOpen && (
        <button type="button" className={spaceStyles.floatingToggle} onClick={onOpenSidebar}
          aria-label={t("sidebar.expand")} title={t("sidebar.expand")}>
          <PanelLeftOpen size={16} aria-hidden />
        </button>
      )}
      <div className={styles.content}>
        <h1 className={styles.greeting}>{t("learnHome.greeting", { name: displayName })}</h1>
        <dl className={styles.stats}>
          {stats.map(({ label, value }) => (
            <div className={styles.stat} key={label}>
              <dt>{label}</dt>
              <dd>{value === undefined ? "—" : numbers.format(value)}</dd>
            </div>
          ))}
        </dl>

        <figure className={styles.activity} aria-label={t("learnHome.activity")}>
          <div className={styles.heatmap}>
            {calendar.map(({ key, label }) => {
              const count = counts.get(key) ?? 0;
              return (
                <time key={key} dateTime={key}
                  className={cx(styles.cell, levelClass(count), key === todayKey && styles.today)}
                  title={t("learnHome.activityDay", { date: label, count: numbers.format(count) })}
                  aria-current={key === todayKey ? "date" : undefined}
                />
              );
            })}
          </div>
          <figcaption>{t("learnHome.activityNote")}</figcaption>
        </figure>

        {recentSpaces.length > 0 && (
          <section className={styles.recent}>
            <h2>{t("learnHome.recentSpaces")}</h2>
            <div className={styles.spaceGrid}>
              {recentSpaces.map(({ id, name, color, icon, progress }) => (
                <button key={id} type="button" className={styles.space} onClick={() => onOpenSpace(id)}>
                  <span className={styles.spaceIcon} style={{ color }} aria-hidden>
                    <SpaceIcon name={icon} size={17} />
                  </span>
                  <span className={styles.spaceBody}>
                    <span className={styles.spaceName}>{name}</span>
                    <span className={styles.progress}>
                      {studiedLabel(progress.lastStudiedAt, lang, today.getTime())}
                      {progress.openThreads > 0 && t("spaces.cardOpenThreads", { count: progress.openThreads })}
                      {progress.toReview > 0 && t("spaces.cardReview", { count: progress.toReview })}
                    </span>
                  </span>
                </button>
              ))}
            </div>
          </section>
        )}
      </div>
    </div>
  );
}
