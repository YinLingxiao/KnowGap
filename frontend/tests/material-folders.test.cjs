// 资料库文件夹：面包屑、新建、拖放、批量移动、删除与移动对话框。
const { test } = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const React = require("react");
const ts = require("typescript");
const { act, all, dispatch, input, mount } = require("./component-dom.cjs");

const src = path.resolve(__dirname, "../src");
const read = (file) => fs.readFileSync(path.join(src, file), "utf8");
const h = React.createElement;

function makeLoader(overrides = {}) {
  const modules = new Map();
  const load = (file) => {
    file = file.replaceAll("\\", "/");
    if (modules.has(file)) return modules.get(file).exports;
    const entry = { exports: {} };
    modules.set(file, entry);
    const code = ts.transpileModule(read(file), {
      compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2020, jsx: ts.JsxEmit.ReactJSX },
    }).outputText;
    const dependency = (specifier) => {
      if (specifier in overrides) return overrides[specifier];
      if (specifier.endsWith("LanguageProvider") && overrides["@/components/LanguageProvider"]) {
        return overrides["@/components/LanguageProvider"];
      }
      if (specifier.endsWith(".css")) return { default: {} };
      if (specifier.startsWith(".") || specifier.startsWith("@/")) {
        const resolved = specifier.startsWith("@/") ? specifier.slice(2) : path.posix.join(path.posix.dirname(file), specifier);
        if (`@/${resolved}` in overrides) return overrides[`@/${resolved}`];
        const candidate = [resolved + ".ts", resolved + ".tsx", resolved + "/index.ts", resolved + "/index.tsx"]
          .find((item) => fs.existsSync(path.join(src, item)) && fs.statSync(path.join(src, item)).isFile());
        if (!candidate) throw new Error(`Cannot load ${specifier} from ${file}`);
        return load(candidate);
      }
      return require(specifier);
    };
    new Function("module", "exports", "require", code)(entry, entry.exports, dependency);
    return entry.exports;
  };
  return load;
}

function setup() {
  const state = {
    calls: [],
    queueCalls: [],
    folders: [
      { id: "f1", name: "Root A", parentId: null, subjectId: "space-1", createdAt: "2026-01-01T00:00:00Z" },
      { id: "f2", name: "Child B", parentId: "f1", subjectId: "space-1", createdAt: "2026-01-02T00:00:00Z" },
      { id: "f3", name: "Other C", parentId: null, subjectId: "space-1", createdAt: "2026-01-03T00:00:00Z" },
    ],
    materials: [
      { id: "m1", title: "Root doc", kind: "txt", pageCount: 0, chunkCount: 1, createdAt: "2026-01-01", sizeBytes: 3, subjectId: "space-1", folderId: null },
      { id: "m2", title: "Filed doc", kind: "txt", pageCount: 0, chunkCount: 1, createdAt: "2026-01-01", sizeBytes: 3, subjectId: "space-1", folderId: "f1" },
      { id: "m3", title: "Deep doc", kind: "txt", pageCount: 0, chunkCount: 1, createdAt: "2026-01-01", sizeBytes: 3, subjectId: "space-1", folderId: "f2" },
      { id: "m4", title: "Second root", kind: "txt", pageCount: 0, chunkCount: 1, createdAt: "2026-01-01", sizeBytes: 3, subjectId: "space-1", folderId: null },
    ],
  };
  const client = {
    list: async () => state.materials.slice(),
    folders: async (scope) => {
      state.calls.push(["folders", scope]);
      return state.folders.slice();
    },
    createFolder: async (payload) => {
      state.calls.push(["createFolder", payload]);
      const folder = { id: `folder-${state.folders.length + 1}`, name: payload.name.trim(),
        parentId: payload.parentId ?? null, subjectId: payload.subjectId ?? null, createdAt: "2026-01-04T00:00:00Z" };
      state.folders.push(folder);
      return folder;
    },
    updateFolder: async (id, changes) => {
      state.calls.push(["updateFolder", id, changes]);
      const folder = state.folders.find((item) => item.id === id);
      return { ...folder, ...("name" in changes ? { name: changes.name } : {}), ...("parentId" in changes ? { parentId: changes.parentId } : {}) };
    },
    deleteFolder: async (id, mode) => { state.calls.push(["deleteFolder", id, mode]); },
    move: async (id, subjectId, folderId) => {
      state.calls.push(["move", id, subjectId, folderId]);
      return { ...state.materials.find((item) => item.id === id), subjectId, folderId };
    },
    batchMove: async (payload) => {
      state.calls.push(["batchMove", payload]);
      return { materials: payload.materialIds.length, folders: payload.folderIds.length };
    },
    remove: async (id) => { state.calls.push(["remove", id]); },
    upload: async () => { state.calls.push(["upload"]); },
    search: async () => [],
  };
  const queue = {
    enqueue: (...args) => { state.queueCalls.push(args); return []; },
    watch: () => () => {},
    retry: () => {},
    cancel: () => {},
    snapshot: () => [],
    subscribe: () => () => {},
  };
  return { state, client, queue };
}

