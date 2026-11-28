"use client";

import { useEffect, useState } from "react";
import { useI18n } from "@/components/LanguageProvider";
import { chatApi } from "@/lib/chat/api";
import { useDevMode, writeDevMode } from "@/lib/devMode";
import { SettingRow, SettingsGroup, SettingsSaveAction, Toggle } from "../SettingsControls";
import styles from "../Settings.module.css";
import { RunCodeApprovalRow } from "./GeneralPane";

export function WorkspacePane() {
  const { tx } = useI18n();
  const [workspace, setWorkspace] = useState("");
  const [savedWorkspace, setSavedWorkspace] = useState("");
  const [autoApprove, setAutoApprove] = useState(false);
  const [memoryApproval, setMemoryApproval] = useState(false);
  const [note, setNote] = useState("");
  const [saving, setSaving] = useState(false);
  const devMode = useDevMode();
  useEffect(() => {
    void chatApi
      .agentSettings()
      .then((settings) => {
        setWorkspace(settings.workspace);
        setSavedWorkspace(settings.workspace);
        setAutoApprove(settings.autoApprove);
        setMemoryApproval(settings.memoryWriteApproval);
      })
      .catch(() => setNote(tx("读不到工作区设置")));
  }, [tx]);
  async function save(next = { workspace, autoApprove, memoryWriteApproval: memoryApproval }) {
    setSaving(true);
    try {
      const saved = await chatApi.saveAgentSettings(next);
      setWorkspace(saved.workspace);
      setSavedWorkspace(saved.workspace);
      setAutoApprove(saved.autoApprove);
      setMemoryApproval(saved.memoryWriteApproval);
      setNote(tx("已保存"));
    } catch (error) {
      setNote(error instanceof Error ? error.message : tx("保存失败"));
    } finally {
      setSaving(false);
    }
  }
  return (
    <SettingsGroup id="permissions">
      <RunCodeApprovalRow />
      <SettingRow
        title={tx("开发者模式")}
        desc={tx("让 AI 读写你指定文件夹里的文件、执行终端命令，适合做编程项目。学习用不到，默认关闭；关闭时会解除工作区绑定和自动批准。")}
      >
        <Toggle
          checked={devMode || Boolean(workspace) || autoApprove}
          label={tx("开发者模式")}
          onChange={(value) => {
            writeDevMode(value);
            if (!value && (workspace || autoApprove)) {
              setWorkspace("");
              setAutoApprove(false);
              void save({ workspace: "", autoApprove: false, memoryWriteApproval: memoryApproval });
            }
          }}
        />
      </SettingRow>
      {(devMode || Boolean(workspace) || autoApprove) && (<>
      <SettingRow title={tx("信任的工作区文件夹")} desc={tx("Agent 的文件读写工具仅限在此目录内操作。")}>
        <div className={styles.pathRow}>
          <input
            className={styles.pathInput}
            value={workspace}
            aria-label={tx("信任的工作区文件夹")}
            onChange={(event) => setWorkspace(event.target.value)}
            placeholder={tx("选择或粘贴本地文件夹路径")}
          />
          <button
            className={styles.rowBtn}
            type="button"
            onClick={() =>
              void window.knowgap?.selectFolder().then((picked) => {
                if (picked) setWorkspace(picked);
              })
            }
          >
            {tx("选择文件夹")}
          </button>
          <SettingsSaveAction dirty={workspace !== savedWorkspace}>
            <button className={styles.rowBtnPrimary} type="button" disabled={saving} onClick={() => void save()}>
              {saving ? tx("保存中") : tx("保存")}
            </button>
          </SettingsSaveAction>
        </div>
      </SettingRow>
      <SettingRow title={tx("文件写入自动批准")} desc={tx("开启后写文件无需逐次确认；终端命令仍始终需要确认。")}>
        <Toggle
          checked={autoApprove}
          label={tx("文件写入自动批准")}
          onChange={(value) => {
            setAutoApprove(value);
            void save({ workspace, autoApprove: value, memoryWriteApproval: memoryApproval });
          }}
        />
      </SettingRow>
      </>)}
      {note && <p className={styles.emptyLine}>{note}</p>}
    </SettingsGroup>
  );
}
