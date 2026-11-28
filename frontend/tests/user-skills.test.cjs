const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const React = require('react');
const { renderToStaticMarkup } = require('react-dom/server');
const ts = require('typescript');
const { resolveI18n } = require('./i18n-support.cjs');

const src = path.join(__dirname, '../src');
function load(file, resolve, extra = '') {
  const source = fs.readFileSync(path.join(src, file), 'utf8') + extra;
  const { outputText } = ts.transpileModule(source, {
    compilerOptions: { module: ts.ModuleKind.CommonJS, jsx: ts.JsxEmit.ReactJSX, target: ts.ScriptTarget.ES2020 },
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

const wireSkill = {
  id: 'skill/1', name: '验证栈', role: 'chat', trigger_keywords: '栈', description: '逐步验证。',
  content: '列出状态。', enabled: true, source: 'ai', created_at: '2026-11-28T02:00:00Z', updated_at: '2026-11-28T02:00:00Z',
};
const wireWrite = {
  id: 'v/1', skill_id: wireSkill.id, action: 'create', name: wireSkill.name, description: wireSkill.description,
  content: wireSkill.content, revoked: false,
};
const write = {
  id: wireWrite.id, skillId: wireSkill.id, action: 'create', name: wireSkill.name, description: wireSkill.description,
  content: wireSkill.content, revoked: false,
};

test('chat API maps skill writes in done and history and sends a scoped undo request', async () => {
  const { chatApi } = loadApi('lib/chat/api.ts');
  const previousWindow = global.window;
  const previousFetch = global.fetch;
  const calls = [];
  global.window = { setTimeout, clearTimeout };
  global.fetch = async (url, { method, body } = {}) => {
    calls.push({ url, method, body });
    const message = { id: 'm1', role: 'assistant', status: 'complete', skill_writes: [wireWrite, null, { ...wireWrite, action: 'unknown' }] };
    if (method === 'POST' && url.endsWith('/messages')) {
      return new Response(`event: done\ndata: ${JSON.stringify({ message })}\n\n`);
    }
    if (url.endsWith('/undo')) return Response.json({ ...wireSkill, enabled: false });
    return Response.json({ id: 'c1', messages: [{ ...message, skill_writes: [{ ...wireWrite, revoked: true }] }] });
  };
  try {
    const events = [];
    await chatApi.sendMessage('c1', '谢谢', 'request-id', (event) => events.push(event), new AbortController().signal);
    assert.deepEqual(events.find((event) => event.type === 'done').message.skillWrites, [write]);
    const skill = await chatApi.undoCustomSkillWrite(write.skillId, 'm1', write.id);
    assert.equal(skill.enabled, false);
    assert.match(calls[1].url, /\/api\/skills\/skill%2F1\/undo$/);
    assert.equal(calls[1].method, 'POST');
    assert.deepEqual(JSON.parse(calls[1].body), { message_id: 'm1', write_id: 'v/1' });
    const conversation = await chatApi.getConversation('c1');
    assert.deepEqual(conversation.messages[0].skillWrites, [{ ...write, revoked: true }]);
  } finally {
    global.window = previousWindow;
    global.fetch = previousFetch;
  }
});

test('skill settings API maps source and version snapshots and restores the requested version', async () => {
  const { chatApi } = loadApi('lib/chat/api.ts');
  const previousFetch = global.fetch;
  const calls = [];
  global.fetch = async (url, options) => {
    calls.push({ url, ...options });
    if (url.endsWith('/versions')) return Response.json({ versions: [
      { id: 'v/1', action: 'create', created_at: wireSkill.created_at, snapshot: wireSkill },
    ] });
    if (url.endsWith('/restore')) return Response.json(wireSkill);
    return Response.json({ custom_skills: [wireSkill] });
  };
  try {
    const [skill] = await chatApi.listCustomSkills();
    assert.equal(skill.source, 'ai');
    assert.equal(skill.triggerKeywords, '栈');
    const [version] = await chatApi.listCustomSkillVersions(skill.id);
    assert.deepEqual(version.snapshot, {
      name: wireSkill.name, role: wireSkill.role, content: wireSkill.content, description: wireSkill.description,
      triggerKeywords: '栈', source: 'ai', enabled: true,
    });
    assert.equal(version.createdAt, wireSkill.created_at);
    assert.deepEqual(await chatApi.restoreCustomSkillVersion(skill.id, version.id), skill);
    assert.match(calls[2].url, /\/api\/skills\/skill%2F1\/versions\/v%2F1\/restore$/);
    assert.equal(calls[2].method, 'POST');
  } finally {
    global.fetch = previousFetch;
  }
});

function componentHarness(file, component, api, { lang = 'zh', state = [] } = {}) {
  let cursor = 0;
  const { translate, translatePhrase } = resolveI18n('@/lib/i18n');
  const exports = load(file, function resolve(id) {
    if (id === 'react') return {
      ...React,
      useEffect() {},
      useRef: (current) => ({ current }),
      useState(initial) {
        const slot = cursor++;
        if (!(slot in state)) state[slot] = typeof initial === 'function' ? initial() : initial;
        return [state[slot], (next) => { state[slot] = typeof next === 'function' ? next(state[slot]) : next; }];
      },
    };
    if (id === 'react/jsx-runtime' || id === 'lucide-react') return require(id);
    if (id === '@/components/LanguageProvider') return { useI18n: () => ({
      lang, t: (key, vars) => translate(lang, key, vars), tx: (text, vars) => translatePhrase(lang, text, vars),
    }) };
    if (id === '@/lib/chat/api') return { chatApi: api };
    if (id === '@/lib/cx') return { cx: (...classes) => classes.filter(Boolean).join(' ') };
    if (id === '../SettingsControls') return load('components/settings/SettingsControls.tsx', resolve);
    if (id === './settingsIA') return load('components/settings/settingsIA.ts', resolve);
    if (id.endsWith('.module.css')) return { default: new Proxy({}, { get: (_, key) => key }) };
    return {};
  }, `\nexport { ${component} };`);
  return (props) => { cursor = 0; return exports[component](props); };
}

function findElement(node, predicate) {
  if (Array.isArray(node)) {
    for (const child of node) {
      const match = findElement(child, predicate);
      if (match) return match;
    }
  }
  if (!React.isValidElement(node)) return undefined;
  return predicate(node) ? node : findElement(node.props.children, predicate);
}

test('reply skill notice shares the memory disclosure and allows undo after viewing details', async () => {
  const calls = [];
  const render = componentHarness('components/chat/MessageList.tsx', 'SkillWriteNote', {
    undoCustomSkillWrite: async (...args) => calls.push(args),
  });
  const props = { messageId: 'm1', item: write };
  let note = render(props);
  assert.equal(note.props.label, '已新建技能');
  let disclosure = note.type(note.props);
  assert.doesNotMatch(renderToStaticMarkup(disclosure), /列出状态/);
  findElement(disclosure, (node) => node.type === 'button' && node.props['aria-expanded'] === false).props.onClick();
  note = render(props);
  disclosure = note.type(note.props);
  assert.match(renderToStaticMarkup(disclosure), /memoryWriteList.*列出状态。/);
  findElement(disclosure, (node) => node.props.className === 'memoryWriteRevoke').props.onClick();
  await Promise.resolve();
  assert.deepEqual(calls, [[write.skillId, 'm1', write.id]]);
  note = render(props);
  disclosure = note.type(note.props);
  assert.match(renderToStaticMarkup(disclosure), /已撤销技能写入/);
  assert.equal(findElement(disclosure, (node) => node.props.className === 'memoryWriteRevoke'), undefined);
  assert.equal(render({ ...props, item: { ...write, action: 'patch' } }).props.label, '已修正技能');
});

test('settings show source, enabled state and version history with a working restore control', async () => {
  const skill = { ...write, id: 'skill-1', role: 'chat', source: 'ai', enabled: true, triggerKeywords: '栈' };
  const previousSkill = { ...skill, content: '旧正文。', enabled: false };
  const versions = [
    { id: 'v2', action: 'patch', createdAt: wireSkill.created_at, snapshot: skill },
    { id: 'v1', action: 'create', createdAt: wireSkill.created_at, snapshot: previousSkill },
  ];
  const calls = [];
  const api = { restoreCustomSkillVersion: async (...args) => { calls.push(args); return previousSkill; } };
  const seed = () => [[skill], false, null, null, skill.id, versions];
  const render = componentHarness('components/settings/panes/SkillsPane.tsx', 'SkillsPane', api, { state: seed() });
  const pane = render();
  const html = renderToStaticMarkup(pane);
  assert.match(html, /AI 创建.*已启用/);
  assert.match(html, /历史版本.*已停用.*旧正文。.*恢复此版本/);
  const restore = findElement(pane, (node) => node.type === 'button' && node.props.children === '恢复此版本');
  restore.props.onClick();
  await Promise.resolve();
  assert.deepEqual(calls, [[skill.id, 'v1']]);
  assert.match(renderToStaticMarkup(render()), /AI 创建.*已停用/);
  const renderEnglish = componentHarness('components/settings/panes/SkillsPane.tsx', 'SkillsPane', api, { lang: 'en', state: seed() });
  assert.match(renderToStaticMarkup(renderEnglish()), /Created by AI.*Enabled.*Version history.*Restore this version/);
});
