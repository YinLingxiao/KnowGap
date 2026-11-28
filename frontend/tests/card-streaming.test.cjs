const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const ts = require('typescript');
const React = require('react');
const { renderToStaticMarkup } = require('react-dom/server');

const src = path.resolve(__dirname, '../src');
const chat = 'components/chat';
const widgets = `${chat}/widgets`;
const classes = new Proxy({}, { get: (_, key) => key });
const phrase = (text, values = {}) => text.replace(/\{(\w+)\}/g, (_, key) => values[key] ?? key);

function loader(overrides = {}) {
  const cache = new Map();
  const stubs = {
    '@/components/LanguageProvider': { useI18n: () => ({ tx: phrase, t: phrase, lang: 'zh' }) },
    '@/lib/api/http-client': {},
    '@/lib/api/vision-client': {},
    '@/lib/chat/api': {},
    '@/lib/chat/plan': {},
    '@/lib/chat/quizAttempts': { cachedQuizAttempt: () => null, subscribeQuizAttempts: () => () => {} },
    '@/lib/config': {},
    'next/dynamic': { default: () => () => null },
    [`${chat}/MemoryDrawer`]: { STATUS_KEY: { suspected: '待确认' } },
    'components/onboarding/coach': { OPEN_SPACE_PANEL_EVENT: 'knowgap:open-space-panel' },
    [`${widgets}/widgetEvents`]: { useWidgetScope: () => null },
    [`${widgets}/VisionBits`]: { useImageUrl: () => ({ url: '', failed: false }), RouteBadge: () => null },
    ...overrides,
  };
  function load(file) {
    if (cache.has(file)) return cache.get(file).exports;
    const filename = [file, `${file}.ts`, `${file}.tsx`].find((candidate) => fs.existsSync(path.join(src, candidate)));
    const code = ts.transpileModule(fs.readFileSync(path.join(src, filename), 'utf8'), {
      compilerOptions: { module: ts.ModuleKind.CommonJS, jsx: ts.JsxEmit.ReactJSX, target: ts.ScriptTarget.ES2022 },
    }).outputText;
    const module = { exports: {} };
    cache.set(file, module);
    const localRequire = (id) => {
      if (id.endsWith('.css')) return { default: classes };
      if (id in stubs) return stubs[id];
      let local;
      if (id.startsWith('@/')) local = id.slice(2);
      if (id.startsWith('.')) local = path.posix.normalize(path.posix.join(path.posix.dirname(filename), id));
      return local ? stubs[local] ?? load(local) : require(id);
    };
    new Function('module', 'exports', 'require', code)(module, module.exports, localRequire);
    return module.exports;
  }
  return load;
}

const load = loader();
const { widgetReserveHeight } = load(`${widgets}/widgetStreamModel`);
const h = React.createElement;

// Supply the DOM measurements and clocks while exercising the real shell's effects and JSX.
function shellHarness({ systemReduced = false, appReduced = false } = {}) {
  const slots = [];
  const frames = new Map();
  const timers = new Map();
  let observer;
  let slot;
  let dirty;
  let layout;
  let effects;
  let handle = 0;
  let now = 0;
  let props;
  let tree;
  const geometry = { content: 0, frame: 0 };
  const nodes = {
    inner: { getBoundingClientRect: () => ({ height: geometry.content }) },
    frame: { getBoundingClientRect: () => ({ height: geometry.frame }) },
  };
  function effect(callback, dependencies, queue) {
    const index = slot++;
    const previous = slots[index];
    if (previous && dependencies.every((value, i) => Object.is(previous.dependencies[i], value))) return;
    queue.push(() => {
      previous?.cleanup?.();
      slots[index] = { dependencies, cleanup: callback() };
    });
  }
  const fakeReact = {
    useState(initial) {
      const index = slot++;
      if (!(index in slots)) slots[index] = initial;
      return [slots[index], (update) => {
        const value = typeof update === 'function' ? update(slots[index]) : update;
        if (Object.is(value, slots[index])) return;
        slots[index] = value;
        dirty = true;
      }];
    },
    useRef(initial) {
      const index = slot++;
      return slots[index] ??= { current: initial };
    },
    useEffect: (callback, dependencies) => effect(callback, dependencies, effects),
    useLayoutEffect: (callback, dependencies) => effect(callback, dependencies, layout),
  };
  const { WidgetStream } = loader({ react: fakeReact })(`${widgets}/WidgetStream`);
  const original = Object.fromEntries(['window', 'document', 'getComputedStyle', 'ResizeObserver'].map((key) => [key, globalThis[key]]));
  Object.assign(globalThis, {
    window: {
      matchMedia: () => ({ matches: systemReduced }),
      requestAnimationFrame: (callback) => { frames.set(++handle, callback); return handle; },
      cancelAnimationFrame: (id) => frames.delete(id),
      setTimeout: (callback, duration) => { timers.set(++handle, { callback, at: now + duration }); return handle; },
      clearTimeout: (id) => timers.delete(id),
    },
    document: { documentElement: { dataset: { motion: appReduced ? 'reduced' : undefined } } },
    getComputedStyle: () => ({ transitionDuration: '0.22s', getPropertyValue: () => '160ms' }),
    ResizeObserver: class {
      constructor(callback) { this.callback = callback; }
      observe() { observer = this; }
      disconnect() { if (observer === this) observer = undefined; }
    },
  });
  function render(nextProps = props) {
    props = nextProps;
    do {
      slot = 0;
      dirty = false;
      layout = [];
      effects = [];
      tree = WidgetStream(props);
      if (tree) {
        tree.props.ref.current = nodes.frame;
        tree.props.children.props.ref.current = nodes.inner;
      }
      layout.forEach((run) => run());
      effects.forEach((run) => run());
    } while (dirty);
    return tree?.props;
  }
  return {
    render, geometry,
    paint() {
      const callbacks = [...frames.values()];
      frames.clear();
      callbacks.forEach((run) => run());
      return render();
    },
    resize(height) {
      geometry.content = height;
      observer?.callback();
      return render();
    },
    tick(ms) {
      now += ms;
      for (const [id, timer] of timers) {
        if (timer.at > now) continue;
        timers.delete(id);
        timer.callback();
      }
      return render();
    },
    close() {
      for (const [key, value] of Object.entries(original)) {
        if (value === undefined) delete globalThis[key];
        else globalThis[key] = value;
      }
    },
  };
}

