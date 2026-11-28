"use client";

import { useState } from "react";
import { useI18n } from "@/components/LanguageProvider";

interface FolderNameInputProps {
  initial?: string;
  ariaLabel: string;
  onSubmit: (name: string) => void;
  onCancel: () => void;
}

/** 原地出现的文件夹名输入框：回车确认，Esc 取消。 */
export function FolderNameInput({ initial = "", ariaLabel, onSubmit, onCancel }: FolderNameInputProps) {
  const { t } = useI18n();
  const [value, setValue] = useState(initial);

  const commit = () => {
    const name = value.trim();
    if (name) onSubmit(name);
  };

  return (
    <input
      autoFocus
      value={value}
      maxLength={60}
      aria-label={ariaLabel}
      placeholder={t("materials.folderNamePlaceholder")}
      onChange={(event) => setValue(event.target.value)}
      onKeyDown={(event) => {
        if (event.key === "Enter") {
          event.preventDefault();
          event.stopPropagation();
          commit();
        } else if (event.key === "Escape") {
          event.preventDefault();
          event.stopPropagation();
          onCancel();
        }
      }}
    />
  );
}
