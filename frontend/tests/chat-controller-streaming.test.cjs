const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const ts = require('typescript');

function controllerHarness() {
  const states = [];
  const timers = new Map();
  const requests = [];
  const queued = [];
  let cursor = 0, timerId = 0;
  const react = {
    useState(initial) {
      const slot = cursor++;
      if (!(slot in states)) states[slot] = typeof initial === 'function' ? initial() : initial;
      return [states[slot], (next) => { states[slot] = typeof next === 'function' ? next(states[slot]) : next; }];
    },
    useRef(initial) { const slot = cursor++; states[slot] ??= { current: initial }; return states[slot]; },
    useCallback: (fn) => fn, useMemo: (fn) => fn(), useEffect: () => {},
  };
  const api = {
    sendMessage(id, content, requestId, onEvent, _signal, mode) {
      return new Promise((resolve) => requests.push({ id, content, requestId, onEvent, resolve, mode }));
    },
    async enqueue(id, content, requestId, mode) { queued.push({ id, content, requestId, mode }); return { id: 'queued-1' }; },
    async listConversations() { return []; }, async listMemories() { return []; },
  };
  const box = { exports: {} };
  const js = ts.transpileModule(fs.readFileSync(path.join(__dirname, '../src/hooks/useChat.ts'), 'utf8'), {
    compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2020 },
  }).outputText;
  new Function('module', 'exports', 'require', js)(box, box.exports, (name) => {
    if (name === 'react') return react;
    if (name === '@/components/LanguageProvider') return { useI18n: () => ({ lang: 'zh', t: (key) => key }) };
    if (name === '@/lib/chat/api') return { chatApi: api };
    if (name === '@/lib/config') return { API_BASE_URL: 'http://example.test' };
    if (name === '@/lib/api/errors') return { toApiError: (error) => error };
    if (name === '@/lib/chat/attachments') return { parseFileMarkers: (text) => ({ files: [], body: text }) };
    return {};
  });
  const previousWindow = global.window;
  global.window = { setTimeout: (fn) => { const id = ++timerId; timers.set(id, fn); return id; },
    clearTimeout: (id) => timers.delete(id), dispatchEvent() {} };
  return {
    render() { cursor = 0; return box.exports.useChat(() => {}, 'test-user'); },
    requests, queued, timers, api,
    flush() { for (const [id, fn] of [...timers]) { timers.delete(id); fn(); } },
    close() { global.window = previousWindow; },
  };
}

function start(request, id) {
  request.onEvent({ type: 'start', conversation: null, userMessage: null, discardedIds: [],
    assistantMessage: { id, conversationId: 'c1', seq: id === 'reply-1' ? 2 : 4, role: 'assistant',
      status: 'streaming', content: '', reasoning: '', toolCalls: [] } });
}

test('token bursts publish one batched update, and final text flushes before completion', async () => {
  const h = controllerHarness();
  try {
    const sent = h.render().sendTo('c1', '第一问');
    const request = h.requests[0];
    start(request, 'reply-1');
    for (let index = 0; index < 100; index++) request.onEvent({ type: 'delta', text: '字' });
    request.onEvent({ type: 'reasoning', text: '思考' });
    assert.equal(h.timers.size, 1);
    assert.equal(h.render().messagesFor('c1').messages[0].content, '');
    h.flush();
    assert.equal(h.render().messagesFor('c1').messages[0].content, '字'.repeat(100));
    assert.equal(h.render().messagesFor('c1').messages[0].reasoning, '思考');
    request.onEvent({ type: 'delta', text: '尾部' });
    request.resolve('interrupted'); // Simulate an ended connection before a terminal snapshot.
    h.api.getConversation = async () => ({ id: 'c1', messages: [
      { id: 'reply-1', seq: 2, role: 'assistant', status: 'complete', content: '字'.repeat(100) + '尾部' },
    ] });
    assert.equal(await sent, true);
    assert.equal(h.timers.size, 0);
    assert.equal(h.render().messagesFor('c1').messages[0].content, '字'.repeat(100) + '尾部');
  } finally { h.close(); }
});

