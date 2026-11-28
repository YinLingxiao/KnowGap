const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const React = require('react');
const { renderToStaticMarkup } = require('react-dom/server');
const JSZip = require('jszip');
const ts = require('typescript');
const { resolveI18n } = require('./i18n-support.cjs');

const src = path.join(__dirname, '../src');
const manifest = '---\nname: stack-check\ndescription: Verify a stack\n---\n<example>Trace each push.</example>\n';
const wirePreview = {
  token: 'a'.repeat(32), full_text: manifest, target_name: 'stack-check-copy', name_conflict: true,
  attachments: ['references/notes.md'], ignored_scripts: ['scripts/check.py'], ignored_files: ['logo.png'],
  tool_declaration: true, allowed_tools: ['memory'], ignored_tools: ['bash'], findings: [],
  truncations: [{ path: 'references/notes.md', field: 'attachment', original: 8001, limit: 8000 }],
};
const preview = {
  token: wirePreview.token, fullText: manifest, targetName: 'stack-check-copy', nameConflict: true,
  attachments: wirePreview.attachments, ignoredScripts: wirePreview.ignored_scripts, ignoredFiles: wirePreview.ignored_files,
  toolDeclaration: true, allowedTools: ['memory'], ignoredTools: ['bash'], findings: [], truncations: wirePreview.truncations,
};
const wireSkill = {
  id: 'skill-1', name: 'stack-check-copy', role: 'thread', trigger_keywords: '', description: 'Verify a stack',
  content: 'Trace each push.', enabled: true, source: 'community',
};
const skill = {
  id: wireSkill.id, name: wireSkill.name, role: wireSkill.role, triggerKeywords: '', description: wireSkill.description,
  content: wireSkill.content, enabled: true, source: 'community',
};

function load(file, resolve, extra = '') {
  const { outputText } = ts.transpileModule(fs.readFileSync(path.join(src, file), 'utf8') + extra, {
    compilerOptions: { module: ts.ModuleKind.CommonJS, jsx: ts.JsxEmit.ReactJSX, target: ts.ScriptTarget.ES2020, esModuleInterop: true },
  });
  const module = { exports: {} };
  new Function('module', 'exports', 'require', outputText)(module, module.exports, resolve);
  return module.exports;
}

function loadApi(file, cache = new Map()) {
  if (!cache.has(file)) cache.set(file, load(file, (id) => {
    if (id.startsWith('@/')) return loadApi(`${id.slice(2)}.ts`, cache);
    if (id.startsWith('.')) return loadApi(path.posix.join(path.posix.dirname(file), `${id}.ts`), cache);
    return require(id);
  }));
  return cache.get(file);
}

const { packSkillFolder } = load('components/settings/skillImportFiles.ts', require);

function folderFile(relativePath, content) {
  const file = new File([content], relativePath.split('/').at(-1));
  Object.defineProperty(file, 'webkitRelativePath', { value: relativePath });
  return file;
}

test('skill API previews raw file bytes and sends only the reviewed token on confirmation', async () => {
  const { chatApi } = loadApi('lib/chat/api.ts');
  const originalFetch = global.fetch;
  const calls = [];
  global.fetch = async (url, options) => {
    calls.push({ url, ...options });
    return Response.json(url.endsWith('/confirm') ? wireSkill : wirePreview);
  };
  try {
    const markdown = new File([manifest], 'SKILL.md');
    const zip = await packSkillFolder([folderFile('stack-check/SKILL.md', manifest)]);
    assert.deepEqual(await chatApi.previewSkillImport('markdown', markdown), preview);
    assert.deepEqual(await chatApi.previewSkillImport('zip', zip), preview);
    assert.deepEqual(await chatApi.confirmSkillImport(preview.token), skill);
    assert.match(calls[0].url, /\/api\/skills\/import\/preview\?kind=markdown$/);
    assert.match(calls[1].url, /\/api\/skills\/import\/preview\?kind=zip$/);
    assert.match(calls[2].url, /\/api\/skills\/import\/confirm$/);
    assert.deepEqual(calls.map((call) => call.method), ['POST', 'POST', 'POST']);
    assert.equal(calls[0].headers['Content-Type'], 'application/octet-stream');
    assert.equal(calls[0].cache, 'no-store');
    assert.equal(calls[0].body, markdown);
    assert.equal(calls[1].body, zip);
    assert.deepEqual(JSON.parse(calls[2].body), { token: preview.token });
  } finally {
    global.fetch = originalFetch;
  }
});

