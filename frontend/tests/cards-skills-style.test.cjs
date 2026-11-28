const { test } = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const React = require("react");
const ts = require("typescript");
const { renderToStaticMarkup } = require("react-dom/server");
const { act, all, dispatch, input, mount } = require("./component-dom.cjs");

const src = path.resolve(__dirname, "../src");
const read = (file) => fs.readFileSync(path.join(src, file), "utf8");
const h = React.createElement;
const language = React.createContext("en");
const classes = new Proxy({}, { get: (_, key) => key });
const chat = "components/chat";
const widgets = `${chat}/widgets`;
const modules = new Map();
const stubs = {
  "components/LanguageProvider": { useI18n: () => {
    const lang = React.useContext(language);
    return React.useMemo(() => ({
      lang,
      t: (key, vars) => translate(lang, key, vars),
      tx: (text, vars) => translatePhrase(lang, text, vars),
    }), [lang]);
  } },
  "lib/config": { API_BASE_URL: "http://knowgap.test" },
  "hooks/useUploads": {},
  "next/dynamic": { default: () => () => null },
  [`${chat}/math`]: {},
  [`${chat}/MemoryDrawer`]: {},
  [`${widgets}/VisionBits`]: {},
};

function load(file) {
  if (modules.has(file)) return modules.get(file).exports;
  const filename = [`${file}.ts`, `${file}.tsx`, `${file}/index.ts`]
    .find((candidate) => fs.existsSync(path.join(src, candidate)));
  const code = ts.transpileModule(read(filename), {
    compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022, jsx: ts.JsxEmit.ReactJSX },
  }).outputText;
  const module = { exports: {} };
  modules.set(file, module);
  new Function("module", "exports", "require", code)(module, module.exports, (id) => {
    if (id.endsWith(".css")) return { default: classes };
    if (id in stubs) return stubs[id];
    const local = id.startsWith("@/") ? id.slice(2)
      : id.startsWith(".") ? path.posix.join(path.posix.dirname(filename), id) : null;
    return local ? stubs[local] ?? load(local) : require(id);
  });
  return module.exports;
}

const { translate, translatePhrase } = load("lib/i18n");
const { chatApi, mapSpaceOutline } = load("lib/chat/api");
const { LearningWidget, WidgetLiveContext } = load(`${chat}/LearningWidget`);
const { SpaceOutlineCard } = load(`${widgets}/SpaceOutlineCard`);
const { WidgetScopeContext } = load(`${widgets}/widgetEvents`);
const SkillsPane = load("components/settings/panes/SkillsPane").default;

const outline = {
  type: "space_outline", subject_id: "space", conversation_id: "main", revision: 1,
  based_on_materials: true, confirmed: false, can_generate_route: false,
  chapters: [
    { title: "Foundations", points: [
      { id: "p1", name: "Stack", description: "Explain LIFO.", source: null },
      { id: "p2", name: "Queue", description: "Explain FIFO.", source: null },
    ] },
    { title: "Applications", points: [
      { id: "p3", name: "Scheduling", description: "Compare policies.", source: { id: "m1", title: "lecture.md" } },
    ] },
  ],
};
const scoped = (child) => h(WidgetScopeContext.Provider, { value: "main" }, child);
const card = () => scoped(h(SpaceOutlineCard, { data: outline }));
const first = (tree, predicate) => all(tree, predicate)[0];
const toggle = (tree) => first(tree, (node) => node.tagName === "BUTTON" && node.getAttribute("aria-controls"));
const panel = (tree) => first(tree, (node) => node.getAttribute("id") === toggle(tree).getAttribute("aria-controls"));
const footer = (tree) => first(tree, (node) => node.tagName === "FOOTER");
const button = (tree, label) => first(tree, (node) => node.tagName === "BUTTON" && node.textContent === label);
const byClass = (tree, name) => all(tree, (node) => node.getAttribute("class")?.split(" ").includes(name));
const click = (node) => act(() => dispatch(node, "click"));

test("the outline starts folded and its summary counts chapters and points in both languages", async (t) => {
  const tree = await mount(t, card());
  assert.match(toggle(tree).textContent, /2 chapters · 3 pointsExpand$/);
  assert.equal(toggle(tree).getAttribute("aria-expanded"), "false");
  assert.equal(panel(tree).getAttribute("aria-hidden"), "true");
  assert.equal(panel(tree).getAttribute("inert"), "");
  assert.ok(button(footer(tree), "Regenerate"));
  const zh = renderToStaticMarkup(h(language.Provider, { value: "zh" }, card()));
  assert.match(zh, /共 2 章 · 3 个知识点/);
  assert.match(zh, /展开/);
});

