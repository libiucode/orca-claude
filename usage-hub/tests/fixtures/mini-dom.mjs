// Minimal, dependency-free DOM for driving src/ui/* under node:test.
// Implements only what the dashboard uses: element tree, attributes, classList, dataset,
// style, events (with bubbling), focus, simple CSS selectors and an HTML parser for index.html.
// It deliberately has NO innerHTML setter: any accidental HTML parsing in the UI would throw.

const VOID = new Set(["area", "base", "br", "col", "embed", "hr", "img", "input", "link", "meta", "source", "track", "wbr"]);
const RAW = new Set(["script", "style"]);

export class Event {
  constructor(type, init = {}) {
    this.type = type;
    this.bubbles = init.bubbles !== false;
    this.defaultPrevented = false;
    this.propagationStopped = false;
    Object.assign(this, init);
  }
  preventDefault() {
    this.defaultPrevented = true;
  }
  stopPropagation() {
    this.propagationStopped = true;
  }
}

export class Node {
  constructor(doc) {
    this.ownerDocument = doc;
    this.parentNode = null;
    this.childNodes = [];
    this._listeners = new Map();
  }
  get firstChild() {
    return this.childNodes[0] || null;
  }
  get children() {
    return this.childNodes.filter((c) => c.nodeType === 1);
  }
  appendChild(c) {
    if (c.nodeType === 11) {
      for (const k of [...c.childNodes]) this.appendChild(k);
      return c;
    }
    if (c.parentNode) c.parentNode.removeChild(c);
    c.parentNode = this;
    this.childNodes.push(c);
    return c;
  }
  insertBefore(c, ref) {
    if (ref == null) return this.appendChild(c);
    if (c.nodeType === 11) {
      for (const k of [...c.childNodes]) this.insertBefore(k, ref);
      return c;
    }
    if (c.parentNode) c.parentNode.removeChild(c);
    const i = this.childNodes.indexOf(ref);
    if (i < 0) throw new Error("mini-dom: insertBefore reference is not a child");
    c.parentNode = this;
    this.childNodes.splice(i, 0, c);
    return c;
  }
  get nextSibling() {
    if (!this.parentNode) return null;
    const sib = this.parentNode.childNodes;
    return sib[sib.indexOf(this) + 1] || null;
  }
  get previousSibling() {
    if (!this.parentNode) return null;
    const sib = this.parentNode.childNodes;
    return sib[sib.indexOf(this) - 1] || null;
  }
  get isConnected() {
    let n = this;
    while (n.parentNode) n = n.parentNode;
    return n.nodeType === 9;
  }
  removeChild(c) {
    const i = this.childNodes.indexOf(c);
    if (i >= 0) this.childNodes.splice(i, 1);
    c.parentNode = null;
    return c;
  }
  remove() {
    if (this.parentNode) this.parentNode.removeChild(this);
  }
  append(...nodes) {
    for (const n of nodes) this.appendChild(typeof n === "string" ? this.ownerDocument.createTextNode(n) : n);
  }
  replaceChildren(...nodes) {
    for (const c of [...this.childNodes]) this.removeChild(c);
    this.append(...nodes);
  }
  contains(n) {
    for (let x = n; x; x = x.parentNode) if (x === this) return true;
    return false;
  }
  get textContent() {
    if (this.nodeType === 3) return this.data;
    return this.childNodes.map((c) => c.textContent).join("");
  }
  set textContent(v) {
    if (this.nodeType === 3) {
      this.data = String(v);
      return;
    }
    this.replaceChildren();
    if (v != null && v !== "") this.appendChild(this.ownerDocument.createTextNode(String(v)));
  }
  addEventListener(type, fn) {
    if (!this._listeners.has(type)) this._listeners.set(type, []);
    this._listeners.get(type).push(fn);
  }
  removeEventListener(type, fn) {
    const l = this._listeners.get(type);
    if (l) this._listeners.set(type, l.filter((f) => f !== fn));
  }
  dispatchEvent(ev) {
    if (!ev.target) ev.target = this;
    for (let n = this; n; n = n.parentNode) {
      ev.currentTarget = n;
      for (const fn of [...(n._listeners.get(ev.type) || [])]) fn.call(n, ev);
      if (!ev.bubbles || ev.propagationStopped) break;
    }
    return !ev.defaultPrevented;
  }
  /** Depth-first walk of element descendants. */
  *walk() {
    for (const c of this.childNodes) {
      if (c.nodeType === 1) {
        yield c;
        yield* c.walk();
      }
    }
  }
  querySelectorAll(sel) {
    const groups = parseSelector(sel);
    const out = [];
    for (const el of this.walk()) if (groups.some((g) => matchesChain(el, g, this))) out.push(el);
    return out;
  }
  querySelector(sel) {
    return this.querySelectorAll(sel)[0] || null;
  }
}

