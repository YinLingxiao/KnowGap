const { test } = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const React = require("react");
const ts = require("typescript");
const { act, all, dispatch, input, mount } = require("./component-dom.cjs");
const { resolveI18n } = require("./i18n-support.cjs");

const src = path.resolve(__dirname, "../src");
const quote = "栈是后进先出的。";
const draft = "原来的草稿";
const tick = () => new Promise((resolve) => setTimeout(resolve, 0));

function loader(chatApi) {
  const widgets = { Provider: ({ children }) => children };
  const stubComponent = (name) => Object.fromEntries(name.split(" ").map((key) => [key, () => null]));
  const stubs = {
    "components/chat/ModelPicker": stubComponent("ModelPicker"),
    "components/chat/ModePicker": stubComponent("ModePicker"),
    "components/chat/PlanBar": stubComponent("PlanBar"),
    "components/chat/OutboxBar": stubComponent("OutboxBar"),
    "components/chat/FileCard": stubComponent("FileCard kindFromName recalledFile scaleOf"),
    "components/chat/widgets/ImageMarker": stubComponent("ImageThumb"),
    "components/chat/LearningWidget": {
      WidgetLiveContext: widgets, LearningWidget: () => React.createElement("span", { "data-widget": "true" }),
    },
    "components/chat/widgets/VisualCard": stubComponent("VisualCard"),
    "components/chat/math": {},
    "lib/api/model-library": { MODELS_CHANGED_EVENT: "models-changed", modelLibraryApi: {} },
    "lib/api/vision-client": {},
    "lib/config": { API_BASE_URL: "http://example.test" },
  };
  if (chatApi) stubs["lib/chat/api"] = { chatApi };
  const cache = new Map();
  const css = { __esModule: true, default: new Proxy({}, { get: (_, key) => String(key) }) };
  function load(relative) {
    if (relative.endsWith(".css")) return css;
    const name = relative.replaceAll("\\", "/").replace(/\.tsx?$/, "");
    if (stubs[name]) return stubs[name];
    if (cache.has(name)) return cache.get(name).exports;
    const file = [".ts", ".tsx"].map((ext) => path.join(src, name + ext)).find(fs.existsSync);
    assert.ok(file, name);
    const module = { exports: {} };
    cache.set(name, module);
    const { outputText } = ts.transpileModule(fs.readFileSync(file, "utf8"), {
      compilerOptions: {
        module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022, jsx: ts.JsxEmit.ReactJSX, esModuleInterop: true,
      },
    });
    new Function("module", "exports", "require", outputText)(module, module.exports, (id) => {
      const i18n = resolveI18n(id);
      if (i18n) return i18n;
      if (id.startsWith("@/")) return load(id.slice(2));
      if (id.startsWith(".")) return load(path.posix.join(path.posix.dirname(name), id));
      return require(id);
    });
    return module.exports;
  }
  return load;
}

function find(root, predicate) {
  return all(root, predicate)[0];
}

function byLabel(root, label) {
  return find(root, (node) => node.getAttribute("aria-label") === label);
}

function button(root, label) {
  return find(root, (node) => node.tagName === "BUTTON" && node.textContent === label);
}

function dialog() {
  return find(document.body, (node) => node.getAttribute("role") === "dialog");
}

