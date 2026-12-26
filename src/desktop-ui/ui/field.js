import { el } from '../core/dom.js';

let seq = 0;
/** Label, control, hint and error as one unit; returns { node, setError(text) }. */
export function field({ label, required, hint, input }) {
  input.id ||= 'field-' + ++seq;
  if (required) input.required = true;
  const hintNode = hint ? el('span', { class: 'hint', id: input.id + '-hint', text: hint }) : null;
  const error = el('span', { class: 'e', id: input.id + '-error', role: 'alert' });
  input.setAttribute('aria-describedby', [input.getAttribute('aria-describedby'), hintNode?.id, error.id].filter(Boolean).join(' '));
  const node = el('div', { class: 'form-field' },
    el('label', { for: input.id }, label, required ? el('span', { class: 'req', 'aria-hidden': 'true', text: ' *' }) : null),
    input, hintNode, error);
  return {
    node,
    setError(text) {
      error.textContent = text || '';
      input.setAttribute('aria-invalid', String(!!text));
    },
  };
}
/** A password input with its show/hide button inside the right edge. */
export function secretField(input, toggle = el('button', { type: 'button', class: 'ghost', 'aria-pressed': 'false' }, el('span', { text: 'Показать' }))) {
  toggle.addEventListener('click', () => proxyToggle(input, toggle));
  return { node: el('div', { class: 'secret-field' }, input, toggle), toggle };
}
export function proxyToggle(input, button) {
  const show = input.type === 'password';
  input.type = show ? 'text' : 'password';
  button.setAttribute('aria-pressed', String(show));
  button.querySelector('span').textContent = show ? 'Скрыть' : 'Показать';
}
export function validProxy(value) {
  if (!value) return true;
  try { const u = new URL(value); return ['http:', 'https:', 'socks5:'].includes(u.protocol) && !!u.hostname; }
  catch { return false; }
}
