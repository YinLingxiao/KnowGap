const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const React = require('react');
const { renderToStaticMarkup } = require('react-dom/server');
const ts = require('typescript');
const { resolveI18n } = require('./i18n-support.cjs');

function load(file, resolve = require) {
  const source = fs.readFileSync(path.join(__dirname, '../src', file), 'utf8');
  const { outputText } = ts.transpileModule(source, {
    compilerOptions: { module: ts.ModuleKind.CommonJS, jsx: ts.JsxEmit.ReactJSX, target: ts.ScriptTarget.ES2020 },
  });
  const module = { exports: {} };
  new Function('module', 'exports', 'require', outputText)(module, module.exports, resolve);
  return module.exports;
}

const { translatePhrase } = resolveI18n('@/lib/i18n');
const groups = load('lib/chat/memoryGroups.ts');
const errors = load('lib/api/errors.ts');
const settle = () => new Promise((resolve) => setImmediate(resolve));

function element(tree, find) {
  if (Array.isArray(tree)) return tree.map((child) => element(child, find)).find(Boolean);
  if (!React.isValidElement(tree)) return undefined;
  return find(tree) ? tree : element(tree.props.children, find);
}

function button(tree, label) {
  const found = element(tree, (node) => node.type === 'button' && node.props.children === label);
  assert.ok(found, 'Missing button: ' + label);
  return found.props;
}

function setup(chatApi, lang = 'en') {
  const state = [];
  let index = 0;
  let dependencyList = [];
  let effect;
  let cleanup;
  const react = {
    ...React,
    useRef: () => ({ current: null }),
    useState(initial) {
      const slot = index++;
      if (!(slot in state)) state[slot] = initial;
      return [state[slot], (next) => { state[slot] = next; }];
    },
    useEffect(callback, dependencies) {
      if (dependencies.some((value, index) => value !== dependencyList[index])) {
        dependencyList = dependencies;
        effect = callback;
      }
    },
  };
  const { MemoryFileTools } = load('components/settings/MemoryFileTools.tsx', (id) => {
    if (id === 'react') return react;
    if (id === '@/components/LanguageProvider') return { useI18n: () => ({
      lang, tx: (text, vars) => translatePhrase(lang, text, vars),
    }) };
    if (id === '@/lib/chat/api') return { chatApi, MEMORY_MARKDOWN_NAMES: { user: 'USER.md', memory: 'MEMORY.md' } };
    if (id === '@/lib/chat/memoryGroups') return groups;
    if (id === '@/lib/api/errors') return errors;
    if (id.endsWith('.module.css')) return { default: {} };
    return require(id);
  });
  const changes = [];
  return {
    changes,
    render() {
      index = 0;
      const tree = MemoryFileTools({ updatedAt: { user: null, memory: null }, onChange: (notes) => changes.push(notes) });
      if (effect) {
        cleanup?.();
        cleanup = effect();
        effect = undefined;
      }
      return tree;
    },
  };
}

test('general memory controls export both files and allow choosing two Markdown files', async () => {
  const exports = [];
  const page = setup({ exportAgentMemory: async (target) => exports.push(target) }, 'zh');
  const tree = page.render();
  const html = renderToStaticMarkup(tree);
  assert.match(html, /通用记忆.*导出 USER\.md.*导出 MEMORY\.md.*导入 Markdown.*历史版本/);
  const picker = element(tree, (node) => node.type === 'input').props;
  assert.equal(picker.type, 'file');
  assert.match(picker.accept, /\.md/);
  assert.equal(picker.multiple, true);
  button(tree, '导出 USER.md').onClick();
  await settle();
  button(page.render(), '导出 MEMORY.md').onClick();
  await settle();
  assert.deepEqual(exports, ['user', 'memory']);
});

test('import renders all preview outcomes and sends confirmation only on click', async () => {
  const files = { user: '- new user note', memory: '- new memory note' };
  const items = [
    { target: 'user', index: 1, status: 'add', text: '[关于我] new user note', reason: null },
    { target: 'user', index: 2, status: 'duplicate', text: 'existing entry', reason: null },
    { target: 'memory', index: 1, status: 'overflow', text: 'oversized entry', reason: null },
    { target: 'memory', index: 2, status: 'blocked', text: '', reason: 'secret' },
    { target: 'memory', index: 3, status: 'blocked', text: '', reason: 'injection' },
  ];
  const calls = [];
  const notes = { user: 'written' };
  const page = setup({
    previewAgentMemoryImport: async (selected) => {
      calls.push(['preview', selected]);
      return { token: 'reviewed', items };
    },
    importAgentMemory: async (selected, token) => {
      calls.push(['confirm', selected, token]);
      return notes;
    },
  });
  element(page.render(), (node) => node.type === 'input').props.onChange({
    currentTarget: { files: [
      { name: 'USER.md', text: async () => files.user },
      { name: 'MEMORY.md', text: async () => files.memory },
    ] },
  });
  await settle();
  const preview = page.render();
  const html = renderToStaticMarkup(preview);
  assert.match(html, /Import preview.*USER\.md entry 1.*Will add.*new user note/);
  assert.match(html, /Duplicate · skipped.*existing entry/);
  assert.match(html, /MEMORY\.md entry 1.*Over capacity · skipped.*oversized entry/);
  assert.match(html, /Blocked · Possible secret key.*Blocked · Possible instruction injection/);
  assert.deepEqual(calls, [['preview', files]]);
  assert.deepEqual(page.changes, []);
  button(preview, 'Confirm import').onClick();
  await settle();
  assert.deepEqual(calls, [['preview', files], ['confirm', files, 'reviewed']]);
  assert.deepEqual(page.changes, [notes]);
  assert.match(renderToStaticMarkup(page.render()), /Memory imported\./);
});

