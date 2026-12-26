import { el } from '../core/dom.js';
import { copyButton } from './button.js';

const INLINE_RE = /`([^`\n]+)`|\*\*([^*\n]+)\*\*|\*([^*\s][^*\n]*?)\*|\[([^\]\n]+)\]\((https?:\/\/[^\s)]+)\)/g;
function inline(text, parent) {
  let last = 0, m;
  INLINE_RE.lastIndex = 0;
  while ((m = INLINE_RE.exec(text))) {
    if (m.index > last) parent.append(text.slice(last, m.index));
    if (m[1] != null) parent.append(el('code', { text: m[1] }));
    else if (m[2] != null) parent.append(el('strong', { text: m[2] }));
    else if (m[3] != null) parent.append(el('em', { text: m[3] }));
    else parent.append(el('a', { href: m[5], target: '_blank', rel: 'noopener noreferrer', text: m[4] }));
    last = INLINE_RE.lastIndex;
  }
  if (last < text.length) parent.append(text.slice(last));
}
export function codeBlock(code, lang) {
  return el('div', { class: 'codeblock' },
    el('header', null, el('span', { text: lang || 'code' }), copyButton(() => code, 'Копировать')),
    el('pre', null, el('code', { text: code })));
}
const LIST_RE = /^(\s*)([-*+]|\d+[.)])\s+(.*)$/;
const TABLE_SEP = /^\s*\|?\s*:?-{2,}:?\s*(\|\s*:?-{2,}:?\s*)*\|?\s*$/;
const HR_RE = /^\s*([-*_])(\s*\1){2,}\s*$/;
const isBlockStart = (line, next) => /^\s*```|^#{1,4}\s|^\s*>/.test(line) || HR_RE.test(line) || LIST_RE.test(line) || (line.includes('|') && next != null && TABLE_SEP.test(next));
const splitRow = (l) => l.trim().replace(/^\|/, '').replace(/\|$/, '').split('|').map((c) => c.trim());

function buildList(items, root) {
  const stack = [];
  for (const it of items) {
    while (stack.length && stack[stack.length - 1].indent > it.indent) stack.pop();
    let top = stack[stack.length - 1];
    if (!top || top.indent < it.indent) {
      const list = el(it.ordered ? 'ol' : 'ul');
      (top ? top.list.lastElementChild || top.list : root).append(list);
      top = { indent: it.indent, list }; stack.push(top);
    }
    const li = el('li'); inline(it.text, li); top.list.append(li);
  }
}
export function markdown(src) {
  const root = el('div', { class: 'md' });
  const lines = String(src).replace(/\r\n?/g, '\n').split('\n');
  let i = 0;
  while (i < lines.length) {
    const line = lines[i];
    let m;
    if ((m = /^\s*```\s*([\w+#.-]*)/.exec(line))) {
      const buf = []; i++;
      while (i < lines.length && !/^\s*```\s*$/.test(lines[i])) buf.push(lines[i++]);
      i++; root.append(codeBlock(buf.join('\n'), m[1])); continue;
    }
    if (!line.trim()) { i++; continue; }
    if ((m = /^(#{1,4})\s+(.*)$/.exec(line))) { const h = el('h' + m[1].length); inline(m[2], h); root.append(h); i++; continue; }
    if (HR_RE.test(line)) { root.append(el('hr')); i++; continue; }
    if (/^\s*>/.test(line)) {
      const buf = [];
      while (i < lines.length && /^\s*>/.test(lines[i])) buf.push(lines[i++].replace(/^\s*>\s?/, ''));
      root.append(el('blockquote', null, ...markdown(buf.join('\n')).childNodes)); continue;
    }
    if (line.includes('|') && i + 1 < lines.length && TABLE_SEP.test(lines[i + 1])) {
      const head = splitRow(line); i += 2;
      const tbody = el('tbody');
      while (i < lines.length && lines[i].includes('|') && lines[i].trim()) {
        const tr = el('tr');
        for (const c of splitRow(lines[i++])) { const td = el('td'); inline(c, td); tr.append(td); }
        tbody.append(tr);
      }
      const tr = el('tr'); for (const c of head) { const th = el('th'); inline(c, th); tr.append(th); }
      root.append(el('div', { class: 'tablewrap' }, el('table', null, el('thead', null, tr), tbody))); continue;
    }
    if (LIST_RE.test(line)) {
      const items = [];
      while (i < lines.length && (m = LIST_RE.exec(lines[i]))) { items.push({ indent: m[1].replace(/\t/g, '    ').length, ordered: /\d/.test(m[2]), text: m[3] }); i++; }
      buildList(items, root); continue;
    }
    const p = el('p'); let first = true;
    while (i < lines.length && lines[i].trim() && (first || !isBlockStart(lines[i], lines[i + 1]))) {
      if (!first) p.append(el('br'));
      inline(lines[i++], p); first = false;
    }
    root.append(p);
  }
  return root;
}
