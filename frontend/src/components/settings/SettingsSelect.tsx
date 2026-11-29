"use client";

import {
  useCallback, useEffect, useId, useLayoutEffect, useMemo, useRef, useState,
  type CSSProperties, type KeyboardEvent as ReactKeyboardEvent, type ReactNode,
} from "react";
import { createPortal } from "react-dom";
import { Check, ChevronDown } from "lucide-react";
import { cx } from "@/lib/cx";
import styles from "./SettingsSelect.module.css";

export interface SelectOption {
  value: string;
  label: string;
  disabled?: boolean;
}

export interface SelectGroup {
  id: string;
  label: string;
  options: readonly SelectOption[];
}

export interface SettingsSelectProps {
  id?: string;
  value: string;
  options?: readonly SelectOption[];
  groups?: readonly SelectGroup[];
  placeholder?: string;
  disabled?: boolean;
  className?: string;
  "aria-label"?: string;
  "aria-labelledby"?: string;
  onChange: (value: string) => void;
}

function containsNode(parent: Node | null, target: Node | null): boolean {
  if (!parent || !target) return false;
  if (typeof parent.contains === "function") return parent.contains(target);
  for (let current: Node | null = target; current; current = current.parentNode) {
    if (current === parent) return true;
  }
  return false;
}

function findPortalHost(node: HTMLElement | null): HTMLElement | null {
  if (typeof document === "undefined") return null;
  for (let current: Node | null = node?.parentNode ?? null; current; current = current.parentNode) {
    if ((current as HTMLElement).tagName === "DIALOG") return current as HTMLElement;
  }
  return document.body;
}

function prefersReducedMotion(): boolean {
  if (typeof document !== "undefined" && document.documentElement?.dataset?.motion === "reduced") return true;
  if (typeof window !== "undefined" && typeof window.matchMedia === "function") {
    return window.matchMedia("(prefers-reduced-motion: reduce)").matches;
  }
  return false;
}

interface MenuPlacement {
  above: boolean;
  style: CSSProperties;
}

