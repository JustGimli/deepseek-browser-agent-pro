import { $, el, setText, keyedList } from '../core/dom.js';
import { ROLE_LABEL, PROJECT_TASK_STATUS, shortPath } from '../core/format.js';
import { S, subscribe, upsertProjectTask } from '../core/store.js';
import { actions } from '../core/actions.js';
import { act } from '../ui/act.js';

const roleOptions = () => Object.entries(ROLE_LABEL).map(([value, label]) => el('option', { value, text: label }));
/** Rebuild the options only when the list of profiles changes, keeping the selection (an open dropdown stays open). */
function syncProfileOptions(select, value) {
  const names = ['', ...(S.profiles?.profiles || []).map((p) => p.name)];
  if ([...select.options].map((o) => o.value).join('\n') !== names.join('\n')) {
    select.replaceChildren(...names.map((name) => el('option', { value: name, text: name || 'Автовыбор отдельного профиля' })));
  }
  select.value = names.includes(value) ? value : '';
}

function dependencyReady(task) {
  return (task.dependencies || []).every((id) => S.projectTasks.get(id)?.status === 'completed');
}
function placeholder(node) {
  return { node, update() {} };
}
function dependencyRow(task) {
  if (!task.id) return placeholder(el('span', { class: 'muted', text: 'Нет других задач' }));
  const id = 'dep-' + task.id, text = el('span');
  return {
    node: el('label', { for: id }, el('input', { id, type: 'checkbox', name: 'dependency', value: task.id }), text),
    update: (item) => setText(text, `${item.title} · ${PROJECT_TASK_STATUS[item.status] || item.status}`),
  };
}
function renderTaskDependencies() {
  const wrap = $('pt-dependencies'); if (!wrap) return;
  const tasks = [...S.projectTasks.values()];
  keyedList(wrap, tasks.length ? tasks : [{}], (task) => task.id || '', dependencyRow);
}
async function runProjectTask(task, button) {
  button.disabled = true;
  const result = await act('POST', '/api/project-tasks/' + encodeURIComponent(task.id) + '/run', undefined, 'Задача назначена агенту');
  if (result?.task) upsertProjectTask(result.task);
  renderProjectTasks();
}
async function stopProjectTask(task, button) {
  button.disabled = true;
  const result = await act('POST', '/api/project-tasks/' + encodeURIComponent(task.id) + '/stop', undefined, 'Задача остановлена');
  if (result?.task) upsertProjectTask(result.task);
  renderProjectTasks();
}
function projectTaskCard({ id }) {
  let task, saved = {};
  const title = el('h3'), status = el('span', { class: 'task-status' });
  const brief = el('p', { class: 'task-brief' });
  const depsText = el('span'), deps = el('div', { class: 'task-deps' }, el('strong', { text: 'Зависит от: ' }), depsText);
  const warning = el('div', { class: 'task-warning' });
  const role = el('select', { name: id + '-role' }, ...roleOptions());
  const profile = el('select', { name: id + '-profile' });
  const error = el('div', { class: 'task-error', role: 'alert' });
  const output = el('pre'), result = el('details', { class: 'task-result' }, el('summary', { text: 'Результат агента' }), output);
  const openChat = el('button', { type: 'button', class: 'ghost', text: 'Открыть чат', onclick: () => actions.selectChat(task.chatId).then(() => actions.show('chat')) });
  const save = el('button', { type: 'button', class: 'ghost', text: 'Сохранить назначение' });
  const run = el('button', { type: 'button' });
  save.addEventListener('click', async () => {
    save.disabled = true;
    const response = await act('PATCH', '/api/project-tasks/' + encodeURIComponent(id), {
      role: role.value, profile: profile.value || null, expectedRevision: task.revision,
    }, 'Задача обновлена');
    save.disabled = false;
    if (response?.task) { upsertProjectTask(response.task); saved = {}; renderProjectTasks(); }
  });
  run.addEventListener('click', () => (task.status === 'running' ? stopProjectTask : runProjectTask)(task, run));
  const node = el('article', null,
    el('div', { class: 'task-card-head' }, el('div', null, title, el('span', { class: 'task-id', text: id })), status),
    brief, deps, warning,
    el('div', { class: 'task-assign' }, el('label', null, el('span', { text: 'Роль' }), role), el('label', null, el('span', { text: 'Профиль' }), profile)),
    error, result,
    el('div', { class: 'task-actions' }, openChat, save, run));
  const optional = (element, content, textNode = element) => { element.hidden = !content; setText(textNode, content || ''); };
  return {
    node,
    update(item) {
      task = item;
      const ready = dependencyReady(task), running = task.status === 'running', stopping = task.status === 'stopping', active = running || stopping;
      node.className = 'task-card st-' + task.status;
      setText(title, task.title || '');
      setText(status, PROJECT_TASK_STATUS[task.status] || task.status);
      optional(brief, task.brief);
      optional(deps, (task.dependencies || []).map((dep) => S.projectTasks.get(dep)?.title || dep).join(', '), depsText);
      optional(warning, ready ? '' : 'Ожидает завершения зависимостей');
      optional(error, task.error);
      optional(result, task.result, output);
      role.setAttribute('aria-label', 'Роль для задачи ' + task.title);
      profile.setAttribute('aria-label', 'Профиль для задачи ' + task.title);
      // A selection follows the task only when the saved value changes, so an unsaved choice survives.
      // A running task shows what it actually runs with.
      if (active) saved = {};
      if (saved.role !== task.role) role.value = task.role;
      const savedProfile = task.profile || '';
      syncProfileOptions(profile, saved.profile !== savedProfile ? savedProfile : profile.value);
      saved = { role: task.role, profile: savedProfile };
      role.disabled = profile.disabled = save.disabled = active;
      openChat.hidden = !task.chatId;
      run.className = active ? 'danger' : 'primary';
      setText(run, stopping ? 'Останавливается…' : running ? 'Остановить' : 'Запустить');
      run.disabled = stopping || (!running && !ready);
      run.title = !ready && !active ? 'Сначала завершите зависимости' : running ? 'Остановить этого проектного агента' : 'Назначить выбранную роль указанному или автоматически выбранному профилю';
    },
  };
}
function emptyBoard() {
  const title = el('h3'), text = el('p');
  return {
    node: el('div', { class: 'task-empty', role: 'status' }, title, text),
    update({ total }) {
      setText(title, total ? 'Нет задач в этом фильтре' : 'План проекта пуст');
      setText(text, total ? 'Выберите другой статус.' : 'Добавьте задачу выше или попросите агента составить план проекта.');
    },
  };
}
export function renderProjectTasks() {
  if (!$('project-task-list')) return;
  const tasks = [...S.projectTasks.values()].sort((a, b) => String(b.updatedAt || '').localeCompare(String(a.updatedAt || '')));
  const active = tasks.filter((task) => ['pending', 'blocked', 'running', 'stopping', 'interrupted'].includes(task.status)).length;
  const badge = $('nav-task-count');
  badge.textContent = active > 9 ? '9+' : String(active || '');
  if (active) badge.parentElement.setAttribute('aria-description', 'Активных задач: ' + active);
  else badge.parentElement.removeAttribute('aria-description');
  if ($('view-tasks').hidden) return;
  const visibleTasks = tasks.filter((task) => !S.taskFilter || task.status === S.taskFilter || (S.taskFilter === 'failed' && ['failed', 'stopped', 'interrupted', 'blocked'].includes(task.status)));
  $('project-task-project').textContent = S.project ? `${S.project.name} · ${shortPath(S.project.path, 72)}` : 'Текущий проект';
  $('project-task-summary').textContent = tasks.length ? `${active} активных · ${tasks.length} всего` : 'Задач пока нет';
  syncProfileOptions($('pt-profile'), $('pt-profile').value);
  renderTaskDependencies();
  keyedList($('project-task-list'), visibleTasks.length ? visibleTasks : [{ total: tasks.length }], (task) => task.id || '',
    (task) => (task.id ? projectTaskCard(task) : emptyBoard()));
}
async function createProjectTask(e) {
  e.preventDefault();
  const formNode = e.currentTarget;
  if (!formNode.reportValidity()) return;
  const data = new FormData(formNode);
  const result = await act('POST', '/api/project-tasks', {
    title: String(data.get('title') || '').trim(), brief: String(data.get('brief') || '').trim(),
    role: String(data.get('role') || 'implementer'), profile: data.get('profile') || null,
    dependencies: data.getAll('dependency').map(String),
  }, 'Задача добавлена в проект');
  if (!result?.task) return;
  upsertProjectTask(result.task);
  formNode.reset(); renderProjectTasks(); $('pt-title').focus();
}

export function init() {
  $('project-task-create').addEventListener('submit', createProjectTask);
  document.querySelectorAll('[data-task-filter]').forEach((button) => button.addEventListener('click', () => {
    S.taskFilter = button.dataset.taskFilter;
    document.querySelectorAll('[data-task-filter]').forEach((item) => item.setAttribute('aria-pressed', String(item === button)));
    renderProjectTasks();
  }));
  subscribe('tasks', renderProjectTasks);
}
