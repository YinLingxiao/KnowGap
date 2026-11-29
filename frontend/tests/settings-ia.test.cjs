const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const React = require('react');
const ts = require('typescript');
const { act, all, dispatch, input, mount } = require('./component-dom.cjs');
const { resolveI18n } = require('./i18n-support.cjs');

const src = path.join(__dirname, '../src');
const compiled = new Map();
const read = (file) => fs.readFileSync(path.join(src, file), 'utf8');
const names = {
  zh: ['外观与通用', 'AI 与模型', '学习档案', '账号与数据', '高级'],
  en: ['Appearance & General', 'AI & Models', 'Learning Profile', 'Account & Data', 'Advanced'],
};

function setup(lang = 'zh', overrides = {}) {
  const { translate, translatePhrase } = resolveI18n('@/lib/i18n');
  const locale = {
    lang, setLang() {},
    t: (key, vars) => translate(lang, key, vars),
    tx: (text, vars) => translatePhrase(lang, text, vars),
  };
  const preferences = { background: '电路基础', explanation: '先看例子', interaction: '先给提示' };
  const agent = { workspace: 'D:/work', autoApprove: false, memoryWriteApproval: true, runCodeApproval: true, reasoningEffort: 'medium' };
  const total = { requests: 2, inputTokens: 10, outputTokens: 4 };
  const vision = { visionModel: { bboxFormat: 'xyxy_1000', enabled: true }, dualModelRelay: false, circuitConfirmFirst: false, suggestReplyEnabled: true };
  const notes = { user: '[关于我] 称呼：小林', memory: '保存作业的路径', updatedAt: { user: null, memory: null }, promotions: [] };
  const update = { updateUrl: '', autoCheckUpdates: true, autoDownloadUpdates: false, autoInstallOnQuit: false };
  const calls = [];
  const desktop = {
    getDesktopSettings: async () => ({ ...update, closeToTray: true, openAtLogin: false }),
    setDesktopSettings: async (patch) => { calls.push(['desktop', patch]); return { ...update, ...patch }; },
  };
  const mocks = {
    'components/LanguageProvider': { useI18n: () => locale },
    'components/ThemeToggle': {
      THEME_KEY: { system: 'theme.system', light: 'theme.light', dark: 'theme.dark' },
      useThemeChoice: () => React.useState('system'),
    },
    'lib/appearance': {
      readAppearance: () => ({ textSize: 'medium', width: 'medium', motion: 'system' }),
      applyAppearance() {}, writeAppearance() {},
    },
    'lib/chat/api': {
      MEMORY_MARKDOWN_NAMES: { user: 'USER.md', memory: 'MEMORY.md' },
      chatApi: {
        agentNotes: async () => notes, agentSettings: async () => agent,
        pendingNotes: async () => [], listSubjects: async () => [], listMemories: async () => [],
        listCustomSkills: async () => [], listSystemSkills: async () => [
          { id: 'read_pdf', category: 'read', name: '读 PDF', nameEn: 'Read PDF' },
          { id: 'make_word', category: 'make', name: '做 Word', nameEn: 'Make Word' },
        ],
        accountUsage: async () => ({ total, spaces: [{ ...total, id: 'circuit', name: '电路实验' }] }),
        learningPreferences: async () => preferences,
        saveLearningPreferences: async (entries) => {
          calls.push(['preferences', entries]);
          return overrides.savePreferences ? overrides.savePreferences(entries) : entries;
        },
        saveAgentSettings: async (entries) => { calls.push(['workspace', entries]); return entries; },
        createCustomSkill: async (draft) => {
          calls.push(['skill', draft]);
          return { ...draft, id: 'local', source: 'manual', enabled: true };
        },
      },
    },
    'lib/desktop-updater': {
      desktopUpdateApi: () => desktop,
      useUpdaterState: () => ({ status: 'idle', enabled: true, currentVersion: '1.0.0' }),
    },
    'lib/api/search-config': {
      getSearchKeyStatus: async () => ({ source: 'anonymous', hasKey: false }),
      saveSearchKey: async (key) => { calls.push(['search', key]); return { source: 'saved', hasKey: true }; },
    },
    'lib/api/vision-client': {
      getServiceModels: async () => vision,
      saveServiceModels: async (prefs) => { calls.push(['vision', prefs]); return prefs; },
    },
  };

  const modules = new Map();
  function load(file) {
    const name = file.replace(/\.[^.]+$/, '');
    if (mocks[name]) return mocks[name];
    if (modules.has(file)) return modules.get(file).exports;
    if (!compiled.has(file)) {
      const source = ts.transpileModule(read(file), {
        compilerOptions: { module: ts.ModuleKind.CommonJS, jsx: ts.JsxEmit.ReactJSX, target: ts.ScriptTarget.ES2022 },
      }).outputText;
      compiled.set(file, new Function('module', 'exports', 'require', source));
    }
    const mod = { exports: {} };
    modules.set(file, mod);
    compiled.get(file)(mod, mod.exports, (id) => {
      if (id.endsWith('.css')) return { default: new Proxy({}, { get: (_, key) => key }) };
      if (!id.startsWith('.') && !id.startsWith('@/')) return require(id);
      const local = id.startsWith('@/') ? id.slice(2) : path.posix.join(path.posix.dirname(file), id);
      const target = ['.ts', '.tsx', '/index.ts'].map((ext) => local + ext).find((entry) => fs.existsSync(path.join(src, entry)));
      assert.ok(target, `Cannot resolve ${id} from ${file}`);
      return load(target);
    });
    return mod.exports;
  }

  const library = load('lib/api/model-library.ts');
  library.modelLibraryApi = library.createMockModelLibrary({ providers: [{
    id: 'prov-00000001', name: '本地样例', preset: 'custom', authMode: 'api_key', baseUrl: 'https://example.test/v1', apiKey: 'fixture-key',
    models: [{ id: 'demo', name: '演示模型' }],
  }] });
  const { SettingsDialog } = load('components/settings/SettingsDialog.tsx');
  const props = {
    source: 'api', health: 'online', studentId: 'student', modelSignal: { state: 'unknown' },
    user: { id: 'student', displayName: '小林' },
    onCheckHealth() {}, onConfigChange() {}, onClose() {}, onUploadAvatar: async () => {},
    onRename: async (name) => { calls.push(['name', name]); },
  };

  const open = (t, initialTab) => mount(t, React.createElement(function Harness() {
    window.knowgap = desktop;
    Object.assign(window.HTMLElement.prototype, {
      showModal() { this.open = true; },
      close() { this.open = false; dispatch(this, 'close'); },
      querySelector(selector) {
        const [, key, value] = /^\[([^=]+)="([^"]+)"\]$/.exec(selector);
        return all(this, (node) => node.getAttribute(key) === value)[0];
      },
      scrollIntoView() { this.scrolled = true; },
    });
    return React.createElement(SettingsDialog, { ...props, initialTab });
  }));
  return { open, calls, library: library.modelLibraryApi, settingsIA: load('components/settings/settingsIA.ts') };
}