export class Text extends Node {
  constructor(doc, data) {
    super(doc);
    this.nodeType = 3;
    this.data = String(data);
  }
}

class ClassList {
  constructor(el) {
    this.el = el;
  }
  _get() {
    return (this.el.getAttribute("class") || "").split(/\s+/).filter(Boolean);
  }
  _set(list) {
    this.el.setAttribute("class", list.join(" "));
  }
  add(...c) {
    const l = this._get();
    for (const x of c) if (!l.includes(x)) l.push(x);
    this._set(l);
  }
  remove(...c) {
    this._set(this._get().filter((x) => !c.includes(x)));
  }
  contains(c) {
    return this._get().includes(c);
  }
  toggle(c, force) {
    const on = force ?? !this.contains(c);
    if (on) this.add(c);
    else this.remove(c);
    return on;
  }
}

function camelToData(k) {
  return `data-${k.replace(/[A-Z]/g, (m) => `-${m.toLowerCase()}`)}`;
}

export class Element extends Node {
  constructor(doc, tag, ns = "http://www.w3.org/1999/xhtml") {
    super(doc);
    this.nodeType = 1;
    this.namespaceURI = ns;
    this.localName = ns.endsWith("svg") ? tag : tag.toLowerCase();
    this.tagName = ns.endsWith("svg") ? tag : tag.toUpperCase();
    this._attrs = new Map();
    this.classList = new ClassList(this);
    const styleStore = {};
    this.style = new Proxy(styleStore, {
      get: (t, k) => (k === "setProperty" ? (p, v) => (t[p] = v) : k === "getPropertyValue" ? (p) => t[p] ?? "" : t[k] ?? ""),
      set: (t, k, v) => ((t[k] = String(v)), true),
    });
    this.dataset = new Proxy(
      {},
      {
        get: (_, k) => (typeof k === "string" ? this.getAttribute(camelToData(k)) ?? undefined : undefined),
        set: (_, k, v) => (this.setAttribute(camelToData(k), v), true),
        ownKeys: () => [...this._attrs.keys()].filter((a) => a.startsWith("data-")).map((a) => a.slice(5).replace(/-(\w)/g, (_, c) => c.toUpperCase())),
        getOwnPropertyDescriptor: () => ({ enumerable: true, configurable: true }),
      },
    );
    this._value = undefined;
    this._selected = undefined;
    this.clientWidth = 640;
    this.offsetWidth = 200;
  }
  setAttribute(k, v) {
    this._attrs.set(String(k), String(v));
  }
  getAttribute(k) {
    return this._attrs.has(k) ? this._attrs.get(k) : null;
  }
  hasAttribute(k) {
    return this._attrs.has(k);
  }
  removeAttribute(k) {
    this._attrs.delete(k);
  }
  get attributes() {
    return [...this._attrs].map(([name, value]) => ({ name, value }));
  }
  get id() {
    return this.getAttribute("id") || "";
  }
  set id(v) {
    this.setAttribute("id", v);
  }
  get className() {
    return this.getAttribute("class") || "";
  }
  set className(v) {
    this.setAttribute("class", v);
  }
  get hidden() {
    return this.hasAttribute("hidden");
  }
  set hidden(v) {
    if (v) this.setAttribute("hidden", "");
    else this.removeAttribute("hidden");
  }
  get disabled() {
    return this.hasAttribute("disabled");
  }
  set disabled(v) {
    if (v) this.setAttribute("disabled", "");
    else this.removeAttribute("disabled");
  }
  get tabIndex() {
    const v = this.getAttribute("tabindex");
    return v == null ? -1 : Number(v);
  }
  set tabIndex(v) {
    this.setAttribute("tabindex", String(v));
  }
  get title() {
    return this.getAttribute("title") || "";
  }
  set title(v) {
    this.setAttribute("title", v);
  }
  get href() {
    return this.getAttribute("href") || "";
  }
  set href(v) {
    this.setAttribute("href", v);
  }
  get selected() {
    return this._selected ?? this.hasAttribute("selected");
  }
  set selected(v) {
    if (this.parentNode && v) for (const o of this.parentNode.querySelectorAll("option")) o._selected = false;
    this._selected = Boolean(v);
  }
  get options() {
    return this.querySelectorAll("option");
  }
  get value() {
    if (this.localName === "select") {
      const opts = this.options;
      const sel = opts.find((o) => o.selected) || opts[0];
      return sel ? sel.value : "";
    }
    if (this.localName === "option") return this.getAttribute("value") ?? this.textContent;
    return this._value ?? this.getAttribute("value") ?? "";
  }
  set value(v) {
    if (this.localName === "select") {
      for (const o of this.options) o._selected = o.value === String(v);
      return;
    }
    this._value = String(v);
  }
  get viewBox() {
    const parts = (this.getAttribute("viewBox") || "0 0 0 0").split(/\s+/).map(Number);
    return { baseVal: { x: parts[0], y: parts[1], width: parts[2], height: parts[3] } };
  }
  getBoundingClientRect() {
    return { x: 0, y: 0, top: 0, left: 0, width: this.clientWidth, height: 300, right: this.clientWidth, bottom: 300 };
  }
  focus() {
    const doc = this.ownerDocument;
    const prev = doc.activeElement;
    if (prev === this) return;
    doc.activeElement = this;
    if (prev && prev !== doc.body) prev.dispatchEvent(new Event("blur", { bubbles: false }));
    this.dispatchEvent(new Event("focus", { bubbles: false }));
  }
  blur() {
    if (this.ownerDocument.activeElement === this) {
      this.ownerDocument.activeElement = this.ownerDocument.body;
      this.dispatchEvent(new Event("blur", { bubbles: false }));
    }
  }
  click() {
    if (this.disabled) return;
    this.dispatchEvent(new Event("click"));
    if (this.localName === "button" && (this.getAttribute("type") || "submit") === "submit") {
      let f = this.parentNode;
      while (f && f.localName !== "form") f = f.parentNode;
      if (f) f.dispatchEvent(new Event("submit", { submitter: this }));
    }
  }
  matches(sel) {
    return parseSelector(sel).some((g) => matchesChain(this, g, null));
  }
  closest(sel) {
    for (let n = this; n && n.nodeType === 1; n = n.parentNode) if (n.matches(sel)) return n;
    return null;
  }
  /** Not supported on purpose: the UI must never parse HTML strings. */
  set innerHTML(_) {
    throw new Error("innerHTML is forbidden in UsageHub UI (XSS guard)");
  }
  get innerHTML() {
    throw new Error("innerHTML is forbidden in UsageHub UI (XSS guard)");
  }
  insertAdjacentHTML() {
    throw new Error("insertAdjacentHTML is forbidden in UsageHub UI (XSS guard)");
  }
}