const { translate, translatePhrase } = makeLoader()("lib/i18n/index.ts");
const i18n = { lang: "zh", t: (key, vars) => translate("zh", key, vars), tx: (text, vars) => translatePhrase("zh", text, vars) };

const DialogStub = ({ open, title, children }) => (open ? h("div", { "aria-label": title }, children) : null);
const MoveDialogStub = (props) => h("div", null,
  h("button", { type: "button", onClick: () => void props.onMove(props.subjectId ?? null, "folder-1") }, "move-dialog-folder"),
  h("button", { type: "button", onClick: props.onClose }, "move-dialog-close"));
const PreviewStub = () => null;
const empty = () => null;
const noop = () => {};

async function flush() {
  await act(async () => { await new Promise((resolve) => setImmediate(resolve)); });
}

function buttonByText(container, text) {
  return all(container, (node) => node.tagName === "BUTTON" && node.textContent.trim() === text)[0];
}

function hasText(container, text) {
  return all(container, (node) => node.textContent.trim() === text).length > 0;
}

function checkboxFor(container, label) {
  return all(container, (node) => node.tagName === "INPUT"
    && node.getAttribute("type") === "checkbox" && node.getAttribute("aria-label") === label)[0];
}

function dragData() {
  const store = {};
  return {
    types: ["application/x-knowgap-material"], effectAllowed: "",
    setData(type, value) { store[type] = value; },
    getData(type) { return store[type] ?? ""; },
  };
}

function clickCheckbox(node) {
  node.checked = true;
  dispatch(node, "click");
}

async function dropFile(container, file) {
  const root = container.firstChild;
  dispatch(root, "drop", { dataTransfer: { files: [file], types: ["Files"], getData: () => "" } });
}

test("breadcrumb enters a folder and returns to the root", async (t) => {
  const { state, client, queue } = setup();
  const load = makeLoader({
    "@/components/LanguageProvider": { useI18n: () => i18n },
    "@/hooks/useUploads": { uploadQueue: queue, useUploads: () => [] },
    "@/lib/api/material-client": { createMaterialClient: () => client },
    "@/lib/api/errors": { toApiError: (failure) => ({ message: String(failure?.message ?? failure) }) },
    "@/lib/chat/api": { chatApi: { workspaceTree: async () => ({ workspace: "", name: "", entries: [] }) } },
    "@/lib/chat/attachments": { DOCUMENT_EXTENSIONS: [".txt"] },
    "@/components/MaterialMoveDialog": { MaterialMoveDialog: MoveDialogStub },
    "@/components/settings/EditorDialog": { EditorDialog: DialogStub },
    "./widgets/widgetEvents": { askInComposer: noop },
  });
  const { Library } = load("components/chat/Library.tsx");
  const container = await mount(t, h(Library, {
    subjectId: "space-1", subjects: [{ id: "space-1", name: "Space" }], notesChars: 0,
    onOpenNotes: noop, onChange: noop,
  }));
  await flush();

  assert.ok(buttonByText(container, "Root A"), "root level shows the folder");
  assert.ok(hasText(container, "Root doc"), "root level shows root materials");
  assert.equal(hasText(container, "Filed doc"), false, "materials inside a folder are hidden at root");

  await act(async () => { dispatch(buttonByText(container, "Root A"), "click"); });
  await flush();
  assert.ok(buttonByText(container, "Child B"), "entering a folder shows its child folders");
  assert.ok(hasText(container, "Filed doc"), "entering a folder shows its materials");
  assert.equal(hasText(container, "Root doc"), false);

  await act(async () => { dispatch(buttonByText(container, "根目录"), "click"); });
  await flush();
  assert.ok(hasText(container, "Root doc"));
  assert.equal(hasText(container, "Filed doc"), false);
  assert.ok(state.calls.some(([name, scope]) => name === "folders" && scope.subjectId === "space-1"));
});

