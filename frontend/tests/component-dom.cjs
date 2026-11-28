const { act: reactAct } = require("react");

const act = (run) => reactAct(async () => { await run(); });

class Node {
  constructor(nodeType, nodeName, ownerDocument) {
    this.nodeType = nodeType;
    this.nodeName = nodeName;
    this.ownerDocument = ownerDocument;
    this.parentNode = null;
    this.childNodes = [];
    this.listeners = new Map();
  }

  appendChild(child) { return this.insertBefore(child, null); }

  insertBefore(child, before) {
    if (child.parentNode) child.parentNode.removeChild(child);
    const index = before ? this.childNodes.indexOf(before) : this.childNodes.length;
    this.childNodes.splice(index, 0, child);
    child.parentNode = this;
    return child;
  }

  removeChild(child) {
    this.childNodes.splice(this.childNodes.indexOf(child), 1);
    child.parentNode = null;
    return child;
  }

  get firstChild() { return this.childNodes[0] ?? null; }
  get lastChild() { return this.childNodes.at(-1) ?? null; }
  get textContent() { return this.childNodes.map((child) => child.textContent).join(""); }
  set textContent(value) {
    while (this.firstChild) this.removeChild(this.firstChild);
    if (value !== "") this.appendChild(this.ownerDocument.createTextNode(value));
  }

  addEventListener(type, handler, capture) {
    const key = `${type}:${capture === true}`;
    if (!this.listeners.has(key)) this.listeners.set(key, new Set());
    this.listeners.get(key).add(handler);
  }

  removeEventListener(type, handler, capture) {
    this.listeners.get(`${type}:${capture === true}`)?.delete(handler);
  }

  dispatchEvent(event) {
    const path = [];
    for (let node = this; node; node = node.parentNode) path.push(node);
    Object.defineProperty(event, "target", { value: this, configurable: true });
    const notify = (nodes, capture) => {
      for (const node of nodes) {
        if (event.cancelBubble) break;
        for (const listener of node.listeners.get(`${event.type}:${capture}`) ?? []) listener.call(node, event);
      }
    };
    notify(path.toReversed(), true);
    notify(event.bubbles ? path : [this], false);
    return !event.defaultPrevented;
  }

  // React 的 radio 状态恢复会从最外层节点调用 querySelectorAll；这里只支持测试用到的属性选择器。
  querySelectorAll(selector) {
    const tag = /^([a-z0-9]+)/i.exec(selector)?.[1]?.toUpperCase();
    const name = /\[name="([^"]*)"\]/.exec(selector)?.[1];
    const type = /\[type="([^"]*)"\]/.exec(selector)?.[1];
    return all(this, (node) => node.nodeType === 1
      && (!tag || node.tagName === tag)
      && (name === undefined || node.getAttribute("name") === name)
      && (type === undefined || node.getAttribute("type") === type));
  }
}

class Element extends Node {
  constructor(tag, document, namespace = "http://www.w3.org/1999/xhtml") {
    super(1, tag.toUpperCase(), document);
    this.tagName = this.nodeName;
    this.namespaceURI = namespace;
    this.attributes = new Map();
    this.style = { setProperty(name, value) { this[name] = value; } };
    this.disabled = false;
  }

  setAttribute(name, value) {
    this.attributes.set(name, String(value));
    if (name === "disabled") this.disabled = true;
  }

  setAttributeNS(_namespace, name, value) { this.setAttribute(name, value); }
  getAttribute(name) { return this.attributes.get(name) ?? null; }
  removeAttribute(name) {
    this.attributes.delete(name);
    if (name === "disabled") this.disabled = false;
  }
  removeAttributeNS(_namespace, name) { this.removeAttribute(name); }
  get type() { return this.getAttribute("type") ?? "text"; }
  set type(value) { this.setAttribute("type", value); }
  get value() { return this.inputValue ?? this.getAttribute("value") ?? this.textContent; }
  set value(value) { this.inputValue = String(value); }
  get selectionStart() { return this.value.length; }
  get selectionEnd() { return this.value.length; }
  get options() { return all(this, (node) => node.tagName === "OPTION"); }

  focus() {
    const document = this.ownerDocument;
    if (document.activeElement === this) return;
    document.activeElement?.blur();
    document.activeElement = this;
    dispatch(this, "focusin");
  }

  blur() {
    const document = this.ownerDocument;
    if (document.activeElement !== this) return;
    document.activeElement = document.body;
    dispatch(this, "focusout");
  }
}

class Document extends Node {
  constructor() {
    super(9, "#document", null);
    this.documentElement = this.appendChild(this.createElement("html"));
    this.body = this.documentElement.appendChild(this.createElement("body"));
    this.activeElement = this.body;
    this.oninput = null;
  }

  createElement(tag) { return new Element(tag, this); }
  createElementNS(namespace, tag) { return new Element(tag, this, namespace); }
  createTextNode(value) {
    const node = new Node(3, "#text", this);
    Object.defineProperty(node, "textContent", {
      get() { return this.nodeValue; },
      set(text) { this.nodeValue = String(text); },
    });
    node.textContent = value;
    return node;
  }
}

function dispatch(node, type, fields = {}) {
  const event = Object.assign(new Event(type, { bubbles: true, cancelable: true }), fields);
  node.dispatchEvent(event);
}

function input(node, value) {
  // A user edit changes the DOM before React sees the input event.
  Object.getOwnPropertyDescriptor(Element.prototype, "value").set.call(node, value);
  dispatch(node, "input");
}

function all(node, predicate) {
  const descendants = node.childNodes.flatMap((child) => all(child, predicate));
  return node.nodeType === 1 && predicate(node) ? [node, ...descendants] : descendants;
}

async function mount(t, element) {
  const document = new Document();
  const window = Object.assign(new EventTarget(), {
    document, HTMLElement: Element, HTMLIFrameElement: class {},
    setTimeout, clearTimeout, matchMedia: () => Object.assign(new EventTarget(), { matches: false }),
  });
  document.defaultView = window;
  const storage = new Map();
  const localStorage = {
    getItem: (key) => storage.get(key) ?? null,
    setItem: (key, value) => storage.set(key, String(value)),
    removeItem: (key) => storage.delete(key),
  };
  const globals = { window, document, localStorage, IS_REACT_ACT_ENVIRONMENT: true };
  const previous = Object.getOwnPropertyDescriptors(globalThis);
  for (const [name, value] of Object.entries(globals)) {
    Object.defineProperty(globalThis, name, { configurable: true, writable: true, value });
  }
  const { createRoot } = require("react-dom/client");
  const container = document.body.appendChild(document.createElement("div"));
  const root = createRoot(container);
  t.after(async () => {
    try {
      await act(() => root.unmount());
    } finally {
      for (const name of Object.keys(globals)) {
        if (previous[name]) Object.defineProperty(globalThis, name, previous[name]);
        else delete globalThis[name];
      }
    }
  });
  await act(() => root.render(element));
  return container;
}

module.exports = { act, all, dispatch, input, mount };