test('a follow-up while generating is saved to the server queue instead of being dropped', async () => {
  const h = controllerHarness();
  try {
    const first = h.render().sendTo('c1', '第一问');
    start(h.requests[0], 'reply-1');
    assert.equal(await h.render().sendTo('c1', '用生活例子解释'), true);
    assert.equal(h.requests.length, 1);
    assert.equal(h.queued[0].content, '用生活例子解释');
    h.requests[0].resolve('ended');
    await first;
  } finally { h.close(); }
});

test('direct and queued sends use only the mode supplied by the composer', async () => {
  const h = controllerHarness();
  try {
    h.render().setMode('plan');
    const chat = h.render();
    const shortcut = chat.sendTo('c1', '快捷练习');
    const branch = chat.sendTo('thread-1', '支线追问');
    assert.deepEqual(h.requests.map(({ id, mode }) => [id, mode]), [
      ['c1', undefined], ['thread-1', undefined],
    ]);
    for (const request of h.requests) request.resolve('ended');
    assert.deepEqual(await Promise.all([shortcut, branch]), [true, true]);

    const manual = h.render().sendTo('c1', '安排学习路线', false, chat.mode);
    start(h.requests[2], 'reply-1');
    assert.equal(h.requests[2].mode, 'plan');
    assert.equal(await h.render().sendTo('c1', '快捷练习'), true);
    assert.equal(await h.render().sendTo('c1', '补充规划条件', false, chat.mode), true);
    assert.deepEqual(h.queued.map(({ content, mode }) => [content, mode]), [
      ['快捷练习', undefined], ['补充规划条件', 'plan'],
    ]);
    h.requests[2].resolve('ended');
    assert.equal(await manual, true);
  } finally { h.close(); }
});

test('late analysis from an older reply cannot replace the next active stream', async () => {
  const h = controllerHarness();
  try {
    const first = h.render().sendTo('c1', '第一问');
    start(h.requests[0], 'reply-1');
    h.requests[0].onEvent({ type: 'done', message: { id: 'reply-1', seq: 2, role: 'assistant', status: 'complete', content: '已完成' } });
    const second = h.render().sendTo('c1', '第二问');
    start(h.requests[1], 'reply-2');
    h.requests[0].onEvent({ type: 'analysis', assistantMessage: { id: 'reply-1', seq: 2, content: '不应覆盖' }, userMessage: null });
    h.requests[0].resolve('ended');
    await first;
    assert.equal(h.render().streamFor('c1').phase, 'streaming');
    assert.equal(h.render().messagesFor('c1').messages[0].content, '已完成');
    h.requests[1].resolve('ended');
    await second;
  } finally { h.close(); }
});

test('stop and revise starts immediately even before React has rendered the stopped snapshot', async () => {
  const h = controllerHarness();
  try {
    const first = h.render().sendTo('c1', '第一问');
    start(h.requests[0], 'reply-1');
    h.render();
    const stopped = [];
    h.api.stop = async (cid, runId) => { stopped.push({ cid, runId }); return true; };
    h.api.getConversation = async () => ({ id: 'c1', messages: [
      { id: 'reply-1', seq: 2, role: 'assistant', status: 'cancelled', content: '原回复部分' },
    ] });
    const revision = h.render().reviseTo('c1', '新要求', 'plan');
    for (let tick = 0; tick < 12 && h.requests.length < 2; tick++) await Promise.resolve();
    assert.deepEqual(stopped, [{ cid: 'c1', runId: 'reply-1' }]);
    assert.equal(h.queued.length, 0);
    assert.equal(h.requests.length, 2);
    assert.equal(h.requests[1].content, '新要求');
    assert.equal(h.requests[1].mode, 'plan');
    start(h.requests[1], 'reply-2');
    h.requests[0].resolve('ended'); h.requests[1].resolve('ended');
    await Promise.all([first, revision]);
  } finally { h.close(); }
});

