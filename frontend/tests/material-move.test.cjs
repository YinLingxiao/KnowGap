const { test, after } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const React = require('react');
const ts = require('typescript');
const { resolveI18n } = require('./i18n-support.cjs');

const files = path.join(__dirname, '../src');
const read = (name) => fs.readFileSync(path.join(files, name), 'utf8');
const originalFetch = global.fetch;
after(() => { global.fetch = originalFetch; });

function load(name, imports = {}, cache = new Map()) {
  if (cache.has(name)) return cache.get(name);
  const mod = { exports: {} };
  const code = ts.transpileModule(read(name), {
    fileName: name,
    compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2020, jsx: ts.JsxEmit.ReactJSX },
  }).outputText;
  new Function('module', 'exports', 'require', code)(mod, mod.exports, (id) => {
    if (Object.hasOwn(imports, id)) return imports[id];
    if (id === './LanguageProvider') return resolveI18n('@/components/LanguageProvider');
    if (resolveI18n(id)) return resolveI18n(id);
    if (id.endsWith('.css')) return { default: {} };
    if (id.startsWith('@/') || id.startsWith('.')) {
      const source = id.startsWith('@/') ? id.slice(2) : path.posix.join(path.posix.dirname(name), id);
      const candidate = [source + '.tsx', source + '.ts', source]
        .find((file) => fs.existsSync(path.join(files, file)));
      if (!candidate) throw new Error(`Cannot load ${id} from ${name}`);
      return load(candidate, imports, cache);
    }
    return require(id);
  });
  cache.set(name, mod.exports);
  return mod.exports;
}

function renderComponent(name, exportName, imports = {}) {
  const state = [];
  let cursor = 0;
  const Component = load(name, {
    react: {
      useId: () => 'radio-group',
      useState(initial) {
        const index = cursor++;
        if (index >= state.length) state[index] = initial;
        return [state[index], (value) => { state[index] = value; }];
      },
    },
    ...imports,
  })[exportName];
  return (props) => {
    cursor = 0;
    return Component(props);
  };
}

function findAll(node, predicate) {
  if (Array.isArray(node)) return node.flatMap((item) => findAll(item, predicate));
  if (!React.isValidElement(node)) return [];
  return [...(predicate(node) ? [node] : []), ...findAll(node.props.children, predicate)];
}

test('material client sends each move as an explicit scope and maps the result', async () => {
  const { createMaterialClient } = load('lib/api/material-client.ts');
  const client = createMaterialClient('http://local.test');
  const targets = [null, 'space-a', 'space-b'];
  const requests = [];
  global.fetch = async (url, options) => {
    const body = JSON.parse(options.body);
    requests.push([url, options.method, body]);
    return Response.json({ id: 'doc/1', title: 'notes.txt', kind: 'txt',
      page_count: 0, chunk_count: 2, created_at: '2026-01-01', subject_id: body.subject_id });
  };
  for (const target of targets) {
    const result = await client.move('doc/1', target);
    assert.equal(result.subjectId, target);
    assert.equal(result.chunkCount, 2);
  }
  assert.deepEqual(requests, targets.map((target) => [
    'http://local.test/api/materials/doc%2F1', 'PATCH', { subject_id: target },
  ]));
});

test('space client sends both dispositions and preserves the omitted parameter', async () => {
  const { chatApi } = load('lib/chat/api.ts');
  const requests = [];
  global.fetch = async (url, options) => {
    requests.push([new URL(url).pathname + new URL(url).search, options.method]);
    return new Response(null, { status: 204 });
  };
  await chatApi.deleteSubject('space/1');
  await chatApi.deleteSubject('space/1', 'general');
  await chatApi.deleteSubject('space/1', 'delete');
  assert.deepEqual(requests, ['', '?materials=general', '?materials=delete'].map(
    (query) => ['/api/subjects/space%2F1' + query, 'DELETE'],
  ));
});

