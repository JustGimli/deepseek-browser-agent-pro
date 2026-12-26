import { $, el } from '../../core/dom.js';
import { trunc, oneLine, keyArg, parseArgs, ROLE_LABEL } from '../../core/format.js';
import { S, agentRef } from '../../core/store.js';
import { actions } from '../../core/actions.js';
import { statusDot } from '../../ui/status.js';

const MESSAGE_LABEL = { user: 'Вы', assistant: 'Агент', tool: 'Инструмент', final: 'Итог', prompt: 'Промпт', response: 'Ответ модели' };

/** A link between two nodes in plain words. */
export function relation({ from, to, kind }, nameOf) {
  const a = `«${nameOf(from)}»`, b = `«${nameOf(to)}»`;
  if (kind === 'result') return `${a} вернул результат в ${b}`;
  if (kind === 'failover') return `перенос после сбоя: из ${a} в ${b}`;
  if (kind === 'contains') return `${a} содержит ${b}`;
  return `${a} ${kind === 'assign' ? 'поручил' : 'запустил'} ${b}`;
}

function messageItem(m) {
  const label = m.role === 'assistant' && m.agentId && m.agentId !== 'main' ? agentRef(m.agentId).short : MESSAGE_LABEL[m.role] || 'Сообщение';
  const args = m.role === 'tool' && m.phase === 'call' && parseArgs(m.text);
  const text = [m.role === 'tool' && m.name, args ? keyArg(args) : m.text].filter(Boolean).join(' ');
  return el('details', null,
    el('summary', { text: `${label}: ${trunc(oneLine(text), 70)}` }),
    el('p', { text }));
}

let shown = '';
export function renderDetail(node, { links, nameOf, taskById }) {
  const box = el('div');
  if (node) {
    const related = links.filter(l => l.kind !== 'contains' && (l.from === node.id || l.to === node.id));
    const recent = S.messages.filter(m => m.type !== 'log' && (node.type === 'chat' ? m.chatId === node.id : m.taskId === node.id)).slice(-3);
    const who = node.agentId ? agentRef(node.agentId) : null;
    const row = (name, value, title) => [el('dt', { text: name }), el('dd', { title }, value)];
    box.append(
      el('div', { class: 'graph-detail-kind', text: node.type === 'chat' ? 'Чат' : 'Задача' }),
      el('h3', { text: node.title || node.label || node.id }),
      el('dl', null,
        ...row('Статус', statusDot(node.status || 'idle')),
        ...row('Исполнитель', who?.name || '—', who?.hint),
        ...row('Профиль', node.profile || '—'),
        ...(node.role ? row('Роль', ROLE_LABEL[node.role] || node.role) : [])));
    if (recent.length) box.append(el('h4', { text: 'Последние сообщения' }), el('div', { class: 'graph-messages' }, ...recent.map(messageItem)));
    if (related.length) box.append(el('h4', { text: 'Взаимодействия' }), el('ul', { class: 'graph-relations' }, ...related.map((l) => el('li', { text: relation(l, nameOf) }))));
    const chatId = node.type === 'chat' ? node.id : node.chatId || taskById.get(node.taskId)?.chatId;
    if (chatId && S.chats.has(chatId)) box.append(el('button', { type: 'button', text: 'Открыть чат', onclick: async () => { if (await actions.selectChat(chatId)) actions.show('chat'); } }));
  } else box.append(el('p', { class: 'muted', text: 'Выберите узел графа.' }));
  // Unchanged content keeps its open messages and focus across events.
  const key = (node?.id || '') + box.innerHTML;
  if (key === shown) return;
  shown = key;
  $('graph-detail').replaceChildren(box);
}
