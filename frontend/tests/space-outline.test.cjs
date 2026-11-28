const { test } = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const React = require("react");
const ts = require("typescript");
const { act, all, dispatch, input, mount } = require("./component-dom.cjs");

const src = path.resolve(__dirname, "../src");
const read = (file) => fs.readFileSync(path.join(src, file), "utf8");
const modules = new Map();
const h = React.createElement;
const empty = () => null;
const noop = () => {};
const unseen = new Proxy({}, { get: () => empty });
const user = { id: "learner", displayName: "Learner" };
const session = { queue: null, materials: [] };
const toasts = { toasts: [], push: noop, dismiss: noop };
const chatAppDependencies = {
  "@/hooks/useQuickShortcut": { useQuickShortcut: () => null },
  "@/lib/api/ai-config": { getAIConfig: async () => ({ configured: true }) },
  "@/lib/appearance": { applyAppearance: noop, readAppearance: noop },
  "../auth/useAuth": { useAuth: () => ({ status: "ready", user }) },
  "../ui/Toaster": { Toaster: empty, useToasts: () => toasts },
  "./ConversationSidebar": { ConversationSidebar: ({ onCreateSpace, onOpenSubject, subjects }) => h("nav", null,
    h("button", { onClick: onCreateSpace }, "Create space"),
    subjects.map((subject) => h("button", { key: subject.id, onClick: () => onOpenSubject(subject.id) }, subject.name))) },
  "./ModelPicker": { OPEN_SETTINGS_EVENT: "test:settings" },
  "../onboarding/coach": { CHEATSHEET_OPENED_EVENT: "test:cheatsheet", OPEN_SPACE_PANEL_EVENT: "test:space-panel" },
  "./AgendaToolCard": { OPEN_AGENDA_EVENT: "test:agenda" },
  "./SubjectPage": { SubjectPage: TestSubjectPage, rememberSpacePanel: noop },
  "./Composer": { Composer: ({ mode }) => h("output", null, `Answer mode: ${mode ?? "default"}`) },
};
const appModules = new Set([
  "@/hooks/useChat", "@/hooks/useUploads", "@/components/LanguageProvider", "@/lib/config", "@/lib/cx",
  "@/lib/i18n/errors", "@/lib/chat/api", "@/lib/chat/spaceOutline", "./widgets/SpaceOutlineCard", "./CreateSpaceDialog",
]);

function TestSubjectPage({ chat, subject }) {
  const [libraryOpen, setLibraryOpen] = React.useState(true);
  const onMaterialsChange = (event) => {
    session.libraryChanges?.push(event);
    void chat.loadSubjects(event);
  };
  return h("article", { "aria-label": "Space page" },
    h("h1", null, subject.name),
    h("button", { onClick: () => chat.setMode("plan") }, "Select Plan"),
    h("output", null, `Answer mode: ${chat.mode ?? "default"}`),
    h("button", { onClick: () => void chat.loadSubjects() }, "Refresh spaces"),
    h(WidgetScopeContext.Provider, { value: subject.mainConversationId }, h(SpaceOutlineCard, { data: outline })),
    h("button", { onClick: () => setLibraryOpen((open) => !open) }, "Toggle library"),
    libraryOpen && h(Library, { subjectId: subject.id, subjects: chat.subjects, notesChars: 0,
      onChange: onMaterialsChange, onOpenNotes: noop }));
}

