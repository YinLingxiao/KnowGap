"use client";

import { useEffect, useState } from "react";
import { useI18n } from "@/components/LanguageProvider";
import { chatApi } from "@/lib/chat/api";
import { ModelAccessCard } from "../ModelAccessCard";
import { SearchKeyCard } from "../SearchKeyCard";
import { ServiceModelsSection } from "../ServiceModelsSection";
import { Pills, SettingRow } from "../SettingsControls";
import styles from "../Settings.module.css";
import type { ModelsPaneProps } from "../types";

type Effort = "off" | "low" | "medium" | "high";

const EFFORT_STORAGE_KEY = "knowgap.thinking.effort.v1";
const EFFORT_EVENT = "knowgap:thinking-effort";

const EFFORTS: Array<{ id: Effort; label: string }> = [
  { id: "off", label: "标准" },
  { id: "low", label: "低" },
  { id: "medium", label: "中" },
  { id: "high", label: "高" },
];

export function ModelsPane({
  source, health, modelSignal, modelError, onCheckHealth, onConfigChange,
}: ModelsPaneProps) {
  const { tx } = useI18n();
  return (
    <section>
      <h2 className={styles.sectionTitle}>{tx("模型接入与服务模型分工")}</h2>
      <ModelAccessCard
        plain
        source={source}
        health={health}
        signal={modelSignal}
        setupError={modelError}
        onCheckHealth={onCheckHealth}
        onConfigChange={onConfigChange}
        extraRows={<EffortRow />}
      />
      <div style={{ marginTop: 14 }}>
        <ServiceModelsSection />
      </div>
      <SearchKeyCard />
    </section>
  );
}

function EffortRow() {
  const { tx } = useI18n();
  const [effort, setEffort] = useState<Effort>("medium");
  useEffect(() => {
    void chatApi.agentSettings().then((settings) => setEffort(settings.reasoningEffort)).catch(() => undefined);
  }, []);
  return (
    <SettingRow title={tx("默认思考深度")} desc={tx("控制模型在每轮回复前的推演深度，与聊天框右下角实时同步。")}>
      <Pills
        label={tx("默认思考深度")}
        value={effort}
        options={EFFORTS.map((item) => ({ ...item, label: tx(item.label) }))}
        onChange={(next) => {
          setEffort(next);
          try {
            localStorage.setItem(EFFORT_STORAGE_KEY, next);
          } catch { /* ignore */ }
          window.dispatchEvent(new CustomEvent<Effort>(EFFORT_EVENT, { detail: next }));
          void chatApi.saveReasoningEffort(next);
        }}
      />
    </SettingRow>
  );
}
