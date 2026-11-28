const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const ts = require('typescript');
const React = require('react');
const { resolveI18n } = require('./i18n-support.cjs');

const noop = () => {};
const resolved = async () => [];
const css = { default: new Proxy({}, { get: (_, key) => key }) };
const cx = (...values) => values.filter(Boolean).join(' ');
const MessageListStub = () => null;
const ComposerStub = () => null;
const PreviewStub = () => null;
const componentStubs = new Proxy({}, { get: () => () => null });

function load(file, dependencies, browser = {}) {
  const source = fs.readFileSync(path.join(__dirname, '../src', file), 'utf8');
  const js = ts.transpileModule(source, {
    compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2020, jsx: ts.JsxEmit.ReactJSX },
  }).outputText;
  const mod = { exports: {} };
  new Function('module', 'exports', 'require', 'window', 'localStorage', js)(mod, mod.exports, (name) => {
    if (Object.hasOwn(dependencies, name)) return dependencies[name];
    if (resolveI18n(name)) return resolveI18n(name);
    if (name.endsWith('.css')) return css;
    if (name === 'react/jsx-runtime' || name === 'lucide-react') return require(name);
    if (name === '@/lib/cx') return { cx };
    return componentStubs;
  }, browser.window, browser.localStorage);
  return mod.exports;
}

function findAll(node, predicate) {
  if (Array.isArray(node)) return node.flatMap((child) => findAll(child, predicate));
  if (!React.isValidElement(node)) return [];
  return [...(predicate(node) ? [node] : []), ...findAll(node.props.children, predicate)];
}

// Match the project's dependency-stubbed component tests, but retain state/effect
// dependencies and cleanup so navigation is exercised rather than source-matched.
function hooks() {
  const slots = [];
  let cursor = 0;
  let effects = [];
  let dirty = false;
  const changed = (before, after) => !before || !after || after.some((value, index) => !Object.is(value, before[index]));
  const useMemo = (create, deps) => {
    const index = cursor++;
    if (!slots[index] || changed(slots[index].deps, deps)) slots[index] = { value: create(), deps };
    return slots[index].value;
  };
  return {
    react: {
      ...React,
      useState(initial) {
        const index = cursor++;
        if (!slots[index]) slots[index] = { value: typeof initial === 'function' ? initial() : initial };
        return [slots[index].value, (update) => {
          const value = typeof update === 'function' ? update(slots[index].value) : update;
          if (!Object.is(value, slots[index].value)) { slots[index].value = value; dirty = true; }
        }];
      },
      useRef: (current) => useMemo(() => ({ current }), []),
      useMemo,
      useCallback: (callback, deps) => useMemo(() => callback, deps),
      useEffect(effect, deps) {
        const index = cursor++;
        if (!slots[index] || changed(slots[index].deps, deps)) {
          const previous = slots[index];
          slots[index] = { deps, cleanup: previous?.cleanup };
          effects.push(() => {
            slots[index].cleanup?.();
            slots[index].cleanup = effect();
          });
        }
      },
    },
    render(component, props, flushEffects = true) {
      let tree;
      let passes = 0;
      do {
        assert.ok(++passes < 20, 'render/effect loop must settle');
        cursor = 0;
        dirty = false;
        tree = component(props);
        if (!flushEffects) return tree;
        const pending = effects;
        effects = [];
        pending.forEach((effect) => effect());
      } while (dirty);
      return tree;
    },
    unmount() { slots.forEach((slot) => slot.cleanup?.()); },
  };
}

const source = {
  id: 'source-1', documentId: 'document-1', title: '课程讲义',
  label: '空间资料1', page: 7, excerpt: '引用原文。', source: 'space',
};
const request = { documentId: source.documentId, title: source.title, page: source.page, excerpt: source.excerpt };

