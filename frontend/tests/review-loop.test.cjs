const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const ts = require('typescript');
const { renderToStaticMarkup } = require('react-dom/server');
const { resolveI18n } = require('./i18n-support.cjs');

const source = path.join(__dirname, '../src');
const modules = new Map();
function load(file, overrides = {}) {
  if (Object.keys(overrides).length === 0 && modules.has(file)) return modules.get(file);
  const result = { exports: {} };
  const { outputText } = ts.transpileModule(fs.readFileSync(path.join(source, file), 'utf8'), {
    fileName: file,
    compilerOptions: {
      module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2020, jsx: ts.JsxEmit.ReactJSX, esModuleInterop: true,
    },
  });
  function localRequire(name) {
    if (name in overrides) return overrides[name];
    const i18n = resolveI18n(name);
    if (i18n) return i18n;
    if (name.endsWith('.css')) return {};
    if (name.startsWith('@/')) return load(name.slice(2) + '.ts');
    if (name.startsWith('.')) return load(path.posix.join(path.posix.dirname(file), name) + '.ts');
    return require(name);
  }
  new Function('require', 'module', 'exports', outputText)(localRequire, result, result.exports);
  if (Object.keys(overrides).length === 0) modules.set(file, result.exports);
  return result.exports;
}

const { chatApi } = load('lib/chat/api.ts');
const { agendaApi } = load('lib/agenda/api.ts');
const { AGENDA_CHANGED_EVENT } = load('lib/agenda/types.ts');
const json = (body) => new Response(JSON.stringify(body), { headers: { 'Content-Type': 'application/json' } });
const first = {
  knowledge_id: 'first', knowledge_name: 'Stack order', reason: 'quiz_mistake',
  due_date: '2026-11-23', scheduled_date: '2026-11-28', duration_minutes: 15, review_step: 1, missed: true,
};
const second = { ...first, knowledge_id: 'second', knowledge_name: 'Queue order', reason: 'misconception', missed: false };
const pending = { status: 'pending', items: [first, second], selected_knowledge_ids: [] };
const message = { id: 'm/1', role: 'assistant', content: '请选择', status: 'complete', review_proposal: pending };

test('review proposal maps from history and stream, and decisions send only the selection', async (t) => {
  t.mock.method(global, 'fetch', async (_url, options) => {
    const body = options.body && JSON.parse(options.body);
    if (options.method === 'POST' && body.content) {
      return new Response(`event: done\ndata: ${JSON.stringify({ message })}\n\n`);
    }
    if (options.method === 'POST') {
      return json({ ...pending, status: body.selected_knowledge_ids ? 'confirmed' : 'deferred',
        selected_knowledge_ids: body.selected_knowledge_ids ?? [] });
    }
    return json({ id: 'c/1', messages: [message, { id: 'old' }] });
  });
  const originalWindow = global.window;
  global.window = { setTimeout, clearTimeout };
  t.after(() => { global.window = originalWindow; });
  const history = await chatApi.getConversation('c/1');
  const card = history.messages[0].reviewProposal;
  assert.deepEqual(card.items[0], {
    knowledgeId: 'first', knowledgeName: 'Stack order', reason: 'quiz_mistake',
    dueDate: '2026-11-23', scheduledDate: '2026-11-28', durationMinutes: 15, reviewStep: 1, missed: true,
  });
  assert.equal(history.messages[1].reviewProposal, null);
  const events = [];
  await chatApi.sendMessage('c/1', '下一步?', 'request-review', (event) => events.push(event), new AbortController().signal);
  assert.deepEqual(events[0].message.reviewProposal, card);
  const confirmed = await chatApi.decideReviewProposal('c/1', 'm/1', ['second']);
  const deferred = await chatApi.decideReviewProposal('c/1', 'm/2', null);
  assert.equal(confirmed.status, 'confirmed');
  assert.deepEqual(confirmed.selectedKnowledgeIds, ['second']);
  assert.equal(deferred.status, 'deferred');
  const [confirm, defer] = global.fetch.mock.calls.slice(-2).map((call) => call.arguments);
  assert.ok(confirm[0].endsWith('/api/conversations/c%2F1/messages/m%2F1/review-proposal'));
  assert.deepEqual(JSON.parse(confirm[1].body), { selected_knowledge_ids: ['second'] });
  assert.deepEqual(JSON.parse(defer[1].body), { selected_knowledge_ids: null });
});

