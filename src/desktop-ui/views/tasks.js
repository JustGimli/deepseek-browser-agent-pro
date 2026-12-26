import { $, el } from '../core/dom.js';
import { ROLE_LABEL, PROJECT_TASK_STATUS, shortPath } from '../core/format.js';
import { S, subscribe, upsertProjectTask } from '../core/store.js';
import { actions } from '../core/actions.js';
import { act } from '../ui/toast.js';

const roleOptions = (selected) => Object.entries(ROLE_LABEL).map(([value, label]) => el('option', { value, text: label, selected: value === selected }));
const profileOptions = (selected) => [el('option', { value: '', text: 'Автовыбор отдельного профиля', selected: !selected }),
  ...(S.profiles?.profiles || []).map((p) => el('option', { value: p.name, text: p.name, selected: p.name === selected }))];

function dependencyReady(task) {
  return (task.dependencies || []).every((id) => S.projectTasks.get(id)?.status === 'completed');
}
function renderTaskDependencies() {
  const wrap = $('pt-dependencies'); if (!wrap) return;
  wrap.textContent = '';
  const tasks = [...S.projectTasks.values()];
  if (!tasks.length) { wrap.append(el('span', { class: 'muted', text: 'Нет других задач' })); return; }
  for (const task of tasks) {
    const id = 'dep-' + task.id;
    wrap.append(el('label', { for: id }, el('input', { id, type: 'checkbox', name: 'dependency', value: task.id }),
      el('span', { text: `${task.title} · ${PROJECT_TASK_STATUS[task.status] || task.status}` })));
  }
}
async function saveProjectTask(task, role, profile, button) {
  button.disabled = true;
  const result = await act('PATCH', '/api/project-tasks/' + encodeURIComponent(task.id), {
    role: role.value, profile: profile.value || null, expectedRevision: task.revision,
  }, 'Задача обновлена');
  button.disabled = false;
  if (result?.task) { upsertProjectTask(result.task); renderProjectTasks(); }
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
function projectTaskCard(task) {
  const role = el('select', { name: task.id + '-role', 'aria-label': 'Роль для задачи ' + task.title }, ...roleOptions(task.role));
  const profile = el('select', { name: task.id + '-profile', 'aria-label': 'Профиль для задачи ' + task.title }, ...profileOptions(task.profile));
  const save = el('button', { type: 'button', class: 'ghost', text: 'Сохранить назначение' });
  const ready = dependencyReady(task), running = task.status === 'running', stopping = task.status === 'stopping', active = running || stopping;
  role.disabled = active; profile.disabled = active; save.disabled = active;
  save.addEventListener('click', () => saveProjectTask(task, role, profile, save));
  const run = el('button', { type: 'button', class: active ? 'danger' : 'primary', text: stopping ? 'Останавливается…' : running ? 'Остановить' : 'Запустить', disabled: stopping || (!running && !ready),
    title: !ready && !active ? 'Сначала завершите зависимости' : running ? 'Остановить этого проектного агента' : 'Назначить выбранную роль указанному или автоматически выбранному профилю' });
  run.addEventListener('click', () => running ? stopProjectTask(task, run) : runProjectTask(task, run));
  const deps = (task.dependencies || []).map((id) => S.projectTasks.get(id)?.title || id);
  const actions = el('div', { class: 'task-actions' }, save, run);
  if (task.chatId) actions.prepend(el('button', { type: 'button', class: 'ghost', text: 'Открыть чат', onclick: () => actions.selectChat(task.chatId).then(() => actions.show('chat')) }));
  const article = el('article', { class: 'task-card st-' + task.status },
    el('div', { class: 'task-card-head' },
      el('div', null, el('h3', { text: task.title }), el('span', { class: 'task-id', text: task.id })),
      el('span', { class: 'task-status', text: PROJECT_TASK_STATUS[task.status] || task.status })),
    task.brief ? el('p', { class: 'task-brief', text: task.brief }) : null,
    deps.length ? el('div', { class: 'task-deps' }, el('strong', { text: 'Зависит от: ' }), deps.join(', ')) : null,
    !ready ? el('div', { class: 'task-warning', text: 'Ожидает завершения зависимостей' }) : null,
    el('div', { class: 'task-assign' }, el('label', null, el('span', { text: 'Роль' }), role), el('label', null, el('span', { text: 'Профиль' }), profile)),
    task.error ? el('div', { class: 'task-error', role: 'alert', text: task.error }) : null,
    task.result ? el('details', { class: 'task-result' }, el('summary', { text: 'Результат агента' }), el('pre', { text: task.result })) : null,
    actions);
  return article;
}
export function renderProjectTasks() {
  if (!$('project-task-list')) return;
  const tasks = [...S.projectTasks.values()].sort((a, b) => String(b.updatedAt || '').localeCompare(String(a.updatedAt || '')));
  const visibleTasks = tasks.filter((task) => !S.taskFilter || task.status === S.taskFilter || (S.taskFilter === 'failed' && ['failed', 'stopped', 'interrupted', 'blocked'].includes(task.status)));
  $('project-task-project').textContent = S.project ? `${S.project.name} · ${shortPath(S.project.path, 72)}` : 'Текущий проект';
  const active = tasks.filter((task) => ['pending', 'blocked', 'running', 'stopping', 'interrupted'].includes(task.status)).length;
  $('project-task-summary').textContent = tasks.length ? `${active} активных · ${tasks.length} всего` : 'Задач пока нет';
  $('nav-task-count').textContent = active ? String(active) : '';
  $('pt-profile').replaceChildren(...profileOptions($('pt-profile').value));
  renderTaskDependencies();
  const list = $('project-task-list'); list.textContent = '';
  if (!visibleTasks.length) {
    list.append(el('div', { class: 'task-empty', role: 'status' }, el('h3', { text: tasks.length ? 'Нет задач в этом фильтре' : 'План проекта пуст' }),
      el('p', { text: tasks.length ? 'Выберите другой статус.' : 'Добавьте задачу выше или попросите агента составить план проекта.' })));
    return;
  }
  for (const task of visibleTasks) list.append(projectTaskCard(task));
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
