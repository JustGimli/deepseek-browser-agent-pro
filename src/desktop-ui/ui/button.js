import { el, icon } from '../core/dom.js';
import { toast } from './toast.js';

/** kind: 'primary' | 'ghost' | 'danger'; omit for the neutral button. Other props go to el(). */
export function button({ label, icon: name, kind, class: cls, ...props }) {
  return el('button', { type: 'button', ...props, class: [kind, cls].filter(Boolean).join(' ') || null },
    name ? icon(name) : null, label ? el('span', { text: label }) : null);
}
export function iconButton({ label, icon: name, kind = 'ghost', class: cls, ...props }) {
  if (!label) throw new Error('iconButton needs a label');
  return button({ ...props, kind, icon: name, class: ['icon-only', cls].filter(Boolean).join(' '), 'aria-label': label, title: label });
}

export function copyButton(getText, label) {
  const b = label ? button({ label, icon: 'copy', kind: 'ghost', title: 'Копировать' }) : iconButton({ label: 'Копировать', icon: 'copy' });
  b.addEventListener('click', async (e) => {
    e.stopPropagation();
    try {
      await navigator.clipboard.writeText(getText());
      if (!label) return toast('Скопировано в буфер', 'ok');
      b.lastChild.textContent = 'Скопировано'; setTimeout(() => { b.lastChild.textContent = label; }, 1500);
    } catch { toast('Не удалось скопировать', 'bad'); }
  });
  return b;
}
