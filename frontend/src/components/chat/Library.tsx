"use client";

import { useCallback, useEffect, useMemo, useRef, useState, type DragEvent } from "react";
import {
  AlertCircle, ArrowDown, ArrowRight, ArrowUp, ChevronDown, ChevronRight, FileSpreadsheet, FileText, FileType, Folder,
  FolderPlus, LayoutGrid, List, Loader2, MessageSquareText, NotebookPen, Plus, Presentation, RotateCw, Trash2, Upload, X,
} from "lucide-react";
import { uploadQueue, useUploads } from "@/hooks/useUploads";
import { createMaterialClient } from "@/lib/api/material-client";
import { toApiError } from "@/lib/api/errors";
import { chatApi } from "@/lib/chat/api";
import { DOCUMENT_EXTENSIONS } from "@/lib/chat/attachments";
import type { Subject } from "@/lib/chat/types";
import { cx } from "@/lib/cx";
import { localeOf, type Language } from "@/lib/i18n";
import { sizeText, splitName, type UploadEvent } from "@/lib/materials/uploads";
import type { CourseMaterial, MaterialFolder } from "@/lib/types";
import { useI18n } from "@/components/LanguageProvider";
import { MaterialMoveDialog } from "@/components/MaterialMoveDialog";
import { FolderActions } from "@/components/materials/FolderActions";
import { FolderBreadcrumb, MATERIAL_DRAG_TYPE } from "@/components/materials/FolderBreadcrumb";
import { FolderDeleteDialog } from "@/components/materials/FolderDeleteDialog";
import { FolderNameInput } from "@/components/materials/FolderNameInput";
import { useMaterialFolders } from "@/components/materials/useMaterialFolders";
import folderStyles from "@/components/materials/folders.module.css";
import { askInComposer } from "./widgets/widgetEvents";
import styles from "./Library.module.css";

type Category = "doc" | "slides" | "sheet" | "text";
type SortKey = "name" | "date" | "size" | "kind";

const CATEGORY_LABEL: Record<Category, string> = { doc: "文档", slides: "课件", sheet: "表格", text: "文本" };
const CATEGORY_ICON = { doc: FileType, slides: Presentation, sheet: FileSpreadsheet, text: FileText } as const;
const FILTERS: Array<{ id: Category | "all"; label: string }> = [
  { id: "all", label: "全部类型" }, { id: "doc", label: "文档" }, { id: "slides", label: "课件" },
  { id: "sheet", label: "表格" }, { id: "text", label: "文本" },
];
const UNIT_TEMPLATE: Record<Category, string> = { doc: "{count} 页", slides: "{count} 张", sheet: "{count} 个表", text: "{count} 页" };

function categoryOf(title: string, kind: string): Category {
  const name = title.toLowerCase();
  if (/\.pptx?$/.test(name) || kind === "pptx" || kind === "ppt") return "slides";
  if (/\.(xlsx?|csv)$/.test(name) || kind === "xlsx" || kind === "xls") return "sheet";
  if (/\.(pdf|docx?)$/.test(name) || kind === "pdf" || kind === "docx" || kind === "doc") return "doc";
  return "text";
}

function extension(title: string): string {
  const match = /\.([a-z0-9]+)$/i.exec(title);
  return match ? match[1].toUpperCase() : "";
}

function dateLabel(iso: string, lang: Language): string {
  const time = new Date(iso);
  if (Number.isNaN(time.getTime())) return "—";
  const sameYear = time.getFullYear() === new Date().getFullYear();
  if (lang === "zh") {
    const day = `${time.getMonth() + 1}月${time.getDate()}日`;
    return sameYear ? day : `${time.getFullYear()}年${day}`;
  }
  return time.toLocaleDateString(localeOf(lang), { month: "short", day: "numeric", ...(sameYear ? {} : { year: "numeric" }) });
}

