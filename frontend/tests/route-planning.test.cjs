const { test } = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const React = require("react");
const ts = require("typescript");
const { act, all, dispatch, input, mount } = require("./component-dom.cjs");
const { resolveI18n } = require("./i18n-support.cjs");

const source = path.join(__dirname, "../src");
const modules = new Map();

function load(file) {
  if (modules.has(file)) return modules.get(file);
  const result = { exports: {} };
  const { outputText } = ts.transpileModule(fs.readFileSync(path.join(source, file), "utf8"), {
    fileName: file,
    compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2020, jsx: ts.JsxEmit.ReactJSX },
  });
  const i18n = resolveI18n("@/lib/i18n");
  function localRequire(name) {
    if (name === "@/components/LanguageProvider") return { useI18n: () => ({
      lang: "en", t: (key, vars) => i18n.translate("en", key, vars),
    }) };
    if (name.endsWith(".css")) return { default: {} };
    const resolved = resolveI18n(name);
    if (resolved) return resolved;
    if (name.startsWith("@/")) return load(name.slice(2) + ".ts");
    if (name.startsWith(".")) return load(path.posix.join(path.posix.dirname(file), name) + ".ts");
    return require(name);
  }
  new Function("require", "module", "exports", outputText)(localRequire, result, result.exports);
  modules.set(file, result.exports);
  return result.exports;
}

const { chatApi } = load("lib/chat/api.ts");
const { agendaApi } = load("lib/agenda/api.ts");
const { AGENDA_CHANGED_EVENT } = load("lib/agenda/types.ts");
const { RouteDraftCard } = load("components/chat/RouteDraftCard.tsx");
const response = (body) => new Response(JSON.stringify(body), { headers: { "Content-Type": "application/json" } });
const base = {
  knowledge_id: "k-1", name: "FIFO", activity: "review", minutes: 10,
  prerequisites: [], level: "mastered", compressed: false,
};
const next = {
  knowledge_id: "k-2", name: "Queue invariants", activity: "learn", minutes: 40,
  prerequisites: ["FIFO"], level: "learning", compressed: false,
};
const draft = {
  id: "r/1", revision: 1, status: "draft", target_date: "2027-01-02",
  daily_minutes: 30, total_minutes: 75, shortfall_minutes: 15,
  milestones: [{ number: 1, date: "2027-01-01", minutes: 10, items: [base] }],
  unscheduled: [next], adjustment_reasons: ["milestone_missed"],
  suggestions: [{
    knowledge_id: "k-3", name: "Optional example", kind: "drop",
    reason: "leaf", saved_minutes: 25, decision: "pending",
  }],
};
const message = { id: "m/1", role: "assistant", content: "Review", status: "complete", route_draft: draft };

test("space composer and outbox preserve Plan mode", async (t) => {
  const page = fs.readFileSync(path.join(source, "components/chat/SubjectPage.tsx"), "utf8");
  assert.match(page, /modelKey=\{chat\.modelKeyFor\(mainId\)\}[\s\S]{0,200}mode=\{chat\.mode\}\s+onModeChange=\{chat\.setMode\}/);
  const controller = fs.readFileSync(path.join(source, "hooks/useChat.ts"), "utf8");
  assert.equal([...controller.matchAll(/chatApi\.enqueue\(id, content, requestId, sendMode \?\? undefined\)/g)].length, 2);
  t.mock.method(global, "fetch", async () => response({ id: "queued" }));
  await chatApi.enqueue("c/1", "Plan", "req-route-test", "plan");
  const [url, options] = global.fetch.mock.calls[0].arguments;
  assert.ok(url.endsWith("/api/conversations/c%2F1/outbox"));
  assert.deepEqual(JSON.parse(options.body), { content: "Plan", client_request_id: "req-route-test", mode: "plan" });
  await chatApi.enqueue("c/1", "Shortcut", "req-shortcut");
  assert.deepEqual(JSON.parse(global.fetch.mock.calls[1].arguments[1].body),
    { content: "Shortcut", client_request_id: "req-shortcut" });
});

