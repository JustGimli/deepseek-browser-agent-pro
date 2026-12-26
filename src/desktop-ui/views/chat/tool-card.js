import { el, icon } from '../../core/dom.js';
import { trunc, keyArg, parseArgs, capText } from '../../core/format.js';
import { copyButton } from '../../ui/button.js';

const TOOL_STATE_TITLE = { run: 'выполняется', ok: 'готово', err: 'ошибка', lost: 'результат не получен' };

export function setToolState(card, st) {
  card.node.classList.remove('run', 'ok', 'err', 'lost');
  card.node.classList.add(st);
  card.stateNode.textContent = '';
  if (st === 'ok') card.stateNode.append(icon('check'));
  else if (st === 'err') card.stateNode.append(icon('x'));
  else if (st === 'lost') card.stateNode.append(icon('minus'));
  card.stateNode.title = TOOL_STATE_TITLE[st];
  card.stateNode.setAttribute('aria-label', TOOL_STATE_TITLE[st]);
}
export function toolSection(title, text) {
  return el('div', { class: 'tool-sec' }, el('h4', { text: title }), el('pre', { class: 'mono', text: capText(text) }), copyButton(() => text));
}
function toggleTool(card, open) {
  card.node.classList.toggle('open', open);
  card.head.setAttribute('aria-expanded', String(open));
  if (open && !card.body) {
    const args = parseArgs(card.argsText);
    card.body = el('div', { class: 'tool-body' }, toolSection('Аргументы', args ? JSON.stringify(args, null, 2) : card.argsText));
    if (card.resultText != null) card.body.append(toolSection('Результат', card.resultText || '(пусто)'));
    card.node.insertBefore(card.body, card.raws || null);
  }
  if (card.body) card.body.hidden = !open;
}
export function createToolCard(ev, tag) {
  const args = parseArgs(ev.text || '');
  const arg = keyArg(args);
  const card = { argsText: ev.text || '{}', ts: ev.ts, resultText: null };
  card.stateNode = el('span', { class: 'glyph tool-state', role: 'img' });
  card.durNode = el('span', { class: 'tool-dur' });
  card.head = el('button', { class: 'step', type: 'button', 'aria-expanded': 'false' },
    card.stateNode, tag,
    el('span', { class: 'tool-name', text: ev.name || 'tool' }),
    el('span', { class: 'tool-arg', text: trunc(arg, 200), title: arg }),
    card.durNode, icon('chevron', 'tool-chev'));
  card.head.addEventListener('click', () => toggleTool(card, !card.node.classList.contains('open')));
  card.node = el('div', { class: 'tool' }, card.head);
  setToolState(card, 'run');
  return card;
}
