import { $, el } from '../../core/dom.js';
import { S, agentRef } from '../../core/store.js';
import { agentColor } from '../../core/format.js';
import { act } from '../../ui/act.js';

let askNodes = new Map();
/** The timeline was cleared: forget the cards that went with it. */
export function resetAsks() {
  askNodes = new Map();
}

function askNode(a) {
  const answer = (v) => act('POST', '/api/ask/' + encodeURIComponent(a.id), { answer: v });
  const inp = el('input', { type: 'text', 'aria-label': 'Свой ответ', placeholder: 'Свой ответ…', autocomplete: 'off' });
  const ref = agentRef(a.agentId);
  const who = el('span', { class: 'agent-tag', title: ref.hint, text: ref.short });
  who.style.setProperty('--ag', agentColor(a.agentId));
  const card = el('div', { class: 'ask', role: 'group', 'aria-label': 'Вопрос: ' + ref.name },
    el('div', { class: 'ask-who' }, who, 'спрашивает'),
    el('div', { class: 'q', text: a.question }));
  if (a.options && a.options.length) card.append(el('div', { class: 'opts' }, ...a.options.map((o) => el('button', { type: 'button', text: o, onclick: () => answer(o) }))));
  card.append(el('form', { onsubmit: (e) => { e.preventDefault(); if (inp.value.trim()) answer(inp.value.trim()); } }, inp, el('button', { class: 'primary', type: 'submit', text: 'Ответить' })));
  return card;
}
export function updateTitle() {
  document.title = (S.asks.size ? '(' + S.asks.size + ') ' : '') + 'DeepSeek Agent';
}
/** follow() keeps the timeline pinned to the bottom after a card is added. */
export function syncAsks(follow) {
  const b = $('messages');
  for (const [id, n] of askNodes) if (!S.asks.has(id)) { n.remove(); askNodes.delete(id); }
  if (S.archive) return;
  for (const [id, a] of S.asks) {
    if (askNodes.has(id) || (S.filter && (a.agentId || 'main') !== S.filter)) continue;
    const n = askNode(a); askNodes.set(id, n);
    b.querySelector('.empty')?.remove();
    b.append(n);
    follow();
  }
}