function sizeLabel(
  item: CourseMaterial,
  category: Category,
  tr: (text: string, vars?: Record<string, string | number>) => string,
): string {
  return item.pageCount > 0 ? tr(UNIT_TEMPLATE[category], { count: item.pageCount }) : "—";
}

interface WorkspaceEntry { name: string; path: string; kind: "dir" | "file" }
interface WorkspaceTree {
  workspace: string;
  name: string;
  entries: Array<WorkspaceEntry & { children?: WorkspaceEntry[] }>;
}

interface LibraryProps {
  subjectId: string;
  subjects: Subject[];
  /** 空间笔记的字数；0 表示还没有内容 */
  notesChars: number;
  onOpenNotes: () => void;
  onChange: (event?: Extract<UploadEvent, { type: "done" }>) => void;
}

interface DragPayload { kind: "material" | "folder"; id: string }

// Library 拿不到会话 id，走无作用域事件，由空间主线的 Composer 响应
const askAbout = (text: string) => askInComposer(null, text);
const askWorkspaceFile = (
  path: string,
  tr: (text: string, vars?: Record<string, string | number>) => string,
) => askAbout(tr("请读取工作区文件「{path}」并帮我分析其中的核心内容：", { path }));
const kindOfEntry = (
  entry: WorkspaceEntry,
  tr: (text: string, vars?: Record<string, string | number>) => string,
) => (entry.kind === "dir" ? tr("文件夹") : extension(entry.name) || tr("文件"));

function readDrag(event: DragEvent): DragPayload | null {
  try {
    const payload = JSON.parse(event.dataTransfer.getData(MATERIAL_DRAG_TYPE)) as Partial<DragPayload>;
    return payload && (payload.kind === "material" || payload.kind === "folder") && typeof payload.id === "string"
      ? { kind: payload.kind, id: payload.id } : null;
  } catch {
    return null;
  }
}

/**
 * 空间资料库：上传的讲义、空间笔记和本地工作区放在同一张文件列表里，
 * 可以建文件夹归类、按类型筛选、按列排序，在列表和卡片之间切换，也可以直接把文件拖进来。
 */
