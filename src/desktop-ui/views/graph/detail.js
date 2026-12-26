import { $, el } from '../../core/dom.js';
import { trunc, oneLine, ROLE_LABEL, STATUS_LABEL } from '../../core/format.js';
import { S, agentRef } from '../../core/store.js';
import { actions } from '../../core/actions.js';

export function renderDetail(selectedNode, { links, nodeById, taskById }) {
  const detail = $('graph-detail'); detail.textContent = '';
  if (selectedNode) {
    const name = selectedNode.title || selectedNode.label || selectedNode.id;
    const related = links.filter(l => l.kind !== 'contains' && (l.from === selectedNode.id || l.to === selectedNode.id));
    const recent = S.messages.filter(m => m.type !== 'log' && (selectedNode.type === 'chat' ? m.chatId === selectedNode.id : m.taskId === selectedNode.id)).slice(-3);
    const relationName = (id) => nodeById.get(id)?.title || nodeById.get(id)?.label || id;
    const who = selectedNode.agentId ? agentRef(selectedNode.agentId) : null;
    const relationLabel = { spawn: 'запустил', result: 'вернул результат', failover: 'перенос после сбоя' };
    detail.append(...[el('div', { class: 'graph-detail-kind', text: selectedNode.type === 'chat' ? 'Чат' : 'Задача' }),
      el('h3', { text: name }),
      el('dl', null,
        el('dt', { text: 'Статус' }), el('dd', { text: STATUS_LABEL[selectedNode.status] || selectedNode.status || 'ожидает' }),
        el('dt', { text: 'Исполнитель' }), el('dd', { text: who?.name || '—', title: who?.hint }),
        el('dt', { text: 'Профиль' }), el('dd', { text: selectedNode.profile || '—' }),
        selectedNode.role ? el('dt', { text: 'Роль' }) : null, selectedNode.role ? el('dd', { text: ROLE_LABEL[selectedNode.role] || selectedNode.role }) : null),
      recent.length ? el('h4', { text: 'Последние сообщения' }) : null,
      recent.length ? el('div', { class: 'graph-messages' }, ...recent.map(m => el('details', null,
        el('summary', { text: `${m.role || 'сообщение'}: ${trunc(oneLine(m.text || ''), 70)}` }),
        el('p', { text: m.text || '' })))) : null,
      related.length ? el('h4', { text: 'Взаимодействия' }) : null,
      related.length ? el('ul', { class: 'graph-relations' }, ...related.map((l) => el('li', { text: `${relationName(l.from)} → ${relationName(l.to)}: ${relationLabel[l.kind] || l.kind}` }))) : null].filter(Boolean));
    const chatId = selectedNode.type === 'chat' ? selectedNode.id : selectedNode.chatId || taskById.get(selectedNode.taskId)?.chatId;
    if (chatId && S.chats.has(chatId)) detail.append(el('button', { type: 'button', text: 'Открыть чат', onclick: async () => { if (await actions.selectChat(chatId)) actions.show('chat'); } }));
  } else detail.append(el('p', { class: 'muted', text: 'Выберите узел графа.' }));
}