function harness({ narrow = false, dependencies = {} } = {}) {
  const runtime = hooks();
  const listeners = new Map();
  const storage = new Map();
  const browser = {
    localStorage: { getItem: (key) => storage.get(key) ?? null, setItem: (key, value) => storage.set(key, value) },
    window: {
      addEventListener(name, callback) {
        if (!listeners.has(name)) listeners.set(name, new Set());
        listeners.get(name).add(callback);
      },
      removeEventListener: (name, callback) => listeners.get(name)?.delete(callback),
      setInterval: () => 0, clearInterval: noop, setTimeout: () => 0, clearTimeout: noop,
    },
  };
  const { SubjectPage } = load('components/chat/SubjectPage.tsx', {
    react: runtime.react,
    '@/lib/chat/api': { chatApi: { listThreads: resolved, spaceUsage: async () => null } },
    '@/lib/chat/wakeEvents': { latestPlanChangeId: () => null },
    '@/lib/chat/threadAlerts': { hasThreadsNeedingAttention: () => false, mergeNoticeFor: () => null },
    '@/lib/chat/space': { levelLabel: () => '', plainText: (text) => text },
    '@/lib/config': { API_BASE_URL: 'test-api' },
    '@/lib/spacePages': { spacePagesKey: (id) => `pages:${id}` },
    '@/hooks/useSlidingThumb': { useSlidingThumb: () => null },
    './MessageList': { MessageList: MessageListStub },
    './Composer': { Composer: ComposerStub },
    '../MaterialPreviewPanel': { MaterialPreviewPanel: PreviewStub },
    ...dependencies,
  }, browser);
  const messagesFor = (conversationId) => ({ messages: [{
    id: `${conversationId}-reply`, conversationId, role: 'assistant', kind: 'text',
    content: '见[空间资料1]', status: 'complete', sources: [source],
    usedMemoryIds: [], memoryChanges: [], toolCalls: [], nextActions: [],
  }] });
  const props = {
    subject: { id: 'space-1', mainConversationId: 'main-1', name: '学习空间', instructions: '' },
    chat: {
      activeId: 'unrelated-ordinary-chat', memories: [], conversations: [], subjects: [], problems: [], streams: {},
      loadConversation: resolved, loadSubjects: resolved, loadMemories: resolved,
      messagesFor, streamFor: () => null, followNonceFor: () => 0, draftFor: () => '', modelKeyFor: () => null,
      quoteFor: () => '', setQuoteFor: noop, clearQuote: noop,
    },
    narrow, sidebarOpen: true, memoriesById: {}, problemsById: {}, subjectNames: {}, userId: 'user-1',
    onOpenSidebar: noop, onEdit: noop, onDelete: resolved,
  };
  let tree;
  const render = (flushEffects = true) => (tree = runtime.render(SubjectPage, props, flushEffects));
  const lists = () => findAll(tree, (node) => node.type === MessageListStub);
  const list = (id) => lists().find((node) => node.props.conversationId === id);
  const previews = () => findAll(tree, (node) => node.type === PreviewStub);
  const openThread = (id) => { list(props.subject.mainConversationId).props.onOpenSummary(id); render(); };
  render();
  return { props, render, list, lists, previews, openThread, browser, runtime,
    tree: () => tree,
    key: (key) => listeners.get('keydown')?.forEach((listener) => listener({ key })),
    listenerCount: (name) => listeners.get(name)?.size ?? 0,
  };
}

test('space Plan mode follows manual main composer sends only', () => {
  const h = harness();
  const sends = [];
  const revisions = [];
  Object.assign(h.props.chat, {
    mode: 'plan',
    setMode: noop,
    draftFor: (id) => `draft for ${id}`,
    quoteFor: (id) => `quote for ${id}`,
    messagesFor: () => ({ messages: [] }),
    sendTo: (...args) => { sends.push(args); return true; },
    reviseTo: (...args) => { revisions.push(args); return Promise.resolve(true); },
  });
  h.openThread('thread-1');
  const [main, branch] = ['main-1', 'thread-1'].map((id) =>
    findAll(h.tree(), (node) => node.type === ComposerStub && node.props.conversationId === id)[0].props);
  const [transfer] = findAll(h.list('main-1').props.topSlot,
    (node) => node.type === 'button' && node.props.className === 'anchorPill');
  assert.equal(main.mode, 'plan');
  assert.equal(branch.mode, undefined);

  transfer.props.onClick();
  main.onStartExercise('exercise-1');
  main.onSend('automatic');
  branch.onSend('manual');
  main.onSend('manual');
  main.onRevise();
  branch.onRevise();

  assert.deepEqual(sends.map(([id, , , mode, quote]) => [id, mode, quote]), [
    ['main-1', undefined, undefined], ['main-1', undefined, undefined], ['main-1', null, ''],
    ['thread-1', null, 'quote for thread-1'], ['main-1', 'plan', 'quote for main-1'],
  ]);
  assert.deepEqual(revisions, [
    ['main-1', 'draft for main-1', 'plan'], ['thread-1', 'draft for thread-1'],
  ]);
  h.runtime.unmount();
});