test('memory_write attaches to the active reply and survives a done snapshot without the field', async () => {
  const h = controllerHarness();
  try {
    const sent = h.render().sendTo('c1', '记住我的偏好');
    const request = h.requests[0];
    start(request, 'reply-1');
    request.onEvent({ type: 'memory_write', items: [{ id: 'note_1', layer: 'USER', content: '偏好先看例题' }] });
    assert.deepEqual(h.render().messagesFor('c1').messages[0].memoryWrites, [
      { id: 'note_1', layer: 'USER', content: '偏好先看例题' },
    ]);
    request.onEvent({ type: 'done', message: { id: 'reply-1', seq: 2, role: 'assistant', status: 'complete', content: '记住了' } });
    assert.deepEqual(h.render().messagesFor('c1').messages[0].memoryWrites, [
      { id: 'note_1', layer: 'USER', content: '偏好先看例题' },
    ]);
    request.resolve('ended');
    await sent;
  } finally { h.close(); }
});

test('silent wake done removes streaming messages and prevents stale start from rewinding modelKey', async () => {
  const h = controllerHarness();
  try {
    let loads = 0;
    h.api.getConversation = async () => {
      loads += 1;
      return {
        id: 'c1', title: '主线', updatedAt: '2026-12-01T14:21:00Z', modelKey: 'p1/DeepSeek-V4.1-Flash',
        messages: [],
      };
    };
    await h.render().loadConversation('c1');
    assert.equal(h.render().modelKeyFor('c1'), 'p1/DeepSeek-V4.1-Flash');

    // Case 1: done with discardedIds removes both hidden system event and assistant placeholder.
    const first = h.render().sendTo('c1', 'wake-1');
    const req1 = h.requests[0];
    req1.onEvent({
      type: 'start',
      conversation: { id: 'c1', title: '主线', updatedAt: '2026-12-01T14:20:00Z', modelKey: 'p1/DeepSeek V4.1 Flash' },
      userMessage: { id: 'evt-1', conversationId: 'c1', seq: 1, role: 'user', status: 'complete', content: '【系统事件】', systemEvent: { type: 'thread_report' } },
      assistantMessage: { id: 'wake-reply-1', conversationId: 'c1', seq: 2, role: 'assistant', status: 'streaming', content: '(本回合无回复)', replyTo: 'evt-1', toolCalls: [] },
      discardedIds: [],
    });
    // Stale start snapshot must not overwrite newer modelKey.
    assert.equal(h.render().modelKeyFor('c1'), 'p1/DeepSeek-V4.1-Flash');
    req1.onEvent({ type: 'done', message: null, discardedIds: ['evt-1', 'wake-reply-1'] });
    req1.resolve('ended');
    await first;
    assert.deepEqual(h.render().messagesFor('c1').messages, []);
    assert.equal(h.render().streamFor('c1'), null);

    // Case 2: legacy done(message: null) without discardedIds still drops streaming placeholder and reconciles.
    const second = h.render().sendTo('c1', 'wake-2');
    const req2 = h.requests[1];
    req2.onEvent({
      type: 'start', conversation: null, discardedIds: [],
      userMessage: { id: 'evt-2', conversationId: 'c1', seq: 3, role: 'user', status: 'complete', content: '【系统事件】', systemEvent: { type: 'thread_report' } },
      assistantMessage: { id: 'wake-reply-2', conversationId: 'c1', seq: 4, role: 'assistant', status: 'streaming', content: '(本回合无回复)', replyTo: 'evt-2', toolCalls: [] },
    });
    req2.onEvent({ type: 'done', message: null });
    req2.resolve('ended');
    await second;
    assert.deepEqual(h.render().messagesFor('c1').messages, []);
    assert.equal(loads, 2);
  } finally { h.close(); }
});
