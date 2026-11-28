"use client";

import type { ReactNode } from "react";
import type { Monitor } from "lucide-react";
import { cx } from "@/lib/cx";
import styles from "./Settings.module.css";

export function SettingRow({ title, desc, children }: { title: string; desc?: string; children: ReactNode }) {
  return (
    <div className={styles.settingRow}>
      <div className={styles.settingRowInfo}>
        <p className={styles.settingRowTitle}>{title}</p>
        {desc && <p className={styles.settingRowDesc}>{desc}</p>}
      </div>
      {children}
    </div>
  );
}

export function Pills<T extends string>({
  label, value, options, onChange,
}: {
  label: string;
  value: T;
  options: Array<{ id: T; label: string; icon?: typeof Monitor }>;
  onChange: (id: T) => void;
}) {
  return (
    <div className={styles.pillGroup} role="radiogroup" aria-label={label}>
      {options.map((option) => {
        const Icon = option.icon;
        return (
          <button
            key={option.id}
            type="button"
            role="radio"
            aria-checked={value === option.id}
            className={cx(styles.pillOption, value === option.id && styles.pillOptionActive)}
            onClick={() => onChange(option.id)}
          >
            {Icon && <Icon size={13} />}
            {option.label}
          </button>
        );
      })}
    </div>
  );
}

export function Toggle({ checked, label, onChange, disabled }: {
  checked: boolean; label: string; onChange: (value: boolean) => void; disabled?: boolean;
}) {
  return (
    <button
      type="button"
      role="switch"
      aria-checked={checked}
      aria-label={label}
      disabled={disabled}
      className={cx(styles.switch, checked && styles.switchOn)}
      onClick={() => onChange(!checked)}
    >
      <span className={styles.thumb} />
    </button>
  );
}