const tagged = (node, tag) => node.tagName === tag;
const attr = (name, value) => (node) => node.getAttribute(name) === value;
const one = (root, predicate) => {
  const found = all(root, predicate);
  assert.equal(found.length, 1, `Expected one element. Found ${found.length}.`);
  return found[0];
};
const group = (root, id) => one(root, attr('data-settings-group', id));
const byLabel = (root, label) => one(root, attr('aria-label', label));
const namedButton = (text) => (node) => tagged(node, 'BUTTON') && node.textContent === text;
const button = (root, text) => one(root, namedButton(text));
const assertNoButton = (root, text) => assert.equal(all(root, namedButton(text)).length, 0, `Expected ${text} to be hidden`);
const saveBar = (root) => one(root, (node) => node.getAttribute('data-settings-save-bar') !== null);
const nav = (root) => one(root, (node) => tagged(node, 'NAV'));
const navigation = (root) => all(nav(root), (node) => tagged(node, 'BUTTON')).map((node) => node.textContent);
const click = (element) => act(() => dispatch(element, 'click'));
const change = (element, value) => act(() => input(element, value));
const select = async (element, value) => {
  if (element.getAttribute('role') === 'combobox') {
    await click(element);
    const listId = element.getAttribute('aria-controls');
    assert.ok(listId, 'custom select opens a listbox with aria-controls');
    const listbox = one(document.body, attr('id', listId));
    const option = one(listbox, (node) => node.getAttribute('role') === 'option' && node.getAttribute('data-value') === value);
    await click(option);
    return;
  }
  await act(() => {
    element.value = value;
    dispatch(element, 'change');
  });
};
const submit = (root, action) => act(() => dispatch(one(root, attr('id', action.getAttribute('form'))), 'submit'));

