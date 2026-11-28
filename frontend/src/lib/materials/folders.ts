/** 虚拟文件夹的纯计算：拼树、面包屑、子孙集合、子树资料计数。 */
import type { CourseMaterial, MaterialFolder } from "@/lib/types";

const collator = new Intl.Collator("zh-CN", { numeric: true, sensitivity: "base" });

export function sortFolders(folders: readonly MaterialFolder[]): MaterialFolder[] {
  return [...folders].sort((a, b) => collator.compare(a.name, b.name) || collator.compare(a.id, b.id));
}

/** 当前层的子文件夹，按名字排序。 */
export function folderChildren(folders: readonly MaterialFolder[], parentId: string | null): MaterialFolder[] {
  return sortFolders(folders.filter((folder) => (folder.parentId ?? null) === parentId));
}

/** 根目录到当前文件夹的路径（不含根）。环保护，坏数据不会死循环。 */
export function folderPath(folders: readonly MaterialFolder[], id: string | null): MaterialFolder[] {
  if (id === null) return [];
  const byId = new Map(folders.map((folder) => [folder.id, folder]));
  const path: MaterialFolder[] = [];
  const seen = new Set<string>();
  let current: string | null = id;
  while (current !== null && !seen.has(current)) {
    seen.add(current);
    const folder = byId.get(current);
    if (!folder) break;
    path.unshift(folder);
    current = folder.parentId ?? null;
  }
  return path;
}

/** 自己 + 所有子孙文件夹的 id。 */
export function folderDescendants(folders: readonly MaterialFolder[], id: string): Set<string> {
  const children = new Map<string | null, MaterialFolder[]>();
  for (const folder of folders) {
    const key = folder.parentId ?? null;
    const list = children.get(key) ?? [];
    list.push(folder);
    children.set(key, list);
  }
  const found = new Set<string>();
  const queue = [id];
  while (queue.length) {
    const current = queue.shift() as string;
    if (found.has(current)) continue;
    found.add(current);
    for (const child of children.get(current) ?? []) queue.push(child.id);
  }
  return found;
}

/** 根目录下的文件夹算第 1 层；找不到时返回 0。 */
export function folderDepth(folders: readonly MaterialFolder[], id: string): number {
  return folderPath(folders, id).length;
}

/** 以 id 为根（含自己）的子树高度。 */
export function folderSubtreeHeight(folders: readonly MaterialFolder[], id: string): number {
  const descendants = folderDescendants(folders, id);
  const base = folderDepth(folders, id);
  let height = 0;
  for (const current of descendants) height = Math.max(height, folderDepth(folders, current) - base + 1);
  return height;
}

/** all 删除确认框里要写的资料份数（整棵子树）。 */
export function countMaterialsInSubtree(
  folders: readonly MaterialFolder[], materials: readonly CourseMaterial[], id: string,
): number {
  const ids = folderDescendants(folders, id);
  return materials.filter((material) => material.folderId != null && ids.has(material.folderId)).length;
}