async function mountChat(t) {
  const main = [];
  const queued = [];
  const aside = [];
  const stopped = [];
  let chat;
  const reply = (id, status, seq = 1) => ({
    id: `reply-${seq}`, conversationId: id, seq, role: "assistant", status, content: quote, toolCalls: [],
  });
  const api = {
    listProblems: async () => [],
    listMemories: async () => [],
    listConversations: async () => [],
    getConversation: async (id) => ({ id, messages: [reply(id, "complete")] }),
    suggestReply: async () => ({ suggestion: "" }),
    agentSettings: async () => ({ reasoningEffort: "medium", workspace: "", autoApprove: false }),
    sendMessage: (id, content, requestId, onEvent) => new Promise((resolve, reject) => {
      main.push({ id, content, requestId, onEvent, resolve, reject });
    }),
    enqueue: async (id, content) => { queued.push({ id, content }); },
    stop: async (id) => { stopped.push(id); },
    askAside: (id, body, onChunk, signal) => new Promise((resolve, reject) => {
      aside.push({ id, body, onChunk, signal, resolve, reject });
      signal.addEventListener("abort", () => reject(signal.reason), { once: true });
    }),
  };
  const load = loader(api);
  const { Composer } = load("components/chat/Composer");
  const { SelectionToolbar, QUOTE_TO_COMPOSER_EVENT } = load("components/chat/SelectionToolbar");
  const { useChat } = load("hooks/useChat");
  const { ApiError } = load("lib/api/errors");
  class ResizeObserverMock {
    static callbacks = new Map();
    constructor(callback) { this.callback = callback; }
    observe(element) { ResizeObserverMock.callbacks.set(element, this.callback); this.element = element; }
    disconnect() { ResizeObserverMock.callbacks.delete(this.element); }
  }
  const previousObserver = global.ResizeObserver;
  const previousElement = global.Element;
  const previousNode = global.Node;
  global.ResizeObserver = ResizeObserverMock;
  t.after(() => {
    global.ResizeObserver = previousObserver;
    global.Element = previousElement;
    global.Node = previousNode;
  });
  const notify = () => {};
  function Reply({ id }) {
    const scope = React.useRef(null);
    return React.createElement("section", { id: `scope-${id}`, ref: scope },
      React.createElement("p", { "data-selectable-reply": "" }, quote),
      React.createElement(SelectionToolbar, { scopeRef: scope, conversationId: id, canSend: true, canSaveToPage: true }));
  }
  function Chat() {
    chat = useChat(notify, "quote-aside-test");
    const key = chat.draftKey;
    return React.createElement(React.Fragment, null,
      React.createElement(Reply, { id: "main" }),
      React.createElement(Reply, { id: "thread" }),
      React.createElement(Reply, { id: "" }),
      React.createElement(Composer, {
        conversationId: chat.activeId, value: chat.draft, onChange: chat.setDraft,
        quote: chat.quoteFor(key), onQuote: (text) => chat.setQuoteFor(key, text), onClearQuote: () => chat.clearQuote(key),
        onSend: (source) => void chat.sendMessage(undefined, null, source === "manual"), onStop() {},
        phase: chat.activeStream?.phase ?? null, busy: false,
      }));
  }
  const container = await mount(t, React.createElement(Chat));
  global.Element = window.HTMLElement;
  global.Node = { TEXT_NODE: 3 };
  const prototype = window.HTMLElement.prototype;
  prototype.contains = function (node) {
    for (let current = node; current; current = current.parentNode) if (current === this) return true;
    return false;
  };
  prototype.scrollTo = function (options) { this.lastScroll = options; };
  window.innerWidth = 1000;
  window.innerHeight = 700;
  window.requestAnimationFrame = (callback) => setTimeout(callback, 0);
  window.cancelAnimationFrame = (handle) => clearTimeout(handle);
  Object.defineProperties(prototype, {
    offsetWidth: { configurable: true, get() {
      return this.getAttribute("role") === "dialog" ? Math.min(380, window.innerWidth - 32) : 360;
    } },
    offsetHeight: { configurable: true, get() {
      const limit = Number(/, (\d+)px/.exec(this.style.maxHeight)?.[1] ?? Infinity);
      return Math.min(limit, this.naturalHeight ?? (this.getAttribute("role") === "dialog" ? 110 : 34));
    } },
  });
  const box = () => find(container, (node) => node.tagName === "TEXTAREA");
  const bar = () => find(container, (node) => node.getAttribute("class") === "quoteBar");
  const click = (node) => act(() => { assert.ok(node); dispatch(node, "click"); });
  const key = (node, value, fields) => act(() => dispatch(node, "keydown", { key: value, ...fields }));
  const quoteEvent = (id, text) => act(() => window.dispatchEvent(new CustomEvent(QUOTE_TO_COMPOSER_EVENT, {
    detail: { conversationId: id, text },
  })));
  async function select(id = "main", rect = { top: 180, bottom: 206, left: 300, right: 420 }) {
    const scope = find(container, (node) => node.getAttribute("id") === `scope-${id}`);
    const selected = scope.firstChild;
    selected.closest = (selector) => selector === "[data-selectable-reply]" ? selected : null;
    const range = {
      startContainer: selected, endContainer: selected,
      getClientRects: () => [{ ...rect, width: rect.right - rect.left, height: rect.bottom - rect.top }],
      cloneRange: () => range,
      cloneContents: () => ({ querySelectorAll: () => [], childNodes: [document.createTextNode(quote)] }),
    };
    const selection = { isCollapsed: false, rangeCount: 1, getRangeAt: () => range, removeAllRanges() { this.isCollapsed = true; } };
    window.getSelection = () => selection;
    await act(async () => { dispatch(scope, "mouseup"); await tick(); });
  }
  await act(() => chat.openConversation("main"));
  return {
    get chat() { return chat; },
    main, queued, aside, stopped, box, bar, click, key, select, quoteEvent, ApiError,
    resize: (element) => ResizeObserverMock.callbacks.get(element)?.(),
    acknowledge(request, seq = 2) {
      request.onEvent({ type: "start", conversation: null, userMessage: null, discardedIds: [],
        assistantMessage: reply(request.id, "streaming", seq) });
    },
  };
}

