import { el } from '../core/dom.js';
import { STATUS_LABEL } from '../core/format.js';

/** A state dot with its text: state is never colour alone. */
export function statusDot(state, text = STATUS_LABEL[state] || state) {
  return el('span', { class: 'status' }, el('i', { class: 'dot st st-' + state, 'aria-hidden': 'true' }), el('span', { text }));
}
