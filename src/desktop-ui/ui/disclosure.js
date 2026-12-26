import { el, icon, setText } from '../core/dom.js';

let seq = 0;
/** A title button that opens `body` inside its row; the row gets the class `open`. */
export function disclosure(row, body) {
  body.id ||= 'disclosure-' + ++seq;
  body.hidden = true;
  const text = el('span');
  const button = el('button', { type: 'button', class: 'item-title', 'aria-expanded': 'false', 'aria-controls': body.id }, icon('chevron'), text);
  const toggle = (open = body.hidden) => {
    body.hidden = !open;
    row.classList.toggle('open', open);
    button.setAttribute('aria-expanded', String(open));
  };
  button.addEventListener('click', () => toggle());
  return { button, toggle, setTitle(title) { setText(text, title); button.title = title; } };
}