test("clicking the outline title opens every point, and the same header folds it again", async (t) => {
  const tree = await mount(t, card());
  const title = first(toggle(tree), (node) => node.tagName === "STRONG");
  assert.equal(title.textContent, "Review your outline");
  await click(title);
  assert.equal(toggle(tree).getAttribute("aria-expanded"), "true");
  assert.match(toggle(tree).textContent, /Collapse$/);
  assert.equal(panel(tree).getAttribute("aria-hidden"), "false");
  assert.equal(panel(tree).getAttribute("inert"), null);
  assert.deepEqual(all(panel(tree), (node) => node.tagName === "STRONG").map((node) => node.textContent),
    ["Stack", "Queue", "Scheduling"]);
  assert.match(panel(tree).textContent, /Compare policies\.lecture\.md/);
  await click(toggle(tree));
  assert.equal(toggle(tree).getAttribute("aria-expanded"), "false");
  assert.equal(panel(tree).getAttribute("inert"), "");
});

test("confirm works while the outline is folded and the status stays visible", async (t) => {
  const edit = t.mock.method(chatApi, "editSpaceOutline", async () =>
    mapSpaceOutline({ ...outline, revision: 2, confirmed: true }));
  const tree = await mount(t, card());
  const confirm = button(footer(tree), "Confirm");
  assert.equal(confirm.disabled, false);
  await click(confirm);
  assert.deepEqual(edit.mock.calls.map(({ arguments: [draft, action] }) => [draft.revision, action]),
    [[1, { action: "confirm" }]]);
  assert.equal(toggle(tree).getAttribute("aria-expanded"), "false");
  assert.equal(first(footer(tree), (node) => node.getAttribute("role") === "status").textContent, "Confirmed");
});

test("the fold control cannot steal focus or close the outline during a rename", async (t) => {
  const edit = t.mock.method(chatApi, "editSpaceOutline");
  const tree = await mount(t, card());
  await click(toggle(tree));
  await click(button(panel(tree), "Rename"));
  const field = first(panel(tree), (node) => node.tagName === "INPUT");
  await act(() => input(field, "Stack order"));
  assert.equal(toggle(tree).getAttribute("aria-disabled"), "true");
  const press = new Event("pointerdown", { bubbles: true, cancelable: true });
  await act(() => toggle(tree).dispatchEvent(press));
  assert.equal(press.defaultPrevented, true);
  await click(toggle(tree));
  assert.equal(toggle(tree).getAttribute("aria-expanded"), "true");
  assert.equal(document.activeElement, field);
  assert.equal(field.value, "Stack order");
  assert.equal(edit.mock.callCount(), 0);
  await act(() => dispatch(field, "keydown", { key: "Escape" }));
  await click(toggle(tree));
  assert.equal(toggle(tree).getAttribute("aria-expanded"), "false");
});

test("the streaming shell keeps the outline folded and updates its counts in both pending phases", async (t) => {
  let setCode;
  function StreamDemo() {
    const [code, set] = React.useState(null);
    setCode = set;
    return code === null ? null : scoped(h(WidgetLiveContext.Provider, { value: true }, h(LearningWidget, { rawCode: code })));
  }
  const tree = await mount(t, h(StreamDemo));
  const frames = new Map();
  let nextFrame = 0;
  window.requestAnimationFrame = (callback) => { frames.set(++nextFrame, callback); return nextFrame; };
  window.cancelAnimationFrame = (id) => frames.delete(id);
  window.matchMedia = () => ({ matches: true });
  const elementPrototype = window.HTMLElement.prototype;
  elementPrototype.getBoundingClientRect = () => ({ height: 150 });
  document.documentElement.dataset = {};
  globalThis.ResizeObserver = class { observe() {} disconnect() {} };
  t.after(() => {
    delete globalThis.ResizeObserver;
    delete elementPrototype.getBoundingClientRect;
  });
  const paint = () => act(() => {
    const batch = [...frames.values()];
    frames.clear();
    batch.forEach((run) => run());
  });
  const phase = () => first(tree, (node) => node.getAttribute("data-widget-phase")).getAttribute("data-widget-phase");
  const raw = JSON.stringify(outline);
  const sendUpTo = (marker) => act(() => setCode(raw.slice(0, raw.indexOf(marker))));

  await sendUpTo('"chapters"');
  assert.equal(phase(), "skeleton");
  assert.equal(toggle(tree), undefined);
  await sendUpTo('"name":"Stack"');
  assert.equal(phase(), "skeleton");
  assert.match(toggle(tree).textContent, /1 chapters · 1 points/);
  assert.equal(button(footer(tree), "Confirm").disabled, true);
  assert.equal(panel(tree).textContent, "");
  await paint();
  await paint();
  assert.equal(phase(), "revealing");

  await sendUpTo('"name":"Scheduling"');
  assert.match(toggle(tree).textContent, /2 chapters · 3 points/);
  await click(toggle(tree));
  assert.equal(toggle(tree).getAttribute("aria-expanded"), "false");
  await act(() => setCode(raw));
  assert.equal(phase(), "revealing");
  assert.equal(toggle(tree).getAttribute("aria-disabled"), "true");
  await paint();
  await paint();
  assert.equal(phase(), "complete");
  assert.equal(toggle(tree).getAttribute("aria-expanded"), "false");
  assert.equal(button(footer(tree), "Confirm").disabled, false);
  await click(toggle(tree));
  assert.equal(toggle(tree).getAttribute("aria-expanded"), "true");
  assert.match(panel(tree).textContent, /Scheduling/);
});

