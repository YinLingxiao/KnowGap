const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const React = require('react');
const ts = require('typescript');
const { act, all, dispatch, input, mount } = require('./component-dom.cjs');
const { resolveI18n } = require('./i18n-support.cjs');

const src = path.join(__dirname, '../src');
const cardPath = 'components/settings/SearchKeyCard.tsx';
const compiled = new Map();
const { translatePhrase } = resolveI18n('@/lib/i18n');

function loadModules(lang = 'zh') {
  const modules = new Map();
  function load(file) {
    if (modules.has(file)) return modules.get(file).exports;
    const module = { exports: {} };
    modules.set(file, module);
    if (!compiled.has(file)) {
      const js = ts.transpileModule(fs.readFileSync(path.join(src, file), 'utf8'), {
        compilerOptions: { module: ts.ModuleKind.CommonJS, jsx: ts.JsxEmit.ReactJSX, target: ts.ScriptTarget.ES2022 },
      }).outputText;
      compiled.set(file, new Function('module', 'exports', 'require', js));
    }
    compiled.get(file)(module, module.exports, (id) => {
      if (id === '@/components/LanguageProvider') {
        return { useI18n: () => ({ tx: (text, vars) => translatePhrase(lang, text, vars) }) };
      }
      if (id.endsWith('.css')) return { default: new Proxy({}, { get: (_, key) => key }) };
      if (!id.startsWith('.') && !id.startsWith('@/')) return require(id);
      const local = id.startsWith('@/') ? id.slice(2) : path.posix.join(path.posix.dirname(file), id);
      const target = ['.ts', '.tsx'].map((ext) => local + ext).find((entry) => fs.existsSync(path.join(src, entry)));
      assert.ok(target, `Cannot resolve ${id} from ${file}`);
      return load(target);
    });
    return module.exports;
  }
  return load;
}

const wireProvider = (id, name, overrides = {}) => ({
  id, name, enabled: true, needs_key: true, has_key: false, key_source: 'none', base_url: null, ...overrides,
});
const wireStatus = { has_key: false, source: 'none' };
const wireConfig = {
  ...wireStatus,
  providers: [
    wireProvider('searxng', 'SearXNG', { enabled: false, needs_key: false, base_url: 'http://127.0.0.1:8080' }),
    wireProvider('deepseek', 'DeepSeek 搜索', { enabled: false, has_key: true, key_source: 'model_library' }),
    wireProvider('bocha', '博查', { has_key: true, key_source: 'saved', api_key: 'synthetic-response-key' }),
    wireProvider('volcengine', '火山引擎', { has_key: true, key_source: 'environment' }),
    wireProvider('tavily', 'Tavily', { enabled: false }),
    wireProvider('exa', 'Exa'),
    wireProvider('brave', 'Brave'),
    wireProvider('anysearch', 'AnySearch', { needs_key: false }),
  ],
};

function mockSearch(t, respond) {
  const requests = [];
  t.mock.method(globalThis, 'fetch', async (url, { method = 'GET', body, cache }) => {
    const route = new URL(url).pathname;
    const payload = body ? JSON.parse(body) : undefined;
    requests.push({ method, route, payload, cache });
    const response = respond(method, payload, route);
    return response instanceof Response ? response : Response.json(response);
  });
  return requests;
}

function renderCard(t, lang) {
  const { SearchKeyCard } = loadModules(lang)(cardPath);
  return mount(t, React.createElement(SearchKeyCard));
}

function byLabel(root, label) {
  const nodes = all(root, (node) => node.getAttribute('aria-label') === label);
  assert.equal(nodes.length, 1, label);
  return nodes[0];
}

const click = (root, label) => act(() => dispatch(byLabel(root, label), 'click'));
const change = (root, label, value) => act(() => input(byLabel(root, label), value));
const rows = (root) => all(root, (node) => node.tagName === 'LI');
const rowNames = (root) => all(root, (node) => node.tagName === 'H4').map((node) => node.textContent);
const row = (root, name) => {
  const matches = rows(root).filter((item) => rowNames(item).includes(name));
  assert.equal(matches.length, 1, name);
  return matches[0];
};
const payloads = (requests, method) => requests.filter((request) => request.method === method).map(({ payload }) => payload);