test('a widget with an atomic result still paints skeleton, blocks and then one confirmation', () => {
  const shell = shellHarness();
  const children = h('section', null, h('p', { 'data-widget-block': '' }, 'First block'));
  try {
    const props = { type: 'run_code', live: true, ready: false, children };
    let frame = shell.render(props);
    assert.equal(frame['data-widget-phase'], 'skeleton');
    assert.equal(frame['aria-busy'], true);
    assert.notEqual(frame.children.props.children, children);
    frame = shell.render({ ...props, live: false, ready: true });
    assert.equal(shell.paint()['data-widget-phase'], 'skeleton', 'even a batched result leaves one paint for the skeleton');
    frame = shell.paint();
    assert.equal(frame['data-widget-phase'], 'revealing');
    assert.equal(frame.children.props.children, children);
    assert.equal(frame['data-widget-confirmed'], undefined);
    assert.equal(shell.tick(159)['data-widget-phase'], 'revealing');
    frame = shell.tick(1);
    assert.equal(frame['data-widget-phase'], 'complete');
    assert.equal(frame['data-widget-confirmed'], '');
    assert.equal(frame['aria-busy'], undefined);
    assert.equal(shell.paint()['data-widget-phase'], 'complete');
  } finally {
    shell.close();
  }
});

test('the reserve follows widget type, preserves its high-water mark and returns to natural height', () => {
  const shell = shellHarness();
  const children = h('section');
  try {
    const props = { live: true, ready: false, children };
    assert.equal(shell.render(props).style.height, widgetReserveHeight());
    const typed = { ...props, type: 'code_playground' };
    const estimate = widgetReserveHeight(typed.type);
    assert.ok(estimate > widgetReserveHeight('generate_cheatsheet'));
    assert.equal(shell.render(typed).style.height, estimate);
    shell.render({ ...typed, ready: true });
    shell.paint();
    shell.paint();
    assert.equal(shell.resize(200).style.height, estimate);
    assert.equal(shell.resize(572.2).style.height, 573);
    assert.equal(shell.resize(412).style.height, 573);
    shell.geometry.frame = 573;
    shell.render({ ...typed, ready: true, live: false });
    assert.equal(shell.tick(160).style.height, 412, 'hold the measured height while it transitions');
    assert.equal(shell.tick(219).style.height, 412);
    assert.equal(shell.tick(1).style, undefined, 'give layout back to the content after settling');
  } finally {
    shell.close();
  }
});

test('an abandoned skeleton collapses smoothly without a confirmation', () => {
  const shell = shellHarness();
  try {
    const props = { type: 'run_code', live: true, ready: false };
    shell.geometry.frame = widgetReserveHeight(props.type);
    assert.equal(shell.render(props)['data-widget-phase'], 'skeleton');
    shell.render({ ...props, live: false });
    shell.paint();
    const frame = shell.paint();
    assert.equal(frame.style.height, 0);
    assert.equal(frame['data-widget-confirmed'], undefined);
    assert.equal(shell.tick(220), undefined);
  } finally {
    shell.close();
  }
});