function load(file) {
  file = file.replaceAll("\\", "/");
  if (modules.has(file)) return modules.get(file).exports;
  const entry = { exports: {} };
  modules.set(file, entry);
  const code = ts.transpileModule(read(file), {
    compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2020, jsx: ts.JsxEmit.ReactJSX },
  }).outputText;
  const dependency = (specifier) => {
    if (specifier.endsWith(".css")) return { default: {} };
    if (specifier === "@/components/LanguageProvider") {
      return { useI18n: () => i18n };
    }
    if (specifier === "@/lib/config") return { DATA_SOURCE: "api", API_BASE_URL: "http://knowgap.test" };
    if (specifier === "@/lib/api/material-client") return { createMaterialClient: () => ({
      list: async () => session.materials,
    }) };
    if (specifier === "@/hooks/useUploads") return {
      get uploadQueue() { return session.queue; },
      useUploads(subjectId) {
        const queue = session.queue;
        return React.useSyncExternalStore(queue.subscribe, queue.snapshot).filter((job) => job.subjectId === subjectId);
      },
    };
    if (specifier === "./SpaceAppearancePicker") return { SpaceAppearancePicker: empty };
    if (specifier === "./SpaceIcon") return { DEFAULT_SPACE_ICON: "folder" };
    if (specifier === "@/components/MaterialMoveDialog") return { MaterialMoveDialog: empty };
    if (file.endsWith("/ChatApp.tsx") && !appModules.has(specifier) && specifier.startsWith(".")) {
      return chatAppDependencies[specifier] ?? unseen;
    }
    if (specifier in chatAppDependencies) return chatAppDependencies[specifier];
    if (!specifier.startsWith(".") && !specifier.startsWith("@/")) return require(specifier);
    const resolved = specifier.startsWith("@/") ? specifier.slice(2) : path.join(path.dirname(file), specifier);
    const candidate = [resolved + ".ts", resolved + ".tsx", path.join(resolved, "index.ts")]
      .find((file) => fs.existsSync(path.join(src, file)));
    if (!candidate) throw new Error(`Cannot load ${specifier} from ${file}`);
    return load(candidate);
  };
  new Function("module", "exports", "require", code)(entry, entry.exports, dependency);
  return entry.exports;
}

const { translate, translatePhrase } = load("lib/i18n/index.ts");
const i18n = { lang: "en", t: (key, vars) => translate("en", key, vars), tx: (text, vars) => translatePhrase("en", text, vars) };
const { createUploadQueue } = load("lib/materials/uploads.ts");
const { OUTLINE_CONFIRMED_EVENT, whenOutlineReady } = load("lib/chat/spaceOutline.ts");
const { chatApi, mapSpaceOutline } = load("lib/chat/api.ts");
const { SpaceOutlineCard } = load("components/chat/widgets/SpaceOutlineCard.tsx");
const { WidgetScopeContext } = load("components/chat/widgets/widgetEvents.ts");
const { Library } = load("components/chat/Library.tsx");
const { ChatApp } = load("components/chat/ChatApp.tsx");
const turn = () => new Promise((resolve) => setImmediate(resolve));
const file = (name) => ({ name, size: 10 });

const outline = {
  type: "space_outline", subject_id: "s/a", conversation_id: "main", revision: 1,
  based_on_materials: false, confirmed: false, can_generate_route: false, confirmation_event: null,
  chapters: [{ title: "Foundations", points: [{ id: "p1", name: "FIFO", description: "Explain FIFO.", source: null }] }],
};
const confirmation = {
  type: "outline_confirmed", subject_id: "s/a", conversation_id: "main",
  confirmed_at: "2026-11-28T00:00:00Z", knowledge_ids: ["kp-1"],
};

const subject = {
  id: outline.subject_id, name: "Algorithms", mainConversationId: outline.conversation_id,
  progress: { lastStudiedAt: null }, updatedAt: "2026-11-28T00:00:00Z", materialCount: 0,
};
const button = (tree, label) => all(tree, (node) => node.tagName === "BUTTON" && node.textContent === label)[0];
const click = async (tree, label) => {
  const node = button(tree, label);
  assert.ok(node, `Expected button: ${label}`);
  assert.equal(node.disabled, false);
  await act(() => dispatch(node, "click"));
};
const fileInput = (tree) => all(tree, (node) => node.tagName === "INPUT" && node.type === "file")[0];
const selectFile = async (tree, selected) => {
  const node = fileInput(tree);
  assert.ok(node);
  node.files = [selected];
  await act(() => dispatch(node, "change"));
};

function mockApp(t, subjects) {
  session.materials = [];
  session.libraryChanges = [];
  const uploads = [];
  session.queue = createUploadQueue((file, subjectId) => new Promise((resolve) => {
    uploads.push({ file, subjectId, finish: () => {
      const material = { id: file.name, title: file.name, subjectId, createdAt: subject.updatedAt, pageCount: 1, chunkCount: 1 };
      session.materials = [...session.materials, material];
      resolve(material);
    } });
  }));
  t.mock.method(globalThis, "fetch", async () => new Response(null, { status: 200 }));
  t.mock.method(chatApi, "onboardingStatus", async () => ({ status: "completed" }));
  t.mock.method(chatApi, "listConversations", async () => []);
  t.mock.method(chatApi, "listMemories", async () => []);
  t.mock.method(chatApi, "listProblems", async () => []);
  t.mock.method(chatApi, "workspaceTree", async () => ({ workspace: "", name: "", entries: [] }));
  t.mock.method(chatApi, "getConversation", async () => ({ id: "main", kind: "main", messages: [], subjectId: subject.id }));
  const listSubjects = t.mock.method(chatApi, "listSubjects", async () => subjects.map((space) => ({
    ...space, materialCount: session.materials.filter((material) => material.subjectId === space.id).length,
  })));
  const generate = t.mock.method(chatApi, "generateSpaceOutline", async () => mapSpaceOutline(outline));
  return { uploads, listSubjects, generate };
}

