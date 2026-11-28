// 资料库文件夹：客户端请求形状与纯树计算。
const { test, after } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const ts = require('typescript');

const src = path.join(__dirname, '../src');
const originalFetch = global.fetch;
after(() => { global.fetch = originalFetch; });

const cache = new Map();
function load(file) {
  file = file.replaceAll('\\', '/');
  if (cache.has(file)) return cache.get(file);
  const code = ts.transpileModule(fs.readFileSync(path.join(src, file), 'utf8'), {
    fileName: file,
    compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2020, jsx: ts.JsxEmit.ReactJSX },
  }).outputText;
  const mod = { exports: {} };
  cache.set(file, mod.exports);
  new Function('module', 'exports', 'require', code)(mod, mod.exports, (id) => {
    if (id.endsWith('.css')) return { default: {} };
    if (id.startsWith('.') || id.startsWith('@/')) {
      const source = id.startsWith('@/') ? id.slice(2) : path.posix.join(path.posix.dirname(file), id);
      const candidate = [source + '.ts', source + '.tsx', source]
        .find((item) => fs.existsSync(path.join(src, item)));
      if (!candidate) throw new Error(`Cannot load ${id} from ${file}`);
      return load(candidate);
    }
    return require(id);
  });
  return mod.exports;
}

const { createMaterialClient } = load('lib/api/material-client.ts');
const { folderChildren, folderPath, folderDescendants, countMaterialsInSubtree, folderSubtreeHeight }
  = load('lib/materials/folders.ts');

const wireMaterial = (overrides = {}) => ({
  id: 'm1', title: 'notes.txt', kind: 'txt', page_count: 0, chunk_count: 1,
  created_at: '2026-01-01', subject_id: 's1', folder_id: 'f1', size_bytes: 4, ...overrides,
});
const wireFolder = (overrides = {}) => ({
  id: 'f1', name: 'Lectures', parentId: null, subjectId: 's1', createdAt: '2026-01-01', ...overrides,
});

function recordFetch(respond) {
  const requests = [];
  global.fetch = async (url, options = {}) => {
    requests.push({ url: String(url), method: options.method ?? 'GET', body: options.body, signal: options.signal });
    return respond(url, options);
  };
  return requests;
}

test('folder queries keep the scope explicit and map camelCase fields', async () => {
  const requests = recordFetch(() => Response.json([wireFolder()]));
  const client = createMaterialClient('http://local.test');
  const spaceFolders = await client.folders({ subjectId: 's/1' });
  const generalFolders = await client.folders({ general: true });
  assert.deepEqual(requests.map((item) => item.url), [
    'http://local.test/api/materials/folders?subject_id=s%2F1',
    'http://local.test/api/materials/folders?general=true',
  ]);
  assert.deepEqual(spaceFolders[0], {
    id: 'f1', name: 'Lectures', parentId: null, subjectId: 's1', createdAt: '2026-01-01',
  });
  assert.equal(generalFolders.length, 1);
});

test('folder create, rename, move and delete use snake_case wire fields', async () => {
  const requests = recordFetch((url, options) => {
    if (options.method === 'DELETE') return new Response(null, { status: 204 });
    return Response.json(wireFolder({ name: 'Renamed', parentId: 'f0' }));
  });
  const client = createMaterialClient('http://local.test');
  await client.createFolder({ name: 'Lectures', subjectId: 's1', parentId: 'f0' });
  await client.updateFolder('f/1', { name: 'Renamed' });
  await client.updateFolder('f/1', { parentId: null });
  await client.deleteFolder('f/1', 'all');
  assert.deepEqual(requests.map(({ url, method, body }) => [url, method, body && JSON.parse(body)]), [
    ['http://local.test/api/materials/folders', 'POST', { name: 'Lectures', subject_id: 's1', parent_id: 'f0' }],
    ['http://local.test/api/materials/folders/f%2F1', 'PATCH', { name: 'Renamed' }],
    ['http://local.test/api/materials/folders/f%2F1', 'PATCH', { parent_id: null }],
    ['http://local.test/api/materials/folders/f%2F1?mode=all', 'DELETE', undefined],
  ]);
});