test('selecting an invalid filename shows the supported filenames without previewing', async () => {
  const previews = [];
  const page = setup({ previewAgentMemoryImport: async (selected) => previews.push(selected) }, 'zh');
  const picker = element(page.render(), (node) => node.type === 'input').props;
  picker.onChange({ currentTarget: { files: [{ name: 'notes.md', text: async () => '- a note' }] } });
  await settle();

  const tree = page.render();
  assert.equal(element(tree, (node) => node.props.role === 'status')?.props.children,
    '请选择 USER.md、MEMORY.md，或同时选择这两个文件。');
  assert.doesNotMatch(renderToStaticMarkup(tree), /导入预览/);
  assert.deepEqual(previews, []);
});

test('an import conflict clears the preview and asks for a fresh file selection', async () => {
  const files = { memory: '- a note' };
  const attempts = [];
  const page = setup({
    previewAgentMemoryImport: async () => ({
      token: 'stale', items: [{ target: 'memory', index: 1, status: 'add', text: 'a note', reason: null }],
    }),
    importAgentMemory: async (selected, token) => {
      attempts.push([selected, token]);
      throw new errors.ApiError('conflict', 'The preview is stale.', 409);
    },
  });
  const picker = element(page.render(), (node) => node.type === 'input').props;
  picker.onChange({ currentTarget: { files: [{ name: 'MEMORY.md', text: async () => files.memory }] } });
  await settle();
  button(page.render(), 'Confirm import').onClick();
  await settle();

  const tree = page.render();
  assert.equal(element(tree, (node) => node.props.role === 'status')?.props.children,
    'Memory has changed. Select the files again for a new preview.');
  assert.doesNotMatch(renderToStaticMarkup(tree), /Import preview|Confirm import/);
  assert.deepEqual(attempts, [[files, 'stale']]);
  assert.deepEqual(page.changes, []);
});

test('history lists versions by block, previews content and asks before restoring', async () => {
  const versions = [
    { id: 42, createdAt: '2026-11-27T20:30:00Z', source: 'compaction' },
    { id: 41, createdAt: '2026-11-26T10:15:00Z', source: 'import' },
  ];
  const calls = [];
  const notes = { user: '[学习偏好] 先举例' };
  const page = setup({
    agentMemoryVersions: async (target) => {
      calls.push(['list', target]);
      return target === 'user' ? versions : [];
    },
    agentMemoryVersion: async (target, id) => {
      calls.push(['read', target, id]);
      return { ...versions[1], content: notes.user };
    },
    restoreAgentMemory: async (target, id) => {
      calls.push(['restore', target, id]);
      return notes;
    },
  });
  button(page.render(), 'Version history').onClick();
  page.render();
  await settle();
  const listing = page.render();
  assert.match(renderToStaticMarkup(listing), /USER\.md<\/button>.*MEMORY\.md<\/button>.*Entries merged.*2026-11-27.*Import Markdown.*2026-11-26/);
  const oldVersion = element(listing, (node) => node.type === 'button' && node.props.className === undefined
    && Array.isArray(node.props.children) && node.props.children[1]?.props?.dateTime === versions[1].createdAt);
  assert.ok(oldVersion);
  oldVersion.props.onClick();
  await settle();
  const preview = page.render();
  assert.match(renderToStaticMarkup(preview), /Version preview.*\[学习偏好\] 先举例.*Restore this version/);
  button(preview, 'Restore this version').onClick();
  const confirmation = page.render();
  assert.deepEqual(calls, [['list', 'user'], ['read', 'user', 41]]);
  assert.match(renderToStaticMarkup(confirmation), /Confirm restore.*Cancel/);
  button(confirmation, 'Confirm restore').onClick();
  await settle();
  assert.deepEqual(page.changes, [notes]);
  button(page.render(), 'MEMORY.md').onClick();
  page.render();
  await settle();
  assert.deepEqual(calls, [['list', 'user'], ['read', 'user', 41], ['restore', 'user', 41], ['list', 'memory']]);
  assert.match(renderToStaticMarkup(page.render()), /No saved versions yet\./);
});
