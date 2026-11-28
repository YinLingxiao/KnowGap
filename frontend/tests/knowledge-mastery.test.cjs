const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const test = require("node:test");
const React = require("react");
const ts = require("typescript");
const { resolveI18n } = require("./i18n-support.cjs");

function load(file, stubs = {}) {
  const filename = path.join(__dirname, "../src", file);
  const { outputText } = ts.transpileModule(fs.readFileSync(filename, "utf8"), {
    fileName: filename,
    compilerOptions: { module: ts.ModuleKind.CommonJS, jsx: ts.JsxEmit.ReactJSX, target: ts.ScriptTarget.ES2020 },
  });
  const mod = { exports: {} };
  const localRequire = (id) => {
    if (id in stubs) return stubs[id];
    if (id.endsWith(".css")) return { default: new Proxy({}, { get: (_, key) => String(key) }) };
    if (id === "lucide-react") return new Proxy({}, { get: () => () => null });
    if (id === "@/lib/cx") return { cx: (...values) => values.filter(Boolean).join(" ") };
    return resolveI18n(id) ?? require(id);
  };
  new Function("require", "module", "exports", outputText)(localRequire, mod, mod.exports);
  return mod.exports;
}

function harness() {
  const slots = [];
  let cursor = 0;
  const state = (initial) => {
    const index = cursor++;
    if (!(index in slots)) slots[index] = typeof initial === "function" ? initial() : initial;
    return [slots[index], (next) => { slots[index] = typeof next === "function" ? next(slots[index]) : next; }];
  };
  const hooks = {
    ...React,
    useState: state,
    useCallback: (fn) => fn,
    useMemo: (fn) => fn(),
    useRef: (current) => state({ current })[0],
    useEffect: (fn) => {
      const index = cursor++;
      if (!(index in slots)) {
        slots[index] = true;
        fn();
      }
    },
  };
  function render(Component, props, expandNames) {
    cursor = 0;
    function expand(node) {
      if (Array.isArray(node)) return node.map(expand);
      if (!React.isValidElement(node)) return node;
      if (typeof node.type === "function" && expandNames.includes(node.type.name)) {
        return expand(node.type(node.props));
      }
      return { ...node, props: { ...node.props, children: expand(node.props.children) } };
    }
    return expand(Component(props));
  }
  return { hooks, render };
}

function collect(node, predicate) {
  if (Array.isArray(node)) return node.flatMap((child) => collect(child, predicate));
  if (!React.isValidElement(node)) return [];
  return [...(predicate(node) ? [node] : []), ...collect(node.props.children, predicate)];
}

function textOf(node) {
  if (Array.isArray(node)) return node.map(textOf).join("");
  if (React.isValidElement(node)) return textOf(node.props.children);
  return typeof node === "string" || typeof node === "number" ? String(node) : "";
}

const point = (id, name, level, memoryIds = [], threadIds = []) => ({
  id, name, level, memoryIds, threadIds, source: "outline", description: "",
  confidence: 0.87231, score: 0.81622, lastEvidenceAt: "2026-11-27T06:00:00Z",
});

const points = [
  point("p-1", "栈", "unmastered", ["mem-1", "mem-2"]),
  point("p-2", "队列", "mastered", ["mem-3"]),
  point("p-3", "树", "learning", [], ["thread-1"]),
  point("p-4", "堆", "insufficient_evidence"),
];

const settle = () => new Promise((resolve) => setImmediate(resolve));

test("knowledge API maps scoped IDs, tier and internal evidence fields", async () => {
  const calls = [];
  const raw = {
    id: "p-1", name: "栈", description: "", source: "outline", sort_order: 3, parent_id: "p-ancestor",
    level: "unmastered", score: 0, confidence: 0.7, last_evidence_at: "2026-11-27T06:00:00Z",
    memory_ids: ["mem-1"], thread_ids: ["thread-1"],
  };
  const { chatApi } = load("lib/chat/api.ts", {
    "@/lib/api/errors": {},
    "@/lib/api/http-client": { request: async (...args) => { calls.push(args); return { knowledge: [raw] }; } },
    "@/lib/config": { API_BASE_URL: "api" },
    "./plan": {},
  });
  assert.deepEqual(await chatApi.spaceKnowledge("space/a"), [{
    id: "p-1", name: "栈", description: "", source: "outline", sortOrder: 3, parentId: "p-ancestor",
    level: "unmastered", score: 0, confidence: 0.7, lastEvidenceAt: "2026-11-27T06:00:00Z",
    memoryIds: ["mem-1"], threadIds: ["thread-1"],
  }]);
  assert.deepEqual(calls, [["api", "/api/subjects/space%2Fa/knowledge", { cache: "no-store" }]]);
});

