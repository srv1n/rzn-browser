// A small fixture page for workflow script tests: parses hand-written HTML into a tree that
// answers the DOM calls workflow steps use (querySelector/All with tag, #id, .class, [attr],
// [attr=v|*=v|^=v|$=v], descendant and child combinators; closest, getAttribute, textContent,
// innerText, click), and runs one step's script against it the way the extension does.
const VOID = new Set(['area', 'br', 'col', 'embed', 'hr', 'img', 'input', 'link', 'meta', 'source', 'wbr']);
const AsyncFunction = Object.getPrototypeOf(async function () {}).constructor;

class Text {
  constructor(text) { this.text = text; this.parentElement = null; }
  get textContent() { return this.text; }
  get innerText() { return this.text; }
  cloneNode() { return new Text(this.text); }
}

export class El {
  constructor(tag, attrs = {}) { this.tag = tag; this.attrs = attrs; this.childNodes = []; this.parentElement = null; this.onclick = null; }
  get tagName() { return this.tag.toUpperCase(); }
  get children() { return this.childNodes.filter((n) => n instanceof El); }
  get textContent() { return this.childNodes.map((n) => n.textContent).join(''); }
  get innerText() { return this.textContent.replace(/\s+/g, ' ').trim(); }
  get id() { return this.attrs.id || ''; }
  get className() { return this.attrs.class || ''; }
  get classList() { const list = this.className.split(/\s+/).filter(Boolean); return { contains: (c) => list.includes(c) }; }
  getAttribute(name) { return name in this.attrs ? this.attrs[name] : null; }
  append(...nodes) { for (const n of nodes) { n.parentElement = this; this.childNodes.push(n); } return this; }
  all() { return this.children.flatMap((e) => [e, ...e.all()]); }
  querySelectorAll(sel) { return this.all().filter((e) => matches(e, sel)); }
  querySelector(sel) { return this.querySelectorAll(sel)[0] || null; }
  matches(sel) { return matches(this, sel); }
  closest(sel) { for (let e = this; e; e = e.parentElement) if (e instanceof El && matches(e, sel)) return e; return null; }
  contains(node) { for (let e = node; e; e = e.parentElement) if (e === this) return true; return false; }
  cloneNode(deep) { const e = new El(this.tag, { ...this.attrs }); if (deep) e.append(...this.childNodes.map((n) => n.cloneNode(true))); return e; }
  replaceWith(...nodes) { const p = this.parentElement; if (!p) return; const made = nodes.map((n) => (typeof n === 'object' ? n : new Text(String(n)))); made.forEach((n) => { n.parentElement = p; }); p.childNodes.splice(p.childNodes.indexOf(this), 1, ...made); }
  click() { if (this.onclick) this.onclick(); }
  dispatchEvent() { return true; }
}

export function parse(html) {
  const root = new El('#root');
  let cur = root;
  const token = /<!--[\s\S]*?-->|<\/([a-zA-Z][\w-]*)\s*>|<([a-zA-Z][\w-]*)((?:\s+[^\s=>/]+(?:\s*=\s*(?:"[^"]*"|'[^']*'|[^\s>]+))?)*)\s*(\/?)>|([^<]+)/g;
  for (const m of html.matchAll(token)) {
    if (m[1]) { for (let e = cur; e !== root; e = e.parentElement) if (e.tag === m[1].toLowerCase()) { cur = e.parentElement; break; } }
    else if (m[2]) {
      const attrs = {};
      for (const a of (m[3] || '').matchAll(/([^\s=>/]+)(?:\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s>]+)))?/g)) attrs[a[1]] = (a[2] ?? a[3] ?? a[4] ?? '').replace(/&amp;/g, '&');
      const el = new El(m[2].toLowerCase(), attrs);
      cur.append(el);
      if (!m[4] && !VOID.has(el.tag)) cur = el;
    } else if (m[5]) cur.append(new Text(m[5].replace(/&amp;/g, '&').replace(/&nbsp;/g, ' ')));
  }
  return root;
}

function compound(e, part) {
  const m = part.match(/^([a-z0-9-]*|\*)((?:[#.][\w-]+|\[[^\]]+\])*)$/i);
  if (!m) throw new Error('fake_dom: unsupported selector part ' + part);
  if (m[1] && m[1] !== '*' && e.tag !== m[1].toLowerCase()) return false;
  for (const t of m[2].match(/[#.][\w-]+|\[[^\]]+\]/g) || []) {
    if (t[0] === '#' && e.attrs.id !== t.slice(1)) return false;
    if (t[0] === '.' && !e.classList.contains(t.slice(1))) return false;
    if (t[0] === '[') {
      const [, k, op, v1, v2, v3] = t.match(/^\[([\w-]+)(?:([*^$]?=)(?:"([^"]*)"|'([^']*)'|([^\]]*)))?\]$/);
      const want = v1 ?? v2 ?? v3; const have = e.attrs[k];
      if (have === undefined) return false;
      if (op === '=' && have !== want) return false;
      if (op === '*=' && !have.includes(want)) return false;
      if (op === '^=' && !have.startsWith(want)) return false;
      if (op === '$=' && !have.endsWith(want)) return false;
    }
  }
  return true;
}

function matches(e, sel) {
  return sel.split(',').some((one) => {
    const parts = one.trim().replace(/\s*>\s*/g, ' > ').split(/\s+/);
    const walk = (node, i) => {
      if (!compound(node, parts[i])) return false;
      if (i === 0) return true;
      if (parts[i - 1] === '>') return node.parentElement instanceof El && node.parentElement.tag !== '#root' && walk(node.parentElement, i - 2);
      for (let p = node.parentElement; p && p.tag !== '#root'; p = p.parentElement) if (walk(p, i - 1)) return true;
      return false;
    };
    return walk(e, parts.length - 1);
  });
}

/// Installs `html` as the page at `url` (document, location, window) and returns the document.
export function page(html, url, windowProps = {}) {
  const root = parse(html);
  const body = root.querySelector('body') || root;
  const doc = { body, documentElement: root.children[0] || root, title: root.querySelector('title')?.textContent || '',
    querySelector: (s) => root.querySelector(s), querySelectorAll: (s) => root.querySelectorAll(s) };
  globalThis.document = doc;
  globalThis.location = new URL(url);
  globalThis.window = { location: globalThis.location, document: doc, ...windowProps };
  return doc;
}

/// Runs the workflow step `stepId` of `manifest` (its script, args and params) on the installed page.
export async function runStep(manifest, stepId, args = [], params = {}) {
  const step = manifest.steps.find((s) => s.id === stepId);
  if (!step) throw new Error('no step ' + stepId);
  const names = args.map((_, i) => 'arg' + i);
  return new AsyncFunction(...names, 'params', '"use strict";' + step.action.inputs.script)(...args, params);
}
