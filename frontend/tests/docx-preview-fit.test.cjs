const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const source = fs.readFileSync(path.join(__dirname, '../src/components/MaterialPreviewPanel.tsx'), 'utf8');

function extractFunction(name) {
  const marker = `function ${name}`;
  const start = source.indexOf(marker);
  assert.ok(start >= 0, `缺少 ${name}`);
  const open = source.indexOf('{', start);
  let depth = 0;
  for (let i = open; i < source.length; i++) {
    if (source[i] === '{') depth += 1;
    else if (source[i] === '}') {
      depth -= 1;
      if (depth === 0) return source.slice(start, i + 1);
    }
  }
  throw new Error(`未闭合 ${name}`);
}

const api = new Function(`${extractFunction('docxPreviewScale')}\n${extractFunction('fitDocxPages')}\nreturn { docxPreviewScale, fitDocxPages };`)();

function mount({ viewport, pages, bodyPadding = ['0px', '0px'], wrapperPadding = ['0px', '0px'] }) {
  const sections = pages.map((width) => ({
    offsetWidth: width,
    attrs: {},
    style: {},
    getAttribute(name) { return Object.prototype.hasOwnProperty.call(this.attrs, name) ? this.attrs[name] : null; },
    setAttribute(name, value) { this.attrs[name] = String(value); },
  }));
  const wrapper = {};
  global.document = {
    documentElement: { clientWidth: viewport },
    body: {},
    querySelectorAll(selector) { return selector === 'section.docx' ? sections : []; },
    querySelector(selector) { return selector === '.docx-wrapper' ? wrapper : null; },
  };
  global.getComputedStyle = (element) => {
    const [left, right] = element === wrapper ? wrapperPadding : bodyPadding;
    return { paddingLeft: left, paddingRight: right };
  };
  return sections;
}

test('docxPreviewScale：按可用宽度 / 页面宽度缩放，上限为 1', () => {
  assert.equal(api.docxPreviewScale(400, 800), 0.5);
  assert.equal(api.docxPreviewScale(800, 800), 1);
  assert.equal(api.docxPreviewScale(1200, 794), 1);
  assert.ok(Math.abs(api.docxPreviewScale(360, 794) - 360 / 794) < 1e-12);
  assert.equal(api.docxPreviewScale(0, 794), 1);
  assert.equal(api.docxPreviewScale(400, 0), 1);
  assert.equal(api.docxPreviewScale(-20, 794), 1);
  assert.equal(api.docxPreviewScale(400, -10), 1);
  assert.equal(api.docxPreviewScale(Number.NaN, 794), 1);
  assert.equal(api.docxPreviewScale(400, Number.NaN), 1);
  assert.equal(api.docxPreviewScale(Number.POSITIVE_INFINITY, 794), 1);
});

test('fitDocxPages：窄视口缩小每一页，宽视口保持 1，padding 从可用宽度扣除', () => {
  const narrow = mount({ viewport: 424, pages: [794, 794], bodyPadding: ['12px', '12px'] });
  api.fitDocxPages();
  const expected = (424 - 24) / 794;
  assert.ok(expected < 1);
  assert.equal(narrow[0].style.zoom, String(expected));
  assert.equal(narrow[1].style.zoom, String(expected));
  assert.equal(narrow[0].getAttribute('data-page-width'), '794');

  const wide = mount({ viewport: 1400, pages: [794], bodyPadding: ['12px', '12px'] });
  api.fitDocxPages();
  assert.equal(wide[0].style.zoom, '1');

  const padded = mount({
    viewport: 500,
    pages: [800],
    bodyPadding: ['10px', '10px'],
    wrapperPadding: ['5px', '15px'],
  });
  api.fitDocxPages();
  assert.equal(padded[0].style.zoom, String((500 - 20 - 20) / 800));
});

test('fitDocxPages：多页取最宽页，已记录的页宽不会被再次缩小', () => {
  const sections = mount({ viewport: 450, pages: [700, 900] });
  api.fitDocxPages();
  assert.equal(sections[0].style.zoom, String(450 / 900));
  assert.equal(sections[1].style.zoom, String(450 / 900));
  sections[0].offsetWidth = 450;
  sections[1].offsetWidth = 450;
  api.fitDocxPages();
  assert.equal(sections[0].style.zoom, String(450 / 900));
  assert.equal(sections[1].style.zoom, String(450 / 900));
  assert.equal(sections[1].getAttribute('data-page-width'), '900');
});

test('fitDocxPages：页面尚未布局时不写入缩放', () => {
  const sections = mount({ viewport: 400, pages: [0] });
  api.fitDocxPages();
  assert.equal(sections[0].style.zoom, undefined);
  assert.equal(sections[0].getAttribute('data-page-width'), null);
});

test('docx iframe 在渲染后和尺寸变化时适配，sandbox 不含 allow-same-origin', () => {
  assert.match(source, /window\.addEventListener\("resize", fitDocxPages\)/);
  assert.match(source, /new ResizeObserver\(fitDocxPages\)\.observe\(document\.documentElement\)/);
  assert.match(source, /fitDocxPages\(\);\s*locateCitation/);
  const sandboxes = [...source.matchAll(/sandbox="([^"]*)"/g)].map((match) => match[1]);
  assert.ok(sandboxes.includes('allow-scripts'));
  for (const value of sandboxes) assert.equal(value.includes('allow-same-origin'), false);
});