for (const preference of ['systemReduced', 'appReduced']) {
  test(`reduced motion via ${preference} skips animation waits and frees natural height`, () => {
    const shell = shellHarness({ [preference]: true });
    try {
      const props = { type: 'gap', live: true, ready: true, inert: true, children: h('section') };
      shell.render(props);
      shell.paint();
      assert.equal(shell.paint().children.props.inert, true);
      shell.resize(190);
      shell.render({ ...props, live: false, inert: false });
      shell.paint();
      const frame = shell.paint();
      assert.equal(frame['data-widget-phase'], 'complete');
      assert.equal(frame.style, undefined);
      assert.equal(frame.children.props.inert, false);
    } finally {
      shell.close();
    }
  });
}

test('the CSS uses existing tokens and disables both animation and height transitions for reduced motion', () => {
  const css = fs.readFileSync(path.join(src, widgets, 'WidgetStream.module.css'), 'utf8');
  assert.match(css, /transition: height var\(--t-ui\) var\(--ease-out\)/);
  assert.match(css, /animation: widget-block-in var\(--t-hover\) var\(--ease-out\)/);
  assert.match(css, /animation: widget-confirm var\(--t-ui\) var\(--ease-out\)/);
  assert.match(css, /@media \(prefers-reduced-motion: reduce\) \{\s*[^}]+transition: none;[^}]+\}[\s\S]*?animation: none;/);
  assert.match(css, /html\[data-motion="reduced"\][^\n]+transition: none;[\s\S]*?html\[data-motion="reduced"\][^\n]+animation: none;/);
});

test('the seven JSON widgets hand meaningful blocks to the shared shell', () => {
  const probe = loader({ [`${widgets}/WidgetStream`]: {
    WidgetStream: ({ type, ready, inert, children }) => h('div', { 'data-stream-type': type, inert }, ready && children),
  } });
  const { LearningWidget, WidgetLiveContext } = probe(`${chat}/LearningWidget`);
  const { MemoriesByIdContext } = probe(`${widgets}/memoryContext`);
  const memories = { m1: { topic: 'Stack', status: 'suspected', summary: 'First in', evidence: [
    { messageId: 'e1', quote: 'First out', source: 'message_quote' },
  ] } };
  const examples = [
    [{ type: 'step_simulator', steps: [{ label: 'Step A', detail: 'The state', state: [{ key: 'top', value: 'B' }] }] }, /The state/],
    [{ type: 'comparison_matrix', title: 'Containers', columns: ['Stack', 'Queue'], rows: [{ dimension: 'Order', values: ['LIFO', 'FIFO'] }] }, /<tr[^>]*data-widget-block/],
    [{ type: 'micro_quiz', question: 'Which one?', options: ['A', 'B'] }, /Which one\?/],
    [{ type: 'code_playground', title: 'Square', instructions: 'Find its square', starter_code: 'print(n*n)' }, /print\(n\*n\)/],
    [{ type: 'gap', memoryId: 'm1', note: 'Compare the two' }, /First out/],
    [{ type: 'image_annotator', annotations: [{ bbox: [0, 0, 420, 420], note: 'Look here' }] }, /Look here/],
    [{ type: 'circuit_netlist', branches: [{ id: 'R1', element: 'R', from: 'A', to: 'B' }] }, /<tr[^>]*data-widget-block/],
  ];
  for (const [data, expected] of examples) {
    const html = renderToStaticMarkup(h(MemoriesByIdContext.Provider, { value: memories },
      h(WidgetLiveContext.Provider, { value: true }, h(LearningWidget, { rawCode: JSON.stringify(data).slice(0, -1) }))));
    assert.match(html, new RegExp(`data-stream-type="${data.type}"`));
    assert.match(html, /inert=""/);
    assert.match(html, expected);
    assert.ok((html.match(/data-widget-block/g) || []).length >= 2, data.type);
  }
});

