// Keep the folder picker within the API's unpacked limits before reading file bytes.
const MAX_FOLDER_BYTES = 2 * 1024 * 1024;
const MAX_FOLDER_ENTRIES = 100;

export async function packSkillFolder(files: File[]): Promise<Blob> {
  if (!files.length || files.some((file) => !file.webkitRelativePath)) {
    throw new Error("请选择包含一个 SKILL.md 的技能文件夹或 ZIP。");
  }
  if (files.length > MAX_FOLDER_ENTRIES) throw new Error("ZIP 中的文件和目录数量超过限制。");
  if (files.reduce((total, file) => total + file.size, 0) > MAX_FOLDER_BYTES) {
    throw new Error("ZIP 解压后的总大小超过限制。");
  }

  const { default: JSZip } = await import("jszip");
  const zip = new JSZip();
  const seen = new Set<string>();
  for (const file of files) {
    const path = file.webkitRelativePath;
    const key = path.toLowerCase();
    if (seen.has(key)) throw new Error("ZIP 包含重复路径。");
    seen.add(key);
    zip.file(path, file.arrayBuffer(), { createFolders: false });
  }
  return zip.generateAsync({ type: "blob" });
}
