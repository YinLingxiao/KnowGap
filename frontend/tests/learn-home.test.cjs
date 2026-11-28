const { test } = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const React = require("react");
const ts = require("typescript");
const { act, all, dispatch, mount } = require("./component-dom.cjs");
const { resolveI18n } = require("./i18n-support.cjs");

const h = React.createElement;
const noop = () => {};
const empty = () => null;
const stubs = new Proxy({}, { get: () => empty });
const css = { default: new Proxy({}, { get: (_, key) => key }) };
const { translate, translatePhrase } = resolveI18n("@/lib/i18n");
const now = new Date(2026, 10, 28, 12);
const root = "http://knowgap.test";
const viewKey = `learner:knowgap.chat.view.v1:${root}`;
const modeKey = "learner:knowgap.sidebar.mode.v1";
const subjects = [
  ["never", "Chemistry", null, 0],
  ["older", "Calculus", "2026-10-12T00:00:00Z", 1],
  ["newest", "Linear algebra", "2026-11-23T00:00:00Z", 3],
  ["recent", "Probability", "2026-11-22T00:00:00Z", 5],
  ["third", "Physics", "2026-11-21T00:00:00Z", 2],
].map(([id, name, lastStudiedAt, mastered]) => ({
  id, name, color: "#3d6fdb", icon: "graduation-cap",
  progress: { lastStudiedAt, mastered, toReview: 2, openThreads: 1 },
  createdAt: "2026-10-01T00:00:00Z", updatedAt: "2026-11-25T00:00:00Z",
}));
const activity = {
  days: [
    { date: "2026-05-31", count: 1 },
    ...[1, 2, 3, 5, 6, 10, 11, 12].map((count, index) => ({ date: `2026-11-${21 + index}`, count })),
  ],
  total: 1234,
};

function load(file, dependencies) {
  const source = fs.readFileSync(path.join(__dirname, "../src", file), "utf8");
  const code = ts.transpileModule(source, {
    compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2020, jsx: ts.JsxEmit.ReactJSX },
  }).outputText;
  const entry = { exports: {} };
  new Function("module", "exports", "require", code)(entry, entry.exports, (name) => {
    if (Object.hasOwn(dependencies, name)) return dependencies[name];
    if (name.endsWith(".css")) return css;
    if (["react", "react-dom", "react/jsx-runtime", "lucide-react"].includes(name)) return require(name);
    return resolveI18n(name) ?? stubs;
  });
  return entry.exports;
}

async function setup(t, { lang = "zh", spaces = subjects, savedView, savedMode, response = activity } = {}) {
  t.mock.timers.enable({ apis: ["Date"], now });
  const i18n = { lang, t: (key, vars) => translate(lang, key, vars), tx: (text, vars) => translatePhrase(lang, text, vars) };
  const request = t.mock.fn(async () => response);
  const { chatApi } = load("lib/chat/api.ts", {
    "@/lib/config": { API_BASE_URL: root },
    "@/lib/api/http-client": { request },
  });
  const chat = {
    conversations: [], subjects: spaces, memories: [], problems: [], streams: {},
    listLoading: false, draft: "", mode: null, setMode: noop,
    quoteFor: () => "", setQuoteFor: noop, clearQuote: noop,
    loadSubjects: async () => spaces, messagesFor: () => null, modelKeyFor: () => null,
  };
  let setActiveId;
  const newChat = t.mock.fn(() => setActiveId(null));
  const dependencies = {
    "@/components/LanguageProvider": { useI18n: () => i18n },
    "@/hooks/useChat": {
      useChat: () => {
        const [activeId, set] = React.useState("previous");
        setActiveId = set;
        return React.useMemo(() => ({
          ...chat, activeId, newChat, activeConversation: activeId ? { title: "Earlier chat" } : null,
        }), [activeId]);
      },
    },
    "@/hooks/useUploads": { uploadQueue: { watch: () => noop } },
    "@/lib/api/ai-config": { getAIConfig: async () => ({ configured: true }) },
    "@/lib/config": { DATA_SOURCE: "api", API_BASE_URL: root },
    "@/lib/cx": { cx: (...values) => values.filter(Boolean).join(" ") },
    "@/lib/chat/api": { chatApi: { learningActivity: chatApi.learningActivity, onboardingStatus: async () => ({ status: "completed" }) } },
    "@/lib/chat/space": load("lib/chat/space.ts", {}),
    "../auth/useAuth": { useAuth: () => ({ status: "ready", user: { id: "learner", displayName: "Learner" } }) },
    "../onboarding/coach": {
      CHEATSHEET_OPENED_EVENT: "test:cheatsheet", GUIDES_RESET_EVENT: "test:reset",
      coachSeenKey: () => "test:coach", cheatsheetSeenKey: () => "test:cheatsheet-seen",
    },
    "../ui/Toaster": { Toaster: empty, useToasts: () => ({ toasts: [], push: noop, dismiss: noop }) },
    "./widgets/SpaceOutlineCard": { SpaceOutlineMaterialCount: React.createContext(0) },
    "./SubjectPage": { SubjectPage: ({ subject }) => h("section", { "data-subject": subject.id }) },
  };
  dependencies["./ConversationSidebar"] = load("components/chat/ConversationSidebar.tsx", dependencies);
  dependencies["../learn/LearnHome"] = load("components/learn/LearnHome.tsx", dependencies);
  const { ChatApp } = load("components/chat/ChatApp.tsx", dependencies);
  t.mock.method(globalThis, "fetch", async () => new Response(null, { status: 200 }));

  function BrowserSetup() {
    React.useLayoutEffect(() => {
      window.setInterval = () => 0;
      window.clearInterval = noop;
      if (savedView) localStorage.setItem(viewKey, JSON.stringify(savedView));
      if (savedMode) localStorage.setItem(modeKey, savedMode);
    }, []);
    return h(ChatApp);
  }
  const tree = await mount(t, h(BrowserSetup));
  const click = async (node) => {
    assert.ok(node);
    await act(() => dispatch(node, "click"));
  };
  const attr = (name, value) => all(tree, (node) => node.getAttribute(name) === value)[0];
  const tags = (tag) => all(tree, (node) => node.tagName === tag);
  const currentView = () => JSON.parse(localStorage.getItem(viewKey));
  const switchMode = (mode) => click(attr("data-mode", mode));
  return { attr, tags, click, currentView, newChat, request, switchMode };
}