export function SettingsSelect({
  id,
  value,
  options = [],
  groups = [],
  placeholder = "",
  disabled = false,
  className,
  "aria-label": ariaLabel,
  "aria-labelledby": ariaLabelledBy,
  onChange,
}: SettingsSelectProps) {
  const listId = useId();
  const triggerRef = useRef<HTMLButtonElement>(null);
  const menuRef = useRef<HTMLDivElement>(null);
  const closeTimerRef = useRef<number | null>(null);
  const [open, setOpen] = useState(false);
  const [closing, setClosing] = useState(false);
  const [activeIndex, setActiveIndex] = useState(0);
  const [placement, setPlacement] = useState<MenuPlacement>({ above: false, style: {} });

  const flatOptions = useMemo(
    () => [...options, ...groups.flatMap((group) => group.options)],
    [options, groups],
  );

  const selectedOption = flatOptions.find((item) => item.value === value);
  const displayLabel = selectedOption?.label ?? placeholder;
  const isPlaceholder = !selectedOption && Boolean(placeholder);
  const expanded = open && !closing;

  const clearCloseTimer = useCallback(() => {
    if (closeTimerRef.current !== null) {
      window.clearTimeout(closeTimerRef.current);
      closeTimerRef.current = null;
    }
  }, []);

  const finishClose = useCallback(() => {
    clearCloseTimer();
    setOpen(false);
    setClosing(false);
  }, [clearCloseTimer]);

  const closeMenu = useCallback((restoreFocus = false) => {
    if (!open || closing) return;
    if (restoreFocus) triggerRef.current?.focus();
    const canAnimate = !prefersReducedMotion() && typeof menuRef.current?.getAnimations === "function";
    if (!canAnimate) {
      finishClose();
      return;
    }
    setClosing(true);
    clearCloseTimer();
    closeTimerRef.current = window.setTimeout(finishClose, 200);
  }, [open, closing, finishClose, clearCloseTimer]);

  const openMenu = useCallback(() => {
    if (disabled || flatOptions.length === 0) return;
    clearCloseTimer();
    setClosing(false);
    const currentIndex = flatOptions.findIndex((item) => item.value === value && !item.disabled);
    const fallbackIndex = flatOptions.findIndex((item) => !item.disabled);
    setActiveIndex(currentIndex >= 0 ? currentIndex : Math.max(fallbackIndex, 0));
    setOpen(true);
  }, [disabled, flatOptions, value, clearCloseTimer]);

  const closeRef = useRef(closeMenu);
  closeRef.current = closeMenu;

  useEffect(() => () => {
    if (closeTimerRef.current !== null) window.clearTimeout(closeTimerRef.current);
  }, []);

  useEffect(() => {
    if (disabled && open) finishClose();
  }, [disabled, open, finishClose]);

  useLayoutEffect(() => {
    if (!open || !triggerRef.current || !menuRef.current) return;
    const trigger = triggerRef.current;
    const menu = menuRef.current;
    if (typeof trigger.getBoundingClientRect === "function") {
      const rect = trigger.getBoundingClientRect();
      const vw = window.innerWidth || 1024;
      const vh = window.innerHeight || 768;
      const margin = 8;
      const gap = 6;
      const below = Math.max(vh - rect.bottom - margin - gap, 0);
      const above = Math.max(rect.top - margin - gap, 0);
      const measured = menu.offsetHeight || 240;
      const flip = measured > below && above > below;
      const maxHeight = Math.max(Math.min(280, Math.floor(flip ? above : below)), 112);
      const width = Math.min(Math.max(rect.width, 160), Math.max(vw - margin * 2, 160));
      const left = Math.max(margin, Math.min(rect.left, vw - width - margin));
      setPlacement({
        above: flip,
        style: flip
          ? { left, bottom: Math.max(margin, vh - rect.top + gap), width, maxHeight }
          : { left, top: rect.bottom + gap, width, maxHeight },
      });
    }
    menu.focus?.();
  }, [open, flatOptions.length]);

  useEffect(() => {
    if (!open || closing) return;
    const activeNode = typeof menuRef.current?.querySelector === "function"
      ? menuRef.current.querySelector<HTMLElement>('[data-active="true"]')
      : null;
    activeNode?.scrollIntoView?.({ block: "nearest" });
  }, [open, closing, activeIndex]);

  useEffect(() => {
    if (!open) return;
    const onPointer = (event: MouseEvent) => {
      const target = event.target as Node | null;
      if (!containsNode(menuRef.current, target) && !containsNode(triggerRef.current, target)) {
        closeRef.current(false);
      }
    };
    const onScroll = (event: Event) => {
      if (!containsNode(menuRef.current, event.target as Node | null)) {
        closeRef.current(false);
      }
    };
    const onResize = () => closeRef.current(false);
    const onKey = (event: KeyboardEvent) => {
      if (event.key !== "Escape") return;
      event.preventDefault();
      event.stopPropagation();
      closeRef.current(true);
    };
    document.addEventListener("mousedown", onPointer);
    document.addEventListener("keydown", onKey, true);
    document.addEventListener("scroll", onScroll, true);
    window.addEventListener("resize", onResize);
    return () => {
      document.removeEventListener("mousedown", onPointer);
      document.removeEventListener("keydown", onKey, true);
      document.removeEventListener("scroll", onScroll, true);
      window.removeEventListener("resize", onResize);
    };
  }, [open]);

  const moveIndex = (start: number, delta: 1 | -1) => {
    if (flatOptions.length === 0) return 0;
    let index = start;
    for (let step = 0; step < flatOptions.length; step += 1) {
      index = (index + delta + flatOptions.length) % flatOptions.length;
      if (!flatOptions[index]?.disabled) return index;
    }
    return start;
  };

  const commit = (option: SelectOption) => {
    if (option.disabled) return;
    closeMenu(true);
    if (option.value !== value) onChange(option.value);
  };

  const onTriggerKeyDown = (event: ReactKeyboardEvent<HTMLButtonElement>) => {
    if (disabled) return;
    if (event.key === "ArrowDown" || event.key === "ArrowUp" || event.key === "Enter" || event.key === " ") {
      event.preventDefault();
      if (expanded) closeMenu(true);
      else openMenu();
    }
  };

  const onMenuKeyDown = (event: ReactKeyboardEvent<HTMLDivElement>) => {
    if (event.key === "ArrowDown") {
      event.preventDefault();
      setActiveIndex((current) => moveIndex(current, 1));
    } else if (event.key === "ArrowUp") {
      event.preventDefault();
      setActiveIndex((current) => moveIndex(current, -1));
    } else if (event.key === "Home") {
      event.preventDefault();
      const first = flatOptions.findIndex((item) => !item.disabled);
      if (first >= 0) setActiveIndex(first);
    } else if (event.key === "End") {
      event.preventDefault();
      for (let idx = flatOptions.length - 1; idx >= 0; idx -= 1) {
        if (!flatOptions[idx]?.disabled) {
          setActiveIndex(idx);
          break;
        }
      }
    } else if (event.key === "Enter" || event.key === " ") {
      event.preventDefault();
      const option = flatOptions[activeIndex];
      if (option) commit(option);
    } else if (event.key === "Tab") {
      closeMenu(false);
    }
  };

  const renderOption = (option: SelectOption, rowIndex: number) => {
    const selected = option.value === value;
    const active = rowIndex === activeIndex;
    return (
      <button
        key={`${rowIndex}-${option.value}`}
        id={`${listId}-opt-${rowIndex}`}
        type="button"
        role="option"
        disabled={option.disabled}
        aria-selected={selected}
        data-value={option.value}
        data-active={active ? "true" : "false"}
        className={cx(
          styles.option,
          active && styles.optionActive,
          selected && styles.optionSelected,
        )}
        onMouseDown={(event) => event.preventDefault()}
        onMouseEnter={() => { if (!option.disabled) setActiveIndex(rowIndex); }}
        onClick={() => commit(option)}
      >
        <span className={styles.optionLabel} title={option.label}>{option.label}</span>
        {selected && <Check size={14} className={styles.check} aria-hidden />}
      </button>
    );
  };

  let cursor = 0;
  const rows: ReactNode[] = [];
  for (const option of options) {
    rows.push(renderOption(option, cursor));
    cursor += 1;
  }
  groups.forEach((group, groupIndex) => {
    if (group.options.length === 0) return;
    const spaced = options.length > 0 || groupIndex > 0;
    rows.push(
      <p key={`group-${group.id}`} className={cx(styles.groupHead, spaced && styles.groupHeadSpaced)}>
        {group.label}
      </p>,
    );
    for (const option of group.options) {
      rows.push(renderOption(option, cursor));
      cursor += 1;
    }
  });

  const portalHost = open ? findPortalHost(triggerRef.current) : null;

  return (
    <>
      <button
        ref={triggerRef}
        id={id}
        type="button"
        role="combobox"
        className={cx(styles.trigger, expanded && styles.triggerOpen, className)}
        aria-haspopup="listbox"
        aria-expanded={expanded}
        aria-controls={open ? listId : undefined}
        aria-label={ariaLabel}
        aria-labelledby={ariaLabelledBy}
        data-value={value}
        disabled={disabled}
        onClick={() => {
          if (expanded) closeMenu(false);
          else openMenu();
        }}
        onKeyDown={onTriggerKeyDown}
      >
        <span className={cx(styles.valueText, isPlaceholder && styles.placeholder)} title={displayLabel}>
          {displayLabel}
        </span>
        <ChevronDown size={14} className={cx(styles.chevron, expanded && styles.chevronOpen)} aria-hidden />
      </button>
      {open && portalHost && createPortal(
        <div
          ref={menuRef}
          id={listId}
          role="listbox"
          tabIndex={-1}
          aria-labelledby={ariaLabelledBy ?? id}
          aria-activedescendant={flatOptions[activeIndex] ? `${listId}-opt-${activeIndex}` : undefined}
          aria-hidden={closing || undefined}
          className={cx(
            styles.menu,
            placement.above && styles.menuAbove,
            closing && styles.menuClosing,
          )}
          style={placement.style}
          onKeyDown={onMenuKeyDown}
          onAnimationEnd={(event) => {
            if (event.target === event.currentTarget && closing) finishClose();
          }}
        >
          {rows}
        </div>,
        portalHost,
      )}
    </>
  );
}