test('folder packing preserves relative paths and enforces folder limits before reading', async () => {
  const files = [folderFile('stack-check/SKILL.md', manifest), folderFile('stack-check/references/notes.md', 'examples')];
  const zip = await JSZip.loadAsync(await (await packSkillFolder(files)).arrayBuffer());
  assert.deepEqual(Object.keys(zip.files), files.map((file) => file.webkitRelativePath));
  assert.equal(await zip.file(files[0].webkitRelativePath).async('string'), manifest);
  assert.equal(await zip.file(files[1].webkitRelativePath).async('string'), 'examples');
  await assert.rejects(packSkillFolder([new File([manifest], 'SKILL.md')]), /包含一个 SKILL.md/);
  await assert.rejects(packSkillFolder([...files, folderFile('STACK-CHECK/skill.md', '')]), /重复路径/);
  await assert.rejects(packSkillFolder(Array(101).fill(files[0])), /数量超过限制/);
  await assert.rejects(packSkillFolder([folderFile('stack-check/SKILL.md', new Uint8Array(2 * 1024 * 1024 + 1))]), /总大小超过限制/);
});

function settingsHarness(api, lang = 'zh') {
  const state = [];
  const refs = [];
  let stateIndex = 0;
  let refIndex = 0;
  const { translatePhrase } = resolveI18n('@/lib/i18n');
  const components = load('components/settings/panes/SkillsPane.tsx', function resolve(id) {
    if (id === 'react') return {
      ...React,
      useEffect() {},
      useRef: (current) => refs[refIndex++] ??= { current },
      useState(initial) {
        const index = stateIndex++;
        if (!(index in state)) state[index] = initial;
        return [state[index], (value) => { state[index] = typeof value === 'function' ? value(state[index]) : value; }];
      },
    };
    if (id === 'react/jsx-runtime' || id === 'lucide-react') return require(id);
    if (id === '@/components/LanguageProvider') return { useI18n: () => ({ lang, tx: (phrase, vars) => translatePhrase(lang, phrase, vars) }) };
    if (id === '@/lib/chat/api') return { chatApi: api };
    if (id === '@/lib/cx') return { cx: (...classes) => classes.filter(Boolean).join(' ') };
    if (id === '../SettingsControls') return load('components/settings/SettingsControls.tsx', resolve);
    if (id === './settingsIA') return load('components/settings/settingsIA.ts', resolve);
    if (id === '../skillImportFiles') return { packSkillFolder };
    if (id.endsWith('.module.css')) return new Proxy({}, { get: (_, key) => key === '__esModule' ? false : key });
    return {};
  }, '\nexport { SkillsPane, SkillImportReview };');
  return {
    pane() {
      stateIndex = refIndex = 0;
      return components.SkillsPane();
    },
    review: components.SkillImportReview,
  };
}

function find(node, predicate) {
  if (Array.isArray(node)) {
    for (const child of node) {
      const match = find(child, predicate);
      if (match) return match;
    }
    return undefined;
  }
  if (!React.isValidElement(node)) return undefined;
  return predicate(node) ? node : find(node.props.children, predicate);
}

const button = (tree, label) => find(tree, (node) => node.type === 'button'
  && (node.props.children === label || find(node.props.children, (child) => child.props.children === label)));
const fileInput = (tree, accept) => find(tree, (node) => node.type === 'input' && node.props.accept === accept);
const tick = () => new Promise((resolve) => setImmediate(resolve));

