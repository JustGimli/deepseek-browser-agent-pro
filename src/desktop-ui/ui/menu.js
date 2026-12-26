import { el } from '../core/dom.js';
import { button } from './button.js';

let seq = 0;
/**
 * Turns trigger into the button of a popover menu; the caller puts the returned node next to it.
 * items: [{ label, icon, danger, disabled, onclick }]
 */
export function menu(trigger, items) {
  const node = el('div', { id: 'menu-' + ++seq, class: 'menu', popover: 'auto', role: 'menu' });
  node.append(...items.map(({ danger, onclick, ...item }) => button({
    ...item, kind: danger ? 'danger' : 'ghost', role: 'menuitem', tabindex: '-1',
    onclick: () => { node.hidePopover(); onclick?.(); }, // hiding first returns focus to the trigger
  })));
  // popovertarget also makes the trigger the implicit CSS anchor.
  trigger.setAttribute('popovertarget', node.id);
  trigger.setAttribute('aria-haspopup', 'menu');
  trigger.setAttribute('aria-expanded', 'false');
  const enabled = () => [...node.querySelectorAll('button:not(:disabled)')];
  node.addEventListener('toggle', (e) => {
    const open = e.newState === 'open';
    trigger.setAttribute('aria-expanded', String(open));
    if (open) enabled()[0]?.focus();
  });
  node.addEventListener('keydown', (e) => {
    const list = enabled(), at = list.indexOf(document.activeElement);
    const next = { ArrowDown: at + 1, ArrowUp: at - 1, Home: 0, End: list.length - 1 }[e.key];
    if (next !== undefined) { e.preventDefault(); list[(next + list.length) % list.length]?.focus(); }
    else if (e.key === 'Escape') { e.preventDefault(); e.stopPropagation(); node.hidePopover(); } // Escape elsewhere stops the agent
    else if (e.key === 'Tab') node.hidePopover();
  });
  return node;
}