test("selection sets a removable, conversation-scoped quote without editing the draft", async (t) => {
  const h = await mountChat(t);
  await act(() => input(h.box(), draft));
  await h.quoteEvent("thread", "属于另一个会话");
  assert.equal(h.bar(), undefined);
  await h.select();
  await h.click(button(document.body, "追问这句"));
  assert.equal(h.bar().textContent, quote);
  assert.equal(h.box().value, draft);
  assert.equal(document.activeElement, h.box());
  await h.click(byLabel(h.bar(), "移除引用"));
  assert.equal(h.bar(), undefined);
  assert.equal(h.box().value, draft);
});

test("manual sends serialize and clear the quote only after acknowledgement, including retries", async (t) => {
  const h = await mountChat(t);
  await h.quoteEvent("main", quote + "\n\n第二段");
  await h.key(h.box(), "Enter");
  assert.equal(h.main.length, 0);
  await act(() => input(h.box(), draft));
  await h.click(byLabel(document.body, "发送"));
  const first = h.main[0];
  assert.equal(first.content, `> ${quote}\n>\n> 第二段\n\n${draft}`);
  assert.ok(h.bar());
  await act(() => { first.reject(new h.ApiError("network", "disconnected")); });
  assert.ok(h.bar());
  assert.equal(h.box().value, draft);
  await h.click(byLabel(document.body, "发送"));
  const retry = h.main[1];
  assert.equal(retry.requestId, first.requestId);
  await act(() => { h.acknowledge(retry); retry.resolve("ended"); });
  assert.equal(h.bar(), undefined);
  assert.equal(h.box().value, "");
});

test("shortcuts preserve the quote and attachments stay recognized in conflict, queue, and revise paths", async (t) => {
  const h = await mountChat(t);
  const file = "[[file:doc-abcd|笔记.pdf]]";
  const image = "[[kg-image:img_0123456789abcdef]]";
  const content = `${file}\n${image}\n${draft}`;
  const expected = `${file}\n> ${quote}\n\n${image}\n${draft}`;
  await h.quoteEvent("main", quote);
  await h.select();
  await h.click(button(document.body, "举个通俗例子"));
  const first = h.main[0];
  assert.equal(first.content, `请针对这句话换一个直观的生活例子解释：\n\n> ${quote}`);
  assert.equal(h.chat.quoteFor("main"), quote);
  await act(() => { first.resolve("ended"); });
  await act(() => h.chat.setDraft(content));
  await h.click(byLabel(document.body, "发送"));
  const conflict = h.main[1];
  assert.equal(conflict.content, expected);
  await act(() => { conflict.reject(new h.ApiError("conflict", "busy")); });
  assert.deepEqual(h.queued, [{ id: "main", content: expected }]);
  await h.quoteEvent("main", quote);
  await act(() => h.chat.setDraft(content));
  let running;
  await act(() => { running = h.chat.sendTo("main", "快捷提问"); });
  assert.equal(h.main[2].content, "快捷提问");
  await act(() => h.acknowledge(h.main[2]));
  await act(async () => { assert.equal(await h.chat.sendMessage(), true); });
  assert.deepEqual(h.queued[1], { id: "main", content: expected });

  await h.quoteEvent("main", quote);
  let revised;
  await act(async () => {
    assert.equal(await h.chat.reviseTo("main", file), false);
    assert.deepEqual(h.stopped, []);
    revised = h.chat.reviseTo("main", content);
  });
  assert.deepEqual(h.stopped, ["main"]);
  assert.equal(h.main[3].content, expected);
  await act(async () => {
    h.acknowledge(h.main[3], 3);
    h.main[2].resolve("ended");
    h.main[3].resolve("ended");
    await Promise.all([running, revised]);
  });
  assert.equal(h.chat.quoteFor("main"), "");
});