test('material move omits folder_id when the caller keeps the legacy behaviour', async () => {
  const requests = recordFetch((url, options) => Response.json(
    wireMaterial({ subject_id: JSON.parse(options.body).subject_id, folder_id: null })));
  const client = createMaterialClient('http://local.test');
  await client.move('m/1', 's2');
  await client.move('m/1', 's2', null);
  await client.move('m/1', 's2', 'f9');
  assert.deepEqual(requests.map((item) => JSON.parse(item.body)), [
    { subject_id: 's2' },
    { subject_id: 's2', folder_id: null },
    { subject_id: 's2', folder_id: 'f9' },
  ]);
});

test('batch move sends one transaction payload and maps the counts', async () => {
  const requests = recordFetch(() => Response.json({ materials: 2, folders: 1 }));
  const client = createMaterialClient('http://local.test');
  const result = await client.batchMove({
    materialIds: ['m1', 'm2'], folderIds: ['f1'], subjectId: 's1', folderId: 'f2',
  });
  assert.deepEqual(result, { materials: 2, folders: 1 });
  assert.deepEqual(JSON.parse(requests[0].body), {
    material_ids: ['m1', 'm2'], folder_ids: ['f1'], subject_id: 's1', folder_id: 'f2',
  });
});

test('upload puts folder_id in the query and keeps signal as the third argument', async () => {
  const requests = recordFetch(() => Response.json(wireMaterial()));
  const client = createMaterialClient('http://local.test');
  const controller = new AbortController();
  controller.abort();
  const file = new File(['quicksort'], 'notes.txt', { type: 'text/plain' });
  await client.upload(file, 's1', controller.signal, 'f1');
  await client.upload(file, undefined, undefined, 'general-folder');
  assert.deepEqual(requests.map((item) => new URL(item.url).pathname + new URL(item.url).search), [
    '/api/materials?subject_id=s1&folder_id=f1',
    '/api/materials?folder_id=general-folder',
  ]);
  assert.equal(requests[0].signal.aborted, true);
});

test('a material list response exposes folderId in the view model', async () => {
  recordFetch(() => Response.json([wireMaterial({ folder_id: 'f7' })]));
  const client = createMaterialClient('http://local.test');
  const [material] = await client.list({ subjectId: 's1' });
  assert.equal(material.folderId, 'f7');
  assert.equal(material.subjectId, 's1');
});

test('tree helpers build breadcrumbs, descendants, depth and subtree material counts', () => {
  const folders = [
    wireFolder({ id: 'root', name: 'Root', parentId: null }),
    wireFolder({ id: 'mid', name: 'Mid', parentId: 'root' }),
    wireFolder({ id: 'leaf', name: 'Leaf', parentId: 'mid' }),
    wireFolder({ id: 'other', name: 'Other', parentId: null }),
  ].map(({ createdAt, ...folder }) => ({ ...folder, createdAt }));
  assert.deepEqual(folderPath(folders, 'leaf').map((folder) => folder.id), ['root', 'mid', 'leaf']);
  assert.deepEqual(folderPath(folders, null), []);
  assert.deepEqual([...folderDescendants(folders, 'root')].sort(), ['leaf', 'mid', 'root']);
  assert.equal(folderSubtreeHeight(folders, 'root'), 3);
  assert.deepEqual(folderChildren(folders, null).map((folder) => folder.id).sort(), ['other', 'root']);
  const materials = [
    { id: 'm1', folderId: 'root' }, { id: 'm2', folderId: 'leaf' }, { id: 'm3', folderId: null },
  ];
  assert.equal(countMaterialsInSubtree(folders, materials, 'root'), 2);
  assert.equal(countMaterialsInSubtree(folders, materials, 'other'), 0);
});