test("new folder submits on Enter and cancels on Escape", async (t) => {
  const { state, client, queue } = setup();
  const load = makeLoader({
    "@/components/LanguageProvider": { useI18n: () => i18n },
    "@/hooks/useUploads": { uploadQueue: queue, useUploads: () => [] },
    "@/lib/api/material-client": { createMaterialClient: () => client },
    "@/lib/api/errors": { toApiError: (failure) => ({ message: String(failure?.message ?? failure) }) },
    "@/lib/chat/api": { chatApi: { workspaceTree: async () => ({ workspace: "", name: "", entries: [] }) } },
    "@/lib/chat/attachments": { DOCUMENT_EXTENSIONS: [".txt"] },
    "@/components/MaterialMoveDialog": { MaterialMoveDialog: MoveDialogStub },
    "@/components/settings/EditorDialog": { EditorDialog: DialogStub },
    "./widgets/widgetEvents": { askInComposer: noop },
  });
  const { Library } = load("components/chat/Library.tsx");
  const container = await mount(t, h(Library, {
    subjectId: "space-1", subjects: [{ id: "space-1", name: "Space" }], notesChars: 0,
    onOpenNotes: noop, onChange: noop,
  }));
  await flush();

  await act(async () => { dispatch(buttonByText(container, "新建文件夹"), "click"); });
  let box = all(container, (node) => node.tagName === "INPUT" && node.getAttribute("aria-label") === "新建文件夹")[0];
  assert.ok(box);
  await act(async () => { input(box, "  Week 1  "); });
  await act(async () => { dispatch(box, "keydown", { key: "Enter" }); });
  await flush();
  assert.deepEqual(state.calls.find(([name]) => name === "createFolder")[1], {
    name: "Week 1", subjectId: "space-1", parentId: null,
  });

  await act(async () => { dispatch(buttonByText(container, "新建文件夹"), "click"); });
  box = all(container, (node) => node.tagName === "INPUT" && node.getAttribute("aria-label") === "新建文件夹")[0];
  await act(async () => { input(box, "Cancelled"); });
  await act(async () => { dispatch(box, "keydown", { key: "Escape" }); });
  await flush();
  assert.equal(state.calls.filter(([name]) => name === "createFolder").length, 1);
  assert.equal(all(container, (node) => node.tagName === "INPUT" && node.getAttribute("aria-label") === "新建文件夹").length, 0);
});

test("dragging a material onto a folder moves it into that folder", async (t) => {
  const { state, client, queue } = setup();
  const load = makeLoader({
    "@/components/LanguageProvider": { useI18n: () => i18n },
    "@/hooks/useUploads": { uploadQueue: queue, useUploads: () => [] },
    "@/lib/api/material-client": { createMaterialClient: () => client },
    "@/lib/api/errors": { toApiError: (failure) => ({ message: String(failure?.message ?? failure) }) },
    "@/lib/chat/api": { chatApi: { workspaceTree: async () => ({ workspace: "", name: "", entries: [] }) } },
    "@/lib/chat/attachments": { DOCUMENT_EXTENSIONS: [".txt"] },
    "@/components/MaterialMoveDialog": { MaterialMoveDialog: MoveDialogStub },
    "@/components/settings/EditorDialog": { EditorDialog: DialogStub },
    "./widgets/widgetEvents": { askInComposer: noop },
  });
  const { Library } = load("components/chat/Library.tsx");
  const container = await mount(t, h(Library, {
    subjectId: "space-1", subjects: [{ id: "space-1", name: "Space" }], notesChars: 0,
    onOpenNotes: noop, onChange: noop,
  }));
  await flush();

  const material = all(container, (node) => node.getAttribute?.("draggable") === "true" && node.textContent.includes("Root doc"))[0];
  const folder = all(container, (node) => node.getAttribute?.("draggable") === "true" && node.textContent.includes("Root A"))[0];
  assert.ok(material && folder);
  const dataTransfer = dragData();
  await act(async () => { dispatch(material, "dragstart", { dataTransfer }); });
  await act(async () => { dispatch(folder, "drop", { dataTransfer }); });
  await flush();
  assert.deepEqual(state.calls.find(([name]) => name === "move"), ["move", "m1", "space-1", "f1"]);
});