test('the agenda preserves the review task source', async (t) => {
  t.mock.method(global, 'fetch', async () => json({ tasks: [{ id: 'review', source: 'knowledge_review' }] }));
  const [task] = await agendaApi.listTasks();
  assert.equal(task.source, 'knowledge_review');
});

function find(node, type) {
  if (node == null || typeof node !== 'object') return [];
  if (Array.isArray(node)) return node.flatMap((child) => find(child, type));
  return [...(node.type === type ? [node] : []), ...find(node.props?.children, type)];
}

test('the review card blocks decisions until the reply completes and restores a saved decision', async (t) => {
  const values = [];
  let cursor = 0;
  const { ReviewProposalCard } = load('components/chat/ReviewProposalCard.tsx', {
    react: { useState(initial) {
      const index = cursor++;
      if (index === values.length) values.push(initial);
      return [values[index], (next) => { values[index] = typeof next === 'function' ? next(values[index]) : next; }];
    } },
    '@/components/LanguageProvider': { useI18n: () => ({
      lang: 'en', tx: (phrase, vars) => resolveI18n('@/lib/i18n').translatePhrase('en', phrase, vars),
    }) },
  });
  t.mock.method(global, 'fetch', async (_url, options) => options.method === 'POST'
    ? json({ ...pending, status: 'confirmed', selected_knowledge_ids: JSON.parse(options.body).selected_knowledge_ids })
    : json({ id: 'c/1', messages: [message] }));
  const oldWindow = global.window;
  const agendaEvents = [];
  global.window = { dispatchEvent: (event) => agendaEvents.push(event.type) };
  t.after(() => { global.window = oldWindow; });
  const proposal = (await chatApi.getConversation('c/1')).messages[0].reviewProposal;
  function render(value = proposal, disabled = false) {
    cursor = 0;
    return ReviewProposalCard({ conversationId: 'c/1', messageId: 'm/1', proposal: value, disabled });
  }
  const streaming = render(proposal, true);
  assert.deepEqual(find(streaming, 'input').map((input) => input.props.disabled), [true, true]);
  const streamingButtons = find(streaming, 'button');
  assert.deepEqual(streamingButtons.map((button) => button.props.disabled), [true, true]);
  const requestsBeforeClick = global.fetch.mock.calls.length;
  for (const button of streamingButtons) button.props.onClick();
  await new Promise(setImmediate);
  assert.equal(global.fetch.mock.calls.length, requestsBeforeClick);

  const starting = render();
  const html = renderToStaticMarkup(starting);
  assert.match(html, /Review plan/);
  assert.match(html, /Missed/);
  assert.match(html, /A previous quiz answer was incorrect/);
  assert.match(html, /Nov 28, 2026/);
  assert.match(html, /15 min/);
  assert.deepEqual(find(starting, 'input').map((input) => input.props.checked), [true, true]);
  assert.deepEqual(find(starting, 'button').map((button) => button.props.disabled), [false, false]);
  find(starting, 'input')[0].props.onChange({ currentTarget: { checked: false } });
  const partiallySelected = render();
  assert.deepEqual(find(partiallySelected, 'input').map((input) => input.props.checked), [false, true]);
  find(partiallySelected, 'button').find((button) => button.props.children === 'Add to agenda').props.onClick();
  await new Promise(setImmediate);
  assert.deepEqual(JSON.parse(global.fetch.mock.calls.at(-1).arguments[1].body), { selected_knowledge_ids: ['second'] });
  assert.deepEqual(agendaEvents, [AGENDA_CHANGED_EVENT]);
  const saved = renderToStaticMarkup(render());
  assert.match(saved, /Added to agenda/);
  assert.match(saved, /Queue order/);
  assert.doesNotMatch(saved, /Stack order|<input/);
  values.length = 0;
  assert.match(renderToStaticMarkup(render({ ...proposal, status: 'deferred' })), /Deferred/);
  assert.equal(find(render({ ...proposal, status: 'deferred' }), 'button').length, 0);
});