test('search config maps snake case and preserves server order, discarding unexpected credential fields', async (t) => {
  const requests = mockSearch(t, () => wireConfig);
  const api = loadModules()('lib/api/search-config.ts');
  const status = await api.getSearchConfig();
  assert.deepEqual(requests, [{ method: 'GET', route: '/api/search/config', payload: undefined, cache: 'no-store' }]);
  assert.equal(status.hasKey, false);
  assert.equal(status.source, 'none');
  assert.deepEqual(status.providers.map(({ id }) => id), wireConfig.providers.map(({ id }) => id));
  assert.deepEqual(status.providers[2], {
    id: 'bocha', name: '博查', enabled: true, needsKey: true, hasKey: true, keySource: 'saved', baseUrl: null,
  });
  assert.equal(status.providers[0].baseUrl, 'http://127.0.0.1:8080');
  assert.deepEqual(status.providers[1], {
    id: 'deepseek', name: 'DeepSeek 搜索', enabled: false, needsKey: true, hasKey: true, keySource: 'model_library', baseUrl: null,
  });
  assert.doesNotMatch(JSON.stringify(status), /synthetic-response-key/);
});

test('a legacy response renders AnySearch and keeps its original save, test and clear payloads', async (t) => {
  const requests = mockSearch(t, (method) => method === 'POST' ? { results: 1 } : { has_key: true, source: 'saved' });
  const root = await renderCard(t);
  const key = byLabel(root, 'AnySearch API Key');
  assert.equal(key.type, 'password');
  assert.equal(key.value, '');
  assert.equal(byLabel(root, '显示密钥').disabled, true);
  assert.equal(rows(root).length, 0);
  assert.match(root.textContent, /已保存（来自这里）/);
  await click(root, '测试当前密钥');
  assert.match(root.textContent, /连接正常，搜到 1 条结果/);
  await change(root, 'AnySearch API Key', 'synthetic-legacy');
  await click(root, '显示密钥');
  assert.equal(key.type, 'text');
  assert.equal(key.value, 'synthetic-legacy');
  await click(root, '隐藏密钥');
  assert.equal(key.type, 'password');
  await click(root, '显示密钥');
  await click(root, '保存联网搜索设置');
  assert.equal(key.type, 'password');
  assert.equal(key.value, '');
  assert.equal(byLabel(root, '显示密钥').disabled, true);
  await change(root, 'AnySearch API Key', 'synthetic-discard');
  await click(root, '显示密钥');
  await change(root, 'AnySearch API Key', '');
  assert.equal(key.type, 'password');
  await change(root, 'AnySearch API Key', 'synthetic-discard');
  await click(root, '显示密钥');
  await click(root, '清除已保存');
  assert.deepEqual(payloads(requests, 'POST'), [{}]);
  assert.deepEqual(payloads(requests, 'PUT'), [{ anysearch_api_key: 'synthetic-legacy' }, { anysearch_api_key: '' }]);
  assert.equal(requests.filter(({ method }) => method === 'GET').length, 1);
  assert.equal(key.value, '');
  assert.equal(key.type, 'password');
});

test('provider save sends only effective changes and clears saved keys explicitly', async (t) => {
  const savedProviders = wireConfig.providers.map((provider) => {
    if (provider.id === 'bocha') return { ...provider, key_source: 'none', has_key: false };
    if (provider.id === 'tavily') return { ...provider, key_source: 'saved', has_key: true };
    if (provider.id === 'volcengine') return { ...provider, enabled: false };
    if (provider.id === 'searxng') return { ...provider, base_url: 'http://127.0.0.1:8081' };
    return provider;
  });
  const requests = mockSearch(t, (method) => method === 'PUT' ? { ...wireConfig, providers: savedProviders } : wireConfig);
  const root = await renderCard(t);
  assert.equal(rows(root).length, 8);
  for (const field of all(root, (node) => node.tagName === 'INPUT' && node.type === 'password')) {
    assert.equal(field.value, '');
    assert.equal(field.getAttribute('autoComplete'), 'new-password');
  }
  assert.doesNotMatch(root.textContent, /synthetic-response-key/);
  assert.equal(byLabel(root, '博查 API 密钥').getAttribute('placeholder'), '已保存，留空则保持不变');
  assert.equal(byLabel(root, 'SearXNG 服务地址').value, 'http://127.0.0.1:8080');
  await click(root, '启用 SearXNG');
  await click(root, '启用 SearXNG');
  await change(root, 'SearXNG 服务地址', ' http://127.0.0.1:8080 ');
  await change(root, 'Exa API 密钥', ' ');
  await click(root, '清除 博查 已保存的密钥');
  assert.match(root.textContent, /保存后清除密钥/);
  await click(root, '撤销清除 博查 密钥');
  assert.equal(all(root, (node) => node.getAttribute('aria-label') === '保存联网搜索设置').length, 0);
  await click(root, '清除 博查 已保存的密钥');
  await click(root, '启用 火山引擎');
  await change(root, 'Tavily API 密钥', ' synthetic-tavily ');
  await change(root, 'SearXNG 服务地址', ' http://127.0.0.1:8081 ');
  assert.equal(byLabel(root, 'Tavily API 密钥').type, 'password');
  assert.doesNotMatch(root.textContent, /synthetic-tavily/);
  assert.deepEqual(payloads(requests, 'PUT'), []);
  await click(root, '保存联网搜索设置');
  assert.deepEqual(payloads(requests, 'PUT'), [{
    providers: {
      volcengine: { enabled: false },
      bocha: { api_key: '' },
      tavily: { api_key: 'synthetic-tavily' },
      searxng: { base_url: 'http://127.0.0.1:8081' },
    },
  }]);
  assert.equal(byLabel(root, '启用 火山引擎').getAttribute('aria-checked'), 'false');
  assert.equal(byLabel(root, 'Tavily API 密钥').value, '');
  assert.equal(byLabel(root, 'SearXNG 服务地址').value, 'http://127.0.0.1:8081');
  assert.match(row(root, '博查').textContent, /未配置/);
  assert.match(row(root, 'Tavily').textContent, /已保存/);
  assert.equal(all(root, (node) => node.getAttribute('aria-label') === '保存联网搜索设置').length, 0);
});