test("multi-select moves every selected material through the batch endpoint", async (t) => {
  const { state, client, queue } = setup();
  const load = makeLoader({
    "@/components/LanguageProvider": { useI18n: () => i18n },
    "@/hooks/useUploads": { uploadQueue: queue, useUploads: () => [] },
    "@/lib/api/material-client": { createMaterialClient: () => client },
    "@/lib/api/errors": { toApiError: (failure) => ({ message: String(failure?.message ?? failure) }) },
    "@/lib/chat/api": { chatApi: { workspaceTree: async () => ({ workspace: "", name: "", entries: [] }) } },
    "@/lib/chat/attachments": { DOCUMENT_EXTENSIONS: [".txt"] },
    "@/components/MaterialMoveDialog": { MaterialMoveDialog: MoveDialogStub },
    "@/components/settings/EditorDialog": { EditorDialog: DialogStub },
    "./widgets/widgetEvents": { askInComposer: noop },
  });
  const { Library } = load("components/chat/Library.tsx");
  const container = await mount(t, h(Library, {
    subjectId: "space-1", subjects: [{ id: "space-1", name: "Space" }], notesChars: 0,
    onOpenNotes: noop, onChange: noop,
  }));
  await flush();

  await act(async () => {
    clickCheckbox(checkboxFor(container, "选择 Root doc"));
    clickCheckbox(checkboxFor(container, "选择 Second root"));
  });
  await flush();
  assert.ok(all(container, (node) => node.textContent.includes("已选 2 项")).length > 0);

  await act(async () => { dispatch(buttonByText(container, "移动到…"), "click"); });
  await act(async () => { dispatch(buttonByText(container, "move-dialog-folder"), "click"); });
  await flush();
  const call = state.calls.find(([name]) => name === "batchMove");
  assert.deepEqual(call[1], {
    materialIds: ["m1", "m4"], folderIds: [], subjectId: "space-1", folderId: "folder-1",
  });
});

test("deleting a folder offers lift and delete-all, and reports the material count", async (t) => {
  const { state, client, queue } = setup();
  const load = makeLoader({
    "@/components/LanguageProvider": { useI18n: () => i18n },
    "@/hooks/useUploads": { uploadQueue: queue, useUploads: () => [] },
    "@/lib/api/material-client": { createMaterialClient: () => client },
    "@/lib/api/errors": { toApiError: (failure) => ({ message: String(failure?.message ?? failure) }) },
    "@/lib/chat/api": { chatApi: { workspaceTree: async () => ({ workspace: "", name: "", entries: [] }) } },
    "@/lib/chat/attachments": { DOCUMENT_EXTENSIONS: [".txt"] },
    "@/components/MaterialMoveDialog": { MaterialMoveDialog: MoveDialogStub },
    "@/components/settings/EditorDialog": { EditorDialog: DialogStub },
    "./widgets/widgetEvents": { askInComposer: noop },
  });
  const { Library } = load("components/chat/Library.tsx");
  const container = await mount(t, h(Library, {
    subjectId: "space-1", subjects: [{ id: "space-1", name: "Space" }], notesChars: 0,
    onOpenNotes: noop, onChange: noop,
  }));
  await flush();

  const openDelete = async () => {
    await act(async () => {
      dispatch(all(container, (node) => node.getAttribute?.("aria-label") === "「Root A」的文件夹操作")[0], "click");
    });
    await act(async () => { dispatch(buttonByText(container, "删除文件夹"), "click"); });
  };

  await openDelete();
  assert.ok(all(container, (node) => node.textContent.includes("把内容移到上一级")).length > 0);
  await act(async () => { dispatch(buttonByText(container, "删除"), "click"); });
  await flush();
  assert.deepEqual(state.calls.find(([name]) => name === "deleteFolder"), ["deleteFolder", "f1", "lift"]);

  await openDelete();
  const radios = all(container, (node) => node.tagName === "INPUT" && node.getAttribute("type") === "radio");
  await act(async () => {
    radios[0].checked = false;
    radios[1].checked = true;
    dispatch(radios[1], "click");
  });
  await flush();
  assert.ok(all(container, (node) => node.textContent.includes("将删除这个文件夹里的 2 份资料")).length > 0);
  await act(async () => { dispatch(buttonByText(container, "删除"), "click"); });
  await flush();
  assert.deepEqual(state.calls.filter(([name]) => name === "deleteFolder").at(-1), ["deleteFolder", "f1", "all"]);
});

test("uploading inside a folder enqueues the folder id", async (t) => {
  const { state, client, queue } = setup();
  const load = makeLoader({
    "@/components/LanguageProvider": { useI18n: () => i18n },
    "@/hooks/useUploads": { uploadQueue: queue, useUploads: () => [] },
    "@/lib/api/material-client": { createMaterialClient: () => client },
    "@/lib/api/errors": { toApiError: (failure) => ({ message: String(failure?.message ?? failure) }) },
    "@/lib/chat/api": { chatApi: { workspaceTree: async () => ({ workspace: "", name: "", entries: [] }) } },
    "@/lib/chat/attachments": { DOCUMENT_EXTENSIONS: [".txt"] },
    "@/components/MaterialMoveDialog": { MaterialMoveDialog: MoveDialogStub },
    "@/components/settings/EditorDialog": { EditorDialog: DialogStub },
    "./widgets/widgetEvents": { askInComposer: noop },
  });
  const { Library } = load("components/chat/Library.tsx");
  const container = await mount(t, h(Library, {
    subjectId: "space-1", subjects: [{ id: "space-1", name: "Space" }], notesChars: 0,
    onOpenNotes: noop, onChange: noop,
  }));
  await flush();

  await act(async () => { dispatch(buttonByText(container, "Root A"), "click"); });
  await flush();
  await act(async () => { await dropFile(container, new File(["quicksort"], "notes.txt")); });
  assert.equal(state.queueCalls.length, 1);
  assert.equal(state.queueCalls[0][1], "space-1");
  assert.equal(state.queueCalls[0][2], "f1");
});

