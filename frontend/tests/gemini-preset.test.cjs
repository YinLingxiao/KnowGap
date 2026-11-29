// Google AI Studio is a native Gemini preset; Volcengine Ark is no longer offered.
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const ts = require('typescript');

const root = path.resolve(__dirname, '../src');
const read = (file) => fs.readFileSync(path.join(root, file), 'utf8');
const loaded = { exports: {} };
new Function('module', 'exports', ts.transpileModule(read('lib/modelProviders.ts'), {
  compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2020 },
}).outputText)(loaded, loaded.exports);
const { MODEL_PROVIDERS, findProvider, matchProvider, checkBaseUrl, presetAuthModes } = loaded.exports;
const BASE = 'https://generativelanguage.googleapis.com/v1beta/models';

test('AI Studio preset supplies the native Gemini root and header-only key instructions', () => {
  const gemini = findProvider('gemini');
  assert.equal(gemini.name, 'Google AI Studio');
  assert.equal(gemini.baseUrl, BASE);
  assert.equal(gemini.keyLabel, 'Gemini API Key');
  assert.match(gemini.keyHint, /AI Studio/);
  assert.match(gemini.keyHint, /请求头/);
  assert.deepEqual(presetAuthModes('gemini'), ['api_key']);
});

test('native AI Studio roots select the preset; the OpenAI-compatible path stays a custom URL', () => {
  assert.equal(matchProvider(BASE).id, 'gemini');
  assert.equal(matchProvider(BASE + '/').id, 'gemini');
  assert.equal(matchProvider(BASE.replace('/v1beta/', '/v1/')).id, 'gemini');
  assert.equal(checkBaseUrl(BASE), null);
  const compat = 'https://generativelanguage.googleapis.com/v1beta/openai';
  assert.equal(matchProvider(compat).id, 'custom');
  assert.equal(checkBaseUrl(compat), null);
});

test('model names, methods, key parameters and plain http are blocked on the AI Studio host', () => {
  for (const url of [
    BASE + '/gemini-4-argon',
    BASE + '/gemini-4-argon:generateContent',
    BASE + '?key=synthetic',
    BASE.replace('https:', 'http:'),
    'https://generativelanguage.googleapis.com',
  ]) {
    assert.match(checkBaseUrl(url) ?? '', /generativelanguage\.googleapis\.com\/v1beta\/models/, url);
  }
});

test('the preset is offered everywhere providers are enumerated and Ark is gone', () => {
  assert.ok(MODEL_PROVIDERS.some((item) => item.id === 'gemini'));
  assert.ok(!MODEL_PROVIDERS.some((item) => item.id === 'ark'));
  assert.match(read('lib/api/model-library.ts'), /"vertex", "gemini", "chatgpt"/);
  assert.match(read('components/settings/ProviderEditor.tsx'), /"chatgpt", "gemini", "vertex", "custom"/);
  for (const file of ['lib/modelProviders.ts', 'lib/api/model-library.ts', 'components/settings/ProviderEditor.tsx']) {
    assert.doesNotMatch(read(file), /"ark"|volces\.com/, file);
  }
});