test("returning directly from a space to general chat clears the selected mode", async (t) => {
  const subjects = [subject];
  mockApp(t, subjects);
  const tree = await mount(t, h(ChatApp));
  await click(tree, subject.name);
  await click(tree, "Select Plan");
  assert.ok(tree.textContent.includes("Answer mode: plan"));

  let returnToChat;
  t.mock.method(window, "setTimeout", (callback, delay) => {
    if (delay !== 1500) return setTimeout(callback, delay);
    returnToChat = callback;
    return 0;
  });
  subjects.length = 0;
  await click(tree, "Refresh spaces");
  assert.equal(typeof returnToChat, "function");
  await act(() => returnToChat());
  assert.ok(tree.textContent.includes("Answer mode: default"));
  assert.ok(!tree.textContent.includes("Answer mode: plan"));
});

test("creation enqueues selected files and enters before parsing finishes", async (t) => {
  const { uploads, generate } = mockApp(t, []);
  const create = t.mock.method(chatApi, "createSubject", async () => subject);
  const tree = await mount(t, h(ChatApp));
  await click(tree, "Create space");
  assert.ok(tree.textContent.includes(i18n.t("createSpace.materialsRecommendation")));
  const name = all(tree, (node) => node.getAttribute("id") === "space-name-input")[0];
  await act(() => input(name, "Algorithms"));
  const selected = new File(["# FIFO"], "notes.md");
  await selectFile(tree, selected);
  assert.ok(tree.textContent.includes(selected.name));
  await click(tree, i18n.t("common.create"));

  assert.equal(create.mock.calls[0].arguments[0].name, subject.name);
  assert.deepEqual(uploads.map(({ file, subjectId }) => [file, subjectId]), [[selected, subject.id]]);
  assert.ok(all(tree, (node) => node.getAttribute("aria-label") === "Space page").length);
  assert.equal(session.queue.snapshot()[0].state, "uploading");
  assert.equal(generate.mock.callCount(), 0);
  await act(() => uploads[0].finish());
  assert.equal(generate.mock.callCount(), 1);
});

test("upload completion refreshes the open library and the outline material count once", async (t) => {
  const { uploads, listSubjects } = mockApp(t, [subject]);
  const tree = await mount(t, h(ChatApp));
  await click(tree, subject.name);
  assert.ok(button(tree, "Regenerate"));
  const baseline = listSubjects.mock.callCount();
  await selectFile(tree, new File(["# Lecture"], "lecture.md"));
  assert.equal(listSubjects.mock.callCount(), baseline);
  assert.ok(button(tree, "Regenerate"));
  await act(() => uploads[0].finish());
  assert.equal(listSubjects.mock.callCount(), baseline + 1);
  assert.equal(session.libraryChanges.length, 1);
  assert.equal(session.libraryChanges[0].type, "done");
  assert.ok(all(tree, (node) => node.getAttribute("title") === "lecture.md").length);
  assert.ok(button(tree, "Regenerate from materials"));
  assert.equal(button(tree, "Regenerate"), undefined);

  await selectFile(tree, new File(["# Second lecture"], "second.md"));
  await click(tree, "Toggle library");
  await act(() => uploads[1].finish());
  assert.equal(listSubjects.mock.callCount(), baseline + 2);
  assert.equal(session.libraryChanges.length, 1);
});

