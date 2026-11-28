import { localeOf, translate, type Language } from "@/lib/i18n";

export function formatRelativeTime(iso: string, lang: Language = "zh", now: number = Date.now()): string {
  const time = new Date(iso).getTime();
  if (Number.isNaN(time)) return "";
  const diff = Math.max(0, now - time);
  const minute = 60_000;
  if (diff < minute) return translate(lang, "time.justNow");
  if (diff < 60 * minute) return translate(lang, "time.minutesAgo", { count: Math.floor(diff / minute) });
  const date = new Date(time);
  const sameDay = new Date(now).toDateString() === date.toDateString();
  const hhmm = date.toLocaleTimeString(localeOf(lang), { hour: "2-digit", minute: "2-digit", hourCycle: "h23" });
  if (sameDay) return translate(lang, "time.today", { time: hhmm });
  const day = new Intl.DateTimeFormat(localeOf(lang), { month: "short", day: "numeric" }).format(date);
  return translate(lang, "time.dateTime", { date: day, time: hhmm });
}
