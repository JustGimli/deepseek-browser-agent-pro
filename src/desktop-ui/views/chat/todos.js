import { $, el, icon, atLeast } from '../../core/dom.js';
import { S, subscribe } from '../../core/store.js';

export function renderTodos() {
  const list = $('todo-list'); list.textContent = '';
  const todos = S.archive ? new Map((S.archive.todos || []).map(todo => [todo.agentId, todo.items || []])) : S.todos;
  const groups = (S.filter ? [[S.filter, todos.get(S.filter) || []]] : [...todos]).filter(([, v]) => v && v.length);
  let done = 0, total = 0;
  for (const [id, items] of groups) {
    if (groups.length > 1) list.append(el('div', { class: 'todo-agent', text: id }));
    for (const it of items) {
      total++; if (it.status === 'completed') done++;
      list.append(el('div', { class: 'todo ' + it.status }, el('span', { class: 'box', 'aria-hidden': 'true' }, icon('check')), el('span', { text: it.content })));
    }
  }
  if (!total) list.append(el('div', { class: 'todos-empty', text: 'Агент ещё не составил список задач.' }));
  $('todo-count').textContent = total ? done + '/' + total : '';
  const show = S.todosOpen == null ? total > 0 && atLeast(1280).matches : S.todosOpen;
  $('todos').hidden = !show;
  $('btn-todos').setAttribute('aria-pressed', String(show));
}

export function init() {
  $('btn-todos').addEventListener('click', () => { S.todosOpen = $('todos').hidden; renderTodos(); });
  subscribe('todos', renderTodos);
}
