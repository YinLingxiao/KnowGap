const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const React = require('react');
const { renderToStaticMarkup } = require('react-dom/server');
const ts = require('typescript');
const { resolveI18n } = require('./i18n-support.cjs');

function load(file, requireModule) {
  const source = fs.readFileSync(path.join(__dirname, '../src', file), 'utf8');
  const { outputText } = ts.transpileModule(source, {
    compilerOptions: { module: ts.ModuleKind.CommonJS, jsx: ts.JsxEmit.ReactJSX, target: ts.ScriptTarget.ES2020 },
  });
  const module = { exports: {} };
  new Function('module', 'exports', 'require', outputText)(module, module.exports, requireModule);
  return module.exports;
}

const groups = load('lib/chat/memoryGroups.ts', require);
const notes = [
  '[关于我] 称呼：小林',
  '[关于我] 先验技能：C语言',
  '[学习偏好] 学习方法：手写推导',
  '[目标与习惯] 学习习惯：周日复盘',
];

function renderPane({ profileNotes = notes, openId = null, lang = 'zh' } = {}) {
  const state = [openId, false, null, profileNotes];
  let stateIndex = 0;
  const resolve = (id) => {
    if (id === 'react') return {
      ...React,
      useEffect: () => {},
      useState: (initial) => [stateIndex < state.length ? state[stateIndex++] : initial, () => {}],
    };
    if (id === 'react/jsx-runtime' || id === 'react-dom' || id === 'lucide-react') return require(id);
    if (id === '@/components/LanguageProvider') {
      const { translatePhrase } = resolveI18n('@/lib/i18n');
      return { useI18n: () => ({ tx: (text, vars) => translatePhrase(lang, text, vars) }) };
    }
    if (id === '@/lib/chat/memoryGroups') return groups;
    if (id === '@/lib/chat/api') return { MEMORY_MARKDOWN_NAMES: { user: 'USER.md', memory: 'MEMORY.md' } };
    if (id === '../MemoryFileTools') return load('components/settings/MemoryFileTools.tsx', resolve);
    if (id === '../SettingsControls') return load('components/settings/SettingsControls.tsx', resolve);
    if (id === './settingsIA') return load('components/settings/settingsIA.ts', resolve);
    if (id === '@/lib/cx') return { cx: (...values) => values.filter(Boolean).join(' ') };
    if (id.endsWith('.module.css')) return { default: {} };
    return {};
  };
  const { MemorySettingsPane } = load('components/settings/panes/MemorySettingsPane.tsx', resolve);
  return renderToStaticMarkup(React.createElement(MemorySettingsPane));
}

test('memory settings render the three profile categories and their entries in both languages', () => {
  const chinese = renderPane();
  assert.match(chinese, /关于我.*称呼：小林 · 先验技能：C语言.*学习偏好.*学习方法：手写推导.*目标与习惯.*学习习惯：周日复盘/);
  assert.doesNotMatch(chinese, /\[(关于我|学习偏好|目标与习惯)\]/);
  assert.match(renderPane({ lang: 'en' }), /About me.*Learning preferences.*Goals &amp; habits/);
  assert.match(renderPane({ profileNotes: [] }), /关于我.*学习偏好.*目标与习惯/);
});

test('memory settings detail keeps the edit command and disables deletion for protected or empty groups', () => {
  const about = renderPane({ openId: 'profile' });
  assert.match(about, /<h2>关于我<\/h2>.*<li>称呼：小林<\/li><li>先验技能：C语言<\/li>/);
  assert.match(about, /用一句话修改记忆/);
  assert.match(about, /<button type="button" class="">删除<\/button>/);
  assert.match(renderPane({ profileNotes: [notes[0]], openId: 'profile' }), /<button[^>]*disabled=""[^>]*>删除<\/button>/);
  assert.match(renderPane({ profileNotes: [], openId: 'goals' }), /<button[^>]*disabled=""[^>]*>删除<\/button>/);
});

test('grouping and deletion follow the stored category, preserving the name and unclassified text', () => {
  const sample = [
    '[关于我] 称呼：小林', '[关于我] 任意资料', '[目标与习惯] 练习', '讲解偏好：没有分类',
    '[Activity] 学习空间「数据结构」：待巩固：栈',
  ];
  assert.deepEqual(groups.userRows(sample, null).map(({ id, details }) => [id, details]), [
    ['profile', ['称呼：小林', '任意资料']],
    ['preferences', []],
    ['goals', ['练习', '学习空间「数据结构」：待巩固：栈']],
  ]);
  assert.deepEqual(groups.userNotesWithout('profile', sample), [sample[0], sample[2], sample[3], sample[4]]);
  assert.deepEqual(groups.userNotesWithout('goals', sample), [sample[0], sample[1], sample[3]]);
  assert.equal(groups.stripLayer('[学习偏好] [Identity]'), '[Identity]');
});