for (const conversationId of ['main-1', 'thread-1']) {
  test(`${conversationId}: MessageList receives an opener scoped to its own conversation, page and quote`, () => {
    const h = harness();
    h.openThread('thread-1');
    assert.equal(h.lists().length, 2);
    assert.ok(h.lists().every((node) => typeof node.props.onOpenCitation === 'function'));
    h.list(conversationId).props.onOpenCitation(request);
    h.render();
    assert.equal(h.previews().length, 1);
    assert.deepEqual(h.previews()[0].props.citation, request);
    assert.equal(h.previews()[0].props.initialPage, 7);
    assert.equal(h.previews()[0].props.quote, '引用原文。');
    const owner = findAll(h.tree(), (node) => node.props.className === (conversationId === 'main-1' ? 'main' : 'thread'))[0];
    assert.equal(findAll(owner, (node) => node.type === PreviewStub).length, 1);
    h.previews()[0].props.onClose();
    h.render();
    assert.equal(h.previews().length, 0);
  });
}

test('a second click updates the page and excerpt; moving between main/thread keeps only one preview', () => {
  const h = harness();
  h.openThread('thread-1');
  h.list('main-1').props.onOpenCitation(request);
  h.render();
  const other = { ...request, page: 12, excerpt: '另一页的引用。' };
  h.list('thread-1').props.onOpenCitation(other);
  h.render();
  assert.equal(h.previews().length, 1);
  assert.equal(h.previews()[0].props.initialPage, 12);
  assert.equal(h.previews()[0].props.quote, other.excerpt);
  const main = findAll(h.tree(), (node) => node.props.className === 'main')[0];
  assert.equal(findAll(main, (node) => node.type === PreviewStub).length, 0);
});

for (const change of ['main conversation', 'subject', 'thread']) {
  test(`switching ${change} hides stale preview before effects and clears it rather than restoring it`, () => {
    const h = harness();
    h.openThread('thread-1');
    h.list(change === 'main conversation' ? 'main-1' : 'thread-1').props.onOpenCitation(request);
    h.render();
    assert.equal(h.previews().length, 1);
    const original = h.props.subject;
    if (change === 'thread') h.list('main-1').props.onOpenSummary('thread-2');
    else h.props.subject = { ...original, ...(change === 'subject' ? { id: 'space-2' } : { mainConversationId: 'main-2' }) };
    h.render(false);
    assert.equal(h.previews().length, 0, 'first frame must not show old citation');
    h.render();
    if (change === 'thread') h.openThread('thread-1');
    else { h.props.subject = original; h.render(); }
    assert.equal(h.previews().length, 0, 'returning to old context must not reopen it');
  });
}

test('leaving a thread for the thread list closes its preview', () => {
  const h = harness();
  h.openThread('thread-1');
  h.list('thread-1').props.onOpenCitation(request);
  h.render();
  findAll(h.tree(), (node) => node.props.className === 'crumbRoot')[0].props.onClick();
  h.render();
  assert.equal(h.previews().length, 0);
  h.openThread('thread-1');
  assert.equal(h.previews().length, 0);
});

test('narrow overlay hosts its own thread preview, and closing the inspector clears it', () => {
  const h = harness({ narrow: true });
  h.openThread('thread-1');
  h.list('thread-1').props.onOpenCitation(request);
  h.render();
  const overlay = findAll(h.tree(), (node) => node.type === 'aside' && node.props.className.includes('overlay'))[0];
  assert.equal(findAll(overlay, (node) => node.type === PreviewStub).length, 1);
  findAll(overlay, (node) => node.type === 'button' && node.props['aria-label'] === '关闭右侧面板')[0].props.onClick();
  h.render();
  assert.equal(h.previews().length, 0);
  h.openThread('thread-1');
  assert.equal(h.previews().length, 0);
});

test('Escape closes the preview and its listener is removed on unmount', () => {
  const h = harness();
  h.list('main-1').props.onOpenCitation(request);
  h.render();
  h.key('Escape');
  h.render();
  assert.equal(h.previews().length, 0);
  assert.equal(h.listenerCount('keydown'), 1);
  h.runtime.unmount();
  assert.equal(h.listenerCount('keydown'), 0);
});

