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
