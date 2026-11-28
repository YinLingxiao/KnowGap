"use client";

import { useEffect, useLayoutEffect, useRef, useState } from "react";
import { createPortal } from "react-dom";
import { ArrowUp, CornerDownRight, X } from "lucide-react";
import { useI18n } from "@/components/LanguageProvider";
import type { Language } from "@/lib/i18n";
import { toApiError, type ApiError } from "@/lib/api/errors";
import { chatApi, type AsideHistoryItem } from "@/lib/chat/api";
import { Markdown } from "./Markdown";
import styles from "./AsidePopover.module.css";

export type SelectionRect = Pick<DOMRect, "top" | "bottom" | "left" | "right">;
const EDGE = 8;
const GAP = 8;
/** 浮条与小窗共用：在选区上方或下方放一个固定尺寸的浮层，并夹在视口内 */
export function positionSelectionPopover(
  rect: SelectionRect, width: number, height: number, preferred: "above" | "below",
) {
  const center = (rect.left + rect.right) / 2;
  const rightEdge = window.innerWidth - width - EDGE;
  const bottomEdge = window.innerHeight - height - EDGE;
  const left = Math.max(EDGE, Math.min(center - width / 2, rightEdge));
  const above = rect.top - height - GAP;
  const below = rect.bottom + GAP;
  const opensBelow = preferred === "below" ? below <= bottomEdge || above < EDGE : above < EDGE;
  const top = Math.max(EDGE, Math.min(opensBelow ? below : above, bottomEdge));
  return { left, top, opensBelow, originX: Math.max(0, Math.min(center - left, width)) };
}

/** 小窗最大面积占视口的比例 */
export const ASIDE_MAX_AREA = 0.4;
/** 小窗最大形状：宽 : 高 = 9 : 16 */
export const ASIDE_RATIO = 9 / 16;
/** 视口允许时小窗的最小宽度，保证一行能放下十几个字 */
export const ASIDE_MIN_WIDTH = 260;
const MIN_HEIGHT = 120;
/** 展开起点和收起终点的「点」的直径 */
const DOT = 10;
const EXIT_MS = 300;
/** 对话区上下留白，计入内容的自然高度 */
const TRANSCRIPT_PAD = 12;
/** 面板上下边框，无论有没有问答都计入高度 */
const PANEL_BORDER = 2;

export interface AsideBounds {
  opensBelow: boolean;
  anchorX: number;
  minWidth: number;
  maxWidth: number;
  maxHeight: number;
}

/**
 * 选区在视口上半部分时向下展开，在下半部分时向上展开。
 * 最大尺寸是面积不超过视口 2/5 的 9:16 竖向长方形，同时不超出选区所在一侧的剩余空间。
 */
export function asideBounds(rect: SelectionRect, viewportWidth: number, viewportHeight: number): AsideBounds {
  const opensBelow = (rect.top + rect.bottom) / 2 < viewportHeight / 2;
  const room = Math.max(0, opensBelow ? viewportHeight - rect.bottom - GAP - EDGE : rect.top - GAP - EDGE);
  const areaHeight = Math.sqrt(ASIDE_MAX_AREA * viewportWidth * viewportHeight / ASIDE_RATIO);
  const maxHeight = Math.max(Math.min(MIN_HEIGHT, room), Math.min(room, areaHeight));
  const widest = Math.max(0, viewportWidth - 2 * EDGE);
  const minWidth = Math.min(ASIDE_MIN_WIDTH, widest);
  const maxWidth = Math.max(minWidth, Math.min(widest, maxHeight * ASIDE_RATIO));
  return { opensBelow, anchorX: (rect.left + rect.right) / 2, minWidth, maxWidth, maxHeight };
}

/**
 * 内容变多时把框加宽，让它保持接近 9:16 的比例；宽度只增不减，避免回答流式出现时来回抖动。
 * `natural` 是当前宽度下内容的自然高度。
 */