test("waits for queued and parsing files in this space", async () => {
  const running = new Map();
  const queue = createUploadQueue((file) => new Promise((resolve, reject) => {
    running.set(file.name, { resolve, reject });
  }), { concurrency: 2 });
  queue.enqueue([file("first"), file("second"), file("third")], "space");
  queue.enqueue([file("unrelated")], "other");
  const calls = [];
  whenOutlineReady(queue, "space", () => calls.push("space"));
  assert.deepEqual(calls, []);

  running.get("first").resolve({ id: "material-1" });
  await turn();
  assert.equal(running.has("third"), true);
  running.get("second").reject(new Error("parse failed"));
  await turn();
  assert.deepEqual(calls, []);
  assert.equal(running.has("unrelated"), true);
  running.get("third").resolve({ id: "material-3" });
  await turn();
  assert.deepEqual(calls, ["space"]);
  assert.equal(queue.snapshot().find((job) => job.name === "second").state, "failed");
  running.get("unrelated").resolve({ id: "material-4" });
  await turn();
  assert.deepEqual(calls, ["space"]);

  const retry = queue.snapshot().find((job) => job.name === "second");
  queue.retry(retry.id);
  whenOutlineReady(queue, "space", () => calls.push("retry"));
  assert.deepEqual(calls, ["space"]);
  queue.cancel(retry.id);
  assert.deepEqual(calls, ["space", "retry"]);
});

test("outline API scopes request, maps persisted state and sends edits", async (t) => {
  const requests = [];
  t.mock.method(globalThis, "fetch", async (url, options) => {
    if (url.endsWith("/api/conversations/main")) {
      return new Response(JSON.stringify({ id: "main", messages: [
        { id: "reply", role: "assistant" },
        { id: "outline", role: "assistant", space_outline_card: true },
      ] }), { status: 200 });
    }
    const body = JSON.parse(options.body);
    requests.push({ url, method: options.method, body });
    const response = body.action === "confirm"
      ? { ...outline, revision: 2, confirmed: true, can_generate_route: true, confirmation_event: confirmation }
      : outline;
    return new Response(JSON.stringify(response), { status: 200 });
  });

  const draft = await chatApi.generateSpaceOutline("s/a", "en");
  await chatApi.generateSpaceOutline("s/a", "zh", draft);
  await chatApi.editSpaceOutline(draft, { action: "rename", pointId: "p1", name: "Queue order" });
  await chatApi.editSpaceOutline(draft, { action: "delete", pointId: "p1" });
  const confirmed = await chatApi.editSpaceOutline(draft, { action: "confirm" });
  const main = await chatApi.getConversation("main");
  assert.deepEqual(main.messages.map(({ id, spaceOutlineCard }) => [id, spaceOutlineCard]), [
    ["reply", false], ["outline", true],
  ]);
  assert.equal(draft.basedOnMaterials, false);
  assert.equal(confirmed.confirmed, true);
  assert.equal(confirmed.canGenerateRoute, true);
  assert.deepEqual(confirmed.confirmationEvent, {
    type: "outline_confirmed", subjectId: "s/a", conversationId: "main",
    confirmedAt: confirmation.confirmed_at, knowledgeIds: ["kp-1"],
  });
  assert.ok(requests.every(({ url }) => url.endsWith("/api/subjects/s%2Fa/outline")));
  assert.deepEqual(requests.map(({ method, body }) => [method, body]), [
    ["POST", { language: "en" }],
    ["POST", { language: "zh", conversation_id: "main", revision: 1 }],
    ["PATCH", { conversation_id: "main", revision: 1, action: "rename", point_id: "p1", name: "Queue order" }],
    ["PATCH", { conversation_id: "main", revision: 1, action: "delete", point_id: "p1" }],
    ["PATCH", { conversation_id: "main", revision: 1, action: "confirm" }],
  ]);
});

const scopedCard = (data, conversation = "main") =>
  h(WidgetScopeContext.Provider, { value: conversation }, h(SpaceOutlineCard, { data }));
const pointInput = (tree) => all(tree, (node) => node.tagName === "INPUT")[0];
const pointName = (tree, name) => all(tree, (node) => node.tagName === "STRONG" && node.textContent === name)[0];
const outlineToggle = (tree) => all(tree, (node) => node.tagName === "BUTTON" && node.getAttribute("aria-controls"))[0];
const actions = (tree) => all(tree, (node) => node.tagName === "BUTTON" && node !== outlineToggle(tree));
const openOutline = async (tree) => {
  const toggle = outlineToggle(tree);
  await act(() => dispatch(toggle, "click"));
  assert.equal(toggle.getAttribute("aria-expanded"), "true");
};

