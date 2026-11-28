const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const ts = require('typescript');
const React = require('react');
const { renderToStaticMarkup } = require('react-dom/server');
const { resolveI18n } = require('./i18n-support.cjs');

const PANEL_EVENT = 'knowgap:open-space-panel';
const classes = new Proxy({}, { get: (_, key) => key });

function load(file, imports = {}) {
  const module = { exports: {} };
  const source = fs.readFileSync(path.join(__dirname, '../src', file), 'utf8');
  const js = ts.transpileModule(source, { compilerOptions: {
    module: ts.ModuleKind.CommonJS, jsx: ts.JsxEmit.ReactJSX, target: ts.ScriptTarget.ES2020,
  } }).outputText;
  const localRequire = (id) => imports[id] ?? resolveI18n(id)
    ?? (id.endsWith('.css') ? { default: classes } : require(id));
  new Function('require', 'module', 'exports', js)(localRequire, module, module.exports);
  return module.exports;
}

const insights = load('lib/chat/insights.ts', { '@/lib/api/http-client': {}, '@/lib/config': {} });
const cards = load('components/chat/ToolResultCards.tsx', {
  '@/lib/chat/insights': insights,
  '@/lib/cx': { cx: (...args) => args.filter(Boolean).join(' ') },
  '../onboarding/coach': { OPEN_SPACE_PANEL_EVENT: PANEL_EVENT },
  './AgendaToolCard': {},
  './WebSearchCard': {},
  './widgets/WidgetStream': {},
  './widgets/codePlaygroundModel': load('components/chat/widgets/codePlaygroundModel.ts'),
});

const codeResult = {
  language: 'python', code: 'print("<test>")', stdout: '<test>\n', stderr: 'ValueError: check',
  status: 'runtime_error', ok: false, exit_code: 1, timed_out: false, message: '程序运行时出错',
};
const sheetResult = {
  subject_id: 'space-1', subject: { id: 'space-1', name: '等比数列' }, stats: {},
  sections: { formulas: [{ name: '通项', formula: '$a_n=a_1q^{n-1}$' }] },
  markdown: '# 等比数列', generated_at: '2026-11-26T12:00:00Z', cached: false, degraded: false,
};

test('a restored sandbox result renders language, source, stdout, stderr and exit code', () => {
  const result = cards.parseCodeRun(JSON.stringify(codeResult));
  const html = renderToStaticMarkup(React.createElement(cards.CodeRunToolCard, { result }));
  for (const text of ['Python', 'print(&quot;&lt;test&gt;&quot;)', '标准输出', '&lt;test&gt;', '错误输出', 'ValueError: check', '退出码 1']) {
    assert.ok(html.includes(text), `missing ${text}`);
  }
  assert.match(html, /role="alert"/);
  assert.doesNotMatch(html, /<test>/);
});

test('the code card renders timeout and shows a successful exit code of zero', () => {
  const timeout = cards.parseCodeRun(JSON.stringify({ ...codeResult, timed_out: true, status: 'compile_error' }));
  assert.match(renderToStaticMarkup(React.createElement(cards.CodeRunToolCard, { result: timeout })), /运行超时/);
  const ok = cards.parseCodeRun(JSON.stringify({ ...codeResult, ok: true, status: 'ok', stderr: '', exit_code: 0 }));
  const html = renderToStaticMarkup(React.createElement(cards.CodeRunToolCard, { result: ok }));
  assert.match(html, /退出码 0/);
  assert.doesNotMatch(html, /错误输出/);
  assert.equal(cards.parseCodeRun('用户拒绝了这次操作。'), null);
});

test('a one-pager card opens its saved snapshot in the existing space panel', () => {
  const snapshot = cards.parseCheatSheetResult(JSON.stringify(sheetResult), 'space-1');
  const props = { sheet: snapshot };
  const html = renderToStaticMarkup(React.createElement(cards.CheatSheetToolCard, props));
  assert.match(html, /等比数列/);
  assert.match(html, /打开考前一页纸/);
  const events = [];
  const previous = globalThis.window;
  globalThis.window = { dispatchEvent: (event) => events.push(event) };
  try {
    const card = cards.CheatSheetToolCard(props);
    const button = React.Children.toArray(card.props.children).find((child) => child.type === 'button');
    button.props.onClick();
  } finally {
    globalThis.window = previous;
  }
  assert.equal(events[0].type, PANEL_EVENT);
  assert.deepEqual(events[0].detail, { mode: 'cheatsheet', subjectId: 'space-1', sheet: snapshot });
  assert.equal(events[0].detail.sheet.sections.formulas[0].name, '通项');
});

test('one-pager results require the matching space and a generated sheet', () => {
  const output = JSON.stringify(sheetResult);
  assert.equal(cards.parseCheatSheetResult(output, null), null);
  assert.equal(cards.parseCheatSheetResult(output, 'other-space'), null);
  assert.equal(cards.parseCheatSheetResult('模型结果未通过一页纸校验。', 'space-1'), null);
  assert.equal(cards.parseCheatSheetResult(JSON.stringify({ ...sheetResult, degraded: true }), 'space-1'), null);
});

test('the existing one-pager panel uses a supplied snapshot without regenerating it', () => {
  const loads = [];
  const state = [];
  const effects = [];
  const { CheatSheet } = load('components/chat/CheatSheet.tsx', {
    react: {
      useState: (value) => { state.push(value); return [value, () => {}]; },
      useEffect: (effect) => effects.push(effect),
      useCallback: (callback) => callback,
    },
    '@/lib/api/errors': {},
    '@/lib/chat/insights': { insightsApi: {
      getInsights: async () => ({}),
      getCheatSheet: async (id, options) => loads.push({ id, options }),
    } },
    '@/lib/cx': {},
    '../ui/Button': {},
    './Markdown': {},
  });
  const snapshot = insights.mapCheatSheet(sheetResult);
  const props = { subject: { id: 'space-1' }, notes: '浏览器笔记', onClose() {} };
  CheatSheet({ ...props, initialSheet: snapshot });
  effects[0]()();
  assert.equal(state[0], snapshot);
  assert.deepEqual(loads, []);
  effects.length = 0;
  CheatSheet(props);
  effects[0]()();
  assert.deepEqual(loads, [{ id: 'space-1', options: { force: false, notes: '浏览器笔记' } }]);
});