test('the five pages follow wireframe order and show their own settings', async (t) => {
  const root = await setup().open(t);
  assert.deepEqual(navigation(root), names.zh);
  byLabel(group(root, 'appearance'), '主题');
  byLabel(group(root, 'desktop'), '开机自启');
  button(group(root, 'updates'), '检查更新');

  await click(button(nav(root), names.zh[1]));
  button(group(root, 'defaults'), '保存并测试');
  byLabel(group(root, 'providers'), '启用 本地样例');
  byLabel(group(root, 'search'), 'AnySearch API Key');
  assert.match(group(root, 'roles').textContent, /主力逻辑模型/);

  await click(button(nav(root), names.zh[2]));
  assert.match(group(root, 'about').textContent, /常学与关注领域.*路径与约定/);
  byLabel(group(root, 'memory-tools'), '用一句话修改记忆');
  byLabel(group(root, 'preferences'), '讲解偏好');
  byLabel(group(root, 'goals'), '学习背景');
  assert.match(group(root, 'review').textContent, /待巩固卡点/);

  await click(button(nav(root), names.zh[3]));
  byLabel(group(root, 'identity'), '称呼');
  assert.match(group(root, 'usage').textContent, /当前账号总计.*电路实验/);
  button(group(root, 'data'), '清除演示数据');

  await click(button(nav(root), names.zh[4]));
  byLabel(group(root, 'permissions'), '运行前批准');
  byLabel(group(root, 'permissions'), '信任的工作区文件夹');
  button(group(root, 'custom'), '新建技能');
  assert.match(group(root, 'system-read').textContent, /读 PDF/);
  assert.match(group(root, 'system-make').textContent, /做 Word/);
  assert.match(group(root, 'teaching').textContent, /学习路线规划/);
  assert.equal(saveBar(root).childNodes.length, 0);
});

test('English navigation searches the new page, card and subgroup names', async (t) => {
  const root = await setup('en').open(t);
  assert.deepEqual(navigation(root), names.en);
  assert.match(root.textContent, /Adjust the interface, desktop behavior, and software updates\./);
  const search = byLabel(root, 'Search settings');
  for (const [term, result] of [['account & data', names.en[3]], ['software update', names.en[0]], ['vision settings', names.en[1]], ['review & evidence', names.en[2]]]) {
    await change(search, ` ${term.toUpperCase()} `);
    assert.deepEqual(navigation(root), [result]);
  }
  await change(search, 'unmatched');
  assert.deepEqual(navigation(root), []);
  await change(search, '');
  assert.deepEqual(navigation(root), names.en);
});