test('priority controls disable the endpoints and save a complete permutation for order-only edits', async (t) => {
  const [first, second, ...rest] = wireConfig.providers;
  const requests = mockSearch(t, (method) => method === 'PUT'
    ? { ...wireConfig, providers: [second, first, ...rest] } : wireConfig);
  const root = await renderCard(t);
  assert.equal(byLabel(root, '上移 SearXNG').disabled, true);
  assert.equal(byLabel(root, '下移 AnySearch').disabled, true);
  assert.equal(byLabel(root, '下移 SearXNG').disabled, false);
  assert.equal(byLabel(root, '上移 AnySearch').disabled, false);
  await click(root, '上移 DeepSeek 搜索');
  assert.equal(byLabel(root, '上移 DeepSeek 搜索').disabled, true);
  assert.equal(byLabel(root, '上移 SearXNG').disabled, false);
  assert.deepEqual(rowNames(root), [second.name, first.name, ...rest.map(({ name }) => name)]);
  await click(root, '保存联网搜索设置');
  assert.deepEqual(payloads(requests, 'PUT'), [{
    order: ['deepseek', 'searxng', 'bocha', 'volcengine', 'tavily', 'exa', 'brave', 'anysearch'],
  }]);
});

test('reordering animates displaced rows and skips animation with reduced motion', async (t) => {
  mockSearch(t, () => wireConfig);
  const root = await renderCard(t);
  const list = all(root, (node) => node.tagName === 'OL')[0];
  const animations = [];
  const cancelled = [];
  Object.defineProperties(list, {
    children: { get: () => rows(root) },
    firstElementChild: { get: () => list.firstChild },
  });
  list.getBoundingClientRect = () => ({ top: 100 });
  for (const item of rows(root)) {
    const name = rowNames(item)[0];
    item.getBoundingClientRect = () => ({ top: 100 + rows(root).indexOf(item) * 70 });
    item.animate = (frames, options) => {
      animations.push({ name, frames, duration: options.duration });
      return { cancel: () => cancelled.push(name) };
    };
  }
  await click(root, '上移 DeepSeek 搜索');
  assert.deepEqual(animations.map(({ name, frames }) => [name, frames[0].transform, frames[1].transform]), [
    ['SearXNG', 'translateY(-70px)', 'translateY(0)'],
    ['DeepSeek 搜索', 'translateY(70px)', 'translateY(0)'],
  ]);
  assert.ok(animations.every(({ duration }) => duration >= 120 && duration <= 250));

  await click(root, '下移 DeepSeek 搜索');
  assert.deepEqual(cancelled, ['DeepSeek 搜索', 'SearXNG']);
  assert.equal(animations.length, 4);

  t.mock.method(window, 'matchMedia', () => ({ matches: true }));
  await click(root, '上移 DeepSeek 搜索');
  assert.deepEqual(rowNames(root).slice(0, 2), ['DeepSeek 搜索', 'SearXNG']);
  assert.equal(animations.length, 4);
});