test("aside streams Markdown in its portal, sends local history, and aborts when closed", async (t) => {
  const h = await mountChat(t);
  await act(() => input(h.box(), draft));
  await h.quoteEvent("main", quote);
  const initial = h.chat.messagesFor("main").messages;
  await h.select("");
  assert.equal(button(document.body, "小窗提问"), undefined);
  await h.select();
  await h.click(button(document.body, "小窗提问"));
  assert.equal(dialog().parentNode, document.body);
  assert.equal(dialog().style.top, "214px");
  const question = () => byLabel(dialog(), "问问这句…");
  assert.equal(question(), document.activeElement);
  await act(() => dispatch(h.box(), "mousedown"));
  assert.ok(dialog());
  await act(() => input(question(), "为什么？"));
  await h.key(question(), "Enter", { shiftKey: true });
  assert.equal(h.aside.length, 0);
  await h.key(question(), "Enter");
  assert.equal(question().disabled, true);
  assert.ok(byLabel(dialog(), "正在回答"));
  const first = h.aside[0];
  assert.equal(first.id, "main");
  assert.deepEqual(first.body, { selection: quote, question: "为什么？", history: [] });
  await act(() => first.onChunk("**先**"));
  assert.equal(find(dialog(), (node) => node.tagName === "STRONG").textContent, "先");
  assert.ok(find(dialog(), (node) => node.getAttribute("class") === "streaming"));
  const fence = "\n\n```knowgap-widget\n{}\n```";
  await act(() => first.onChunk("从栈顶取。" + fence));
  assert.match(dialog().textContent, /先从栈顶取/);
  assert.equal(find(dialog(), (node) => node.getAttribute("data-widget") === "true"), undefined);
  await act(() => { first.resolve(); });
  assert.equal(question(), document.activeElement);
  assert.equal(find(dialog(), (node) => node.getAttribute("class") === "streaming"), undefined);
  await act(() => input(question(), "还有呢？"));
  await h.key(question(), "Enter");
  assert.deepEqual(h.aside[1].body.history, [
    { role: "user", content: "为什么？" }, { role: "assistant", content: "**先**从栈顶取。" + fence },
  ]);
  await h.key(question(), "Escape");
  assert.equal(h.aside[1].signal.aborted, true);
  assert.match(dialog().getAttribute("class"), /closing/);
  await act(async () => { await new Promise((resolve) => setTimeout(resolve, 340)); });
  assert.equal(dialog(), undefined);
  assert.equal(h.box().value, draft);
  assert.equal(h.chat.quoteFor("main"), quote);
  assert.equal(h.chat.messagesFor("main").messages, initial);
  assert.equal(h.main.length, 0);
});

