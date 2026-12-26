import { el } from '../core/dom.js';

/** A labelled switch on a native checkbox; returns { node, input }. */
export function switchControl({ label, checked, ...props }) {
  const input = el('input', { ...props, type: 'checkbox', role: 'switch' });
  input.checked = !!checked;
  return { node: el('label', { class: 'toggle' }, input, el('span', { class: 'switch', 'aria-hidden': 'true' }), el('span', { text: label })), input };
}
