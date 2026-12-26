import { $, el, icon } from '../core/dom.js';

export function toast(text, kind) {
  const box = $('toasts');
  const n = el('div', { class: 'toast ' + (kind || '') }, el('span', { text }));
  // Not iconButton: button.js reports through this module.
  n.append(el('button', { type: 'button', class: 'ghost icon-only', 'aria-label': 'Закрыть', title: 'Закрыть', onclick: () => n.remove() }, icon('x')));
  box.append(n);
  while (box.children.length > 4) box.firstChild.remove();
  setTimeout(() => n.remove(), kind === 'bad' ? 8000 : 3500);
}