test('空间页更多菜单可打开设置，并在删除前询问资料去向', async () => {
  const confirmation = hooks();
  const { SpaceDeleteConfirmation } = load('components/chat/SpaceDeleteConfirmation.tsx', {
    react: { ...confirmation.react, useId: () => 'space-materials' },
  });
  const h = harness({ dependencies: { './SpaceDeleteConfirmation': { SpaceDeleteConfirmation } } });
  const edits = [];
  const deletions = [];
  h.props.subject = { ...h.props.subject, materialCount: 2 };
  h.props.onEdit = (...args) => edits.push(args);
  h.props.onDelete = async (materials) => { deletions.push(materials); return true; };

  const more = () => findAll(h.tree(), (node) => node.props['aria-label'] === '更多操作')[0];
  const button = (tree, label) => findAll(tree, (node) => node.type === 'button' && node.props.children === label)[0];
  h.render();
  more().props.onClick();
  h.render();
  button(h.tree(), '编辑空间').props.onClick();
  h.render();
  assert.deepEqual(edits, [[]]);
  assert.equal(more().props['aria-expanded'], false);

  more().props.onClick();
  h.render();
  button(h.tree(), '删除空间').props.onClick();
  h.render();
  assert.deepEqual(deletions, []);
  const renderConfirmation = () => {
    const [element] = findAll(h.tree(), (node) => node.type === SpaceDeleteConfirmation);
    return confirmation.render(SpaceDeleteConfirmation, element.props);
  };
  const radios = (tree) => findAll(tree, (node) => node.type === 'input' && node.props.type === 'radio');
  const tree = renderConfirmation();
  assert.equal(findAll(tree, (node) => node.type === 'legend')[0].props.children, '空间资料去向');
  assert.deepEqual(radios(tree).map((node) => node.props.checked), [true, false]);
  radios(tree)[1].props.onChange();
  await button(renderConfirmation(), '删除').props.onClick();
  assert.deepEqual(deletions, ['delete']);
  h.render();
  assert.equal(findAll(h.tree(), (node) => node.type === SpaceDeleteConfirmation).length, 0);
});

// Source-card clicks use the real MessageList. Markdown's exact label/button
// conversion is covered by citation-open.test.cjs; here also check its forwarding.
const statelessReact = {
  ...React, useState: (initial) => [typeof initial === 'function' ? initial() : initial, noop],
  useRef: (current) => ({ current }), useEffect: noop, useLayoutEffect: noop, useCallback: (callback) => callback,
};
const { MessageList } = load('components/chat/MessageList.tsx', {
  react: statelessReact,
  '@/lib/chat/attachments': { parseFileMarkers: (text) => ({ files: [], body: text }) },
  '@/lib/chat/wakeEvents': { isHiddenSystemMessage: () => false },
  './widgets/widgetEvents': { WidgetScopeContext: React.createContext(null) },
  './widgets/memoryContext': { MemoriesByIdContext: React.createContext({}) },
  './Markdown': { CopyButton: () => null, Markdown: () => null, toCitationOpenRequest: (item) => ({
    documentId: item.documentId, title: item.title, page: item.page, excerpt: item.excerpt,
  }) },
});

for (const conversationId of ['main-1', 'thread-1']) {
  test(`${conversationId}: real source-card click opens preview and body Markdown receives the same callback`, () => {
    const h = harness();
    h.openThread('thread-1');
    const props = h.list(conversationId).props;
    const tree = MessageList(props);
    const markdown = findAll(tree, (node) => node.props.text === '见[空间资料1]')[0];
    assert.equal(markdown.props.onOpenCitation, props.onOpenCitation);
    const card = findAll(tree, (node) => node.type === 'button' && node.props.className === 'citationEntry')[0];
    assert.ok(card, 'source must be an interactive button');
    card.props.onClick();
    h.render();
    assert.deepEqual(h.previews()[0].props.citation, request);
  });
}

test('preview layout stays in its conversation flow, bounds height and preserves explicit fullscreen', () => {
  const stylesheet = fs.readFileSync(path.join(__dirname, '../src/components/chat/SubjectPage.module.css'), 'utf8');
  assert.match(stylesheet, /\.citationPreview\s*\{[^}]*flex: 0 1 42%;[^}]*min-width: 0;[^}]*min-height: 0;[^}]*overflow: hidden/s);
  assert.match(stylesheet, /\.citationPreview > aside:not\(\[aria-modal="true"\]\)\s*\{[^}]*position: static;[^}]*width: 100%;[^}]*min-width: 0/s);
});
