"use client";

import { useI18n } from "@/components/LanguageProvider";
import styles from "./WidgetSkeleton.module.css";

const CANVAS_TYPES = new Set(["visual", "image_annotator", "code_playground", "run_code"]);
const GRID_TYPES = new Set(["comparison_matrix", "circuit_netlist", "step_simulator"]);

export function WidgetSkeleton({ type, height }: { type?: string; height: number }) {
  const { tx } = useI18n();
  return (
    <div className={styles.card} style={{ minHeight: height - 32 }} role="status">
      <span className="sr-only">{tx("正在流式构建可交互学习微件…")}</span>
      <div className={styles.title} aria-hidden />
      {CANVAS_TYPES.has(type ?? "") ? <div className={styles.canvas} aria-hidden /> : (
        <div className={GRID_TYPES.has(type ?? "") ? styles.grid : styles.list} aria-hidden>
          {Array.from({ length: height > 350 ? 6 : 3 }, (_, index) => <div key={index} />)}
        </div>
      )}
    </div>
  );
}