test("the mode tabs open learning and a fresh conversation, ignoring the selected tab", async (t) => {
  const app = await setup(t);
  assert.equal(app.tags("H1")[0].textContent, "Earlier chat");
  await app.switchMode("chat");
  assert.equal(app.newChat.mock.callCount(), 0);
  await app.switchMode("learn");
  assert.equal(app.tags("H1")[0].textContent, "接下来学什么，Learner？");
  assert.deepEqual(app.currentView(), { type: "learn" });
  await app.switchMode("learn");
  assert.equal(app.request.mock.callCount(), 1);
  await app.switchMode("chat");
  assert.equal(app.newChat.mock.callCount(), 1);
  assert.deepEqual(app.currentView(), { type: "chat" });
  assert.equal(app.tags("TIME").length, 0);
  assert.ok(app.tags("H2").some((node) => node.textContent === "中午好"));
  assert.equal(app.tags("H1").some((node) => node.textContent === "Earlier chat"), false);
  assert.equal(app.request.mock.calls[0].arguments[2].signal.aborted, true);
});

test("learning home restores its mode and sends the requested window and local offset", async (t) => {
  const app = await setup(t, { lang: "en", savedView: { type: "learn" }, savedMode: "chat" });
  assert.equal(app.attr("data-mode", "learn").getAttribute("aria-selected"), "true");
  assert.equal(app.tags("H1")[0].textContent, "What will you learn next, Learner?");
  assert.equal(app.request.mock.callCount(), 1);
  const [base, url, options] = app.request.mock.calls[0].arguments;
  assert.equal(base, root);
  assert.equal(url, `/api/learning/activity?days=182&tz_offset=${now.getTimezoneOffset()}`);
  assert.equal(options.cache, "no-store");
  assert.equal(app.attr("dateTime", "2026-11-28").getAttribute("title"), "Nov 28 · 12 messages");
});

test("the heatmap lays out 26 calendar weeks with intensity levels and an outlined today", async (t) => {
  const app = await setup(t, { savedView: { type: "learn" } });
  const cells = app.tags("TIME");
  assert.equal(cells.length, 182);
  assert.equal(cells[0].getAttribute("dateTime"), "2026-06-01");
  assert.equal(cells[175].getAttribute("dateTime"), "2026-11-23");
  assert.equal(cells.at(-1).getAttribute("dateTime"), "2026-11-29");
  for (const [day, level] of [[20, 0], [21, 1], [22, 1], [23, 2], [24, 2], [25, 3], [26, 3], [27, 4], [28, 4], [29, 0]]) {
    const cell = app.attr("dateTime", `2026-11-${day}`);
    assert.ok(cell.getAttribute("class").split(" ").includes(`level${level}`));
  }
  const today = app.attr("aria-current", "date");
  assert.match(today.getAttribute("class"), /\btoday\b/);
  assert.equal(today.getAttribute("title"), "11月28日 · 12 条");
  assert.equal(app.tags("FIGCAPTION")[0].textContent, "仅统计学习空间里你发的消息");
});

test("the four statistics use the activity window, all-time total, and space progress", async (t) => {
  const app = await setup(t, { savedView: { type: "learn" } });
  assert.deepEqual(app.tags("DT").map((node) => node.textContent),
    ["学习空间", "活跃天数（近 182 天）", "累计学习消息", "已掌握知识点"]);
  assert.deepEqual(app.tags("DD").map((node) => node.textContent), ["5", "9", "1,234", "11"]);
});

test("recent spaces show the four latest by study time and open the selected space", async (t) => {
  const app = await setup(t, { savedView: { type: "learn" } });
  const names = app.tags("SPAN").filter((node) => node.getAttribute("class") === "spaceName");
  assert.deepEqual(names.map((node) => node.textContent), ["Linear algebra", "Probability", "Physics", "Calculus"]);
  const card = names[1].parentNode.parentNode;
  assert.match(card.textContent, /1 个支线进行中 · 2 个待巩固/);
  await app.click(card);
  assert.deepEqual(app.currentView(), { type: "subject", id: "recent" });
  assert.ok(app.attr("data-subject", "recent"));
});

test("an empty collection still shows zero statistics but omits recent spaces", async (t) => {
  const app = await setup(t, { spaces: [], savedView: { type: "learn" }, response: { days: [], total: 0 } });
  assert.equal(app.tags("H2").some((node) => node.textContent === "最近的空间"), false);
  assert.deepEqual(app.tags("DD").map((node) => node.textContent), ["0", "0", "0", "0"]);
});

test("the learning home fade respects both reduced-motion settings", () => {
  const styles = fs.readFileSync(path.join(__dirname, "../src/components/learn/LearnHome.module.css"), "utf8");
  assert.match(styles, /\.content\s*{[^}]*animation: appear\b/);
  assert.match(styles, /@media\s*\(prefers-reduced-motion: reduce\)\s*{\s*\.content\s*{\s*animation: none;/);
  assert.match(styles, /:global\(\[data-motion="reduced"\]\)\s*\.content\s*{\s*animation: none;/);
});