test('settings show the original file and review details before importing the copy', async () => {
  const calls = [];
  const { pane, review } = settingsHarness({
    previewSkillImport: async (...args) => { calls.push(['preview', ...args]); return preview; },
    confirmSkillImport: async (...args) => { calls.push(['confirm', ...args]); return skill; },
  }, 'en');
  assert.equal(fileInput(pane(), '.md,.zip'), undefined);
  button(pane(), 'Import skill').props.onClick();
  assert.ok(button(pane(), 'Choose SKILL.md or ZIP'));
  assert.ok(button(pane(), 'Choose skill folder'));
  const file = new File([manifest], 'SKILL.md');
  const input = { files: [file], value: 'SKILL.md' };
  fileInput(pane(), '.md,.zip').props.onChange({ currentTarget: input });
  assert.equal(input.value, '');
  assert.match(renderToStaticMarkup(pane()), /Loading skill preview/);
  await tick();
  assert.deepEqual(calls, [['preview', 'markdown', file]]);

  const reviewElement = find(pane(), (node) => node.type === review);
  const tree = review(reviewElement.props);
  assert.equal(find(tree, (node) => node.type === 'pre').props.children, manifest);
  const html = renderToStaticMarkup(tree);
  assert.match(html, /Import preview.*stack-check-copy.*Full SKILL.md text/);
  assert.match(html, /&lt;example&gt;Trace each push\.&lt;\/example&gt;/);
  assert.match(html, /Text attachments.*references\/notes\.md.*Ignored scripts.*scripts\/check\.py.*Other ignored files.*logo\.png/);
  assert.match(html, /Tool suggestions kept: memory.*Ignored tools: bash/);
  assert.match(html, /Security scan.*shortened from 8001 characters to at most 8000/);
  button(tree, 'Confirm import').props.onClick();
  await tick();
  assert.deepEqual(calls[1], ['confirm', preview.token]);
  const completed = renderToStaticMarkup(pane());
  assert.doesNotMatch(completed, /Import preview/);
  assert.match(completed, /stack-check-copy.*Imported from the community/);
});

test('settings show blocked locations and cancel without writing, including from the old upload entry', async () => {
  const calls = [];
  const blocked = { ...preview, token: null, findings: [
    { path: 'SKILL.md', line: 5, category: 'injection' },
    { path: 'references/notes.md', line: 9, category: 'secret' },
  ] };
  const { pane, review } = settingsHarness({
    previewSkillImport: async (...args) => { calls.push(args); return blocked; },
    confirmSkillImport: async () => assert.fail('a blocked preview must never be submitted'),
  });
  const input = { files: [new File([manifest], 'SKILL.md')], value: 'SKILL.md' };
  fileInput(pane(), '.md,.txt,.markdown').props.onChange({ currentTarget: input });
  await tick();
  assert.deepEqual(calls, [['markdown', input.files[0]]]);
  const tree = review(find(pane(), (node) => node.type === review).props);
  const html = renderToStaticMarkup(tree);
  assert.match(html, /安全扫描命中，无法导入。.*SKILL\.md 第 5 行：提示注入.*references\/notes\.md 第 9 行：密钥/);
  const confirm = button(tree, '确认导入');
  assert.equal(confirm.props.disabled, true);
  confirm.props.onClick();
  button(tree, '取消').props.onClick();
  await tick();
  assert.equal(find(pane(), (node) => node.type === review), undefined);

  const manual = new File(['Trace a push.'], 'instructions.txt');
  fileInput(pane(), '.md,.txt,.markdown').props.onChange({ currentTarget: { files: [manual], value: manual.name } });
  await tick();
  assert.equal(calls.length, 1);
  assert.match(renderToStaticMarkup(pane()), /已解析「instructions\.txt」.*Trace a push\./);
});

test('folder selection posts the packaged folder to the ZIP preview endpoint', { timeout: 5000 }, async () => {
  let resolveRequest;
  const requested = new Promise((resolve) => { resolveRequest = resolve; });
  const { pane, review } = settingsHarness({ previewSkillImport: async (...args) => { resolveRequest(args); return preview; } });
  button(pane(), '导入技能').props.onClick();
  const folderInput = find(pane(), (node) => node.type === 'input' && 'webkitdirectory' in node.props);
  folderInput.props.onChange({ currentTarget: { files: [folderFile('stack-check/SKILL.md', manifest)], value: '' } });
  const request = await requested;
  await tick();
  assert.equal(request[0], 'zip');
  assert.ok(find(pane(), (node) => node.type === review));
  const zip = await JSZip.loadAsync(await request[1].arrayBuffer());
  assert.equal(await zip.file('stack-check/SKILL.md').async('string'), manifest);
});
