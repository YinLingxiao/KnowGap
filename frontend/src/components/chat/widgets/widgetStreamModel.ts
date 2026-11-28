export type WidgetStreamPhase = "static" | "skeleton" | "revealing" | "complete";

const RESERVED_HEIGHTS: Record<string, number> = {
  step_simulator: 380,
  comparison_matrix: 540,
  micro_quiz: 430,
  code_playground: 520,
  gap: 260,
  image_annotator: 640,
  circuit_netlist: 430,
  visual: 450,
  run_code: 360,
  generate_cheatsheet: 120,
  web_search: 340,
  agenda_add: 220,
  agenda_update: 140,
  space_outline: 150,
};

export function widgetReserveHeight(type?: string): number {
  return type && Object.hasOwn(RESERVED_HEIGHTS, type) ? RESERVED_HEIGHTS[type] : 300;
}

export function nextWidgetStreamPhase(
  phase: WidgetStreamPhase, live: boolean, ready: boolean, settled: boolean,
): WidgetStreamPhase {
  if (phase === "static" && live) return "skeleton";
  if (phase === "skeleton" && ready) return "revealing";
  if (phase === "skeleton" && settled) return "complete";
  if (phase === "revealing" && settled) return "complete";
  return phase;
}

/** Keep a high-water mark until the last block arrives, then use its natural height. */
export function nextWidgetHeight(previous: number | null, measured: number, reserve: number): number {
  const height = Math.ceil(measured);
  return reserve ? Math.max(reserve, previous ?? 0, height) : height;
}