test("move dialog disables the folder itself and its descendants", async (t) => {
  const load = makeLoader({
    "@/components/LanguageProvider": { useI18n: () => i18n },
    "@/components/settings/EditorDialog": { EditorDialog: DialogStub },
  });
  const { MaterialMoveDialog } = load("components/MaterialMoveDialog.tsx");
  const moves = [];
  const folders = [
    { id: "f1", name: "Root A", parentId: null, subjectId: "space-1", createdAt: "" },
    { id: "f2", name: "Child B", parentId: "f1", subjectId: "space-1", createdAt: "" },
    { id: "f3", name: "Other C", parentId: null, subjectId: "space-1", createdAt: "" },
  ];
  const container = await mount(t, h(MaterialMoveDialog, {
    folder: folders[0], subjectId: "space-1", folders, subjects: [{ id: "space-1", name: "Space" }],
    onMove: async (subjectId, folderId) => { moves.push([subjectId, folderId]); }, onClose: noop,
  }));
  await flush();
  const treeButton = (text) => all(container, (node) => node.tagName === "BUTTON" && node.textContent.trim() === text)[0];
  assert.equal(treeButton("Root A").disabled, true);
  assert.equal(treeButton("Child B").disabled, true);
  assert.equal(treeButton("Other C").disabled, false);
  assert.equal(treeButton("根目录").disabled, false);
  await act(async () => { dispatch(treeButton("Other C"), "click"); });
  await flush();
  assert.deepEqual(moves, [["space-1", "f3"]]);
});

test("the general library keeps the flat list when the scope is all", async (t) => {
  const { state, client, queue } = setup();
  const load = makeLoader({
    "@/components/LanguageProvider": { useI18n: () => i18n },
    "@/components/MaterialPreviewPanel": { MaterialPreviewPanel: PreviewStub },
    "@/components/MaterialMoveDialog": { MaterialMoveDialog: MoveDialogStub },
    "@/components/settings/EditorDialog": { EditorDialog: DialogStub },
    "@/components/SourceReferences": { sourceLocation: () => "" },
    "@/hooks/useUploads": { uploadQueue: queue, useUploads: () => [] },
    "@/lib/api/material-client": { createMaterialClient: () => client },
    "@/lib/api/errors": { toApiError: (failure) => ({ message: String(failure?.message ?? failure) }) },
    "@/lib/chat/attachments": { DOCUMENT_EXTENSIONS: [".txt"], MAX_UPLOAD_BYTES: 100 * 1024 * 1024 },
  });
  const { MaterialLibrary } = load("components/MaterialLibrary.tsx");
  const container = await mount(t, h(MaterialLibrary, {
    enabled: true, subjects: [{ id: "space-1", name: "Space" }],
  }));
  await flush();
  assert.equal(buttonByText(container, "新建文件夹"), undefined);
  assert.equal(all(container, (node) => node.getAttribute?.("aria-label") === "文件夹路径").length, 0);
  assert.equal(state.calls.filter(([name]) => name === "folders").length, 0, "全部 scope does not fetch folders");
  assert.ok(all(container, (node) => node.textContent.includes("Root doc")).length > 0);
});

test("an empty space can create its first folder", async (t) => {
  const { state, client, queue } = setup();
  state.materials = [];
  state.folders = [];
  const load = makeLoader({
    "@/components/LanguageProvider": { useI18n: () => i18n },
    "@/hooks/useUploads": { uploadQueue: queue, useUploads: () => [] },
    "@/lib/api/material-client": { createMaterialClient: () => client },
    "@/lib/api/errors": { toApiError: (failure) => ({ message: String(failure?.message ?? failure) }) },
    "@/lib/chat/api": { chatApi: { workspaceTree: async () => ({ workspace: "", name: "", entries: [] }) } },
    "@/lib/chat/attachments": { DOCUMENT_EXTENSIONS: [".txt"] },
    "@/components/settings/EditorDialog": { EditorDialog: DialogStub },
    "./widgets/widgetEvents": { askInComposer: noop },
  });
  const { Library } = load("components/chat/Library.tsx");
  const container = await mount(t, h(Library, {
    subjectId: "space-1", subjects: [{ id: "space-1", name: "Space" }], notesChars: 0,
    onOpenNotes: noop, onChange: noop,
  }));
  await flush();
  assert.ok(all(container, (node) => node.tagName === "BUTTON" && node.textContent.includes("把讲义放进来")).length > 0,
    "empty space shows the upload placeholder");

  await act(async () => { dispatch(buttonByText(container, "新建文件夹"), "click"); });
  await flush();
  const box = all(container, (node) => node.tagName === "INPUT"
    && node.getAttribute("aria-label") === "新建文件夹")[0];
  assert.ok(box, "clicking the toolbar button shows the folder name input");
  await act(async () => { input(box, "First folder"); });
  await act(async () => { dispatch(box, "keydown", { key: "Enter" }); });
  await flush();
  assert.deepEqual(state.calls.find(([name]) => name === "createFolder")[1], {
    name: "First folder", subjectId: "space-1", parentId: null,
  });
});

