import { $ } from '../core/dom.js';

export function confirmDialog(title, text, okLabel) {
  const d = $('confirm-dialog');
  $('confirm-title').textContent = title; $('confirm-text').textContent = text; $('confirm-ok').textContent = okLabel;
  d.returnValue = '';
  return new Promise((resolve) => {
    d.addEventListener('close', () => resolve(d.returnValue === 'ok'), { once: true });
    d.showModal();
    $('confirm-cancel').focus();
  });
}

const forms = new WeakMap(); // dialog -> { touched, outside }
/** showModal() for a form: a click on the backdrop closes it only while nothing was typed or changed. */
export function openDialog(d) {
  let state = forms.get(d);
  if (!state) {
    forms.set(d, state = {});
    const outside = (e) => {
      const r = d.getBoundingClientRect();
      return e.target === d && (e.clientX < r.left || e.clientX > r.right || e.clientY < r.top || e.clientY > r.bottom);
    };
    d.addEventListener('input', () => { state.touched = true; });
    // Both ends of the click must be outside, so a text selection dragged out does not close it.
    d.addEventListener('pointerdown', (e) => { state.outside = outside(e); });
    d.addEventListener('click', (e) => { if (state.outside && outside(e) && !state.touched) closeDialog(d); });
  }
  state.touched = state.outside = false;
  d.showModal();
}
export const closeDialog = (d, value) => d.close(value);

export function init() {
  $('confirm-ok').addEventListener('click', () => $('confirm-dialog').close('ok'));
  $('confirm-cancel').addEventListener('click', () => $('confirm-dialog').close('cancel'));
}
