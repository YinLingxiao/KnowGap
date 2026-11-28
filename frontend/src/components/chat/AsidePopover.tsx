"use client";

import { useEffect, useLayoutEffect, useRef, useState } from "react";
import { createPortal } from "react-dom";
import { X } from "lucide-react";
import { useI18n } from "@/components/LanguageProvider";
import { toApiError } from "@/lib/api/errors";
import { chatApi, type AsideHistoryItem } from "@/lib/chat/api";
import { Markdown } from "./Markdown";
import styles from "./AsidePopover.module.css";

export type SelectionRect = Pick<DOMRect, "top" | "bottom" | "left" | "right">;
const EDGE = 8;
const GAP = 8;
const EXIT_MS = 140;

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
  const { t } = useI18n();
  const [question, setQuestion] = useState("");
  const [turns, setTurns] = useState<Turn[]>([]);
  const [pending, setPending] = useState(false);
  const [closing, setClosing] = useState(false);
  const panel = useRef<HTMLDivElement>(null);
  const input = useRef<HTMLTextAreaElement>(null);
  const transcript = useRef<HTMLDivElement>(null);
  const request = useRef<AbortController | null>(null);
  const turnCount = useRef(0);
  const following = useRef(true);

  useLayoutEffect(() => {
    const element = panel.current;
    if (!element) return;
    let preferred: "above" | "below" = "below";
    const position = () => {
      const { left, top, opensBelow, originX } = positionSelectionPopover(anchor, element.offsetWidth, element.offsetHeight, preferred);
      element.style.left = `${left}px`;
      element.style.top = `${top}px`;
      element.style.transformOrigin = `${originX}px ${opensBelow ? "top" : "bottom"}`;
    };
    const fit = () => {
      element.style.maxHeight = "";
      const { opensBelow } = positionSelectionPopover(anchor, element.offsetWidth, element.offsetHeight, "below");
      const room = opensBelow ? window.innerHeight - anchor.bottom - GAP - EDGE : anchor.top - GAP - EDGE;
      preferred = "below";
      if (room >= element.offsetHeight) {
        preferred = opensBelow ? "below" : "above";
        element.style.maxHeight = `min(60vh, ${room}px)`;
      }
      position();
    };
    fit();
    const observer = new ResizeObserver(position);
    observer.observe(element);
    window.addEventListener("resize", fit);
    return () => {
      observer.disconnect();
      window.removeEventListener("resize", fit);
    };
  }, [anchor]);

  useLayoutEffect(() => {
    input.current?.focus({ preventScroll: true });
    return () => request.current?.abort();
  }, []);

  useEffect(() => {
    if (!pending && !closing && panel.current === document.activeElement) {
      input.current?.focus({ preventScroll: true });
    }
  }, [pending, closing]);

  useEffect(() => {
    if (!closing) return;
    const timer = window.setTimeout(onClose, EXIT_MS);
    return () => window.clearTimeout(timer);
  }, [closing, onClose]);

  useEffect(() => {
    const onEscape = (event: KeyboardEvent) => {
      if (event.key !== "Escape" || event.isComposing) return;
      event.preventDefault();
      close();
    };
    document.addEventListener("keydown", onEscape);
    return () => document.removeEventListener("keydown", onEscape);
  });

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
    if (motionReduced()) onClose();
    else setClosing(true);
  }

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
      if (!controller.signal.aborted) updateAnswer((turn) => ({ ...turn, error: toApiError(error).message }));
    } finally {
      if (!controller.signal.aborted) {
        request.current = null;
        setPending(false);
      }
    }
  }

  return createPortal(
    <div
      ref={panel}
      className={closing ? `${styles.panel} ${styles.closing}` : styles.panel}
      role="dialog"
      aria-label={t("aside.open")}
      tabIndex={-1}
      onAnimationEnd={(event) => { if (closing && event.target === event.currentTarget) onClose(); }}
    >
      <header className={styles.header}>
        <blockquote title={selection}>{selection}</blockquote>
        <button type="button" aria-label={t("common.close")} onClick={close} disabled={closing}>
          <X size={16} aria-hidden />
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
          {turns.map((turn, index) => {
            const live = pending && index === turns.length - 1;
            return (
              <div className={styles.turn} key={index}>
                <p className={styles.question}>{turn.question}</p>
                {turn.answer && (
                  <div className={live ? styles.streaming : undefined}>
                    <Markdown text={turn.answer} live={live} renderWidgets={false} />
                  </div>
                )}
                {live && !turn.answer && (
                  <div className={styles.waiting} role="status" aria-label={t("aside.waiting")}>
                    <i /><i /><i />
                  </div>
                )}
                {turn.error && <p className={styles.error} role="alert">{turn.error}</p>}
              </div>
            );
          })}
        </div>
      )}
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
    </div>,
    document.body,
  );
}