test("library scopes show a single new-folder input and all clears it", async (t) => {
  const { state, client, queue } = setup();
  const load = makeLoader({
    "@/components/LanguageProvider": { useI18n: () => i18n },
    "@/components/MaterialPreviewPanel": { MaterialPreviewPanel: PreviewStub },
    "@/components/settings/EditorDialog": { EditorDialog: DialogStub },
    "@/components/SourceReferences": { sourceLocation: () => "" },
    "@/hooks/useUploads": { uploadQueue: queue, useUploads: () => [] },
    "@/lib/api/material-client": { createMaterialClient: () => client },
    "@/lib/api/errors": { toApiError: (failure) => ({ message: String(failure?.message ?? failure) }) },
    "@/lib/chat/attachments": { DOCUMENT_EXTENSIONS: [".txt"], MAX_UPLOAD_BYTES: 100 * 1024 * 1024 },
  });
  const { MaterialLibrary } = load("components/MaterialLibrary.tsx");
  const container = await mount(t, h(MaterialLibrary, {
    enabled: true, subjects: [{ id: "space-1", name: "Space" }],
  }));
  await flush();
  const folderInputs = () => all(container, (node) => node.tagName === "INPUT"
    && node.getAttribute("aria-label") === "新建文件夹");
  const checkboxes = () => all(container, (node) => node.tagName === "INPUT"
    && node.getAttribute("type") === "checkbox");

  for (const scope of ["通用资料", "Space"]) {
    await act(async () => { dispatch(buttonByText(container, scope), "click"); });
    await flush();
    await act(async () => { dispatch(buttonByText(container, "新建文件夹"), "click"); });
    await flush();
    assert.equal(folderInputs().length, 1, `${scope} shows exactly one folder input`);
  }

  await act(async () => { dispatch(buttonByText(container, "全部"), "click"); });
  await flush();
  assert.equal(folderInputs().length, 0, "the all scope clears the pending folder input");
  assert.equal(checkboxes().length, 0, "the all scope keeps the flat list without checkboxes");
});

test("batch move dialog disables every moving folder and counts all items", async (t) => {
  const load = makeLoader({
    "@/components/LanguageProvider": { useI18n: () => i18n },
    "@/components/settings/EditorDialog": { EditorDialog: DialogStub },
  });
  const { MaterialMoveDialog } = load("components/MaterialMoveDialog.tsx");
  const folders = [
    { id: "f1", name: "Root A", parentId: null, subjectId: "space-1", createdAt: "" },
    { id: "f2", name: "Child B", parentId: "f1", subjectId: "space-1", createdAt: "" },
    { id: "f3", name: "Other C", parentId: null, subjectId: "space-1", createdAt: "" },
    { id: "f4", name: "Safe D", parentId: null, subjectId: "space-1", createdAt: "" },
  ];
  const container = await mount(t, h(MaterialMoveDialog, {
    materialIds: ["m1", "m2"], folderIds: ["f1", "f3"], subjectId: "space-1",
    folders, subjects: [{ id: "space-1", name: "Space" }], onMove: async () => {}, onClose: noop,
  }));
  await flush();
  assert.ok(all(container, (node) => node.getAttribute?.("aria-label") === "移动 4 项").length > 0);
  const treeButton = (text) => all(container, (node) => node.tagName === "BUTTON" && node.textContent.trim() === text)[0];
  assert.equal(treeButton("Root A").disabled, true);
  assert.equal(treeButton("Child B").disabled, true, "descendants of the first folder are disabled");
  assert.equal(treeButton("Other C").disabled, true, "every selected folder is disabled");
  assert.equal(treeButton("Safe D").disabled, false);
  assert.equal(treeButton("根目录").disabled, false);
});

