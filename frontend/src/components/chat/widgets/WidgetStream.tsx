"use client";

import { useEffect, useLayoutEffect, useRef, useState, type ReactNode } from "react";
import { WidgetSkeleton } from "./WidgetSkeleton";
import { nextWidgetHeight, nextWidgetStreamPhase, widgetReserveHeight, type WidgetStreamPhase } from "./widgetStreamModel";
import styles from "./WidgetStream.module.css";

function milliseconds(value: string): number {
  const time = Number.parseFloat(value);
  return Number.isFinite(time) ? time * (value.trim().endsWith("ms") ? 1 : 1000) : 0;
}

function reducedMotion(): boolean {
  return document.documentElement.dataset.motion === "reduced"
    || Boolean(window.matchMedia?.("(prefers-reduced-motion: reduce)").matches);
}

export function WidgetStream({ type, live, ready, settled = !live, confirm = true, inert, preview, children }: {
  type?: string;
  live: boolean;
  ready: boolean;
  settled?: boolean;
  confirm?: boolean;
  inert?: boolean;
  /** A compact preview can replace the placeholder as soon as its data arrives. */
  preview?: ReactNode;
  children: ReactNode;
}) {
  const estimate = widgetReserveHeight(type);
  const [phase, setPhase] = useState<WidgetStreamPhase>(live ? "skeleton" : "static");
  const [height, setHeight] = useState<number | null>(live ? estimate : null);
  const frame = useRef<HTMLDivElement>(null);
  const inner = useRef<HTMLDivElement>(null);
  const next = nextWidgetStreamPhase(phase, live, ready, settled);
  const sized = height !== null;

  useEffect(() => {
    if (next === phase) return;
    if (phase === "revealing" && next === "complete" && frame.current && !reducedMotion()) {
      // Let the last group finish fading in before the completion outline starts.
      const duration = milliseconds(getComputedStyle(frame.current).getPropertyValue("--t-hover"));
      const timer = window.setTimeout(() => setPhase(next), duration);
      return () => window.clearTimeout(timer);
    }
    // Even when an entire widget arrives in one event, give the skeleton a paint.
    let second = 0;
    const first = window.requestAnimationFrame(() => {
      second = window.requestAnimationFrame(() => setPhase(next));
    });
    return () => {
      window.cancelAnimationFrame(first);
      window.cancelAnimationFrame(second);
    };
  }, [next, phase]);

  useLayoutEffect(() => {
    const content = inner.current;
    if (!content) return;
    if (phase === "static") {
      setHeight(null);
      return;
    }
    if (phase === "complete" && !sized) return;

    const measure = () => {
      const measured = content.getBoundingClientRect().height;
      setHeight((previous) => nextWidgetHeight(previous, measured, phase === "complete" ? 0 : estimate));
    };
    measure();
    const observer = new ResizeObserver(measure);
    observer.observe(content);
    return () => observer.disconnect();
  }, [estimate, phase, sized]);

  useLayoutEffect(() => {
    const element = frame.current;
    const content = inner.current;
    if (phase !== "complete" || height === null || !element || !content) return;
    if (height !== Math.ceil(content.getBoundingClientRect().height)) return;
    const duration = reducedMotion() ? 0 : milliseconds(getComputedStyle(element).transitionDuration);
    if (!duration || Math.abs(element.getBoundingClientRect().height - height) < 1) {
      setHeight(null);
      return;
    }
    const timer = window.setTimeout(() => setHeight(null), duration);
    return () => window.clearTimeout(timer);
  }, [height, phase]);

  if (!children && !live && !sized) return null;

  const busy = phase === "skeleton" || (phase === "revealing" && !settled);
  const pending = phase === "skeleton" || phase === "revealing";
  const content = phase === "skeleton" ? <WidgetSkeleton type={type} height={estimate} /> : children;
  return (
    <div ref={frame} className={styles.frame} data-widget-phase={phase} data-widget-sized={sized ? "" : undefined}
      data-widget-confirmed={phase === "complete" && ready && confirm ? "" : undefined}
      aria-busy={busy || undefined} style={sized ? { height } : undefined}>
      <div ref={inner} className={styles.inner} inert={phase === "revealing" && inert}>
        {pending ? preview ?? content : content}
      </div>
    </div>
  );
}
