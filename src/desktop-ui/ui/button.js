import { el, icon } from '../core/dom.js';
import { toast } from './toast.js';

export function copyButton(getText, label) {
  const text = el('span', { text: label || '' });
  const b = el('button', { class: 'ghost', type: 'button', title: 'Копировать' }, icon('copy'), label ? text : null);
  b.addEventListener('click', async (e) => {
    e.stopPropagation();
    try {
      await navigator.clipboard.writeText(getText());
      if (label) { text.textContent = 'Скопировано'; setTimeout(() => { text.textContent = label; }, 1500); }
      else toast('Скопировано в буфер', 'ok');
    } catch { toast('Не удалось скопировать', 'bad'); }
  });
  return b;
}