test('an incomplete JSON escape leaves the previously revealed blocks in place', () => {
  const refs = [];
  let index;
  let effects;
  const clientReact = {
    ...React,
    useContext: () => true,
    useState: (value) => [value, () => {}],
    useMemo: (read) => read(),
    useCallback: (callback) => callback,
    useRef: (value) => refs[index++] ??= { current: value },
    useLayoutEffect: (effect) => effects.push(effect),
  };
  const probe = loader({ react: clientReact });
  const { parsePartialWidgetJson } = probe('lib/chat/widgetJson');
  const { LearningWidget } = probe(`${chat}/LearningWidget`);
  function update(rawCode) {
    index = 0;
    effects = [];
    const shell = LearningWidget({ rawCode });
    effects.forEach((run) => run());
    return shell.props.children.props.children.props.children[0].props.data;
  }
  const before = '{"type":"code_playground","title":"Square"';
  const incompleteEscape = before + ',"instructions":"\\u00';
  assert.equal(parsePartialWidgetJson(incompleteEscape), null);
  assert.equal(update(before).title, 'Square');
  assert.equal(update(incompleteEscape).title, 'Square');
  assert.equal(update(incompleteEscape + '41"').instructions, 'A');
});

test('a cold editor keeps the streamed task and source visible until the editor mounts', () => {
  const probe = loader({ [`${widgets}/WidgetStream`]: {
    WidgetStream: ({ settled, children }) => h('div', { 'data-settled': settled }, children),
  } });
  const { LearningWidget, WidgetLiveContext } = probe(`${chat}/LearningWidget`);
  const data = { type: 'code_playground', title: 'Square', instructions: 'Print the square', starter_code: 'print(n*n)' };
  const html = renderToStaticMarkup(h(WidgetLiveContext.Provider, { value: true },
    h(LearningWidget, { rawCode: JSON.stringify(data) })));
  assert.match(html, /data-settled="false"/);
  assert.match(html, /Print the square/);
  assert.match(html, /print\(n\*n\)/);
});

test('a partial HTML visual reveals only its finished title and never mounts the iframe', () => {
  const probe = loader({ [`${widgets}/WidgetStream`]: {
    WidgetStream: ({ type, ready, children }) => h('div', { 'data-stream-type': type }, ready && children),
  } });
  const { WidgetLiveContext } = probe(`${chat}/LearningWidget`);
  const { VisualCard } = probe(`${widgets}/VisualCard`);
  const render = (rawCode) => renderToStaticMarkup(h(WidgetLiveContext.Provider, { value: true }, h(VisualCard, { rawCode })));
  assert.doesNotMatch(render('<h3>Half'), /Half/);
  const titled = render('<h3>Graph title</h3><script>/* unfinished');
  assert.match(titled, /data-stream-type="visual"/);
  assert.match(titled, /data-widget-block="">Graph title/);
  assert.doesNotMatch(titled, /<iframe/);
});

test('every existing tool card uses the shell and keeps its typed or generic route', () => {
  const { ToolResultWidget, hasToolResultWidget } = load(`${chat}/ToolResultCards`);
  const code = { code: 'print(9)', stdout: '9', stderr: '', message: '', language: 'python',
    status: 'ok', ok: true, exit_code: 0, timed_out: false };
  const sheet = { subject_id: 's1', subject: { name: 'Math' }, stats: {}, sections: {}, markdown: 'Math', degraded: false };
  const tools = [
    ['run_code', code, /print\(9\)/],
    ['generate_cheatsheet', sheet, /Math/],
    ['web_search', { status: 'ok', results: [{ title: 'First result', url: 'https://example.org/' }] }, /First result/],
    ['agenda_add', { tasks: [{ title: 'Review' }] }, /Review/],
    ['agenda_update', { updated: { title: 'Review', status: 'done' } }, /Review/],
  ];
  for (const [name, output, expected] of tools) {
    const call = { id: name, name, arguments: '{}', output: '', ok: true };
    assert.equal(hasToolResultWidget(call, true, 's1'), true);
    const running = renderToStaticMarkup(h(ToolResultWidget, { call, live: true, subjectId: 's1' }));
    assert.match(running, /data-widget-phase="skeleton"/);
    const result = { ...call, output: JSON.stringify(output) };
    const html = renderToStaticMarkup(h(ToolResultWidget, { call: result, live: false, subjectId: 's1' }));
    assert.match(html, /data-widget-phase="static"/);
    assert.match(html, expected);
    assert.match(html, /data-widget-block/);
    assert.doesNotMatch(html, /data-widget-confirmed/);
  }
  assert.equal(hasToolResultWidget({ name: 'run_code', output: 'denied' }, true, 's1'), false);
  assert.equal(renderToStaticMarkup(h(ToolResultWidget, { call: { name: 'run_code', output: 'denied' } })), '');
  assert.equal(renderToStaticMarkup(h(ToolResultWidget, { call: { name: 'generate_cheatsheet', output: '' }, live: true })), '');
  assert.equal(hasToolResultWidget({ name: 'generate_cheatsheet', output: JSON.stringify(sheet) }, false, 'other'), false);
  assert.equal(hasToolResultWidget({ name: 'agenda_list', output: '{}' }, true, 's1'), false);
});
