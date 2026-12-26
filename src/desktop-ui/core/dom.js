const SVGNS = 'http://www.w3.org/2000/svg';
export const $ = (id) => document.getElementById(id);
export const el = (tag, props, ...kids) => {
  const n = document.createElement(tag);
  if (props) for (const [k, v] of Object.entries(props)) {
    if (v == null || v === false) continue;
    if (k === 'class') n.className = v;
    else if (k === 'text') n.textContent = v;
    else if (k.startsWith('on')) n.addEventListener(k.slice(2), v);
    else n.setAttribute(k, v === true ? '' : v);
  }
  for (const k of kids) if (k != null) n.append(k);
  return n;
};
export const svgEl = (tag, attrs, text) => {
  const n = document.createElementNS(SVGNS, tag);
  for (const k in attrs) n.setAttribute(k, attrs[k]);
  if (text != null) n.textContent = text;
  return n;
};
export const icon = (name, cls) => {
  const s = svgEl('svg', { class: 'ico' + (cls ? ' ' + cls : ''), 'aria-hidden': 'true' });
  const u = svgEl('use', {}); u.setAttribute('href', '#i-' + name); s.append(u);
  return s;
};
/** Window-width query; 900px is where the projects column stops being a drawer. */
export const atLeast = (px = 900) => matchMedia(`(min-width: ${px}px)`);
export const setText = (node, text) => { if (node.textContent !== text) node.textContent = text; };

const keyed = new WeakMap();
/** Reconcile parent's children with items. create(item) returns { node, update(item) }; rows are kept by key. */
export function keyedList(parent, items, keyOf, create) {
  const old = keyed.get(parent) || new Map(), rows = new Map();
  for (const item of items) {
    const key = keyOf(item);
    const row = old.get(key) || create(item);
    row.update(item);
    rows.set(key, row);
  }
  for (const [key, row] of old) if (!rows.has(key)) row.node.remove();
  let at = parent.firstChild;
  for (const { node } of rows.values()) {
    if (node === at) at = at.nextSibling;
    // moveBefore keeps focus and open state of a row that changes place.
    else if (parent.moveBefore && node.parentNode === parent) parent.moveBefore(node, at);
    else parent.insertBefore(node, at);
  }
  while (at) { const next = at.nextSibling; at.remove(); at = next; }
  keyed.set(parent, rows);
}