test("the skills pane attaches the centered empty state and the divider classes to the right groups", async (t) => {
  t.mock.method(chatApi, "listCustomSkills", async () => []);
  t.mock.method(chatApi, "listSystemSkills", async () => [
    { id: "read-test", category: "read", nameEn: "Read notes", summaryEn: "Read a text file." },
    { id: "make-test", category: "make", nameEn: "Write notes", summaryEn: "Create a text file." },
  ]);
  const tree = await mount(t, h(SkillsPane));
  assert.match(byClass(tree, "skillListEmpty")[0].textContent, /custom skills/i);
  assert.equal(byClass(tree, "skillIntroRow")[0].childNodes[1], byClass(tree, "skillHeadActions")[0]);
  assert.ok(byClass(tree, "skillListHeading")[0].textContent.includes("(0)"));
  assert.deepEqual(byClass(tree, "systemSkillGroup").map((group) => group.getAttribute("data-settings-group")),
    ["system-read", "system-make"]);
  assert.equal(byClass(tree, "systemSkillSummary").length, 2);
  assert.equal(byClass(tree, "skillListRow").length, 2);
});

test("populated custom skills have separate rows and the requested style rules are present", async (t) => {
  t.mock.method(chatApi, "listCustomSkills", async () => ["A", "B"].map((name) => ({
    id: name, name, role: "thread", source: "manual", enabled: true, description: "Text", content: "Text",
  })));
  t.mock.method(chatApi, "listSystemSkills", async () => []);
  const tree = await mount(t, h(SkillsPane));
  assert.equal(byClass(tree, "skillListEmpty").length, 0);
  assert.ok(byClass(tree, "skillListHeading")[0].textContent.includes("(2)"));
  assert.deepEqual(byClass(tree, "skillListItem").map((item) => byClass(item, "skillListRow").length), [1, 1]);

  const css = read("components/settings/Settings.module.css");
  assert.match(css, /\.skillListEmpty\s*\{[^}]*padding-block: 24px;[^}]*text-align: center;/);
  assert.match(css, /\.skillListHeading\s*\{[^}]*border-top: 1px solid var\(--border-subtle\)/);
  assert.match(css, /\.skillListItem \+ \.skillListItem\s*\{[^}]*border-top: 1px solid var\(--border-subtle\)/);
  assert.match(css, /\.systemSkillGroup \+ \.systemSkillGroup\s*\{[^}]*border-top: 1px solid var\(--border-subtle\)/);
  assert.match(css, /\.skillIntroRow > \.skillHeadActions\s*\{[^}]*border-inline-start: 1px solid var\(--border-subtle\)/);
  assert.match(css, /@container \(max-width: 630px\) \{\s*\.skillIntroRow\s*\{[^}]*flex-direction: column;/);
});

test("the outline uses the existing motion tokens and switches off transitions for reduced motion", () => {
  const css = read(`${widgets}/SpaceOutlineCard.module.css`);
  assert.match(css, /\.panel\s*\{[^}]*grid-template-rows: 0fr;[^}]*transition: grid-template-rows var\(--t-ui\) var\(--ease-out\)/);
  assert.match(css, /\.panelOpen\s*\{[^}]*grid-template-rows: 1fr;/);
  assert.match(css, /@media \(prefers-reduced-motion: reduce\) \{\s*\.panel,\s*\.chevron\s*\{\s*transition: none;/);
  assert.match(css, /:global\(html\[data-motion="reduced"\]\) \.panel,[^}]*transition: none;/);
});
