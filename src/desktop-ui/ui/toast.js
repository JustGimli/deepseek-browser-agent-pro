import { $, el, icon } from '../core/dom.js';
import { api } from '../core/bridge.js';

/** api() that reports failures as a toast; resolves null on failure so callers can `if (await act(...))` */
export async function act(method, path, body, okMsg) {
  try {
    const r = await api(method, path, body);
    if (okMsg) toast(okMsg, 'ok');
    return r;
  } catch (e) { toast(e.message, 'bad'); return null; }
}
export function toast(text, kind) {
  const box = $('toasts');
  const n = el('div', { class: 'toast ' + (kind || '') }, el('span', { text }));
  n.append(el('button', { type: 'button', 'aria-label': 'Закрыть', onclick: () => n.remove() }, icon('x')));
  box.append(n);
  while (box.children.length > 4) box.firstChild.remove();
  setTimeout(() => n.remove(), kind === 'bad' ? 8000 : 3500);
}
