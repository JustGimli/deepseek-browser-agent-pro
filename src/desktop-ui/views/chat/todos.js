import { $, el, icon, atLeast } from '../../core/dom.js';
import { S, subscribe, agentRef } from '../../core/store.js';

const STATE = { completed: 'сделано', in_progress: 'выполняется', pending: 'не начато' };

export function renderTodos() {
  const list = $('todo-list'); list.textContent = '';
  const todos = S.archive ? new Map((S.archive.todos || []).map(todo => [todo.agentId, todo.items || []])) : S.todos;
  const any = [...todos.values()].some((v) => v && v.length);
  const groups = (S.filter ? [[S.filter, todos.get(S.filter) || []]] : [...todos]).filter(([, v]) => v && v.length);
  let done = 0, total = 0;
  for (const [id, items] of groups) {
    const ref = agentRef(id);
    if (groups.length > 1) list.append(el('h4', { class: 'todo-agent', title: ref.hint, text: ref.name }));
    for (const it of items) {
      total++; if (it.status === 'completed') done++;
      list.append(el('div', { class: 'todo ' + it.status, title: STATE[it.status] },
        el('span', { class: 'box', 'aria-hidden': 'true' }, icon('check')), el('span', { text: it.content }),
        el('span', { class: 'visually-hidden', text: ', ' + (STATE[it.status] || it.status) })));
    }
  }
  if (!total) list.append(el('div', { class: 'todos-empty', text: 'У этого агента нет списка дел.' }));
  $('todo-count').textContent = total ? done + '/' + total : '';
  const button = $('btn-todos');
  button.hidden = !any;
  const show = any && (S.todosOpen == null ? total > 0 && atLeast(1280).matches : S.todosOpen);
  $('todos').hidden = !show;
  button.setAttribute('aria-pressed', String(show));
}

function close() {
  S.todosOpen = false;
  renderTodos();
  $('btn-todos').focus();
}
/** Below 1280px the list lies over the chat, and Escape closes it. */
export function closeOverlay() {
  if ($('todos').hidden || atLeast(1280).matches || !$('todos').checkVisibility()) return false;
  close();
  return true;
}

export function init() {
  $('btn-todos').addEventListener('click', () => { S.todosOpen = $('todos').hidden; renderTodos(); });
  $('btn-todos-close').addEventListener('click', close);
  subscribe(['todos', 'agents'], renderTodos);
}
