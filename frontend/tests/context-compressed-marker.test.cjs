const { test } = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const ts = require("typescript");
const React = require("react");
const { renderToStaticMarkup } = require("react-dom/server");
const { resolveI18n } = require("./i18n-support.cjs");

function load(file, resolve) {
  const source = fs.readFileSync(path.join(__dirname, "..", "src", file), "utf8");
  const { outputText } = ts.transpileModule(source, {
    compilerOptions: { module: ts.ModuleKind.CommonJS, jsx: ts.JsxEmit.ReactJSX, target: ts.ScriptTarget.ES2020 },
  });
  const module = { exports: {} };
  new Function("module", "exports", "require", outputText)(module, module.exports, resolve);
  return module.exports;
}

const wakeEvents = load("lib/chat/wakeEvents.ts", require);
const { MessageList } = load("components/chat/MessageList.tsx", (name) => {
  if (name === "react/jsx-runtime" || name === "lucide-react") return require(name);
  if (name === "react") return {
    ...React,
    useState: (value) => [typeof value === "function" ? value() : value, () => {}],
    useRef: (current) => ({ current }),
    useCallback: (callback) => callback,
    useEffect: () => {},
    useLayoutEffect: () => {},
  };
  if (name.endsWith(".module.css")) return { default: new Proxy({}, { get: (_, key) => key }) };
  if (name === "@/lib/cx") return { cx: (...classes) => classes.filter(Boolean).join(" ") };
  if (name === "@/lib/chat/attachments") return { parseFileMarkers: (content) => ({ files: [], body: content }) };
  if (name === "@/lib/chat/wakeEvents") return wakeEvents;
  if (name === "@/hooks/useSmoothText") return { useSmoothText: (text) => text };
  if (name === "./widgets/widgetEvents") return { WidgetScopeContext: { Provider: ({ children }) => children } };
  if (name === "./widgets/memoryContext") return { MemoriesByIdContext: { Provider: ({ children }) => children } };
  if (name === "./widgets/ImageMarker" || name === "./widgets/visionData") return { hasVisionMarker: () => false };
  if (name === "./Markdown") return { Markdown: ({ text }) => text, CopyButton: () => null };
  if (name === "./SelectionToolbar") return { SelectionToolbar: () => null, SELECTABLE_ATTR: "data-selectable" };
  if (name === "./ReasoningBlock") return { ReasoningBlock: () => null };
  if (name === "./WorkingIndicator") return { WorkingIndicator: () => null };
  if (name === "./GeneratedFiles") return { GeneratedFiles: () => null };
  if (name === "./ThreadProposals") return { ThreadProposals: () => null };
  return resolveI18n(name) ?? {};
});

function message(seq, role, extra = {}) {
  return {
    id: `message-${seq}`, conversationId: "conversation", seq, role, kind: "text",
    content: `正文-${seq}`, status: "complete", createdAt: "2026-11-26T08:00:00Z",
    replyTo: null, toolCalls: [], planChanges: [], usedMemoryIds: [],
    memoryChanges: [], sources: [], nextActions: [], ...extra,
  };
}

function render(messages, contextSummary) {
  return renderToStaticMarkup(MessageList({
    conversationId: "conversation", messages, contextSummary, problems: {}, memoriesById: {},
    conversationSubjectId: null, subjectNames: {}, phase: null, followNonce: 0,
    onRegenerate() {}, onStartExercise() {}, onOpenMemories() {},
  }));
}

test("history marker is a closed native disclosure at the compressed boundary", () => {
  const messages = [message(1, "user"), message(2, "user")];
  const html = render(messages, { upToSeq: 1, summary: "【当前任务】\n继续梳理 <stack>" });
  const marker = html.match(/<details class="contextCompressed">[\s\S]*?<\/details>/)?.[0];
  assert.equal(marker, "<details class=\"contextCompressed\"><summary>较早的内容已压缩</summary><p>【当前任务】\n继续梳理 &lt;stack&gt;</p></details>");
  assert.ok(html.indexOf('data-msg-id="message-1"') < html.indexOf(marker));
  assert.ok(html.indexOf(marker) < html.indexOf('data-msg-id="message-2"'));
  assert.doesNotMatch(render(messages), /较早的内容已压缩/);
});

test("tool context summary is disclosed inside the assistant message", () => {
  const html = render([message(1, "user"), message(2, "assistant", {
    replyTo: "message-1",
    toolContextSummary: "这条回复的工具结果摘要",
  })]);
  const assistantStart = html.indexOf('data-msg-id="message-2"');
  assert.ok(assistantStart > 0);
  assert.match(html.slice(assistantStart),
    /<details class="contextCompressed"><summary>较早的内容已压缩<\/summary><p>这条回复的工具结果摘要<\/p><\/details>/);
  assert.equal(resolveI18n("@/lib/i18n").translate("en", "messages.contextCompressed"), "Earlier content was compressed");
});