export class DocumentFragment extends Node {
  constructor(doc) {
    super(doc);
    this.nodeType = 11;
  }
}

export class Document extends Node {
  constructor() {
    super(null);
    this.ownerDocument = this;
    this.nodeType = 9;
    this.hidden = false;
    this.created = [];
    this.documentElement = this.createElement("html");
    this.appendChild(this.documentElement);
    this.body = this.createElement("body");
    this.head = this.createElement("head");
    this.activeElement = this.body;
  }
  createElement(tag) {
    const el = new Element(this, tag);
    this.created.push(el.localName);
    return el;
  }
  createElementNS(ns, tag) {
    const el = new Element(this, tag, ns);
    this.created.push(el.localName);
    return el;
  }
  createTextNode(t) {
    return new Text(this, t);
  }
  createDocumentFragment() {
    return new DocumentFragment(this);
  }
  getElementById(id) {
    for (const el of this.walk()) if (el.getAttribute("id") === id) return el;
    return null;
  }
}

// ---------- selectors: compound (tag.class#id[attr][attr="v"]) + descendant combinator ----------

function parseCompound(src) {
  const c = { tag: null, classes: [], id: null, attrs: [] };
  const re = /([a-zA-Z][\w-]*)|\.([\w-]+)|#([\w-]+)|\[([\w-]+)(?:([~^$*|]?=)"?([^"\]]*)"?)?\]/g;
  let m;
  let consumed = 0;
  while ((m = re.exec(src))) {
    consumed += m[0].length;
    if (m[1]) c.tag = m[1].toLowerCase();
    else if (m[2]) c.classes.push(m[2]);
    else if (m[3]) c.id = m[3];
    else c.attrs.push({ name: m[4], op: m[5] || null, value: m[6] });
  }
  if (consumed !== src.length) throw new Error(`mini-dom: unsupported selector "${src}"`);
  return c;
}

function parseSelector(sel) {
  return String(sel)
    .split(",")
    .map((g) => g.trim().split(/\s+/).filter(Boolean).map(parseCompound));
}

function matchCompound(el, c) {
  if (c.tag && el.localName.toLowerCase() !== c.tag) return false;
  if (c.id && el.getAttribute("id") !== c.id) return false;
  for (const k of c.classes) if (!el.classList.contains(k)) return false;
  for (const a of c.attrs) {
    const v = el.getAttribute(a.name);
    if (v == null) return false;
    if (a.op === "=" && v !== a.value) return false;
  }
  return true;
}