test("history and stream map route drafts and decisions", async (t) => {
  const previousWindow = global.window;
  global.window = { setTimeout, clearTimeout };
  t.after(() => { global.window = previousWindow; });
  t.mock.method(global, "fetch", async (_url, options) => {
    if (!options.body) return response({ id: "c/1", messages: [message, { id: "empty" }] });
    if (JSON.parse(options.body).content) {
      return new Response("event: done\ndata: " + JSON.stringify({ message }) + "\n\n");
    }
    return response(draft);
  });
  const thread = await chatApi.getConversation("c/1");
  const mapped = thread.messages[0].routeDraft;
  assert.deepEqual(mapped.milestones[0].items[0], {
    knowledgeId: "k-1", name: "FIFO", activity: "review", minutes: 10,
    prerequisites: [], level: "mastered", compressed: false,
  });
  assert.equal(thread.messages[1].routeDraft, null);
  const events = [];
  await chatApi.sendMessage("c/1", "Plan", "req-route-test", (event) => events.push(event), new AbortController().signal);
  assert.deepEqual(events[0].message.routeDraft, mapped);
  await chatApi.sendMessage("c/1", "Plan", "req-manual", () => {}, new AbortController().signal, "plan");
  assert.deepEqual(global.fetch.mock.calls.slice(1, 3).map((call) => JSON.parse(call.arguments[1].body)), [
    { content: "Plan", client_request_id: "req-route-test" },
    { content: "Plan", client_request_id: "req-manual", mode: "plan" },
  ]);

  await chatApi.decideRouteDraft("c/1", "m/1", { action: "tradeoff", revision: 1, knowledgeId: "k-3", accept: false });
  await chatApi.decideRouteDraft("c/1", "m/1", { action: "target", revision: 2, targetDate: "2027-01-10" });
  await chatApi.decideRouteDraft("c/1", "m/1", { action: "confirm", revision: 3 });
  const requests = global.fetch.mock.calls.slice(-3).map((call) => call.arguments);
  assert.ok(requests.every(([url]) => url.endsWith("/api/conversations/c%2F1/messages/m%2F1/route-draft")));
  assert.deepEqual(requests.map(([, options]) => JSON.parse(options.body)), [
    { action: "tradeoff", revision: 1, knowledge_id: "k-3", accept: false },
    { action: "target", revision: 2, target_date: "2027-01-10" },
    { action: "confirm", revision: 3 },
  ]);
});

test("route card recalculates and confirms explicitly", async (t) => {
  const decisions = [];
  let target = draft.target_date;
  let selected = "pending";
  t.mock.method(global, "fetch", async (_url, options) => {
    if (!options.body) return response({ id: "c/1", messages: [message] });
    const decision = JSON.parse(options.body);
    decisions.push(decision);
    if (decision.action === "target") target = decision.target_date;
    if (decision.action === "tradeoff") selected = decision.accept ? "accepted" : "rejected";
    const fits = selected === "accepted";
    return response({
      ...draft, status: decision.action === "confirm" ? "confirmed" : "draft",
      revision: decision.revision + 1,
      target_date: target, shortfall_minutes: fits ? 0 : 15,
      unscheduled: fits ? [] : [next],
      milestones: fits ? [{ number: 1, date: target, minutes: 50, items: [base, next] }] : draft.milestones,
      suggestions: [{ ...draft.suggestions[0], decision: selected }],
    });
  });
  const { routeDraft } = (await chatApi.getConversation("c/1")).messages[0];
  const card = { conversationId: "c/1", messageId: "m/1", draft: routeDraft };
  const inactive = await mount(t, React.createElement(RouteDraftCard, { ...card, disabled: true }));
  assert.ok(all(inactive, (node) => ["BUTTON", "INPUT"].includes(node.tagName)).every((node) => node.disabled));
  const root = await mount(t, React.createElement(RouteDraftCard, { ...card, disabled: false }));
  const buttons = () => all(root, (node) => node.tagName === "BUTTON");
  const button = (label) => buttons().find((node) => node.textContent === label);
  const changes = [];
  window.addEventListener(AGENDA_CHANGED_EVENT, (event) => changes.push(event.type));
  assert.match(root.textContent, /Suggested route adjustment.+A milestone is overdue/);
  assert.match(root.textContent, /Recall and restate the key ideas.+Mastered with high confidence/);
  assert.match(root.textContent, /You need 15 more minutes.+Queue invariants/);
  assert.match(root.textContent, /Saves 25 min/);
  assert.equal(button("Confirm route").disabled, true);
  await act(() => dispatch(button("Reject"), "click"));
  assert.equal(button("Reject").disabled, true);
  await act(() => dispatch(button("Accept"), "click"));
  assert.equal(button("Accept").disabled, true);
  assert.equal(button("Confirm route").disabled, false);
  assert.deepEqual(changes, []);
  const [date] = all(root, (node) => node.tagName === "INPUT");
  await act(() => input(date, "2027-01-10"));
  const [form] = all(root, (node) => node.tagName === "FORM");
  await act(() => dispatch(form, "submit"));
  assert.equal(button("Confirm route").disabled, false);
  assert.match(root.textContent, /Start after completing FIFO/);
  assert.deepEqual(changes, []);
  await act(() => dispatch(button("Confirm route"), "click"));
  assert.match(root.textContent, /Learning route confirmed/);
  assert.deepEqual(buttons(), []);
  assert.deepEqual(changes, [AGENDA_CHANGED_EVENT]);
  assert.deepEqual(decisions, [
    { action: "tradeoff", revision: 1, knowledge_id: "k-3", accept: false },
    { action: "tradeoff", revision: 2, knowledge_id: "k-3", accept: true },
    { action: "target", revision: 3, target_date: "2027-01-10" },
    { action: "confirm", revision: 4 },
  ]);
});

test("agenda preserves the milestone source", async (t) => {
  t.mock.method(global, "fetch", async () => response({ tasks: [{ id: "a", source: "route_milestone" }] }));
  const [milestone] = await agendaApi.listTasks();
  assert.equal(milestone.source, "route_milestone");
});