test("batch move title counts a single folder", async (t) => {
  const load = makeLoader({
    "@/components/LanguageProvider": { useI18n: () => i18n },
    "@/components/settings/EditorDialog": { EditorDialog: DialogStub },
  });
  const { MaterialMoveDialog } = load("components/MaterialMoveDialog.tsx");
  const folders = [{ id: "f1", name: "Root A", parentId: null, subjectId: "space-1", createdAt: "" }];
  const container = await mount(t, h(MaterialMoveDialog, {
    folderIds: ["f1"], subjectId: "space-1", folders,
    subjects: [{ id: "space-1", name: "Space" }], onMove: async () => {}, onClose: noop,
  }));
  await flush();
  assert.ok(all(container, (node) => node.getAttribute?.("aria-label") === "移动 1 项").length > 0);
});

test("moving a folder failure stays in the dialog with its error", async (t) => {
  const { client, queue } = setup();
  client.updateFolder = async () => { throw new Error("同名文件夹"); };
  const load = makeLoader({
    "@/components/LanguageProvider": { useI18n: () => i18n },
    "@/hooks/useUploads": { uploadQueue: queue, useUploads: () => [] },
    "@/lib/api/material-client": { createMaterialClient: () => client },
    "@/lib/api/errors": { toApiError: (failure) => ({ message: String(failure?.message ?? failure) }) },
    "@/lib/chat/api": { chatApi: { workspaceTree: async () => ({ workspace: "", name: "", entries: [] }) } },
    "@/lib/chat/attachments": { DOCUMENT_EXTENSIONS: [".txt"] },
    "@/components/settings/EditorDialog": { EditorDialog: DialogStub },
    "./widgets/widgetEvents": { askInComposer: noop },
  });
  const { Library } = load("components/chat/Library.tsx");
  const container = await mount(t, h(Library, {
    subjectId: "space-1", subjects: [{ id: "space-1", name: "Space" }], notesChars: 0,
    onOpenNotes: noop, onChange: noop,
  }));
  await flush();
  await act(async () => {
    dispatch(all(container, (node) => node.getAttribute?.("aria-label") === "「Root A」的文件夹操作")[0], "click");
  });
  await act(async () => { dispatch(buttonByText(container, "移动文件夹"), "click"); });
  await flush();
  const dialog = all(container, (node) => node.getAttribute?.("aria-label") === "移动文件夹「Root A」")[0];
  const target = all(dialog, (node) => node.tagName === "BUTTON" && node.textContent.trim() === "Other C")[0];
  await act(async () => { dispatch(target, "click"); });
  await flush();
  assert.ok(all(container, (node) => node.getAttribute?.("aria-label") === "移动文件夹「Root A」").length > 0,
    "the dialog stays open");
  assert.ok(hasText(container, "同名文件夹"), "the error is shown inside the dialog");
});

test("deleting a folder failure stays in the dialog with its error", async (t) => {
  const { client, queue } = setup();
  client.deleteFolder = async () => { throw new Error("删除失败"); };
  const load = makeLoader({
    "@/components/LanguageProvider": { useI18n: () => i18n },
    "@/hooks/useUploads": { uploadQueue: queue, useUploads: () => [] },
    "@/lib/api/material-client": { createMaterialClient: () => client },
    "@/lib/api/errors": { toApiError: (failure) => ({ message: String(failure?.message ?? failure) }) },
    "@/lib/chat/api": { chatApi: { workspaceTree: async () => ({ workspace: "", name: "", entries: [] }) } },
    "@/lib/chat/attachments": { DOCUMENT_EXTENSIONS: [".txt"] },
    "@/components/settings/EditorDialog": { EditorDialog: DialogStub },
    "./widgets/widgetEvents": { askInComposer: noop },
  });
  const { Library } = load("components/chat/Library.tsx");
  const container = await mount(t, h(Library, {
    subjectId: "space-1", subjects: [{ id: "space-1", name: "Space" }], notesChars: 0,
    onOpenNotes: noop, onChange: noop,
  }));
  await flush();
  await act(async () => {
    dispatch(all(container, (node) => node.getAttribute?.("aria-label") === "「Root A」的文件夹操作")[0], "click");
  });
  await act(async () => { dispatch(buttonByText(container, "删除文件夹"), "click"); });
  await flush();
  await act(async () => { dispatch(buttonByText(container, "删除"), "click"); });
  await flush();
  assert.ok(all(container, (node) => node.getAttribute?.("aria-label") === "删除文件夹「Root A」").length > 0,
    "the delete dialog stays open");
  assert.ok(hasText(container, "删除失败"), "the delete error is shown inside the dialog");
});

