const { test } = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const React = require("react");
const ts = require("typescript");
const { act, all, dispatch, mount } = require("./component-dom.cjs");
const { resolveI18n } = require("./i18n-support.cjs");

const source = path.join(__dirname, "../src");
const modules = new Map();
const i18n = resolveI18n("@/lib/i18n");

function load(file) {
  if (modules.has(file)) return modules.get(file);
  const result = { exports: {} };
  const { outputText } = ts.transpileModule(fs.readFileSync(path.join(source, file), "utf8"), {
    fileName: file,
    compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2020, jsx: ts.JsxEmit.ReactJSX },
  });
  function localRequire(name) {
    if (name === "@/components/LanguageProvider") {
      return { useI18n: () => ({ lang: "en", tx: (key, vars) => i18n.translatePhrase("en", key, vars) }) };
    }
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
const { DailyTasksCard } = load("components/chat/DailyTasksCard.tsx");
const json = (body) => new Response(JSON.stringify(body), { headers: { "Content-Type": "application/json" } });
const review = {
  id: "daily-review", layer: "review", knowledge_id: "k-review", title: "Recall the queue rules",
  basis: "Spaced review due", completion_standard: "Recall both rules", duration_minutes: 15, status: "pending",
  reschedule_task_id: "task-yesterday",
};
const learn = {
  id: "daily-learn", layer: "learn", knowledge_id: "k-learn", title: "Learn the sentinel case",
  basis: "Current route milestone", completion_standard: "Explain it with an example", duration_minutes: 10,
  status: "pending",
};
const pending = { day: "2027-03-10", revision: 1, available_minutes: 25, items: [review, learn] };

test("maps daily proposals and agenda metadata", async (t) => {
  t.mock.method(global, "fetch", async (url) => url.includes("/agenda/")
    ? json({ tasks: [{ id: "saved", source: "daily_task", layer: "learn", basis: learn.basis }] })
    : json(pending));
  const result = await chatApi.getDailyTasks("space/1", "en");
  assert.deepEqual(result, {
    day: pending.day, revision: 1, availableMinutes: 25,
    items: [
      { id: review.id, layer: "review", knowledgeId: review.knowledge_id, title: review.title, basis: review.basis,
        completionStandard: review.completion_standard, durationMinutes: 15, status: "pending",
        rescheduleTaskId: review.reschedule_task_id },
      { id: learn.id, layer: "learn", knowledgeId: learn.knowledge_id, title: learn.title, basis: learn.basis,
        completionStandard: learn.completion_standard, durationMinutes: 10, status: "pending", rescheduleTaskId: null },
    ],
  });
  const [requestUrl, options] = global.fetch.mock.calls[0].arguments;
  assert.ok(requestUrl.endsWith("/api/subjects/space%2F1/daily-tasks?language=en"));
  assert.equal(options.cache, "no-store");
  const [task] = await agendaApi.listTasks();
  assert.equal(task.source, "daily_task");
  assert.equal(task.layer, "learn");
  assert.equal(task.basis, learn.basis);
});

test("selects by default, confirms a subset, and restores persisted state", async (t) => {
  let saved = pending;
  const decisions = [];
  t.mock.method(global, "fetch", async (url, options) => {
    if (options.method === "POST") {
      assert.ok(url.endsWith("/api/subjects/space%2F1/daily-tasks/confirm"));
      const body = JSON.parse(options.body);
      decisions.push(body);
      saved = { ...pending, revision: 2, items: pending.items.map((item) => ({
        ...item, status: body.selected_ids.includes(item.id) ? "confirmed" : "excluded",
      })) };
    }
    return json(saved);
  });
  const page = fs.readFileSync(path.join(source, "components/chat/SubjectPage.tsx"), "utf8");
  assert.match(page, /conversationId=\{mainId\}[\s\S]*?topSlot=\{\([\s\S]*?<DailyTasksCard key=\{subject\.id\} subjectId=\{subject\.id\}/);
  function Host() {
    const [generation, setGeneration] = React.useState(0);
    return React.createElement("div", null,
      React.createElement("button", { onClick: () => setGeneration(generation + 1) }, "Remount"),
      React.createElement(DailyTasksCard, { key: generation, subjectId: "space/1" }),
    );
  }
  const root = await mount(t, React.createElement(Host));
  const checkboxes = () => all(root, (node) => node.tagName === "INPUT");
  const button = (text) => all(root, (node) => node.tagName === "BUTTON" && node.textContent === text)[0];
  const notifications = [];
  window.addEventListener(AGENDA_CHANGED_EVENT, (event) => notifications.push(event.type));
  assert.deepEqual(checkboxes().map((node) => node.checked), [true, true]);
  assert.match(root.textContent, /Today's tasks.*Review · 15 min · Reschedule suggestion/);
  assert.match(root.textContent, /Basis: Current route milestone.*Completion: Explain it with an example/);
  assert.deepEqual(decisions, []);
  await act(() => {
    checkboxes()[0].checked = false;
    dispatch(checkboxes()[0], "click");
  });
  assert.deepEqual(checkboxes().map((node) => node.checked), [false, true]);
  await act(() => dispatch(button("Remount"), "click"));
  assert.deepEqual(checkboxes().map((node) => node.checked), [false, true]);
  await act(() => dispatch(button("Add to agenda"), "click"));
  assert.deepEqual(decisions, [{ day: pending.day, revision: 1, selected_ids: [learn.id] }]);
  assert.deepEqual(notifications, [AGENDA_CHANGED_EVENT]);
  assert.equal(checkboxes().length, 0);
  assert.match(root.textContent, /Added to agenda/);
  assert.doesNotMatch(root.textContent, /Recall the queue rules/);
  await act(() => dispatch(button("Remount"), "click"));
  assert.match(root.textContent, /Learn the sentinel case.*Added to agenda/);
  assert.doesNotMatch(root.textContent, /Recall the queue rules/);
});

test("clears confirmation failure when the draft revision advances", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  let current = pending;
  t.mock.method(global, "fetch", async (_, options) => options.method === "POST"
    ? new Response(null, { status: 409 })
    : json(current));
  const root = await mount(t, React.createElement(DailyTasksCard, { subjectId: "space/1" }));
  const button = all(root, (node) => node.tagName === "BUTTON" && node.textContent === "Add to agenda")[0];
  const failure = /Could not save today's tasks/;

  await act(() => dispatch(button, "click"));
  assert.match(root.textContent, failure);
  await act(() => t.mock.timers.tick(5000));
  assert.match(root.textContent, failure);

  current = { ...pending, revision: 2, items: [...pending.items, {
    ...learn, id: "daily-learn-2", knowledge_id: "k-learn-2", title: "Trace the new loop",
  }] };
  await act(() => t.mock.timers.tick(5000));
  assert.match(root.textContent, /Trace the new loop/);
  assert.doesNotMatch(root.textContent, failure);
});