test('tests use the selected provider and draft or active configuration and report results in its row', async (t) => {
  const requests = mockSearch(t, (method, payload, route) => {
    if (method === 'GET') return wireConfig;
    assert.equal(route, '/api/search/test');
    if (payload.provider === 'searxng') return Response.json({ detail: '自建服务连接超时。' }, { status: 504 });
    return { status: 'ok', provider: payload.provider, results: 3 };
  });
  const root = await renderCard(t);
  await click(root, '测试 AnySearch');
  await click(root, '测试 火山引擎');
  await change(root, '博查 API 密钥', ' synthetic-bocha ');
  await click(root, '测试 博查');
  await change(root, 'SearXNG 服务地址', ' http://127.0.0.1:8082 ');
  await click(root, '测试 SearXNG');
  assert.deepEqual(payloads(requests, 'POST'), [
    { provider: 'anysearch' }, { provider: 'volcengine' }, { provider: 'bocha', api_key: 'synthetic-bocha' },
    { provider: 'searxng', base_url: 'http://127.0.0.1:8082' },
  ]);
  assert.deepEqual(payloads(requests, 'PUT'), []);
  const bocha = row(root, '博查');
  const searxng = row(root, 'SearXNG');
  assert.equal(all(bocha, (node) => node.getAttribute('role') === 'status')[0].textContent, '连接正常，搜到 3 条结果。');
  assert.equal(all(searxng, (node) => node.getAttribute('role') === 'alert')[0].textContent, '自建服务连接超时。');
  assert.doesNotMatch(root.textContent, /synthetic-bocha/);
  assert.match(root.textContent, /测试会消耗一次搜索额度/);
});

test('clearing the SearXNG address disables testing until an address is entered', async (t) => {
  const requests = mockSearch(t, (method) => method === 'GET'
    ? wireConfig : { status: 'ok', provider: 'searxng', results: 1 });
  const root = await renderCard(t);
  const address = 'SearXNG 服务地址';
  const testButton = '测试 SearXNG';
  assert.equal(byLabel(root, testButton).disabled, false);
  for (const blank of ['', '   ']) {
    await change(root, address, blank);
    assert.equal(byLabel(root, testButton).disabled, true);
    assert.match(row(root, 'SearXNG').textContent, /请先填写服务地址。/);
    const hintId = byLabel(root, address).getAttribute('aria-describedby');
    assert.ok(hintId);
    assert.ok(byLabel(root, testButton).getAttribute('aria-describedby').split(' ').includes(hintId));
    await click(root, testButton);
  }
  assert.deepEqual(payloads(requests, 'POST'), []);
  await change(root, address, 'http://127.0.0.1:8080');
  assert.equal(byLabel(root, testButton).disabled, false);
  assert.doesNotMatch(row(root, 'SearXNG').textContent, /请先填写服务地址。/);
  await click(root, testButton);
  assert.deepEqual(payloads(requests, 'POST'), [{ provider: 'searxng', base_url: 'http://127.0.0.1:8080' }]);
});

test('DeepSeek shows its model library key, usage and price, and supports testing with either key', async (t) => {
  const requests = mockSearch(t, (method, payload) => {
    if (method === 'POST') return { status: 'ok', provider: payload.provider, results: 2 };
    if (method === 'PUT') {
      const providers = wireConfig.providers.map((provider) => provider.id === 'deepseek'
        ? { ...provider, enabled: payload.providers.deepseek.enabled } : provider);
      return { ...wireConfig, providers };
    }
    return wireConfig;
  });
  const root = await renderCard(t);
  const name = 'DeepSeek 搜索';
  const toggle = `启用 ${name}`;
  const keyLabel = `${name} API 密钥`;
  const deepseek = row(root, name);
  assert.match(deepseek.textContent, /中文资料，带来源权威度打分/);
  assert.match(deepseek.textContent, /可使用模型库里的 DeepSeek 密钥/);
  assert.match(deepseek.textContent, /打开开关后才会使用模型库密钥。/);
  assert.match(deepseek.textContent, /每 1000 次成功请求约 5 元，从 DeepSeek 账户余额扣/);
  assert.equal(byLabel(root, toggle).getAttribute('aria-checked'), 'false');
  assert.equal(byLabel(root, keyLabel).value, '');
  assert.equal(byLabel(root, keyLabel).type, 'password');
  await click(root, toggle);
  await click(root, '保存联网搜索设置');
  assert.deepEqual(payloads(requests, 'PUT'), [{ providers: { deepseek: { enabled: true } } }]);
  assert.equal(byLabel(root, toggle).getAttribute('aria-checked'), 'true');
  await click(root, `测试 ${name}`);
  assert.match(deepseek.textContent, /连接正常，搜到 2 条结果。/);
  await change(root, keyLabel, ' synthetic-deepseek ');
  await click(root, `测试 ${name}`);
  assert.deepEqual(payloads(requests, 'POST'), [
    { provider: 'deepseek' }, { provider: 'deepseek', api_key: 'synthetic-deepseek' },
  ]);
});