export function growAsideWidth(bounds: AsideBounds, current: number, natural: number) {
  const balanced = Math.sqrt(Math.max(current, 1) * natural * ASIDE_RATIO);
  return Math.min(bounds.maxWidth, Math.max(bounds.minWidth, current, balanced));
}

export function placeAside(bounds: AsideBounds, width: number, natural: number, rect: SelectionRect,
  viewportWidth: number, viewportHeight: number) {
  const height = Math.min(natural, bounds.maxHeight);
  const left = Math.max(EDGE, Math.min(bounds.anchorX - width / 2, viewportWidth - width - EDGE));
  return {
    left,
    width,
    height,
    top: bounds.opensBelow ? rect.bottom + GAP : null,
    bottom: bounds.opensBelow ? null : viewportHeight - rect.top + GAP,
    originX: Math.max(0, Math.min(bounds.anchorX - left, width)),
  };
}

type Translate = (key: "aside.error.network" | "aside.error.notFound" | "aside.error.generic") => string;

/** 前端自己拼的通用兜底（如「请求失败（HTTP 500）」），不是后端给的说明 */
const CLIENT_FALLBACK = /^(请求失败（HTTP|后端返回了无法读取的数据)/;

/**
 * 小窗里的报错要让人看得懂，并跟随界面语言：
 * 连不上、找不到对话按类型给固定提示；中文界面下，后端给的中文说明原样显示；
 * 其余（英文状态如 "Not Found"、前端的通用兜底、英文界面下的中文说明）都换成简短的通用提示。
 */
export function asideErrorText(error: ApiError, t: Translate, lang: Language = "zh"): string {
  if (error.kind === "network" || error.kind === "timeout") return t("aside.error.network");
  if (error.kind === "not_found") return t("aside.error.notFound");
  const message = error.message.trim();
  const readable = lang === "zh" && /[\u4e00-\u9fff]/.test(message) && !CLIENT_FALLBACK.test(message);
  return readable ? message : t("aside.error.generic");
}

function motionReduced() {
  return document.documentElement.getAttribute("data-motion") === "reduced"
    || window.matchMedia("(prefers-reduced-motion: reduce)").matches;
}

interface AsidePopoverProps {
  conversationId: string;
  selection: string;
  anchor: SelectionRect;
  onClose: () => void;
}

interface Turn {
  question: string;
  answer: string;
  error?: string;
}

