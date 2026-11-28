"use client";

import { useState } from "react";
import { toApiError } from "@/lib/api/errors";
import type { Subject } from "@/lib/chat/types";
import { errorText } from "@/lib/i18n/errors";
import { folderDescendants } from "@/lib/materials/folders";
import type { CourseMaterial, MaterialFolder } from "@/lib/types";
import { useI18n } from "./LanguageProvider";
import { MaterialFolderTree } from "./materials/MaterialFolderTree";
import { EditorDialog } from "./settings/EditorDialog";
import { Button } from "./ui/Button";

interface MaterialMoveDialogProps {
  /** 旧用法：移动单个资料 */
  material?: CourseMaterial;
  /** 批量移动资料 */
  materialIds?: string[];
  /** 移动单个文件夹 */
  folder?: MaterialFolder;
  /** 批量移动文件夹 */
  folderIds?: string[];
  /** 当前所在空间（null = 通用资料库） */
  subjectId?: string | null;
  subjects: ReadonlyArray<Pick<Subject, "id" | "name">>;
  /** 当前空间的文件夹；给了就不必再请求 */
  folders?: MaterialFolder[];
  /** 选了其它空间后再取该空间的文件夹；缺省时保持旧的「点空间即移动」行为 */
  loadFolders?: (subjectId: string | null) => Promise<MaterialFolder[]>;
  onMove: (subjectId: string | null, folderId?: string | null) => Promise<void>;
  onClose: () => void;
}

/**
 * 移动资料 / 文件夹：先选空间，再选目标文件夹（不选 = 根目录）。
 * 文件夹不能跨空间，所以移动文件夹时只显示本空间的树，并禁用自身与子孙。
 */
export function MaterialMoveDialog({
  material, materialIds, folder, folderIds, subjectId, subjects,
  folders, loadFolders, onMove, onClose,
}: MaterialMoveDialogProps) {
  const { t, tx, lang } = useI18n();
  const [moving, setMoving] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [target, setTarget] = useState<string | null | undefined>(undefined);
  const [tree, setTree] = useState<MaterialFolder[] | null>(null);
  const [loading, setLoading] = useState(false);

  const currentSubject = subjectId !== undefined
    ? subjectId
    : folder
      ? folder.subjectId
      : material
        ? material.subjectId ?? null
        : null;
  const movingFolders = folder ? [folder.id] : folderIds ?? [];
  const movingMaterials = material ? [material.id] : materialIds ?? [];
  const folderMode = movingFolders.length > 0;
  const batchMode = !folder && !material;
  const totalCount = movingMaterials.length + movingFolders.length;

  const title = folder
    ? t("materials.folderMoveTitle", { name: folder.name })
    : batchMode
      ? t("materials.moveManyTitle", { count: totalCount })
      : movingMaterials.length > 1
        ? t("materials.moveManyTitle", { count: movingMaterials.length })
        : t("materials.moveTitle", { title: material?.title ?? "" });

  const legacyTargets = [
    { id: null, name: tx("通用资料") },
    ...subjects,
  ].filter((item) => item.id !== currentSubject);

  const subjectTargets = [
    { id: null, name: tx("通用资料") },
    ...subjects,
  ];

  async function submit(destination: string | null, folderId: string | null) {
    setMoving(true);
    setError(null);
    try {
      await onMove(destination, folderId);
      onClose();
    } catch (failure) {
      setError(errorText(toApiError(failure), t, lang));
    } finally {
      setMoving(false);
    }
  }

  async function chooseSubject(destination: string | null) {
    if (!loadFolders) {
      await submit(destination, null);
      return;
    }
    setTarget(destination);
    setError(null);
    if (destination === currentSubject && folders) {
      setTree(folders);
      return;
    }
    setLoading(true);
    try {
      setTree(await loadFolders(destination));
    } catch (failure) {
      setError(errorText(toApiError(failure), t, lang));
    } finally {
      setLoading(false);
    }
  }

  const folderTree = (data: MaterialFolder[], selectedSubject: string | null) => {
    const disabled = folderMode
      ? new Set([
          ...movingFolders,
          ...movingFolders.flatMap((id) => [...folderDescendants(data, id)]),
        ])
      : undefined;
    return (
      <MaterialFolderTree
        folders={data}
        selectedId={null}
        disabledIds={disabled}
        onSelect={(folderId) => void submit(selectedSubject, folderId)}
      />
    );
  };

  return (
    <EditorDialog open title={title} onClose={onClose}>
      {folderMode ? (
        <>
          <p>{t("materials.folderTarget")}</p>
          {loading ? <p>{t("materials.loadingLibrary")}</p> : folderTree(folders ?? [], currentSubject)}
        </>
      ) : loadFolders ? (
        <>
          <p>{t("materials.folderTarget")}</p>
          {subjectTargets.map((item) => (
            <Button key={item.id ?? ""} disabled={moving} onClick={() => void chooseSubject(item.id)}>
              {item.name}
            </Button>
          ))}
          {loading && <p>{t("materials.loadingLibrary")}</p>}
          {!loading && target !== undefined && folderTree(tree ?? [], target)}
        </>
      ) : (
        legacyTargets.map((item) => (
          <Button key={item.id ?? ""} disabled={moving} onClick={() => void submit(item.id, null)}>{item.name}</Button>
        ))
      )}
      {error && <p role="alert">{error}</p>}
    </EditorDialog>
  );
}