export function Library({ subjectId, subjects, notesChars, onOpenNotes, onChange }: LibraryProps) {
  const { t, tx, lang } = useI18n();
  const client = useMemo(() => createMaterialClient(), []);
  const input = useRef<HTMLInputElement>(null);
  const [items, setItems] = useState<CourseMaterial[]>([]);
  const [loaded, setLoaded] = useState(false);
  const [tree, setTree] = useState<WorkspaceTree>({ workspace: "", name: "", entries: [] });
  const [openDirs, setOpenDirs] = useState<Record<string, boolean>>({});
  const [workspaceOpen, setWorkspaceOpen] = useState(false);
  const [filter, setFilter] = useState<Category | "all">("all");
  const [view, setView] = useState<"list" | "grid">("list");
  const [sort, setSort] = useState<{ key: SortKey; dir: 1 | -1 }>({ key: "date", dir: -1 });
  const [error, setError] = useState<string | null>(null);
  const [dragging, setDragging] = useState(false);
  const [confirming, setConfirming] = useState<string | null>(null);
  const [movingItem, setMovingItem] = useState<CourseMaterial | null>(null);
  const [creating, setCreating] = useState(false);
  const [batchMoving, setBatchMoving] = useState(false);
  const [dropTarget, setDropTarget] = useState<string | null | undefined>(undefined);
  const jobs = useUploads(subjectId);
  const active = jobs.filter((job) => job.state !== "failed").length;

  const refresh = useCallback(async () => {
    try {
      setItems(await client.list({ subjectId }));
      setError(null);
    } catch (failure) {
      setError(toApiError(failure).message);
    } finally {
      setLoaded(true);
    }
  }, [client, subjectId]);

  const helpers = useMaterialFolders(client, subjectId, {
    onChanged: async () => {
      await refresh();
      onChange();
    },
    onError: (failure) => setError(toApiError(failure).message),
  });

  const refreshWorkspace = useCallback(async () => {
    try { setTree(await chatApi.workspaceTree()); } catch { /* 没有绑定工作区时不显示这一行 */ }
  }, []);
  useEffect(() => {
    void refresh();
    void refreshWorkspace();
    const onEnv = () => void refreshWorkspace();
    window.addEventListener("knowgap:agent-env", onEnv);
    return () => window.removeEventListener("knowgap:agent-env", onEnv);
  }, [refresh, refreshWorkspace]);
  // 后台上传的文件传完一个就刷新一次列表；失败的留在上传区，由用户重试或移除
  useEffect(() => uploadQueue.watch((event) => {
    if (event.type === "done" && event.job.subjectId === subjectId) {
      void refresh();
      onChange(event);
    }
  }), [onChange, refresh, subjectId]);
  useEffect(() => {
    if (!confirming) return;
    const timer = window.setTimeout(() => setConfirming(null), 3000);
    return () => window.clearTimeout(timer);
  }, [confirming]);

  const upload = (files: File[]) => {
    setError(null);
    uploadQueue.enqueue(files, subjectId, helpers.currentId);
  };
  const remove = async (id: string) => {
    setConfirming(null);
    try {
      await client.remove(id);
      await refresh();
      onChange();
    } catch (failure) {
      setError(toApiError(failure).message);
    }
  };
  const onDrop = (event: DragEvent) => {
    event.preventDefault();
    setDragging(false);
    const files = [...event.dataTransfer.files];
    if (files.length) upload(files);
  };

  const atRoot = helpers.currentId === null;
  const rows = useMemo(() => {
    const decorated = helpers.materialsAt(items)
      .map((item) => ({ item, category: categoryOf(item.title, item.kind) }))
      .filter(({ category }) => filter === "all" || category === filter);
    const order: Record<SortKey, (row: (typeof decorated)[number]) => string | number> = {
      name: ({ item }) => item.title.toLowerCase(), date: ({ item }) => item.createdAt,
      size: ({ item }) => item.pageCount, kind: ({ category }) => category,
    };
    return decorated.sort((a, b) => {
      const x = order[sort.key](a), y = order[sort.key](b);
      return (x < y ? -1 : x > y ? 1 : 0) * sort.dir;
    });
  }, [helpers.currentId, items, filter, sort]);
  const toggleSort = (key: SortKey) => setSort((current) => (
    current.key === key ? { key, dir: current.dir === 1 ? -1 : 1 } : { key, dir: key === "date" ? -1 : 1 }
  ));
  const header = (key: SortKey, label: string) => (
    <span role="columnheader" aria-sort={sort.key === key ? (sort.dir === 1 ? "ascending" : "descending") : "none"}>
      <button type="button" className={styles.headCell} onClick={() => toggleSort(key)}>
        {label}
        {sort.key === key && (sort.dir === 1 ? <ArrowUp size={11} aria-hidden /> : <ArrowDown size={11} aria-hidden />)}
      </button>
    </span>
  );

  const showNotes = atRoot && (filter === "all" || filter === "text") && notesChars > 0;
  const showWorkspace = atRoot && filter === "all" && Boolean(tree.workspace);
  const total = rows.length + (showNotes ? 1 : 0);
  const empty = atRoot && loaded && items.length === 0 && helpers.folders.length === 0 && !showNotes && !showWorkspace
    && jobs.length === 0 && !creating;
  const selectedTotal = helpers.selectedFolders.size + helpers.selectedMaterials.size;

  const folderActions = (folder: MaterialFolder) => (
    <FolderActions
      name={folder.name}
      onRename={() => helpers.setRenamingId(folder.id)}
      onMove={() => helpers.setMovingFolder(folder)}
      onDelete={() => helpers.setDeletingFolder(folder)}
    />
  );

  const startDrag = (event: DragEvent, kind: DragPayload["kind"], id: string) => {
    event.dataTransfer.setData(MATERIAL_DRAG_TYPE, JSON.stringify({ kind, id }));
    event.dataTransfer.effectAllowed = "move";
  };

  const dropItem = (targetId: string | null, event: DragEvent) => {
    event.preventDefault();
    event.stopPropagation();
    setDropTarget(undefined);
    const payload = readDrag(event);
    if (!payload) return;
    if (payload.kind === "folder") {
      if (targetId !== null && helpers.descendants(payload.id).has(targetId)) return;
      void helpers.moveFolder(payload.id, targetId);
    } else {
      void helpers.moveMaterial(payload.id, targetId);
    }
  };

  const dropProps = (targetId: string | null) => ({
    onDragOver: (event: DragEvent) => {
      if (!event.dataTransfer.types.includes(MATERIAL_DRAG_TYPE)) return;
      event.preventDefault();
      event.stopPropagation();
      setDropTarget(targetId);
    },
    onDragLeave: () => setDropTarget((current) => (current === targetId ? undefined : current)),
    onDrop: (event: DragEvent) => dropItem(targetId, event),
  });

  const rowActions = (item: CourseMaterial) => (
    <span className={styles.actions}>
      <button
        type="button" aria-label={tx("就「{title}」提问", { title: item.title })} title={tx("就这份资料提问")}
        onClick={() => askAbout(tx("请基于课程资料「{title}」帮我梳理重点：", { title: item.title }))}
      >
        <MessageSquareText size={13} aria-hidden />
      </button>
      <button type="button" aria-label={t("materials.moveTitle", { title: item.title })} title={t("materials.move")}
        onClick={() => { setConfirming(null); setMovingItem(item); }}>
        <ArrowRight size={13} aria-hidden />
      </button>
      {confirming === item.id ? (
        <button type="button" className={styles.danger} onClick={() => void remove(item.id)}>{tx("确认删除")}</button>
      ) : (
        <button type="button" aria-label={tx("删除 {title}", { title: item.title })} title={tx("删除")} onClick={() => setConfirming(item.id)}>
          <Trash2 size={13} aria-hidden />
        </button>
      )}
    </span>
  );

  const folderRow = (folder: MaterialFolder) => (
    <div
      key={folder.id}
      className={cx(styles.row, dropTarget === folder.id && styles.dropTarget)}
      role="row"
      draggable
      onDragStart={(event) => startDrag(event, "folder", folder.id)}
      {...dropProps(folder.id)}
    >
      <input type="checkbox" className={folderStyles.check} aria-label={t("materials.selectItem", { name: folder.name })}
        checked={helpers.selectedFolders.has(folder.id)} onChange={() => helpers.toggleFolder(folder.id)} />
      <span className={styles.name}>
        <span className={styles.chevronSpace} />
        <Folder size={14} className={styles.folder} aria-hidden />
        {helpers.renamingId === folder.id ? (
          <FolderNameInput initial={folder.name} ariaLabel={t("materials.renameFolder")}
            onSubmit={(name) => void helpers.renameFolder(folder.id, name)}
            onCancel={() => helpers.setRenamingId(null)} />
        ) : (
          <button type="button" className={styles.folderName} onClick={() => helpers.setCurrentId(folder.id)}>
            {folder.name}
          </button>
        )}
      </span>
      <span className={styles.cell}>{dateLabel(folder.createdAt, lang)}</span>
      <span className={styles.cell}>—</span>
      <span className={styles.cell}>{tx("文件夹")}</span>
      <span className={styles.actions}>{folderActions(folder)}</span>
    </div>
  );

  const folderCard = (folder: MaterialFolder) => (
    <div key={folder.id} className={cx(styles.card, styles.folderCard, dropTarget === folder.id && styles.dropTarget)}
      draggable onDragStart={(event) => startDrag(event, "folder", folder.id)} {...dropProps(folder.id)}>
      <input type="checkbox" className={folderStyles.check} aria-label={t("materials.selectItem", { name: folder.name })}
        checked={helpers.selectedFolders.has(folder.id)} onChange={() => helpers.toggleFolder(folder.id)} />
      <Folder size={20} className={styles.folder} aria-hidden />
      {helpers.renamingId === folder.id ? (
        <FolderNameInput initial={folder.name} ariaLabel={t("materials.renameFolder")}
          onSubmit={(name) => void helpers.renameFolder(folder.id, name)}
          onCancel={() => helpers.setRenamingId(null)} />
      ) : (
        <button type="button" className={styles.folderCardName} onClick={() => helpers.setCurrentId(folder.id)}>
          {folder.name}
        </button>
      )}
      <span>{tx("文件夹")}</span>
      <span className={styles.actions}>{folderActions(folder)}</span>
    </div>
  );

  return (
    <div
      className={cx(styles.library, dragging && styles.dragging)}
      onDragOver={(event) => { if (event.dataTransfer.types.includes("Files")) { event.preventDefault(); setDragging(true); } }}
      onDragLeave={(event) => { if (!event.currentTarget.contains(event.relatedTarget as Node | null)) setDragging(false); }}
      onDrop={onDrop}
    >
      <div className={styles.toolbar}>
        <label className={styles.filter}>
          <select value={filter} onChange={(event) => setFilter(event.target.value as Category | "all")} aria-label={tx("按类型筛选")}>
            {FILTERS.map(({ id, label }) => <option key={id} value={id}>{tx(label)}</option>)}
          </select>
          <ChevronDown size={12} aria-hidden />
        </label>
        <div className={styles.views} role="group" aria-label={tx("显示方式")}>
          <button type="button" aria-pressed={view === "grid"} aria-label={tx("卡片")} title={tx("卡片")} className={cx(view === "grid" && styles.viewOn)} onClick={() => setView("grid")}>
            <LayoutGrid size={13} aria-hidden />
          </button>
          <button type="button" aria-pressed={view === "list"} aria-label={tx("列表")} title={tx("列表")} className={cx(view === "list" && styles.viewOn)} onClick={() => setView("list")}>
            <List size={13} aria-hidden />
          </button>
        </div>
        <div className={styles.toolbarActions}>
          <button type="button" className={styles.add} onClick={() => setCreating(true)}>
            <FolderPlus size={13} aria-hidden />
            <span>{t("materials.newFolder")}</span>
          </button>
          <button type="button" className={styles.add} onClick={() => input.current?.click()}>
            <Plus size={13} aria-hidden />
            <span>{tx("添加")}</span>
          </button>
        </div>
        <input
          ref={input} hidden multiple type="file" accept={DOCUMENT_EXTENSIONS.join(",")}
          onChange={(event) => { const files = [...(event.target.files ?? [])]; event.target.value = ""; if (files.length) upload(files); }}
        />
      </div>

      <FolderBreadcrumb path={helpers.path} onNavigate={helpers.setCurrentId} onDropItem={dropItem} />

      {selectedTotal > 0 && (
        <div className={folderStyles.batchBar}>
          <span>{t("materials.selectedCount", { count: selectedTotal })}</span>
          <button type="button" onClick={() => setBatchMoving(true)}>{t("materials.batchMove")}</button>
          <button type="button" className={folderStyles.dangerButton} disabled={helpers.selectedFolders.size > 0}
            onClick={() => void helpers.deleteMaterials([...helpers.selectedMaterials])}>
            {t("materials.batchDelete")}
          </button>
        </div>
      )}

      {error && <p className={styles.error} role="alert">{error}</p>}

      {jobs.length > 0 && (
        <ul className={styles.uploads} aria-label={tx("上传进度")}>
          {jobs.map((job) => (
            <li key={job.id} className={cx(styles.upload, job.state === "failed" && styles.uploadFailed)}>
              {job.state === "failed"
                ? <AlertCircle size={14} className={styles.uploadIcon} aria-hidden />
                : <Loader2 size={14} className={cx(styles.uploadIcon, job.state === "uploading" && styles.spin)} aria-hidden />}
              <span className={styles.uploadText}>
                <span className={styles.uploadName} title={job.name}>
                  <span>{splitName(job.name)[0]}</span>
                  <span>{splitName(job.name)[1]}</span>
                </span>
                <span className={styles.uploadStatus}>
                  {job.state === "failed" ? job.error
                    : job.state === "queued" ? tx("排队中 · {size}", { size: sizeText(job.size) })
                      : tx("上传并解析中… 图片多的课件要一两分钟")}
                </span>
              </span>
              {job.state === "failed" && (
                <button type="button" onClick={() => uploadQueue.retry(job.id)} aria-label={tx("重试上传 {name}", { name: job.name })} title={tx("重试")}>
                  <RotateCw size={13} aria-hidden />
                </button>
              )}
              <button
                type="button"
                onClick={() => uploadQueue.cancel(job.id)}
                aria-label={job.state === "failed" ? tx("移除 {name}", { name: job.name }) : tx("取消上传 {name}", { name: job.name })}
                title={job.state === "failed" ? tx("移除") : tx("取消上传")}
              >
                <X size={13} aria-hidden />
              </button>
            </li>
          ))}
        </ul>
      )}

      {empty ? (
        <button type="button" className={styles.empty} onClick={() => input.current?.click()}>
          <Upload size={20} aria-hidden />
          <strong>{tx("把讲义放进来")}</strong>
          <span>{tx("拖到这里，或点击添加。支持 PDF、Word、PPT、Excel 和文本，AI 回答时会引用其中的内容。")}</span>
        </button>
      ) : view === "list" ? (
        <div className={styles.table} role="table" aria-label={tx("资料列表")}>
          <div className={cx(styles.row, styles.head)} role="row">
            <span role="columnheader" className={styles.checkHead} />
            {header("name", tx("名称"))}
            {header("date", tx("修改日期"))}
            {header("size", tx("规模"))}
            {header("kind", tx("类型"))}
          </div>
          {creating && (
            <div className={cx(styles.row, styles.createRow)} role="row">
              <span className={styles.checkHead} />
              <span className={styles.name}>
                <span className={styles.chevronSpace} />
                <Folder size={14} className={styles.folder} aria-hidden />
                <FolderNameInput ariaLabel={t("materials.newFolder")} onSubmit={async (name) => {
                  if (await helpers.createFolder(name)) setCreating(false);
                }} onCancel={() => setCreating(false)} />
              </span>
              <span className={styles.cell}>—</span><span className={styles.cell}>—</span>
              <span className={styles.cell}>{tx("文件夹")}</span>
            </div>
          )}
          {showWorkspace && (
            <>
              <div className={styles.row} role="row">
                <span className={styles.checkHead} />
                <button type="button" className={styles.name} onClick={() => setWorkspaceOpen(!workspaceOpen)} aria-expanded={workspaceOpen}>
                  {workspaceOpen ? <ChevronDown size={12} aria-hidden /> : <ChevronRight size={12} aria-hidden />}
                  <Folder size={14} className={styles.folder} aria-hidden />
                  <span>{tree.name || tx("本地工作区")}</span>
                </button>
                <span className={styles.cell}>—</span><span className={styles.cell}>—</span><span className={styles.cell}>{tx("工作区")}</span>
              </div>
              {workspaceOpen && (tree.entries.length === 0 ? (
                <p className={styles.nested}>{tx("工作区文件夹是空的。")}</p>
              ) : tree.entries.map((entry) => (
                <div key={entry.path} role="rowgroup">
                  <div className={cx(styles.row, styles.nestedRow)} role="row">
                    <span className={styles.checkHead} />
                    <button
                      type="button" className={styles.name}
                      onClick={() => (entry.kind === "dir"
                        ? setOpenDirs((old) => ({ ...old, [entry.path]: !old[entry.path] }))
                        : askWorkspaceFile(entry.path, tx))}
                      title={entry.kind === "file" ? tx("点击把这个文件带入输入框") : undefined}
                    >
                      {entry.kind === "dir"
                        ? (openDirs[entry.path] ? <ChevronDown size={12} aria-hidden /> : <ChevronRight size={12} aria-hidden />)
                        : <span className={styles.chevronSpace} />}
                      {entry.kind === "dir" ? <Folder size={14} className={styles.folder} aria-hidden /> : <FileText size={14} aria-hidden />}
                      <span>{entry.name}</span>
                    </button>
                    <span className={styles.cell}>—</span><span className={styles.cell}>—</span>
                    <span className={styles.cell}>{kindOfEntry(entry, tx)}</span>
                  </div>
                  {entry.kind === "dir" && openDirs[entry.path] && entry.children?.map((child) => (
                    <div key={child.path} className={cx(styles.row, styles.nestedRow, styles.deepRow)} role="row">
                      <span className={styles.checkHead} />
                      <button type="button" className={styles.name} onClick={() => child.kind === "file" && askWorkspaceFile(child.path, tx)}>
                        <span className={styles.chevronSpace} />
                        {child.kind === "dir" ? <Folder size={14} className={styles.folder} aria-hidden /> : <FileText size={14} aria-hidden />}
                        <span>{child.name}</span>
                      </button>
                      <span className={styles.cell}>—</span><span className={styles.cell}>—</span>
                      <span className={styles.cell}>{kindOfEntry(child, tx)}</span>
                    </div>
                  ))}
                </div>
              )))}
            </>
          )}
          {showNotes && (
            <div className={styles.row} role="row">
              <span className={styles.checkHead} />
              <button type="button" className={styles.name} onClick={onOpenNotes} title={tx("打开空间笔记")}>
                <span className={styles.chevronSpace} />
                <NotebookPen size={14} aria-hidden />
                <span>空间笔记.md</span>
              </button>
              <span className={styles.cell}>—</span>
              <span className={styles.cell}>{tx("{count} 字", { count: notesChars })}</span>
              <span className={styles.cell}>{tx("笔记")}</span>
            </div>
          )}
          {helpers.children().map(folderRow)}
          {rows.map(({ item, category }) => {
            const Icon = CATEGORY_ICON[category];
            return (
              <div key={item.id} className={styles.row} role="row" draggable
                onDragStart={(event) => startDrag(event, "material", item.id)}>
                <input type="checkbox" className={folderStyles.check} aria-label={t("materials.selectItem", { name: item.title })}
                  checked={helpers.selectedMaterials.has(item.id)} onChange={() => helpers.toggleMaterial(item.id)} />
                <span className={styles.name}>
                  <span className={styles.chevronSpace} />
                  <Icon size={14} aria-hidden />
                  <span title={item.title}>{item.title}</span>
                </span>
                <span className={styles.cell}>{dateLabel(item.createdAt, lang)}</span>
                <span className={styles.cell}>{sizeLabel(item, category, tx)}</span>
                <span className={styles.cell}>{extension(item.title) || tx(CATEGORY_LABEL[category])}</span>
                {rowActions(item)}
              </div>
            );
          })}
          {loaded && rows.length === 0 && helpers.children().length === 0 && !creating && !showWorkspace && jobs.length === 0
            && <p className={styles.nested}>{atRoot ? tx("没有这个类型的资料。") : t("materials.emptyFolder")}</p>}
        </div>
      ) : (
        <div className={styles.grid}>
          {creating && (
            <div className={cx(styles.card, styles.createCard)}>
              <Folder size={20} className={styles.folder} aria-hidden />
              <FolderNameInput ariaLabel={t("materials.newFolder")} onSubmit={async (name) => {
                if (await helpers.createFolder(name)) setCreating(false);
              }} onCancel={() => setCreating(false)} />
            </div>
          )}
          {showNotes && (
            <button type="button" className={styles.card} onClick={onOpenNotes}>
              <NotebookPen size={20} aria-hidden />
              <strong>空间笔记.md</strong>
              <span>{tx("{count} 字 · 笔记", { count: notesChars })}</span>
            </button>
          )}
          {helpers.children().map(folderCard)}
          {rows.map(({ item, category }) => {
            const Icon = CATEGORY_ICON[category];
            const meta = [sizeLabel(item, category, tx), dateLabel(item.createdAt, lang)].filter((part) => part !== "—").join(" · ");
            return (
              <div key={item.id} className={styles.card} draggable
                onDragStart={(event) => startDrag(event, "material", item.id)}>
                <input type="checkbox" className={folderStyles.check} aria-label={t("materials.selectItem", { name: item.title })}
                  checked={helpers.selectedMaterials.has(item.id)} onChange={() => helpers.toggleMaterial(item.id)} />
                <Icon size={20} aria-hidden />
                <strong title={item.title}>{item.title}</strong>
                <span>{meta || tx(CATEGORY_LABEL[category])}</span>
                {rowActions(item)}
              </div>
            );
          })}
          {loaded && rows.length === 0 && helpers.children().length === 0 && !creating && !showWorkspace && jobs.length === 0
            && <p className={styles.nested}>{atRoot ? tx("没有这个类型的资料。") : t("materials.emptyFolder")}</p>}
        </div>
      )}

      <footer className={styles.footer}>
        <span>{active > 0 ? tx("正在上传并解析 {count} 个文件…", { count: active }) : tx("{count} 个文件", { count: total })}</span>
        {dragging && <span>{tx("松开即可上传")}</span>}
      </footer>
      {movingItem && (
        <MaterialMoveDialog
          material={movingItem}
          subjectId={subjectId}
          folders={helpers.folders}
          loadFolders={(target) => target === null ? client.folders({ general: true }) : client.folders({ subjectId: target })}
          subjects={subjects}
          onClose={() => setMovingItem((current) => current?.id === movingItem.id ? null : current)}
          onMove={async (targetId, folderId) => {
            await client.move(movingItem.id, targetId, folderId ?? null);
            await refresh();
            onChange();
          }}
        />
      )}
      {batchMoving && (
        <MaterialMoveDialog
          subjectId={subjectId}
          materialIds={[...helpers.selectedMaterials]}
          folderIds={[...helpers.selectedFolders]}
          folders={helpers.folders}
          loadFolders={(target) => target === null ? client.folders({ general: true }) : client.folders({ subjectId: target })}
          subjects={subjects}
          onClose={() => setBatchMoving(false)}
          onMove={async (targetId, folderId) => {
            await helpers.moveSelection([...helpers.selectedMaterials], [...helpers.selectedFolders], folderId ?? null, targetId, true);
            setBatchMoving(false);
          }}
        />
      )}
      {helpers.movingFolder && (
        <MaterialMoveDialog
          folder={helpers.movingFolder}
          subjectId={subjectId}
          folders={helpers.folders}
          subjects={subjects}
          onClose={() => helpers.setMovingFolder(null)}
          onMove={async (_targetId, folderId) => { await helpers.moveFolder(helpers.movingFolder!.id, folderId ?? null, true); }}
        />
      )}
      {helpers.deletingFolder && (
        <FolderDeleteDialog
          folder={helpers.deletingFolder}
          materialCount={helpers.materialCount(helpers.deletingFolder.id, items)}
          onCancel={() => helpers.setDeletingFolder(null)}
          onDelete={async (mode) => { await helpers.deleteFolder(helpers.deletingFolder!.id, mode, true); }}
        />
      )}
    </div>
  );
}