test('move dialog offers general and other spaces, and submits the clicked destination', async () => {
  const Button = () => null;
  const render = renderComponent('components/MaterialMoveDialog.tsx', 'MaterialMoveDialog', {
    './settings/EditorDialog': { EditorDialog: () => null },
    './ui/Button': { Button },
  });
  const choices = [];
  let closed = 0;
  const props = {
    material: { title: '笔记', subjectId: 's1' }, subjects: [{ id: 's1', name: '原空间' }, { id: 's2', name: '新空间' }],
    onMove: async (id) => { choices.push(id); }, onClose: () => { closed++; },
  };
  const options = (material) => findAll(render({ ...props, material }), (node) => node.type === Button);
  const inSpace = options(props.material);
  assert.deepEqual(inSpace.map((button) => button.props.children), ['通用资料', '新空间']);
  inSpace[0].props.onClick();
  await Promise.resolve();
  inSpace[1].props.onClick();
  await Promise.resolve();
  assert.deepEqual(choices, [null, 's2']);
  assert.equal(closed, 2);
  assert.deepEqual(options({ ...props.material, subjectId: null }).map((button) => button.props.children), ['原空间', '新空间']);
});

test('space deletion defaults to keeping materials and omits the choice for an empty space', async () => {
  const render = renderComponent('components/chat/SpaceDeleteConfirmation.tsx', 'SpaceDeleteConfirmation');
  const dispositions = [];
  const props = {
    warning: '删除确认', materialCount: 2, onCancel() {},
    onDelete: async (disposition) => { dispositions.push(disposition); return false; },
  };
  const radios = (tree) => findAll(tree, (node) => node.type === 'input' && node.props.type === 'radio');
  const confirm = async (tree) => {
    findAll(tree, (node) => node.type === 'button' && node.props.children === '删除')[0].props.onClick();
    await Promise.resolve();
  };
  let tree = render(props);
  assert.deepEqual(radios(tree).map((node) => node.props.checked), [true, false]);
  await confirm(tree);
  radios(tree)[1].props.onChange();
  tree = render(props);
  assert.deepEqual(radios(tree).map((node) => node.props.checked), [false, true]);
  await confirm(tree);
  const empty = render({ ...props, materialCount: 0 });
  assert.equal(radios(empty).length, 0);
  await confirm(empty);
  assert.deepEqual(dispositions, ['general', 'delete', undefined]);
});

test('both library layouts and all three space deletion entry points use the shared actions', () => {
  const library = read('components/chat/Library.tsx');
  const general = read('components/MaterialLibrary.tsx');
  assert.equal(library.match(/\{rowActions\(item\)\}/g).length, 2);
  assert.match(library, /<MaterialMoveDialog[\s\S]+client\.move\(movingItem\.id, targetId, folderId \?\? null\)/);
  assert.equal(general.match(/\{moveAction\(doc\)\}/g).length, 2);
  assert.match(general, /onMove=\{\(targetId, folderId\) => moveDocument\(movingDoc, targetId, folderId \?\? null\)\}/);
  for (const file of ['SubjectPage.tsx', 'SpaceSettingsDialog.tsx', 'SpacesPage.tsx']) {
    assert.match(read('components/chat/' + file), /<SpaceDeleteConfirmation[^>]*materialCount=\{subject\.materialCount\}/);
  }
  const app = read('components/chat/ChatApp.tsx');
  assert.match(app, /chat\.deleteSubject\(id, materials\)/);
  assert.match(app, /onDelete=\{\(materials\) => deleteSpace\(pageSubject\.id, materials\)\}/);
  assert.match(app, /onDelete=\{\(materials\) => deleteSpace\(settingsSubject\.id, materials\)\}/);
  assert.match(app, /<SpacesPage[\s\S]*?onDelete=\{chat\.deleteSubject\}/);
  assert.match(read('hooks/useChat.ts'), /chatApi\.deleteSubject\(id, materials\)/);
});
