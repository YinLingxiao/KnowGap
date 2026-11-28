"use client";

import { useEffect, useRef, useState } from "react";
import { Plus, Trash2, Upload } from "lucide-react";
import { useI18n } from "@/components/LanguageProvider";
import { chatApi, type SystemSkill } from "@/lib/chat/api";
import type { CustomSkill, CustomSkillDraft, CustomSkillVersion, SkillImportPreview } from "@/lib/chat/types";
import { cx } from "@/lib/cx";
import { Pills, SettingRow, SettingsGroup, SettingsSaveAction, Toggle } from "../SettingsControls";
import styles from "../Settings.module.css";
import { packSkillFolder } from "../skillImportFiles";

const SKILLS = [
  {
    key: "deep_explain",
    name: "深度原理精讲",
    role: "支线优先注入",
    desc: "一句话交代主线 → 列三步计划 → 构造贯穿全文的最小例子 → 根据用户偏好调整推导顺序",
  },
  {
    key: "socratic_practice",
    name: "启发式带练与诊断",
    role: "支线优先注入",
    desc: "结合校验过的练习判据与用户互动偏好，先确认正确部分，再用最小步进提示引导思考",
  },
  {
    key: "study_note_builder",
    name: "结构化图解讲义构建",
    role: "支线优先注入",
    desc: "梳理概念框架、编写贯穿示例与对比表，支持在工作区生成结构化文档或代码演练",
  },
  {
    key: "roadmap_planner",
    name: "学习路线规划",
    role: "项目主线专属",
    desc: "对齐空间目标和日程安排，跳过已掌握知识点，针对薄弱点拆解候选支线",
  },
];

const SKILL_ROLES: Array<{ id: "thread" | "chat" | "main"; label: string }> = [
  { id: "thread", label: "支线执行" },
  { id: "chat", label: "平行对话" },
  { id: "main", label: "空间主线" },
];

const ROLE_LABEL: Record<CustomSkillDraft["role"], string> = {
  thread: "支线执行",
  chat: "平行对话",
  main: "空间主线",
};

const EMPTY_SKILL: CustomSkillDraft = { name: "", role: "thread", triggerKeywords: "", description: "", content: "" };
const SKILL_VERSION_LABEL: Record<CustomSkillVersion["action"], string> = {
  legacy: "迁移基线",
  create: "新建技能",
  edit: "编辑技能",
  patch: "AI 修正",
  disable: "已停用",
  enable: "已启用",
  restore: "恢复版本",
  undo: "撤销技能写入",
};
const SKILL_SOURCE_LABEL: Record<CustomSkill["source"], string> = {
  manual: "手动创建",
  ai: "AI 创建",
  community: "社区导入",
};