test('all settings page labels, descriptions and group titles have English translations', async (t) => {
  const { translate, translatePhrase } = resolveI18n('@/lib/i18n');
  const { open, settingsIA: { SETTINGS_PAGES, SETTINGS_GROUP_LABELS } } = setup('en');
  const assertEnglish = (text, source) => {
    assert.match(text, /[A-Za-z]/, `Missing English text for ${source}`);
    assert.doesNotMatch(text, /\p{Script=Han}/u, `Chinese text in the English translation of ${source}`);
  };
  for (const { label, description } of SETTINGS_PAGES) {
    assertEnglish(translate('en', label), label);
    assertEnglish(translate('en', description), description);
  }
  for (const title of Object.values(SETTINGS_GROUP_LABELS)) {
    assertEnglish(translatePhrase('en', title), title);
  }

  const root = await open(t);
  assert.equal(one(group(root, 'appearance'), (node) => tagged(node, 'H3')).textContent, 'Appearance & typography');
  await change(byLabel(root, 'Search settings'), 'typography');
  assert.deepEqual(navigation(root), ['Appearance & General']);
});

test('the avatar profile route opens Account & Data, and the preference link opens its card', async (t) => {
  const sidebar = read('components/chat/ConversationSidebar.tsx');
  const profile = /onOpenSettings\("([^"]+)"\); closeMenu\(\); }}>[\s\S]*?t\("sidebar\.account"\)/.exec(sidebar);
  assert.ok(profile);
  const app = read('components/chat/ChatApp.tsx');
  assert.match(app, /onOpenSettings=\{\(tab\) => \{ openSettings\(tab \?\?/);
  assert.match(app, /setSettingsTab\(tab\)/);
  assert.match(app, /<SettingsDialog[\s\S]*?initialTab=\{settingsTab\}/);
  const root = await setup().open(t, profile[1]);
  assert.equal(one(nav(root), attr('aria-current', 'page')).textContent, names.zh[3]);
  byLabel(group(root, 'identity'), '上传或更换头像');
  await click(button(group(root, 'identity'), '去填写'));
  assert.equal(one(nav(root), attr('aria-current', 'page')).textContent, names.zh[2]);
  assert.equal(group(root, 'preferences').scrolled, true);
});

test('the page footer tracks update and name drafts through revert, submit and navigation', async (t) => {
  const { open, calls } = setup();
  const root = await open(t);
  const footer = saveBar(root);
  const url = one(group(root, 'updates'), attr('id', 'knowgap-update-url'));
  assert.equal(footer.childNodes.length, 0);
  await change(url, 'https://example.test/releases');
  const saveUrl = button(footer, '保存地址');
  assert.deepEqual(calls, []);
  await submit(root, saveUrl);
  assert.deepEqual(calls, [['desktop', { updateUrl: 'https://example.test/releases' }]]);
  assert.equal(footer.childNodes.length, 0);

  await click(button(nav(root), names.zh[3]));
  const name = byLabel(group(root, 'identity'), '称呼');
  assert.equal(footer.childNodes.length, 0);
  await change(name, '小周');
  button(footer, '保存');
  await change(name, '小林');
  assert.equal(footer.childNodes.length, 0);
  await change(name, '小周');
  await submit(root, button(footer, '保存'));
  assert.deepEqual(calls.at(-1), ['name', '小周']);
  assert.equal(footer.childNodes.length, 0);
  await change(name, '其他称呼');
  await click(button(nav(root), names.zh[0]));
  assert.equal(footer.childNodes.length, 0);
});

test('the two profile cards share one save, with a retryable draft on failure', async (t) => {
  let fail = true;
  const { open, calls } = setup('zh', { savePreferences(entries) {
    if (fail) throw new Error('测试保存失败');
    return entries;
  } });
  const root = await open(t, 'profile');
  const footer = saveBar(root);
  const background = byLabel(group(root, 'goals'), '学习背景');
  const explanation = byLabel(group(root, 'preferences'), '讲解偏好');
  assert.equal(footer.childNodes.length, 0);
  await change(background, '学习电磁场');
  await change(explanation, '先讲定义');
  assert.equal(footer.childNodes.length, 1);
  await submit(root, button(footer, '记住这些偏好'));
  assert.deepEqual(calls, [['preferences', { background: '学习电磁场', explanation: '先讲定义', interaction: '先给提示' }]]);
  assert.match(group(root, 'preferences').textContent, /测试保存失败/);
  assert.equal(background.value, '学习电磁场');
  fail = false;
  await submit(root, button(footer, '记住这些偏好'));
  assert.equal(footer.childNodes.length, 0);
});

test('workspace and skill drafts can be saved independently on Advanced', async (t) => {
  const { open, calls } = setup();
  const root = await open(t, 'advanced');
  const footer = saveBar(root);
  assert.equal(footer.childNodes.length, 0);
  const workspace = byLabel(group(root, 'permissions'), '信任的工作区文件夹');
  await change(workspace, 'D:/draft');
  await click(button(group(root, 'custom'), '新建技能'));
  assert.equal(footer.childNodes.length, 1);
  const editor = group(root, 'skill-editor');
  const name = one(editor, (node) => tagged(node, 'LABEL') && node.textContent === '技能名称');
  await change(one(name, (node) => tagged(node, 'INPUT')), '复习例题');
  assert.equal(button(footer, '保存并启用技能').disabled, true);
  await change(one(editor, (node) => tagged(node, 'TEXTAREA')), '按顺序回顾例题。');
  assert.equal(footer.childNodes.length, 2);
  await click(button(footer, '保存'));
  assert.deepEqual(calls[0], ['workspace', { workspace: 'D:/draft', autoApprove: false, memoryWriteApproval: true }]);
  await click(button(footer, '保存并启用技能'));
  assert.equal(calls[1][0], 'skill');
  assert.equal(calls[1][1].name, '复习例题');
  assert.equal(footer.childNodes.length, 0);
});

test('AI drafts use the correct footer or subdialog, leaving test and clear actions in the search card', async (t) => {
  const { open, calls, library } = setup();
  const root = await open(t, 'models');
  const footer = saveBar(root);
  const search = group(root, 'search');
  button(search, '测试当前密钥');
  button(search, '清除已保存');
  assert.equal(footer.childNodes.length, 0);
  const key = byLabel(search, 'AnySearch API Key');
  await change(key, 'test-key');
  await click(button(footer, '保存'));
  assert.deepEqual(calls, [['search', 'test-key']]);
  assert.equal(footer.childNodes.length, 0);

  const providers = group(root, 'providers');
  await click(byLabel(providers, '本地样例，已启用，1 个模型'));
  const provider = group(providers, 'provider-editor');
  const providerName = byLabel(provider, '服务商名称');
  assert.doesNotMatch(provider.textContent, /关闭保存/);
  await change(providerName, '新名称');
  await click(button(provider, '保存'));
  assert.equal((await library.listProviders())[0].name, '新名称');
  assert.doesNotMatch(provider.textContent, /关闭保存/);
  assert.equal(footer.childNodes.length, 0);
  assert.match(group(providers, 'model-catalog').textContent, /演示模型/);
});

test('switching back to a non-ADC preset clears the ADC fields and hides the clean provider save action', async (t) => {
  const root = await setup().open(t, 'models');
  const providers = group(root, 'providers');
  await click(button(providers, '添加服务商'));
  const editor = group(providers, 'provider-editor');
  const preset = byLabel(editor, '服务商预设');
  const auth = byLabel(editor, '认证方式');
  assertNoButton(editor, '保存');

  await select(preset, 'vertex');
  await select(auth, 'adc');
  await change(byLabel(editor, 'Google Cloud 项目 ID'), 'test-project');
  await change(byLabel(editor, '区域'), 'us-central1');
  button(editor, '保存');

  await select(preset, 'deepseek');
  assert.equal(all(editor, attr('aria-label', 'Google Cloud 项目 ID')).length, 0);
  assertNoButton(editor, '保存');

  await select(preset, 'vertex');
  await select(auth, 'adc');
  assert.equal(byLabel(editor, 'Google Cloud 项目 ID').value, '');
  assert.equal(byLabel(editor, '区域').value, 'global');
});

test('default model and provider preset use bordered animated custom dropdowns', async (t) => {
  const { open, library } = setup();
  await library.createModel('prov-00000001', { id: 'demo-2', name: '演示模型 2' });
  const root = await open(t, 'models');
  const defaults = group(root, 'defaults');
  const trigger = one(defaults, attr('role', 'combobox'));
  assert.equal(trigger.getAttribute('aria-expanded'), 'false');

  await select(trigger, 'prov-00000001/demo-2');
  assert.equal((await library.getDefaultModel()).key, 'prov-00000001/demo-2');
  assert.equal(trigger.getAttribute('aria-expanded'), 'false');

  const css = read('components/settings/SettingsSelect.module.css');
  assert.match(css, /\.menu\s*\{[^}]*border:\s*1px solid var\(--border-strong\)/);
  assert.match(css, /@keyframes\s+select-in-down/);
  assert.match(css, /@keyframes\s+select-out-down/);
  assert.match(css, /@media \(prefers-reduced-motion: reduce\)/);
});

test('the model parameter dialog shows Save only for a changed draft', async (t) => {
  const { open, library } = setup();
  const root = await open(t, 'models');
  const providers = group(root, 'providers');
  const [{ models: [model] }] = await library.listProviders();
  await click(byLabel(providers, '本地样例，已启用，1 个模型'));
  await click(button(group(providers, 'model-catalog'), `上下文窗口 ${model.contextWindow} tokens`));
  const editor = group(providers, 'model-editor');
  const context = one(editor, attr('type', 'number'));
  const original = context.value;
  const updated = model.contextWindow + 1;
  assertNoButton(editor, '保存');

  await change(context, String(updated));
  button(editor, '保存');
  assert.equal(saveBar(root).childNodes.length, 0);
  await change(context, original);
  assertNoButton(editor, '保存');

  await change(context, String(updated));
  await click(button(editor, '保存'));
  assertNoButton(editor, '保存');
  const [{ models: [saved] }] = await library.listProviders();
  assert.equal(saved.contextWindow, updated);
});

test('the service model dialog shows Save only for a changed selection', async (t) => {
  const { open, library } = setup();
  const root = await open(t, 'models');
  const service = group(root, 'service');
  const [{ key }] = await library.listSelectableModels();
  const logicEntry = one(group(service, 'roles'), (node) => tagged(node, 'BUTTON') && node.textContent.startsWith('主力逻辑模型'));
  await click(logicEntry);
  const editor = one(service, (node) => tagged(node, 'DIALOG') && node.getAttribute('aria-label') === '主力逻辑模型');
  const selection = one(editor, (node) => tagged(node, 'SELECT'));
  assertNoButton(editor, '保存');

  await select(selection, key);
  button(editor, '保存');
  assert.equal(saveBar(root).childNodes.length, 0);
  await select(selection, '');
  assertNoButton(editor, '保存');

  await select(selection, key);
  await click(button(editor, '保存'));
  assertNoButton(editor, '保存');
  assert.equal((await library.getServiceModels()).logic, key);
  await click(logicEntry);
  assertNoButton(editor, '保存');
});

test('manual model addition shows Add for a changed draft and hides it after adding', async (t) => {
  const { open, library } = setup();
  const root = await open(t, 'models');
  const providers = group(root, 'providers');
  await click(byLabel(providers, '本地样例，已启用，1 个模型'));
  await click(button(group(providers, 'model-catalog'), '手动添加模型'));
  const editor = group(providers, 'model-create');
  const id = byLabel(editor, '模型 ID');
  const name = byLabel(editor, '显示名称');
  assert.equal(editor.getAttribute('class'), 'fields');
  assertNoButton(editor, '添加');

  await change(name, '手动模型');
  assert.equal(button(editor, '添加').disabled, true);
  await change(name, '');
  assertNoButton(editor, '添加');

  await change(id, 'manual-model');
  assert.equal(button(editor, '添加').disabled, false);
  assert.equal(saveBar(root).childNodes.length, 0);
  await click(button(editor, '添加'));
  assertNoButton(editor, '添加');
  const [{ models }] = await library.listProviders();
  assert.ok(models.some((model) => model.id === 'manual-model'));
});