test("renaming a point submits on Enter and blur and cancels with Escape", async (t) => {
  const edit = t.mock.method(chatApi, "editSpaceOutline", async (draft, action) => ({
    ...draft, revision: draft.revision + 1,
    chapters: draft.chapters.map((chapter) => ({ ...chapter, points: chapter.points.map((point) => ({
      ...point, name: action.name,
    })) })),
  }));
  const tree = await mount(t, scopedCard(outline));
  await openOutline(tree);
  assert.ok(tree.textContent.includes("Not based on your materials"));
  assert.ok(tree.textContent.includes("Foundations"));
  assert.ok(tree.textContent.includes("Explain FIFO."));
  assert.deepEqual(actions(tree).map((node) => node.textContent),
    ["Rename", "Delete", "Confirm", "Regenerate"]);

  await click(tree, "Rename");
  const enter = pointInput(tree);
  assert.equal(enter, document.activeElement);
  await act(() => input(enter, " First in, first out "));
  await act(() => dispatch(enter, "keydown", { key: "Enter" }));
  assert.equal(pointInput(tree), undefined);
  assert.ok(pointName(tree, "First in, first out"));

  await click(tree, "Rename");
  const blur = pointInput(tree);
  await act(() => input(blur, "Queue order"));
  await act(() => blur.blur());
  assert.equal(pointInput(tree), undefined);
  assert.ok(pointName(tree, "Queue order"));

  await click(tree, "Rename");
  const escape = pointInput(tree);
  await act(() => input(escape, "Discarded"));
  await act(() => dispatch(escape, "keydown", { key: "Escape" }));
  assert.equal(pointInput(tree), undefined);
  assert.ok(pointName(tree, "Queue order"));
  assert.deepEqual(edit.mock.calls.map(({ arguments: [draft, action] }) => [draft.revision, action]), [
    [1, { action: "rename", pointId: "p1", name: "First in, first out" }],
    [2, { action: "rename", pointId: "p1", name: "Queue order" }],
  ]);
});

test("deleting a point updates the card and confirming dispatches the outline event", async (t) => {
  const draft = { ...outline, chapters: [{ ...outline.chapters[0], points: [
    ...outline.chapters[0].points, { id: "p2", name: "Queue order", description: "Define queue order.", source: null },
  ] }] };
  const saved = mapSpaceOutline({ ...draft, revision: 3, confirmed: true, can_generate_route: true,
    confirmation_event: confirmation });
  const edit = t.mock.method(chatApi, "editSpaceOutline", async (current, action) => {
    const chapters = current.chapters.map((chapter) => ({ ...chapter,
      points: chapter.points.filter((point) => point.id !== action.pointId) }));
    return action.action === "confirm" ? { ...saved, chapters } : { ...current, revision: 2, chapters };
  });
  const tree = await mount(t, scopedCard(draft));
  assert.equal(OUTLINE_CONFIRMED_EVENT, "knowgap:outline-confirmed");
  const events = [];
  window.addEventListener(OUTLINE_CONFIRMED_EVENT, (event) => events.push(event.detail));
  await openOutline(tree);
  await click(tree, "Delete");
  assert.equal(pointName(tree, "FIFO"), undefined);
  assert.ok(pointName(tree, "Queue order"));
  assert.deepEqual(events, []);

  await click(tree, "Confirm");
  assert.deepEqual(edit.mock.calls.map(({ arguments: [current, action] }) => [current.revision, action]), [
    [1, { action: "delete", pointId: "p1" }], [2, { action: "confirm" }],
  ]);
  assert.deepEqual(events, [saved.confirmationEvent]);
  assert.ok(tree.textContent.includes("Confirmed · Ready for route planning"));
  assert.equal(actions(tree).length, 0);
});

test("restored outline renders confirmed state and materials only in its main conversation", async (t) => {
  const restored = {
    ...outline, revision: 3, confirmed: true, can_generate_route: true, based_on_materials: true,
    confirmation_event: confirmation, chapters: [{ title: "Foundations", points: [
      { id: "p1", name: "Queue order", description: "Explain FIFO.", source: { id: "m1", title: "lecture.md" } },
    ] }],
  };
  const tree = await mount(t, h(React.Fragment, null, scopedCard(restored),
    h("div", { id: "other-conversation" }, scopedCard(outline, "other-conversation"))));
  await openOutline(tree);
  assert.ok(pointName(tree, "Queue order"));
  assert.ok(tree.textContent.includes("lecture.md"));
  assert.ok(tree.textContent.includes("Confirmed · Ready for route planning"));
  assert.ok(!tree.textContent.includes("Not based on your materials"));
  assert.equal(actions(tree).length, 0);
  assert.equal(all(tree, (node) => node.getAttribute("id") === "other-conversation")[0].textContent, "");
});
