import { translate, type Language } from "@/lib/i18n";

export const SPACE_COLORS = ["#3d6fdb", "#2e8a5c", "#0f766e", "#c2650a", "#a16207", "#c93535", "#be185d", "#7c5cbf"];

/** 摘录只用于一两行预览，去掉 Markdown 记号后直接显示文字 */
export function plainText(markdown: string): string {
  return markdown
    .replace(/```[\s\S]*?```/g, " ")
    .replace(/^\s{0,3}(#{1,6}|[-*+]|\d+\.|>)\s+/gm, "")
    .replace(/[*_`~|]/g, "")
    .replace(/\s+/g, " ")
    .trim();
}

export function studiedLabel(iso: string | null, lang: Language, now = Date.now()): string {
  if (!iso) return translate(lang, "space.studied.notStarted");
  const time = new Date(iso).getTime();
  if (Number.isNaN(time)) return translate(lang, "space.studied.notStarted");
  const days = Math.floor(Math.max(0, now - time) / 86_400_000);
  if (days <= 0) return translate(lang, "space.studied.today");
  if (days === 1) return translate(lang, "space.studied.yesterday");
  return translate(lang, "space.studied.daysAgo", { count: days });
}