test('unknown key sources and provider IDs display as unconfigured', async (t) => {
  const [searxng, ...rest] = wireConfig.providers;
  const futureProvider = wireProvider('constructor', 'Future Search', { key_source: 'saved', has_key: true });
  const providers = [{ ...searxng, key_source: 'not_yet_known' }, futureProvider, ...rest];
  const requests = mockSearch(t, (method) => method === 'PUT'
    ? { ...wireConfig, providers: [futureProvider, providers[0], ...rest] } : { ...wireConfig, providers });
  const root = await renderCard(t);
  const unknown = row(root, 'Future Search');
  const known = row(root, 'SearXNG');
  const statuses = (item) => all(item, (node) => node.getAttribute('class') === 'providerStatus').map((node) => node.textContent);
  assert.deepEqual(statuses(unknown), ['未配置']);
  assert.equal(all(unknown, (node) => ['BUTTON', 'INPUT'].includes(node.tagName)).length, 0);
  assert.deepEqual(statuses(known), ['未配置']);
  assert.equal(byLabel(root, '测试 SearXNG').disabled, false);
  await click(root, '下移 SearXNG');
  await click(root, '保存联网搜索设置');
  assert.deepEqual(payloads(requests, 'PUT'), [{ order: ['constructor', 'searxng', ...rest.map(({ id }) => id)] }]);
});

test('request failures mask reflected draft credentials and allow a failed save to be retried', async (t) => {
  const secret = 'synthetic-reflected';
  let saves = 0;
  const requests = mockSearch(t, (method) => {
    if (method === 'GET' || (method === 'PUT' && ++saves === 2)) return wireConfig;
    return Response.json({ detail: `请求失败 ${secret}` }, { status: 422 });
  });
  const root = await renderCard(t);
  await change(root, 'Exa API 密钥', secret);
  await click(root, '测试 Exa');
  assert.match(row(root, 'Exa').textContent, /搜索请求失败，请检查配置后重试。/);
  await click(root, '保存联网搜索设置');
  assert.doesNotMatch(root.textContent, new RegExp(secret));
  assert.equal(byLabel(root, 'Exa API 密钥').value, secret);
  await click(root, '保存联网搜索设置');
  assert.deepEqual(payloads(requests, 'PUT'), [
    { providers: { exa: { api_key: secret } } }, { providers: { exa: { api_key: secret } } },
  ]);
  assert.equal(byLabel(root, 'Exa API 密钥').value, '');
});

test('error filtering starts at eight characters after trimming the draft key', async (t) => {
  mockSearch(t, (method, payload) => method === 'GET' ? wireConfig
    : Response.json({ detail: `验证码 ${payload.api_key} 无效。` }, { status: 422 }));
  const root = await renderCard(t);
  const exa = row(root, 'Exa');
  await change(root, 'Exa API 密钥', ' 1234567 ');
  await click(root, '测试 Exa');
  assert.match(exa.textContent, /验证码 1234567 无效。/);
  await change(root, 'Exa API 密钥', ' 12345678 ');
  await click(root, '测试 Exa');
  assert.match(exa.textContent, /搜索请求失败，请检查配置后重试。/);
  assert.doesNotMatch(exa.textContent, /12345678/);
});