function matchesChain(el, chain, root) {
  if (!matchCompound(el, chain[chain.length - 1])) return false;
  let i = chain.length - 2;
  let n = el.parentNode;
  while (i >= 0 && n && n !== root && n.nodeType === 1) {
    if (matchCompound(n, chain[i])) i--;
    n = n.parentNode;
  }
  return i < 0;
}

// ---------- tiny HTML parser (for the trusted, static index.html only) ----------

export function parseInto(doc, parent, html) {
  const stack = [parent];
  const top = () => stack[stack.length - 1];
  const re = /<!--[\s\S]*?-->|<!doctype[^>]*>|<\/([a-zA-Z][\w-]*)\s*>|<([a-zA-Z][\w-]*)((?:\s+[^\s=/>]+(?:\s*=\s*(?:"[^"]*"|'[^']*'|[^\s>]+))?)*)\s*(\/?)>|([^<]+)/gi;
  let m;
  while ((m = re.exec(html))) {
    if (m[1]) {
      const tag = m[1].toLowerCase();
      for (let i = stack.length - 1; i > 0; i--) {
        if (stack[i].localName === tag) {
          stack.length = i;
          break;
        }
      }
    } else if (m[2]) {
      const tag = m[2].toLowerCase();
      const el = tag === "svg" || top().namespaceURI?.endsWith("svg") ? doc.createElementNS("http://www.w3.org/2000/svg", m[2]) : doc.createElement(tag);
      const attrRe = /([^\s=/>]+)(?:\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s>]+)))?/g;
      let a;
      while ((a = attrRe.exec(m[3] || ""))) el.setAttribute(a[1], a[2] ?? a[3] ?? a[4] ?? "");
      top().appendChild(el);
      if (RAW.has(tag)) {
        const end = html.toLowerCase().indexOf(`</${tag}>`, re.lastIndex);
        re.lastIndex = end < 0 ? html.length : end + tag.length + 3;
        continue;
      }
      if (!VOID.has(tag) && !m[4]) stack.push(el);
    } else if (m[5] != null) {
      const t = m[5];
      if (t.trim()) top().appendChild(doc.createTextNode(t.replace(/&amp;/g, "&").replace(/&lt;/g, "<").replace(/&gt;/g, ">").replace(/&quot;/g, '"')));
    }
  }
}

/** Build a document from index.html: copies <body> children under document.body. */
export function documentFromHtml(html) {
  const doc = new Document();
  const bodyMatch = /<body[^>]*>([\s\S]*)<\/body>/i.exec(html);
  doc.documentElement.appendChild(doc.head);
  doc.documentElement.appendChild(doc.body);
  parseInto(doc, doc.body, bodyMatch ? bodyMatch[1] : html);
  doc.created.length = 0; // only count elements created by the app at runtime
  return doc;
}

/** Install browser-ish globals. Returns a restore() function. */
export function installGlobals(doc, extra = {}) {
  const store = new Map();
  const listeners = new Map();
  const win = {
    addEventListener: (t, fn) => {
      if (!listeners.has(t)) listeners.set(t, []);
      listeners.get(t).push(fn);
    },
    removeEventListener() {},
    dispatch: (t) => (listeners.get(t) || []).forEach((fn) => fn(new Event(t))),
  };
  const g = {
    document: doc,
    window: win,
    Node,
    Event,
    localStorage: {
      getItem: (k) => (store.has(k) ? store.get(k) : null),
      setItem: (k, v) => store.set(k, String(v)),
      removeItem: (k) => store.delete(k),
      clear: () => store.clear(),
      _store: store,
    },
    location: { search: "", href: "http://hub.test/", pathname: "/", hash: "" },
    history: { replaceState: (_s, _t, url) => (g.history.lastUrl = url), lastUrl: null },
    matchMedia: () => ({ matches: false, addEventListener() {} }),
    navigator: { onLine: true },
    setInterval: () => 0,
    clearInterval: () => {},
    __CUH_NO_BOOT__: false,
    ...extra,
  };
  const saved = {};
  for (const [k, v] of Object.entries(g)) {
    saved[k] = Object.getOwnPropertyDescriptor(globalThis, k);
    Object.defineProperty(globalThis, k, { value: v, configurable: true, writable: true });
  }
  return {
    win,
    restore() {
      for (const [k, d] of Object.entries(saved)) {
        if (d) Object.defineProperty(globalThis, k, d);
        else delete globalThis[k];
      }
    },
  };
}
