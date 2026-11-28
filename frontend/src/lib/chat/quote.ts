/** Markdown 引用块：每行加 `> ` 前缀。 */
export function toQuote(text: string): string {
  return text.split("\n").map((line) => (line.trim() ? `> ${line}` : ">")).join("\n");
}

export function splitLeadingQuote(text: string): { quote: string; body: string } {
  const match = /^(>(?: [^\n]*)?(?:\n>(?: [^\n]*)?)*)(?:\n{2,}|$)/.exec(text);
  return match ? { quote: match[1], body: text.slice(match[0].length) } : { quote: "", body: text };
}