test("move action is available without spaces when the general library has folders", async (t) => {
  const { state, client, queue } = setup();
  state.folders = [{ id: "g1", name: "General folder", parentId: null, subjectId: null, createdAt: "2026-01-01" }];
  state.materials = [{
    id: "m1", title: "General doc", kind: "txt", pageCount: 0, chunkCount: 1,
    createdAt: "2026-01-01", sizeBytes: 3, subjectId: null, folderId: null,
  }];
  const load = makeLoader({
    "@/components/LanguageProvider": { useI18n: () => i18n },
    "@/components/MaterialPreviewPanel": { MaterialPreviewPanel: PreviewStub },
    "@/components/settings/EditorDialog": { EditorDialog: DialogStub },
    "@/components/SourceReferences": { sourceLocation: () => "" },
    "@/hooks/useUploads": { uploadQueue: queue, useUploads: () => [] },
    "@/lib/api/material-client": { createMaterialClient: () => client },
    "@/lib/api/errors": { toApiError: (failure) => ({ message: String(failure?.message ?? failure) }) },
    "@/lib/chat/attachments": { DOCUMENT_EXTENSIONS: [".txt"], MAX_UPLOAD_BYTES: 100 * 1024 * 1024 },
  });
  const { MaterialLibrary } = load("components/MaterialLibrary.tsx");
  const container = await mount(t, h(MaterialLibrary, { enabled: true, subjects: [] }));
  await flush();
  await act(async () => { dispatch(buttonByText(container, "通用资料"), "click"); });
  await flush();
  await act(async () => {
    dispatch(all(container, (node) => node.getAttribute?.("aria-label") === "General doc 更多操作")[0], "click");
  });
  await flush();
  assert.ok(buttonByText(container, "移到…"), "general materials can still be moved when no space exists");
});

test("breadcrumb folder buttons are not hidden from assistive technology", async (t) => {
  const load = makeLoader({
    "@/components/LanguageProvider": { useI18n: () => i18n },
  });
  const { FolderBreadcrumb } = load("components/materials/FolderBreadcrumb.tsx");
  const path = [
    { id: "f1", name: "Root A", parentId: null, subjectId: "space-1", createdAt: "" },
    { id: "f2", name: "Child B", parentId: "f1", subjectId: "space-1", createdAt: "" },
  ];
  const container = await mount(t, h(FolderBreadcrumb, { path, onNavigate: noop, onDropItem: noop }));
  await flush();
  for (const name of ["Root A", "Child B"]) {
    let node = all(container, (item) => item.tagName === "BUTTON" && item.textContent.trim() === name)[0];
    assert.ok(node, `${name} breadcrumb exists`);
    while (node) {
      assert.notEqual(node.getAttribute?.("aria-hidden"), "true", `${name} is not inside aria-hidden`);
      node = node.parentNode;
    }
  }
  assert.ok(all(container, (item) => item.tagName === "SVG" && item.getAttribute("aria-hidden") === "true").length > 0,
    "the separator icon itself stays decorative");
});

test("dragging inside the library does not trigger the page upload highlight", async (t) => {
  const { client, queue } = setup();
  const load = makeLoader({
    "@/components/LanguageProvider": { useI18n: () => i18n },
    "@/components/MaterialPreviewPanel": { MaterialPreviewPanel: PreviewStub },
    "@/components/settings/EditorDialog": { EditorDialog: DialogStub },
    "@/components/SourceReferences": { sourceLocation: () => "" },
    "@/hooks/useUploads": { uploadQueue: queue, useUploads: () => [] },
    "@/lib/api/material-client": { createMaterialClient: () => client },
    "@/lib/api/errors": { toApiError: (failure) => ({ message: String(failure?.message ?? failure) }) },
    "@/lib/chat/attachments": { DOCUMENT_EXTENSIONS: [".txt"], MAX_UPLOAD_BYTES: 100 * 1024 * 1024 },
  });
  const { MaterialLibrary } = load("components/MaterialLibrary.tsx");
  const container = await mount(t, h(MaterialLibrary, {
    enabled: true, subjects: [{ id: "space-1", name: "Space" }],
  }));
  await flush();
  const page = container.firstChild;
  const internal = new Event("dragover", { bubbles: true, cancelable: true });
  Object.assign(internal, { dataTransfer: { types: ["application/x-knowgap-material"] } });
  await act(async () => { page.dispatchEvent(internal); });
  assert.equal(internal.defaultPrevented, false, "an internal drag is not treated as a file upload");

  const files = new Event("dragover", { bubbles: true, cancelable: true });
  Object.assign(files, { dataTransfer: { types: ["Files"] } });
  await act(async () => { page.dispatchEvent(files); });
  assert.equal(files.defaultPrevented, true, "a file drag still enables the upload target");
});