export function AsidePopover({ conversationId, selection, anchor, onClose }: AsidePopoverProps) {
  const { t, lang } = useI18n();
  const [question, setQuestion] = useState("");
  const [turns, setTurns] = useState<Turn[]>([]);
  const [pending, setPending] = useState(false);
  const [closing, setClosing] = useState(false);
  const [opensBelow, setOpensBelow] = useState(() => asideBounds(anchor, window.innerWidth, window.innerHeight).opensBelow);
  const panel = useRef<HTMLDivElement>(null);
  const frame = useRef<HTMLDivElement>(null);
  const header = useRef<HTMLElement>(null);
  const inner = useRef<HTMLDivElement>(null);
  const footer = useRef<HTMLDivElement>(null);
  const input = useRef<HTMLTextAreaElement>(null);
  const transcript = useRef<HTMLDivElement>(null);
  const request = useRef<AbortController | null>(null);
  const turnCount = useRef(0);
  const following = useRef(true);
  const width = useRef(0);
  const size = useRef({ width: 0, height: 0 });
  const closed = useRef(false);
  const closeAction = useRef<() => void>(() => {});

  // 宽高随内容变化：先按当前宽度量出自然高度，再决定是否加宽，加宽后按新宽度重新量一次。
  useLayoutEffect(() => {
    const element = panel.current;
    const content = frame.current;
    if (!element || !content) return;
    const natural = () => PANEL_BORDER + (header.current?.offsetHeight ?? 0) + (footer.current?.offsetHeight ?? 0)
      + (inner.current ? inner.current.offsetHeight + TRANSCRIPT_PAD : 0);
    const fit = () => {
      const bounds = asideBounds(anchor, window.innerWidth, window.innerHeight);
      setOpensBelow((prev) => (prev === bounds.opensBelow ? prev : bounds.opensBelow));
      let next = Math.min(bounds.maxWidth, Math.max(bounds.minWidth, width.current));
      content.style.width = `${next - PANEL_BORDER}px`;
      const grown = growAsideWidth(bounds, next, natural());
      if (grown - next > 2) {
        next = grown;
        content.style.width = `${next - PANEL_BORDER}px`;
      }
      width.current = next;
      const place = placeAside(bounds, next, natural(), anchor, window.innerWidth, window.innerHeight);
      size.current = { width: place.width, height: place.height };
      element.style.left = `${place.left}px`;
      element.style.width = `${place.width}px`;
      element.style.height = `${place.height}px`;
      element.style.top = place.top === null ? "" : `${place.top}px`;
      element.style.bottom = place.bottom === null ? "" : `${place.bottom}px`;
      element.style.transformOrigin = bounds.opensBelow
        ? `${place.originX}px ${-GAP}px`
        : `${place.originX}px calc(100% + ${GAP}px)`;
    };
    fit();
    const dot = size.current;
    element.style.setProperty("--dot-sx", String(DOT / Math.max(dot.width, DOT)));
    element.style.setProperty("--dot-sy", String(DOT / Math.max(dot.height, DOT)));
    // 第一次定位不做尺寸过渡，之后内容变化再平滑过渡
    const ready = window.requestAnimationFrame(() => element.setAttribute("data-ready", ""));
    const observer = new ResizeObserver(fit);
    for (const part of [header.current, inner.current, footer.current]) if (part) observer.observe(part);
    window.addEventListener("resize", fit);
    return () => {
      window.cancelAnimationFrame(ready);
      observer.disconnect();
      window.removeEventListener("resize", fit);
    };
  }, [anchor, turns.length > 0]);

  useLayoutEffect(() => {
    input.current?.focus({ preventScroll: true });
    return () => request.current?.abort();
  }, []);

  useEffect(() => {
    if (!pending && !closing && panel.current === document.activeElement) {
      input.current?.focus({ preventScroll: true });
    }
  }, [pending, closing]);

  const finishClose = () => {
    if (closed.current) return;
    closed.current = true;
    onClose();
  };

  useEffect(() => {
    if (!closing) return;
    const timer = window.setTimeout(finishClose, EXIT_MS);
    return () => window.clearTimeout(timer);
  }, [closing, onClose]);

  useEffect(() => {
    const onEscape = (event: KeyboardEvent) => {
      if (event.key !== "Escape" || event.isComposing) return;
      event.preventDefault();
      closeAction.current();
    };
    document.addEventListener("keydown", onEscape);
    return () => document.removeEventListener("keydown", onEscape);
  }, []);

  useLayoutEffect(() => {
    const element = transcript.current;
    if (!element) return;
    const newTurn = turns.length > turnCount.current;
    turnCount.current = turns.length;
    if (newTurn) following.current = true;
    if (following.current) {
      element.scrollTo({ top: element.scrollHeight, behavior: newTurn && !motionReduced() ? "smooth" : "auto" });
    }
  }, [turns]);

  function close() {
    if (closing) return;
    request.current?.abort();
    if (motionReduced()) {
      finishClose();
      return;
    }
    // 收起时按当前尺寸算回「点」的缩放比例
    const element = panel.current;
    if (element) {
      const { width: w, height: h } = size.current;
      element.style.setProperty("--dot-sx", String(DOT / Math.max(w, DOT)));
      element.style.setProperty("--dot-sy", String(DOT / Math.max(h, DOT)));
    }
    setClosing(true);
  }
  closeAction.current = close;

  async function ask() {
    const text = question.trim();
    if (!text || request.current || closing) return;
    const history = turns.filter((turn) => turn.answer.trim() && !turn.error).slice(-3).flatMap<AsideHistoryItem>((turn) => [
      { role: "user", content: turn.question },
      { role: "assistant", content: [...turn.answer].slice(0, 4000).join("") },
    ]);
    const controller = new AbortController();
    request.current = controller;
    panel.current?.focus({ preventScroll: true });
    setQuestion("");
    setTurns((current) => [...current, { question: text, answer: "" }]);
    setPending(true);
    const updateAnswer = (update: (turn: Turn) => Turn) => {
      setTurns((current) => [...current.slice(0, -1), update(current[current.length - 1])]);
    };
    try {
      await chatApi.askAside(conversationId, { selection, question: text, history }, (chunk) => {
        if (!controller.signal.aborted) updateAnswer((turn) => ({ ...turn, answer: turn.answer + chunk }));
      }, controller.signal);
    } catch (error) {
      if (!controller.signal.aborted) updateAnswer((turn) => ({ ...turn, error: asideErrorText(toApiError(error), t, lang) }));
    } finally {
      if (!controller.signal.aborted) {
        request.current = null;
        setPending(false);
      }
    }
  }

  const canSend = Boolean(question.trim()) && !pending && !closing;

  return createPortal(
    <div
      ref={panel}
      className={closing ? `${styles.panel} ${styles.closing}` : styles.panel}
      data-side={opensBelow ? "below" : "above"}
      role="dialog"
      aria-label={t("aside.open")}
      tabIndex={-1}
      onAnimationEnd={(event) => {
        if (closing && event.target === event.currentTarget && !event.pseudoElement) finishClose();
      }}
    >
      <div ref={frame} className={styles.frame}>
        <header ref={header} className={styles.header}>
          <p className={styles.quote} title={selection}>
            <CornerDownRight size={13} aria-hidden />
            <span>{selection}</span>
          </p>
          <button type="button" className={styles.close} aria-label={t("common.close")} onClick={close} disabled={closing}>
            <X size={15} aria-hidden />
          </button>
        </header>
        {turns.length > 0 && (
          <div
            ref={transcript}
            className={styles.transcript}
            onScroll={(event) => {
              const { scrollHeight, scrollTop, clientHeight } = event.currentTarget;
              following.current = scrollHeight - scrollTop - clientHeight < 48;
            }}
          >
            <div ref={inner} className={styles.turns}>
              {turns.map((turn, index) => {
                const live = pending && index === turns.length - 1;
                return (
                  <div className={styles.turn} key={index}>
                    <p className={styles.ask}>{turn.question}</p>
                    {turn.answer && (
                      <div className={styles.reply}>
                        <div className={live ? styles.streaming : undefined}>
                          <Markdown text={turn.answer} live={live} renderWidgets={false} />
                        </div>
                      </div>
                    )}
                    {live && !turn.answer && (
                      <div className={`${styles.reply} ${styles.waiting}`} role="status" aria-label={t("aside.waiting")}>
                        <i /><i /><i />
                      </div>
                    )}
                    {turn.error && <p className={styles.replyError} role="alert">{turn.error}</p>}
                  </div>
                );
              })}
            </div>
          </div>
        )}
        <div ref={footer} className={styles.footer}>
          <div className={styles.composer}>
            <textarea
              ref={input}
              className={styles.input}
              rows={1}
              maxLength={2000}
              aria-label={t("aside.question")}
              placeholder={t("aside.question")}
              value={question}
              disabled={pending || closing}
              onChange={(event) => setQuestion(event.currentTarget.value)}
              onKeyDown={(event) => {
                if (event.key !== "Enter" || event.shiftKey || event.nativeEvent.isComposing) return;
                event.preventDefault();
                void ask();
              }}
            />
            <button
              type="button"
              className={styles.send}
              aria-label={t("aside.send")}
              data-ready={canSend ? "" : undefined}
              aria-disabled={!canSend}
              onClick={() => void ask()}
            >
              <ArrowUp size={14} aria-hidden />
            </button>
          </div>
        </div>
      </div>
    </div>,
    document.body,
  );
}
