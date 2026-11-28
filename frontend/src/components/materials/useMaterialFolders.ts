"use client";

import { useCallback, useEffect, useRef, useState } from "react";
import type { createMaterialClient } from "@/lib/api/material-client";
import { countMaterialsInSubtree, folderChildren, folderDescendants, folderPath } from "@/lib/materials/folders";
import type { CourseMaterial, MaterialFolder } from "@/lib/types";

type Client = ReturnType<typeof createMaterialClient>;

interface MaterialFolderOptions {
  onChanged: () => void | Promise<void>;
  onError: (failure: unknown) => void;
}

/**
 * 两个资料库共用的文件夹状态与写操作。
 * scope = null 表示通用资料库，undefined 表示「全部」（不显示文件夹）。
 */
export function useMaterialFolders(client: Client, scope: string | null | undefined, options: MaterialFolderOptions) {
  const [folders, setFolders] = useState<MaterialFolder[]>([]);
  const [loaded, setLoaded] = useState(scope === undefined);
  const [currentId, setCurrentId] = useState<string | null>(null);
  const [renamingId, setRenamingId] = useState<string | null>(null);
  const [movingFolder, setMovingFolder] = useState<MaterialFolder | null>(null);
  const [deletingFolder, setDeletingFolder] = useState<MaterialFolder | null>(null);
  const [selectedFolders, setSelectedFolders] = useState<Set<string>>(() => new Set());
  const [selectedMaterials, setSelectedMaterials] = useState<Set<string>>(() => new Set());
  const callbacks = useRef(options);
  callbacks.current = options;

  const reload = useCallback(async () => {
    if (scope === undefined) {
      setFolders([]);
      setLoaded(true);
      return;
    }
    try {
      const data = scope === null ? await client.folders({ general: true }) : await client.folders({ subjectId: scope });
      setFolders(data);
      setLoaded(true);
    } catch (failure) {
      callbacks.current.onError(failure);
    }
  }, [client, scope]);

  useEffect(() => {
    setCurrentId(null);
    setRenamingId(null);
    setMovingFolder(null);
    setDeletingFolder(null);
    setSelectedFolders(new Set());
    setSelectedMaterials(new Set());
    void reload();
  }, [reload]);

  const run = useCallback(async (work: () => Promise<void>, rethrow = false) => {
    try {
      await work();
      return true;
    } catch (failure) {
      if (rethrow) throw failure;
      callbacks.current.onError(failure);
      return false;
    }
  }, []);

  const notify = useCallback(async () => {
    await callbacks.current.onChanged();
  }, []);

  const toggleFolder = useCallback((id: string) => {
    setSelectedFolders((current) => {
      const next = new Set(current);
      if (next.has(id)) next.delete(id);
      else next.add(id);
      return next;
    });
  }, []);

  const toggleMaterial = useCallback((id: string) => {
    setSelectedMaterials((current) => {
      const next = new Set(current);
      if (next.has(id)) next.delete(id);
      else next.add(id);
      return next;
    });
  }, []);

  const clearSelection = useCallback(() => {
    setSelectedFolders(new Set());
    setSelectedMaterials(new Set());
  }, []);

  const createFolder = useCallback((name: string) => run(async () => {
    if (scope === undefined) return;
    await client.createFolder({ name, subjectId: scope, parentId: currentId });
    await reload();
    await notify();
  }), [client, currentId, notify, reload, run, scope]);

  const renameFolder = useCallback((id: string, name: string) => run(async () => {
    await client.updateFolder(id, { name });
    setRenamingId(null);
    await reload();
  }), [client, reload, run]);

  const moveFolder = useCallback((id: string, parentId: string | null, throwOnError = false) => run(async () => {
    const descendants = folderDescendants(folders, id);
    if (parentId !== null && descendants.has(parentId)) return;
    await client.updateFolder(id, { parentId });
    setMovingFolder(null);
    await reload();
    await notify();
  }, throwOnError), [client, folders, notify, reload, run]);

  const deleteFolder = useCallback((id: string, mode: "lift" | "all", throwOnError = false) => run(async () => {
    await client.deleteFolder(id, mode);
    setDeletingFolder(null);
    if (currentId === id) setCurrentId(null);
    await reload();
    await notify();
  }, throwOnError), [client, currentId, notify, reload, run]);

  const moveMaterial = useCallback((id: string, folderId: string | null) => run(async () => {
    if (scope === undefined) return;
    await client.move(id, scope, folderId);
    await notify();
  }), [client, notify, run, scope]);

  const moveMaterials = useCallback((ids: string[], folderId: string | null,
                                     targetSubject: string | null | undefined = scope) => run(async () => {
    if (targetSubject === undefined || ids.length === 0) return;
    await client.batchMove({ materialIds: ids, folderIds: [], subjectId: targetSubject, folderId });
    clearSelection();
    await notify();
  }), [clearSelection, client, notify, run, scope]);

  const moveFolders = useCallback((ids: string[], folderId: string | null) => run(async () => {
    if (scope === undefined || ids.length === 0) return;
    await client.batchMove({ materialIds: [], folderIds: ids, subjectId: scope, folderId });
    clearSelection();
    await reload();
    await notify();
  }), [clearSelection, client, notify, reload, run, scope]);

  const moveSelection = useCallback((materialIds: string[], folderIds: string[], folderId: string | null,
                                     targetSubject: string | null | undefined = scope,
                                     throwOnError = false) => run(async () => {
    if (targetSubject === undefined || (materialIds.length === 0 && folderIds.length === 0)) return;
    await client.batchMove({ materialIds, folderIds, subjectId: targetSubject, folderId });
    clearSelection();
    await reload();
    await notify();
  }, throwOnError), [clearSelection, client, notify, reload, run, scope]);

  const deleteMaterials = useCallback((ids: string[]) => run(async () => {
    if (ids.length === 0) return;
    await Promise.all(ids.map((id) => client.remove(id)));
    clearSelection();
    await notify();
  }), [clearSelection, client, notify, run]);

  const descendants = useCallback((id: string) => folderDescendants(folders, id), [folders]);
  const children = useCallback((parentId: string | null = currentId) => folderChildren(folders, parentId),
    [currentId, folders]);
  const materialsAt = useCallback((materials: CourseMaterial[], folderId: string | null = currentId) => (
    materials.filter((material) => (material.folderId ?? null) === folderId)
  ), [currentId]);
  const materialCount = useCallback((id: string, materials: CourseMaterial[]) => (
    countMaterialsInSubtree(folders, materials, id)
  ), [folders]);

  return {
    folders,
    loaded,
    currentId,
    setCurrentId,
    path: folderPath(folders, currentId),
    children,
    descendants,
    materialsAt,
    materialCount,
    reload,
    createFolder,
    renameFolder,
    moveFolder,
    deleteFolder,
    moveMaterial,
    moveMaterials,
    moveFolders,
    moveSelection,
    deleteMaterials,
    renamingId,
    setRenamingId,
    movingFolder,
    setMovingFolder,
    deletingFolder,
    setDeletingFolder,
    selectedFolders,
    selectedMaterials,
    toggleFolder,
    toggleMaterial,
    clearSelection,
  };
}