/** 解析上传的 SKILL.md / .md / .txt 文件（支持可选 YAML frontmatter） */
function parseUploadedSkillFile(fileName: string, rawText: string): CustomSkillDraft {
  let name = fileName.replace(/\.(md|txt|markdown)$/i, "").trim() || "自定义技能";
  let role: CustomSkillDraft["role"] = "thread";
  let triggerKeywords = "";
  let description = "";
  let body = rawText.trim();

  const fmMatch = /^---\r?\n([\s\S]*?)\r?\n---\r?\n([\s\S]*)$/.exec(body);
  if (fmMatch) {
    const frontmatter = fmMatch[1];
    body = fmMatch[2].trim();
    for (const line of frontmatter.split(/\r?\n/)) {
      const idx = line.indexOf(":");
      if (idx < 0) continue;
      const key = line.slice(0, idx).trim().toLowerCase();
      const val = line.slice(idx + 1).trim().replace(/^["']|["']$/g, "");
      if (key === "name" && val) name = val.slice(0, 60);
      if (key === "role" && (val === "thread" || val === "chat" || val === "main")) role = val;
      if ((key === "trigger" || key === "triggers" || key === "keywords") && val) triggerKeywords = val.slice(0, 200);
      if (key === "description") description = val;
    }
  }
  return { name, role, triggerKeywords, description, content: body || rawText.trim() };
}

function SystemSkillsSection() {
  const { lang, tx } = useI18n();
  const [skills, setSkills] = useState<SystemSkill[] | null>(null);
  const [openId, setOpenId] = useState<string | null>(null);
  const [error, setError] = useState("");

  useEffect(() => {
    void chatApi.listSystemSkills().then(setSkills).catch(() => setError(tx("读不到系统技能列表")));
  }, [tx]);

  const groups: Array<{ category: SystemSkill["category"]; label: string }> = [
    { category: "read", label: tx("读文件") },
    { category: "make", label: tx("做文件") },
  ];
  return (
    <SettingsGroup id="system">
      <p className={styles.settingRowDesc}>
        {tx("内置且始终可用：AI 读、总结、修改或生成这些文件时会自动调用对应的技能。")}
      </p>
      {error && <p className={styles.skillNotice}>{error}</p>}
      {skills && groups.map((group) => (
        <details key={group.category} className={styles.systemSkillGroup} data-settings-group={`system-${group.category}`}>
          <summary className={styles.systemSkillSummary}>{group.label}</summary>
          {skills.filter((skill) => skill.category === group.category).map((skill) => {
            const name = lang === "en" ? skill.nameEn : skill.name;
            const open = openId === skill.id;
            return (
              <div key={skill.id} className={styles.systemSkillItem}>
                <div className={cx(styles.settingRow, styles.skillListRow)}>
                  <div className={styles.settingRowInfo}>
                    <p className={styles.settingRowTitle}>
                      {name}
                      <span className={styles.skillTriggerTag}>{skill.id}</span>
                    </p>
                    <p className={styles.settingRowDesc}>{lang === "en" ? skill.summaryEn : skill.summary}</p>
                  </div>
                  <div className={styles.skillRowControls}>
                    <button
                      type="button"
                      className={styles.textBtn}
                      aria-expanded={open}
                      onClick={() => setOpenId(open ? null : skill.id)}
                    >
                      {open ? tx("收起") : tx("查看")}
                    </button>
                  </div>
                </div>
                {open && <pre className={styles.skillContentFull}>{skill.content}</pre>}
              </div>
            );
          })}
        </details>
      ))}
    </SettingsGroup>
  );
}

function SkillImportReview({ preview, saving, onCancel, onConfirm }: {
  preview: SkillImportPreview;
  saving: boolean;
  onCancel: () => void;
  onConfirm: () => void;
}) {
  const { tx } = useI18n();
  const scanLabels = { injection: "提示注入", secret: "密钥", permissions: "工具权限声明" };
  const fieldLabels = { name: "技能名称", description: "技能说明", content: "技能正文", attachment: "附件正文" };
  return (
    <div className={styles.skillEditorCard}>
      <h3 className={styles.systemSkillGroupTitle}>{tx("导入预览")}</h3>
      <p className={styles.settingRowDesc}>{tx(preview.nameConflict
        ? "名称已存在，将以副本「{name}」导入。"
        : "导入名称为「{name}」。", { name: preview.targetName })}</p>
      <pre className={styles.skillContentFull} tabIndex={0} aria-label={tx("SKILL.md 全文")}>{preview.fullText}</pre>
      {([
        ["文本附件", preview.attachments],
        ["已忽略的脚本", preview.ignoredScripts],
        ["已忽略的其他文件", preview.ignoredFiles],
      ] as const).map(([label, paths]) => (
        <div key={label}>
          <h4 className={styles.systemSkillGroupTitle}>{tx(label)}</h4>
          {paths.length ? <ul className={styles.settingRowDesc}>{paths.map((path) => <li key={path}>{path}</li>)}</ul>
            : <p className={styles.settingRowDesc}>{tx("无")}</p>}
        </div>
      ))}
      {preview.toolDeclaration && (
        <div>
          <h4 className={styles.systemSkillGroupTitle}>{tx("工具声明")}</h4>
          <p className={styles.settingRowDesc}>{tx("保留的工具建议：{tools}", { tools: preview.allowedTools.join(", ") || tx("无") })}</p>
          <p className={styles.settingRowDesc}>{tx("已忽略的工具：{tools}", { tools: preview.ignoredTools.join(", ") || tx("无") })}</p>
          <p className={styles.settingRowDesc}>{tx("工具建议仅在当前会话已开放该工具时显示，仍适用原有审批规则。")}</p>
        </div>
      )}
      <div>
        <h4 className={styles.systemSkillGroupTitle}>{tx("安全扫描")}</h4>
        {preview.findings.length ? (
          <>
            <p className={styles.skillNotice} role="status">{tx("安全扫描命中，无法导入。")}</p>
            <ul className={styles.settingRowDesc}>
              {preview.findings.map(({ path, line, category }, index) => (
                <li key={index}>{tx("{path} 第 {line} 行：{category}", { path, line, category: tx(scanLabels[category]) })}</li>
              ))}
            </ul>
          </>
        ) : <p className={styles.settingRowDesc}>{tx("安全扫描未发现问题。")}</p>}
        {preview.truncations.length > 0 && (
          <ul className={styles.settingRowDesc}>
            {preview.truncations.map(({ path, field, original, limit }) => (
              <li key={`${path}:${field}`}>{tx("{path} 的{field}将从 {original} 字符截断至最多 {limit} 字符。", {
                path, field: tx(fieldLabels[field]), original, limit,
              })}</li>
            ))}
          </ul>
        )}
      </div>
      <div className={styles.skillEditorActions}>
        <button type="button" className={styles.rowBtn} disabled={saving} onClick={onCancel}>{tx("取消")}</button>
        <button type="button" className={styles.rowBtnPrimary}
          disabled={saving || !preview.token || preview.findings.length > 0} onClick={onConfirm}>
          {tx(saving ? "保存中…" : "确认导入")}
        </button>
      </div>
    </div>
  );
}

export default function SkillsPane() {
  const { lang, tx } = useI18n();
  const fileRef = useRef<HTMLInputElement>(null);
  const editorRef = useRef<HTMLDivElement>(null);
  const [customSkills, setCustomSkills] = useState<CustomSkill[]>([]);
  const [composerOpen, setComposerOpen] = useState(false);
  const [draft, setDraft] = useState<CustomSkillDraft>(EMPTY_SKILL);
  const [editing, setEditing] = useState<CustomSkill | null>(null);
  const [openId, setOpenId] = useState<string | null>(null);
  const [versions, setVersions] = useState<CustomSkillVersion[] | null>(null);
  const [historyError, setHistoryError] = useState(false);
  const [saving, setSaving] = useState(false);
  const [note, setNote] = useState("");
  const [importOpen, setImportOpen] = useState(false);
  const [importBusy, setImportBusy] = useState(false);
  const [importPreview, setImportPreview] = useState<SkillImportPreview | null>(null);
  const importFileRef = useRef<HTMLInputElement>(null);
  const importFolderRef = useRef<HTMLInputElement>(null);
  const openSkill = customSkills.find((skill) => skill.id === openId);
  const draftDirty = composerOpen && Object.keys(EMPTY_SKILL).some((key) => {
    const field = key as keyof CustomSkillDraft;
    return draft[field] !== (editing ?? EMPTY_SKILL)[field];
  });

  useEffect(() => {
    void chatApi
      .listCustomSkills()
      .then(setCustomSkills)
      .catch(() => setNote(tx("读不到自定义技能列表")));
  }, [tx]);

  useEffect(() => {
    if (!openSkill) return;
    let current = true;
    setVersions(null);
    setHistoryError(false);
    void chatApi.listCustomSkillVersions(openSkill.id).then(
      (items) => { if (current) setVersions(items); },
      () => { if (current) setHistoryError(true); },
    );
    return () => { current = false; };
  }, [openSkill]);

  useEffect(() => {
    if (composerOpen && editing) editorRef.current?.scrollIntoView({ block: "nearest" });
  }, [composerOpen, editing]);

  const openEditor = (skill: CustomSkill | null, values: CustomSkillDraft = EMPTY_SKILL) => {
    setEditing(skill);
    setDraft(values);
    setComposerOpen(true);
    setNote("");
  };

  const handleFileUpload = async (file: File) => {
    setNote("");
    if (file.size > 512 * 1024) {
      setNote(tx("Skill 文件大小不能超过 512 KB。"));
      return;
    }
    try {
      const text = await file.text();
      openEditor(null, parseUploadedSkillFile(file.name, text));
      setNote(tx("已解析「{name}」，核对挂载角色后点击保存即可生效。", { name: file.name }));
    } catch {
      setNote(tx("读取 Skill 文件失败，请确认文件为 UTF-8 编码。"));
    }
  };

  const closeImport = () => {
    setImportOpen(false);
    setImportPreview(null);
    setNote("");
  };

  const handleImportFiles = async (files: File[], folder: boolean) => {
    if (!files.length || importBusy || saving) return;
    setImportOpen(true);
    setImportPreview(null);
    setImportBusy(true);
    setNote("");
    try {
      const file = files[0];
      const isZip = /\.zip$/i.test(file.name);
      if (!folder && !isZip && file.name.toLowerCase() !== "skill.md") {
        throw new Error("请选择 SKILL.md 或 ZIP 文件。");
      }
      const data = folder ? await packSkillFolder(files) : file;
      setImportPreview(await chatApi.previewSkillImport(folder || isZip ? "zip" : "markdown", data));
    } catch (error) {
      setNote(tx(error instanceof Error ? error.message : "读取技能预览失败。"));
    } finally {
      setImportBusy(false);
    }
  };

  const handleConfirmImport = async () => {
    const token = importPreview?.token;
    if (!token || importPreview.findings.length || saving) return;
    setSaving(true);
    setNote("");
    try {
      const created = await chatApi.confirmSkillImport(token);
      setCustomSkills((prev) => [created, ...prev.filter((skill) => skill.id !== created.id)]);
      closeImport();
      setNote(tx("已添加技能「{name}」。", { name: created.name }));
    } catch (error) {
      setNote(tx(error instanceof Error ? error.message : "导入技能失败。"));
    } finally {
      setSaving(false);
    }
  };

  const handleSaveSkill = async () => {
    if (!draft.name.trim() || !draft.content.trim() || saving) return;
    setSaving(true);
    setNote("");
    try {
      const fields = { ...draft, name: draft.name.trim(), description: draft.description.trim(),
        triggerKeywords: draft.triggerKeywords.trim(), content: draft.content.trim() };
      if (editing) {
        const patch = Object.fromEntries((Object.keys(EMPTY_SKILL) as (keyof CustomSkillDraft)[])
          .filter((key) => fields[key] !== editing[key]).map((key) => [key, fields[key]]));
        const saved = await chatApi.updateCustomSkill(editing.id, patch);
        setCustomSkills((prev) => prev.map((skill) => skill.id === saved.id ? saved : skill));
      } else {
        const created = await chatApi.createCustomSkill(fields);
        setCustomSkills((prev) => [created, ...prev]);
        setNote(tx("已添加技能「{name}」。", { name: created.name }));
      }
      setComposerOpen(false);
      setEditing(null);
    } catch (error) {
      setNote(error instanceof Error ? error.message : tx("保存技能失败"));
    } finally {
      setSaving(false);
    }
  };

  const changeSkill = async (id: string, operation: () => Promise<CustomSkill | void>) => {
    if (saving) return;
    setSaving(true);
    setNote("");
    try {
      const updated = await operation();
      setCustomSkills((prev) => updated
        ? prev.map((item) => item.id === id ? updated : item)
        : prev.filter((item) => item.id !== id));
      if (!updated && openId === id) setOpenId(null);
      if (!updated && editing?.id === id) setComposerOpen(false);
    } catch (error) {
      setNote(error instanceof Error ? error.message : tx("保存技能失败"));
    } finally {
      setSaving(false);
    }
  };

  return (
    <div className={cx(styles.pageGroups, styles.skillsPane)}>
      <SettingsGroup id="custom">
        <div className={styles.skillIntroRow}>
          <p className={cx(styles.settingRowDesc, styles.skillIntroDescription)}>
            {tx("可导入 SKILL.md、技能文件夹或 ZIP。AI 会按对话角色查看目录，并在需要时加载技能。")}
          </p>
          <div className={styles.skillHeadActions}>
            <input
              ref={fileRef}
              type="file"
              accept=".md,.txt,.markdown"
              hidden
              onChange={(event) => {
                const file = event.currentTarget.files?.[0];
                event.currentTarget.value = "";
                if (!file) return;
                if (file.name.toLowerCase() === "skill.md") void handleImportFiles([file], false);
                else void handleFileUpload(file);
              }}
            />
            <button type="button" className={styles.rowBtn} disabled={saving || importBusy} onClick={() => fileRef.current?.click()}>
              <Upload size={13} aria-hidden />
              <span>{tx("上传 Skill 文件")}</span>
            </button>
            <button type="button" className={styles.rowBtn} disabled={saving || importBusy} aria-expanded={importOpen}
              onClick={() => {
                if (importOpen) closeImport();
                else { setImportOpen(true); setNote(""); }
              }}>
              <span>{tx("导入技能")}</span>
            </button>
            <button
              type="button"
              className={styles.rowBtnPrimary}
              disabled={saving}
              onClick={() => {
                if (composerOpen && !editing) setComposerOpen(false);
                else openEditor(null);
              }}
            >
              <Plus size={13} aria-hidden />
              <span>{composerOpen && !editing ? tx("收起表单") : tx("新建技能")}</span>
            </button>
          </div>
        </div>

        {note && <p className={styles.skillNotice}>{note}</p>}

        {importOpen && (importPreview ? (
          <SkillImportReview preview={importPreview} saving={saving}
            onCancel={closeImport} onConfirm={() => void handleConfirmImport()} />
        ) : (
          <div className={styles.skillEditorCard}>
            <input ref={importFileRef} type="file" accept=".md,.zip" hidden onChange={(event) => {
              const files = Array.from(event.currentTarget.files ?? []);
              event.currentTarget.value = "";
              void handleImportFiles(files, false);
            }} />
            <input ref={importFolderRef} type="file" {...{ webkitdirectory: "" }} multiple hidden onChange={(event) => {
              const files = Array.from(event.currentTarget.files ?? []);
              event.currentTarget.value = "";
              void handleImportFiles(files, true);
            }} />
            <div className={styles.skillEditorActions}>
              <button type="button" className={styles.rowBtn} disabled={saving || importBusy} onClick={() => importFileRef.current?.click()}>
                {tx("选择 SKILL.md 或 ZIP")}
              </button>
              <button type="button" className={styles.rowBtn} disabled={saving || importBusy} onClick={() => importFolderRef.current?.click()}>
                {tx("选择技能文件夹")}
              </button>
            </div>
            {importBusy && <p className={styles.settingRowDesc} role="status">{tx("正在读取技能预览…")}</p>}
          </div>
        ))}

        {composerOpen && (
          <div className={styles.skillEditorCard} ref={editorRef} data-settings-group="skill-editor">
            <h4 className={styles.systemSkillGroupTitle}>{tx("技能草稿")}</h4>
            <div className={styles.skillEditorGrid}>
              <label className={styles.skillField}>
                <span>{tx("技能名称")}</span>
                <input
                  className={styles.noteInput}
                  value={draft.name}
                  maxLength={60}
                  placeholder={tx("例如：费曼反转追问法、考研真题拆解器")}
                  onChange={(e) => setDraft({ ...draft, name: e.target.value })}
                />
              </label>
              <div className={styles.skillField}>
                <span>{tx("挂载角色")}</span>
                <Pills label={tx("挂载角色")} value={draft.role} options={SKILL_ROLES.map((item) => ({ ...item, label: tx(item.label) }))} onChange={(role) => setDraft({ ...draft, role })} />
              </div>
            </div>

            <label className={styles.skillField}>
              <span>{tx("技能说明（可选，留空时从正文生成）")}</span>
              <input
                className={styles.noteInput}
                value={draft.description}
                maxLength={160}
                onChange={(e) => setDraft({ ...draft, description: e.target.value })}
              />
            </label>

            <label className={styles.skillField}>
              <span>{tx("目录关键词（可选，多个词用逗号分隔）")}</span>
              <input
                className={styles.noteInput}
                value={draft.triggerKeywords}
                maxLength={200}
                placeholder={tx("例如：费曼, 考考我, 挑刺")}
                onChange={(e) => setDraft({ ...draft, triggerKeywords: e.target.value })}
              />
            </label>

            <label className={styles.skillField}>
              <span>{tx("Skill 指令内容（可粘贴或上传 .md / .txt 文件）")}</span>
              <textarea
                className={styles.skillTextarea}
                rows={5}
                maxLength={4000}
                value={draft.content}
                placeholder={tx("编写该 Skill 的具体步骤规范、输出格式与教学策略…")}
                onChange={(e) => setDraft({ ...draft, content: e.target.value })}
              />
            </label>

            <div className={styles.skillEditorActions}>
              <button type="button" className={styles.rowBtn} onClick={() => setComposerOpen(false)}>
                {tx("取消")}
              </button>
              <SettingsSaveAction dirty={draftDirty}>
                <button
                  type="button"
                  className={styles.rowBtnPrimary}
                  disabled={!draft.name.trim() || !draft.content.trim() || saving}
                  onClick={() => void handleSaveSkill()}
                >
                  {saving ? tx("保存中…") : tx(editing ? "保存技能修改" : "保存并启用技能")}
                </button>
              </SettingsSaveAction>
            </div>
          </div>
        )}

        <p className={cx(styles.sectionLabel, styles.skillListHeading)}>{tx("用户技能 ({count})", { count: customSkills.length })}</p>
        {customSkills.length === 0 ? (
          <p className={cx(styles.emptyLine, styles.skillListEmpty)}>
            {tx("还没有自定义技能。可导入社区技能或新建技能。")}
          </p>
        ) : (
          customSkills.map((sk) => (
            <div className={styles.skillListItem} key={sk.id}>
              <div className={cx(styles.settingRow, styles.skillListRow)}>
                <div className={styles.settingRowInfo}>
                  <p className={styles.settingRowTitle}>
                    {sk.name}
                    <span className={styles.skillBadgeInline}>{tx(ROLE_LABEL[sk.role])}</span>
                    <span className={styles.skillTriggerTag} title={tx("技能来源")}>{tx(SKILL_SOURCE_LABEL[sk.source])}</span>
                    <span className={styles.skillTriggerTag}>{tx(sk.enabled ? "已启用" : "已停用")}</span>
                  </p>
                  <p className={styles.skillContentPreview}>{sk.description || sk.content}</p>
                </div>
                <div className={styles.skillRowControls}>
                  <button
                    type="button"
                    className={styles.textBtn}
                    aria-expanded={openId === sk.id}
                    onClick={() => {
                      setVersions(null);
                      setHistoryError(false);
                      setOpenId(openId === sk.id ? null : sk.id);
                    }}
                  >
                    {tx("技能详情")}
                  </button>
                  <Toggle
                    checked={sk.enabled}
                    disabled={saving}
                    label={tx("启用 {name}", { name: sk.name })}
                    onChange={(next) => void changeSkill(sk.id, () => chatApi.updateCustomSkill(sk.id, { enabled: next }))}
                  />
                  <button
                    type="button"
                    className={cx(styles.textBtn, styles.textBtnDanger)}
                    disabled={saving}
                    aria-label={tx("删除 {name}", { name: sk.name })}
                    onClick={() => void changeSkill(sk.id, () => chatApi.deleteCustomSkill(sk.id))}
                  >
                    <Trash2 size={13} aria-hidden />
                  </button>
                </div>
              </div>
              {openId === sk.id && (
                <div className={styles.skillEditorCard}>
                  <div className={styles.skillHeadRow}>
                    {sk.triggerKeywords && <span className={styles.skillTriggerTag}>{tx("目录关键词：{words}", { words: sk.triggerKeywords })}</span>}
                    <button type="button" className={styles.rowBtn} disabled={saving} onClick={() => openEditor(sk, sk)}>
                      {tx("编辑技能")}
                    </button>
                  </div>
                  <pre className={styles.skillContentFull}>{sk.content}</pre>
                  <h3 className={styles.systemSkillGroupTitle}>{tx("历史版本")}</h3>
                  {historyError ? <p role="status" className={styles.emptyLine}>{tx("读不到技能历史")}</p>
                    : !versions ? <p className={styles.emptyLine}>{tx("正在读取技能历史…")}</p>
                    : versions.map((version, index) => (
                      <details key={version.id} className={styles.systemSkillItem}>
                        <summary className={styles.settingRowDesc}>
                          {tx(SKILL_VERSION_LABEL[version.action])} · {new Date(version.createdAt).toLocaleString(lang)}
                        </summary>
                        <p className={styles.settingRowDesc}>
                          {version.snapshot.name} · {tx(ROLE_LABEL[version.snapshot.role])} · {tx(version.snapshot.enabled ? "已启用" : "已停用")}
                        </p>
                        {version.snapshot.description && <p className={styles.settingRowDesc}>{version.snapshot.description}</p>}
                        {version.snapshot.triggerKeywords && (
                          <p className={styles.settingRowDesc}>{tx("目录关键词：{words}", { words: version.snapshot.triggerKeywords })}</p>
                        )}
                        <pre className={styles.skillContentFull}>{version.snapshot.content}</pre>
                        {index > 0 && (
                          <button type="button" className={styles.rowBtn} disabled={saving}
                            onClick={() => void changeSkill(sk.id, () => chatApi.restoreCustomSkillVersion(sk.id, version.id))}>
                            {tx("恢复此版本")}
                          </button>
                        )}
                      </details>
                    ))}
                </div>
              )}
            </div>
          ))
        )}

      </SettingsGroup>
      <SystemSkillsSection />
      <SettingsGroup id="teaching">
        {SKILLS.map((skill) => (
          <SettingRow key={skill.key} title={tx(skill.name)} desc={tx(skill.desc)}>
            <span className={styles.skillBadge}>{tx(skill.role)}</span>
          </SettingRow>
        ))}
      </SettingsGroup>
    </div>
  );
}