test("fog graph renders accessible localized badges on existing nodes", async () => {
  const h = harness();
  const refreshed = [];
  const { mapConceptGraph } = load("lib/chat/conceptGraph.ts", {
    "@/lib/api/http-client": {}, "@/lib/config": {},
  });
  const fog = mapConceptGraph({
    subject_id: "space", cached: false, nodes: [{ id: "fog-1", name: "堆", summary: "堆结构", knowledge_id: "p-4" }],
  });
  const { ConceptGraph } = load("components/chat/ConceptGraph.tsx", {
    react: h.hooks,
    "@/lib/api/errors": {},
    "@/lib/chat/api": { chatApi: { spaceKnowledge: async (id) => { refreshed.push(id); return points; } } },
    "@/lib/chat/conceptGraph": { conceptGraphApi: { get: async () => fog } },
    "@/lib/chat/insights": { insightsApi: { getInsights: async () => ({
      subject: { id: "space", name: "数据结构" },
      mastered: [{ id: "mem-3", topic: "队列" }],
      misconceptions: [{ id: "mem-1", topic: "栈", evidence: [] }],
      threads: [{ id: "thread-1", title: "树", status: "open", memoryIds: [] }],
    }) } },
  });
  const props = { subjectId: "space", subjectName: "数据结构", onAttack() {}, onOpenThread() {} };
  h.render(ConceptGraph, props, ["NodeMasteryBadge"]);
  await settle();
  const tree = h.render(ConceptGraph, props, ["NodeMasteryBadge"]);
  const nodes = collect(tree, (node) => node.props["data-node"]);
  const labels = Object.fromEntries(nodes.map((node) => [
    node.props["data-node"], collect(node, (child) => child.props["data-level"]).map(textOf),
  ]));
  assert.deepEqual(labels, { "mem-3": ["已掌握"], "mem-1": ["未掌握"], "thread-1": ["学习中"], "fog-1": ["证据不足"] });
  assert.ok(nodes.every((node) => node.props["aria-label"].endsWith(labels[node.props["data-node"]][0])));
  assert.doesNotMatch(textOf(tree), /0\.87231|0\.81622|\d+%/);
  assert.deepEqual(refreshed, ["space", "space"]);
  const otherSpace = h.render(ConceptGraph, { ...props, subjectId: "other" }, ["NodeMasteryBadge"]);
  assert.equal(collect(otherSpace, (node) => node.props["data-level"]).length, 0);
});

test("fog graph shows a shared thread tier and omits conflicting tiers", async () => {
  const h = harness();
  const sharedPoints = [
    point("p-1", "栈", "mastered", [], ["same", "mixed"]),
    point("p-2", "队列", "mastered", [], ["same", "mixed"]),
    point("p-3", "树", "unmastered", [], ["mixed"]),
    point("p-4", "堆", "mastered", [], ["mixed"]),
  ];
  const { ConceptGraph } = load("components/chat/ConceptGraph.tsx", {
    react: h.hooks,
    "@/lib/api/errors": {},
    "@/lib/chat/api": { chatApi: { spaceKnowledge: async () => sharedPoints } },
    "@/lib/chat/conceptGraph": { conceptGraphApi: { get: async () => ({ subjectId: "space", nodes: [] }) } },
    "@/lib/chat/insights": { insightsApi: { getInsights: async () => ({
      subject: { id: "space", name: "数据结构" },
      mastered: [],
      misconceptions: [],
      threads: [["same", "同档"], ["mixed", "混档"], ["unlinked", "待关联"]].map(([id, title]) => ({
        id, title, status: "open", memoryIds: [],
      })),
    }) } },
  });
  const props = { subjectId: "space", subjectName: "数据结构", onAttack() {}, onOpenThread() {} };
  h.render(ConceptGraph, props, ["NodeMasteryBadge"]);
  await settle();
  const tree = h.render(ConceptGraph, props, ["NodeMasteryBadge"]);
  const nodes = collect(tree, (node) => node.props["data-node"]);
  const badges = Object.fromEntries(nodes.map((node) => [
    node.props["data-node"], collect(node, (child) => child.props["data-level"]).map(textOf),
  ]));
  assert.deepEqual(badges, { same: ["已掌握"], mixed: [], unlinked: ["证据不足"] });
  const accessibleNames = Object.fromEntries(nodes.map((node) => [node.props["data-node"], node.props["aria-label"]]));
  assert.match(accessibleNames.same, /同档 · 已掌握$/);
  assert.match(accessibleNames.mixed, /· 混档$/);
  assert.match(accessibleNames.unlinked, /待关联 · 证据不足$/);
});

test("memory settings show one row per point with four tiers and retain evidence controls", async () => {
  globalThis.document ??= { addEventListener() {}, removeEventListener() {} };
  const h = harness();
  function MemoryItem() { return null; }
  const { SpaceSettingsDialog } = load("components/chat/SpaceSettingsDialog.tsx", {
    react: h.hooks,
    "@/lib/chat/api": { chatApi: { spaceKnowledge: async () => points, spaceMemorySync: async () => null } },
    "@/lib/api/errors": {},
    "@/lib/api/model-library": {},
    "./MemoryDrawer": { MemoryItem, KIND_KEY: {} },
    "./ModelPicker": {},
    "./SpaceAppearancePicker": {},
    "./SpaceDeleteConfirmation": {},
    "./SpaceIcon": {},
  });
  const props = {
    subject: { id: "space", instructions: "" },
    initialTab: "memory",
    memories: ["mem-1", "mem-2", "mem-3", "foreign"].map((id) => ({
      id, subjectId: id === "foreign" ? "other" : "space", kind: "misconception",
    })),
    onUpdateMemory() {},
    onDeleteMemory() {},
  };
  h.render(SpaceSettingsDialog, props, ["MemoryPane"]);
  await settle();
  const tree = h.render(SpaceSettingsDialog, props, ["MemoryPane"]);
  const rows = collect(tree, (node) => node.type === "li");
  assert.deepEqual(rows.map(textOf), ["栈未掌握", "队列已掌握", "树学习中", "堆证据不足"]);
  const controls = collect(tree, (node) => node.type === MemoryItem);
  assert.deepEqual(controls.map((node) => node.props.memory.id), ["mem-1", "mem-2", "mem-3"]);
  assert.equal(controls[0].props.onUpdate, props.onUpdateMemory);
  assert.equal(controls[0].props.onDelete, props.onDeleteMemory);
  assert.doesNotMatch(textOf(tree), /0\.87231|0\.81622/);
  const i18n = resolveI18n("@/lib/i18n");
  assert.deepEqual(points.map(({ level }) => i18n.translate("en", `knowledge.${level}`)),
                   ["Not mastered", "Mastered", "Learning", "Insufficient evidence"]);
});