test("one aside fits the viewport and honors application and system reduced motion", async (t) => {
  const h = await mountChat(t);
  window.innerWidth = 320;
  const nearBottom = { top: 550, bottom: 586, left: 4, right: 120 };
  await h.select("main", nearBottom);
  await h.click(button(document.body, "小窗提问"));
  // 选区在下半屏：向上展开，底边贴住选区上方，宽度受 9:16 与最小宽度约束
  assert.equal(dialog().getAttribute("data-side"), "above");
  assert.equal(dialog().style.left, "8px");
  assert.equal(dialog().style.width, "260px");
  assert.equal(dialog().style.top, "");
  assert.equal(dialog().style.bottom, "158px");
  assert.equal(dialog().style.height, "70px");
  assert.equal(dialog().style.transformOrigin, "54px calc(100% + 8px)");
  const header = find(dialog(), (node) => node.tagName === "HEADER");
  header.naturalHeight = 600;
  await act(() => h.resize(header));
  // 内容变多时框向上长高，但不超过面积 2/5 的 9:16 上限
  assert.equal(dialog().style.bottom, "158px");
  assert.equal(Number.parseFloat(dialog().style.height).toFixed(1), "399.1");
  const old = dialog();
  const question = byLabel(old, "问问这句…");
  await act(() => input(question, "第一问"));
  await h.key(question, "Enter");
  await h.select("thread");
  assert.equal(dialog(), old);
  await h.click(button(document.body, "小窗提问"));
  assert.equal(h.aside[0].signal.aborted, true);
  assert.equal(all(document.body, (node) => node.getAttribute("role") === "dialog").length, 1);
  assert.notEqual(dialog(), old);
  document.documentElement.setAttribute("data-motion", "reduced");
  await h.click(byLabel(dialog(), "关闭"));
  assert.equal(dialog(), undefined);
  document.documentElement.removeAttribute("data-motion");
  window.matchMedia = () => ({ matches: true });
  await h.select();
  await h.click(button(document.body, "小窗提问"));
  await h.key(byLabel(dialog(), "问问这句…"), "Escape");
  assert.equal(dialog(), undefined);
  for (const [file, selector] of [["AsidePopover", ".panel"], ["Composer", ".quoteBar"], ["SelectionToolbar", ".bar"]]) {
    const css = fs.readFileSync(path.join(src, "components/chat", file + ".module.css"), "utf8");
    assert.ok(css.match(/@media \(prefers-reduced-motion: reduce\) \{[\s\S]*?animation: none/)[0].includes(selector));
    assert.ok(css.match(/:global\(:root\[data-motion="reduced"\]\)[\s\S]*?animation: none/)[0].includes(selector));
  }
});

test("aside API decodes split UTF-8 and maps HTTP and cancellation errors", async (t) => {
  const { chatApi } = loader()("lib/chat/api");
  const body = { selection: quote, question: "请解释", history: [] };
  const request = new AbortController();
  const bytes = new TextEncoder().encode("先出");
  const fetch = t.mock.method(global, "fetch", async (url, init) => {
    assert.equal(url, "http://example.test/api/conversations/space%2Fmain/aside");
    assert.equal(init.method, "POST");
    assert.equal(init.signal, request.signal);
    assert.deepEqual(JSON.parse(init.body), body);
    return new Response(new ReadableStream({
      start(controller) {
        controller.enqueue(bytes.slice(0, 2));
        controller.enqueue(bytes.slice(2, 4));
        controller.enqueue(bytes.slice(4));
        controller.close();
      },
    }));
  });
  const received = [];
  await chatApi.askAside("space/main", body, (text) => received.push(text), request.signal);
  assert.deepEqual(received, ["先", "出"]);
  fetch.mock.mockImplementationOnce(async () => Response.json({ detail: "模型暂不可用" }, { status: 503 }));
  await assert.rejects(chatApi.askAside("main", body, () => {}, request.signal), {
    kind: "model_unavailable", status: 503, message: "模型暂不可用",
  });
  const pendingRequest = new AbortController();
  fetch.mock.mockImplementationOnce(async (_, { signal }) => new Response(new ReadableStream({
    start(controller) { signal.addEventListener("abort", () => controller.error(signal.reason), { once: true }); },
  })));
  const cancelled = chatApi.askAside("main", body, () => assert.fail("aborted"), pendingRequest.signal);
  await tick();
  pendingRequest.abort();
  await assert.rejects(cancelled, { kind: "cancelled" });
});

test("historical Markdown quotes recover the original body without interpreting unrelated text", () => {
  const { splitLeadingQuote, toQuote } = loader()("lib/chat/quote");
  assert.deepEqual(splitLeadingQuote(toQuote("第一行\n\n第二行") + "\n\n" + draft), {
    quote: "> 第一行\n>\n> 第二行", body: draft,
  });
  assert.deepEqual(splitLeadingQuote(">2 时成立"), { quote: "", body: ">2 时成立" });
});

test("aside size follows the half of the screen, a 2/5 area cap and a 9:16 shape", () => {
  const { asideBounds, growAsideWidth, placeAside, ASIDE_MAX_AREA, ASIDE_RATIO } = loader()("components/chat/AsidePopover");
  const close = (actual, expected) => assert.ok(Math.abs(actual - expected) < 0.01, `${actual} ≈ ${expected}`);

  // 上半屏的选区向下展开，下半屏的选区向上展开
  const upper = { top: 180, bottom: 206, left: 300, right: 420 };
  const lower = { top: 500, bottom: 526, left: 300, right: 420 };
  assert.equal(asideBounds(upper, 1000, 700).opensBelow, true);
  assert.equal(asideBounds(lower, 1000, 700).opensBelow, false);

  // 剩余空间限制高度时，最大框仍是 9:16
  const tall = asideBounds({ top: 100, bottom: 120, left: 600, right: 800 }, 1440, 900);
  close(tall.maxHeight, 764);
  close(tall.maxWidth / tall.maxHeight, ASIDE_RATIO);
  assert.ok(tall.maxWidth * tall.maxHeight <= ASIDE_MAX_AREA * 1440 * 900);

  // 空间足够时，最大框面积正好是视口的 2/5
  const roomy = asideBounds({ top: 10, bottom: 30, left: 600, right: 800 }, 1440, 2000);
  close(roomy.maxWidth * roomy.maxHeight, ASIDE_MAX_AREA * 1440 * 2000);
  close(roomy.maxWidth / roomy.maxHeight, ASIDE_RATIO);

  // 内容越多框越宽，但只增不减，也不超过上限
  const bounds = asideBounds(upper, 1000, 700);
  assert.equal(growAsideWidth(bounds, 260, 100), 260);
  close(growAsideWidth(bounds, 260, 600), bounds.maxWidth);
  close(growAsideWidth(bounds, bounds.maxWidth, 80), bounds.maxWidth);

  // 向下展开时顶边贴住选区下方；高度不超过上限；左右夹在视口内
  const below = placeAside(bounds, 260, 2000, upper, 1000, 700);
  assert.deepEqual([below.top, below.bottom, below.left, below.originX], [214, null, 230, 130]);
  close(below.height, bounds.maxHeight);
  const moved = { ...lower, left: 900, right: 990 };
  const above = placeAside(asideBounds(moved, 1000, 700), 260, 120, moved, 1000, 700);
  assert.deepEqual([above.top, above.bottom, above.left, above.height], [null, 208, 732, 120]);
});

test("aside blooms from a dot into a box and shrinks back into a dot", () => {
  const css = fs.readFileSync(path.join(src, "components/chat/AsidePopover.module.css"), "utf8");
  const frames = (name) => css.match(new RegExp(`@keyframes ${name} \\{[\\s\\S]*?\\n\\}`))[0];
  // 展开从正圆点开始，结束时是圆角框；收起反过来，最后停在点上淡出
  assert.match(frames("aside-bloom"), /0% \{\s*transform: scale\(var\(--dot-sx\), var\(--dot-sy\)\);\s*border-radius: 50%;\s*opacity: 0;/);
  assert.match(frames("aside-bloom"), /100% \{ transform: none; border-radius: var\(--radius-xl\)/);
  assert.match(frames("aside-shrink"), /0% \{\s*transform: none;\s*border-radius: var\(--radius-xl\)/);
  assert.match(frames("aside-shrink"), /100% \{ transform: scale\(var\(--dot-sx\), var\(--dot-sy\)\); border-radius: 50%; opacity: 0; \}/);
  assert.match(css, /\.closing \{[\s\S]*?animation: aside-shrink/);
  const source = fs.readFileSync(path.join(src, "components/chat/AsidePopover.tsx"), "utf8");
  assert.match(source, /--dot-sx", String\(DOT \/ Math\.max\(w, DOT\)\)/);
});

test("aside shows question bubbles and plain answers, sends with the button and explains errors in Chinese", async (t) => {
  const h = await mountChat(t);
  await h.select();
  await h.click(button(document.body, "小窗提问"));
  const quotePill = find(dialog(), (node) => node.getAttribute("class") === "quote");
  assert.equal(quotePill.getAttribute("title"), quote);
  const send = byLabel(dialog(), "发送");
  assert.equal(send.getAttribute("data-ready"), null);
  assert.equal(send.getAttribute("aria-disabled"), "true");
  await h.click(send);
  assert.equal(h.aside.length, 0);
  await act(() => input(byLabel(dialog(), "问问这句…"), "什么意思？"));
  assert.equal(byLabel(dialog(), "发送").getAttribute("data-ready"), "");
  assert.equal(byLabel(dialog(), "发送").getAttribute("aria-disabled"), "false");
  await h.click(byLabel(dialog(), "发送"));
  assert.equal(h.aside.length, 1);
  assert.equal(find(dialog(), (node) => node.getAttribute("class") === "ask").textContent, "什么意思？");
  assert.match(byLabel(dialog(), "正在回答").getAttribute("class"), /reply/);
  await act(() => h.aside[0].onChunk("压到栈顶。"));
  assert.match(find(dialog(), (node) => node.getAttribute("class") === "reply").textContent, /压到栈顶/);
  await act(() => { h.aside[0].resolve(); });

  await act(() => input(byLabel(dialog(), "问问这句…"), "再说说"));
  await h.key(byLabel(dialog(), "问问这句…"), "Enter");
  await act(async () => { h.aside[1].reject(new h.ApiError("not_found", "Not Found", 404)); await tick(); });
  const alert = find(dialog(), (node) => node.getAttribute("role") === "alert");
  assert.equal(alert.getAttribute("class"), "replyError");
  assert.equal(alert.textContent, "找不到这段对话了，关掉小窗重新选一次试试。");
});

test("aside error text keeps readable backend messages and replaces bare English statuses", () => {
  const { asideErrorText } = loader()("components/chat/AsidePopover");
  const { ApiError } = loader()("lib/api/errors");
  const t = (key) => key;
  assert.equal(asideErrorText(new ApiError("network", "Failed to fetch"), t), "aside.error.network");
  assert.equal(asideErrorText(new ApiError("timeout", "timeout"), t), "aside.error.network");
  assert.equal(asideErrorText(new ApiError("not_found", "Not Found", 404), t), "aside.error.notFound");
  assert.equal(asideErrorText(new ApiError("server", "Internal Server Error", 500), t), "aside.error.generic");
  assert.equal(asideErrorText(new ApiError("model_unavailable", "没有可用的模型，请在设置里添加。"), t), "没有可用的模型，请在设置里添加。");
  // 前端自己拼的通用兜底和英文界面下的中文说明，都换成通用提示
  assert.equal(asideErrorText(new ApiError("server", "请求失败（HTTP 500）", 500), t), "aside.error.generic");
  assert.equal(asideErrorText(new ApiError("model_unavailable", "没有可用的模型，请在设置里添加。"), t, "en"), "aside.error.generic");
  assert.equal(asideErrorText(new ApiError("not_found", "Not Found", 404), t, "en"), "aside.error.notFound");
});

test("aside answers read like the main chat: no bubble, serif reading text", () => {
  const css = fs.readFileSync(path.join(src, "components/chat/AsidePopover.module.css"), "utf8");
  const rule = (selector) => css.match(new RegExp(`\n${selector.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")} \\{[^}]*\\}`))[0];
  const reply = rule(".reply");
  assert.doesNotMatch(reply, /background|border-radius|font-family|font-size/);
  assert.doesNotMatch(css, /\.reply > div > div \{[^}]*font-(family|size)/);
  assert.match(rule(".ask"), /font-size: var\(--text-read\)/);
  const markdown = fs.readFileSync(path.join(src, "components/chat/Markdown.module.css"), "utf8");
  assert.match(markdown, /\.markdown \{[^}]*font-family: var\(--font-read\);[^}]*font-size: var\(--text-read\)/);
});