test('English covers the card copy and the inputs and buttons have accessible names', async (t) => {
  mockSearch(t, () => wireConfig);
  const root = await renderCard(t, 'en');
  assert.match(root.textContent, /Enabled sources are used in order/);
  assert.match(root.textContent, /problem search queries all enabled sources in parallel/);
  assert.match(root.textContent, /Each test uses one search from your quota/);
  assert.match(root.textContent, /From environment/);
  assert.match(root.textContent, /Configured/);
  assert.match(root.textContent, /No key required/);
  const deepseek = row(root, 'DeepSeek Search');
  assert.match(deepseek.textContent, /Finds Chinese-language materials and scores source authority/);
  assert.match(deepseek.textContent, /Can use the DeepSeek key from the model library/);
  assert.match(deepseek.textContent, /Enable DeepSeek Search to use the model library key/);
  assert.match(deepseek.textContent, /About ¥5 per 1,000 successful requests, charged to your DeepSeek account balance/);
  await change(root, 'SearXNG server URL', '');
  assert.match(row(root, 'SearXNG').textContent, /Enter the server URL before testing/);
  byLabel(root, 'Move SearXNG down');
  byLabel(root, 'SearXNG server URL');
  byLabel(root, 'Test SearXNG');
  byLabel(root, 'Test Volcano Engine');
  byLabel(root, 'Bocha API key');
  for (const control of all(root, (node) => ['BUTTON', 'INPUT'].includes(node.tagName))) {
    assert.ok(control.getAttribute('aria-label'));
  }
  const code = fs.readFileSync(path.join(src, cardPath), 'utf8');
  const strings = [...code.matchAll(/"([^"\r\n]*[\u3400-\u9fff][^"\r\n]*)"/g)].map((match) => match[1]);
  for (const text of strings) assert.notEqual(translatePhrase('en', text, { name: 'Exa', count: 3 }), text, text);
  const css = fs.readFileSync(path.join(src, 'components/settings/SearchKeyCard.module.css'), 'utf8');
  assert.match(css, /prefers-reduced-motion: reduce[^]*\[role="switch"\][^]*transition: none/);
});

test('the busy test button keeps its label width and centers a static reduced-motion indicator', async (t) => {
  let finish;
  const response = new Promise((resolve) => { finish = resolve; });
  t.mock.method(globalThis, 'fetch', async (url) => new URL(url).pathname === '/api/search/test'
    ? response : Response.json(wireConfig));
  const root = await renderCard(t, 'en');
  const button = byLabel(root, 'Test Exa');
  assert.equal(button.textContent, 'Test');
  await click(root, 'Test Exa');
  assert.equal(button.textContent, 'Test');
  assert.equal(button.getAttribute('aria-busy'), 'true');
  assert.match(button.getAttribute('class'), /\btestAction\b/);
  await act(() => finish(Response.json({ status: 'ok', provider: 'exa', results: 1 })));
  assert.equal(button.getAttribute('aria-busy'), null);

  const css = fs.readFileSync(path.join(src, 'components/settings/SearchKeyCard.module.css'), 'utf8');
  assert.match(css, /\.testAction\[aria-busy="true"\] > span\s*\{\s*visibility: hidden/);
  assert.match(css, /\.testAction\[aria-busy="true"\] > svg\s*\{\s*position: absolute/);
  assert.match(css, /prefers-reduced-motion: reduce[^]*\.testAction\[aria-busy="true"\] > svg\s*\{\s*animation: none/);
});

test('SearXNG status reflects base_url, unconfigured providers lock enable toggle, and key reveal works', async (t) => {
  const providers = wireConfig.providers.map((provider) => provider.id === 'searxng'
    ? { ...provider, base_url: null } : provider);
  mockSearch(t, () => ({ ...wireConfig, providers }));
  const root = await renderCard(t);
  const statuses = (item) => all(item, (node) => node.getAttribute('class') === 'providerStatus').map((node) => node.textContent);

  assert.deepEqual(statuses(row(root, 'SearXNG')), ['未配置']);
  assert.equal(byLabel(root, '启用 SearXNG').disabled, true);
  assert.equal(byLabel(root, '启用 Tavily').disabled, true);

  await change(root, 'SearXNG 服务地址', 'http://127.0.0.1:8080');
  assert.equal(byLabel(root, '启用 SearXNG').disabled, false);

  const tavilyKey = byLabel(root, 'Tavily API 密钥');
  const reveal = byLabel(root, '显示 Tavily 密钥');
  assert.equal(reveal.disabled, true);
  await change(root, 'Tavily API 密钥', 'synthetic-reveal');
  assert.equal(byLabel(root, '启用 Tavily').disabled, false);
  assert.equal(byLabel(root, '显示 Tavily 密钥').disabled, false);
  await click(root, '显示 Tavily 密钥');
  assert.equal(tavilyKey.type, 'text');
  await click(root, '隐藏 Tavily 密钥');
  assert.equal(tavilyKey.type, 'password');
  await change(root, 'Tavily API 密钥', '');
  assert.equal(byLabel(root, '启用 Tavily').disabled, true);
  assert.equal(byLabel(root, '显示 Tavily 密钥').disabled, true);
});
