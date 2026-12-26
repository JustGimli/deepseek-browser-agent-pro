import { $, el, setText, keyedList } from '../core/dom.js';
import { ROLE_LABEL, PROJECT_TASK_STATUS, shortPath } from '../core/format.js';
import { S, subscribe, upsertProjectTask } from '../core/store.js';
import { actions } from '../core/actions.js';
import { api } from '../core/api.js';
import { act } from '../ui/act.js';
import { toast } from '../ui/toast.js';
import { button } from '../ui/button.js';
import { statusDot } from '../ui/status.js';
import { disclosure } from '../ui/disclosure.js';
import { markdown } from '../ui/markdown.js';
import { openDialog, closeDialog } from '../ui/dialog.js';

// Task status -> the dot's state class.
const DOT = { pending: 'idle', blocked: 'waiting', running: 'running', stopping: 'waiting', completed: 'done', failed: 'error', stopped: 'stopped', interrupted: 'failover' };
const PROBLEMS = ['failed', 'stopped', 'interrupted', 'blocked'];
const matches = (task, filter) => !filter || task.status === filter || (filter === 'failed' && PROBLEMS.includes(task.status));
const taskUrl = (id, tail = '') => '/api/project-tasks/' + encodeURIComponent(id) + tail;

const roleOptions = () => Object.entries(ROLE_LABEL).map(([value, label]) => el('option', { value, text: label }));
/** Rebuild the options only when the list of profiles changes, keeping the selection (an open dropdown stays open). */
function syncProfileOptions(select, value) {
  const names = ['', ...(S.profiles?.profiles || []).map((p) => p.name)];
  if ([...select.options].map((o) => o.value).join('\n') !== names.join('\n')) {
    select.replaceChildren(...names.map((name) => el('option', { value: name, text: name || 'Автовыбор отдельного профиля' })));
  }
  select.value = names.includes(value) ? value : '';
}

const pendingDependencies = (task) => (task.dependencies || []).filter((id) => S.projectTasks.get(id)?.status !== 'completed');
const titleOf = (id) => S.projectTasks.get(id)?.title || id;

function dependencyRow() {
  const input = el('input', { type: 'checkbox', name: 'dependency' }), text = el('span');
  return {
    node: el('label', null, input, text),
    update(item) {
      input.value = item.id;
      setText(text, `${item.title} · ${PROJECT_TASK_STATUS[item.status] || item.status}`);
      text.title = text.textContent;
    },
  };
}
function renderTaskDependencies() {
  const tasks = [...S.projectTasks.values()];
  $('pt-dependency-field').hidden = !tasks.length;
  keyedList($('pt-dependencies'), tasks, (task) => task.id, dependencyRow);
}
async function runOrStop(task, control) {
  const stop = task.status === 'running';
  control.disabled = true;
  const result = await act('POST', taskUrl(task.id, stop ? '/stop' : '/run'), undefined, stop ? 'Задача остановлена' : 'Задача назначена агенту');
  if (result?.task) upsertProjectTask(result.task);
  renderProjectTasks();
}

function projectTaskRow({ id }) {
  let task, saved = {}, rendered;
  const node = el('article'), body = el('div', { class: 'item-body' });
  const { button: title, setTitle } = disclosure(node, body);
  const state = el('span'), meta = el('span'), waiting = el('span', { class: 'warn' });
  const brief = el('p', { class: 'task-brief' }), error = el('p', { class: 'task-error' });
  const deps = el('ul'), depsBlock = el('div', null, el('h4', { text: 'Зависимости' }), deps);
  const output = el('div', { class: 'task-output', tabindex: '0', role: 'region', 'aria-label': 'Результат агента' });
  const outputBlock = el('div', null, el('h4', { text: 'Результат агента' }), output);
  const role = el('select', { name: id + '-role' }, ...roleOptions());
  const profile = el('select', { name: id + '-profile' });
  const save = button({ label: 'Сохранить назначение', hidden: true });
  const openChat = button({ label: 'Открыть чат', kind: 'ghost', onclick: () => actions.selectChat(task.chatId).then((ok) => ok && actions.show('chat')) });
  const run = button({ label: 'Запустить', onclick: () => runOrStop(task, run) });
  const changed = () => { save.hidden = role.value === saved.role && profile.value === saved.profile; };
  role.addEventListener('change', changed);
  profile.addEventListener('change', changed);
  save.addEventListener('click', async () => {
    save.disabled = true;
    const response = await act('PATCH', taskUrl(id), { role: role.value, profile: profile.value || null, expectedRevision: task.revision }, 'Задача обновлена');
    save.disabled = false;
    if (response?.task) { upsertProjectTask(response.task); saved = {}; renderProjectTasks(); title.focus(); }
  });
  body.append(depsBlock, outputBlock,
    el('div', { class: 'task-assign' }, el('label', { class: 'f' }, 'Роль', role), el('label', { class: 'f' }, 'Профиль', profile), save),
    el('p', { class: 'mono-note', text: id }));
  node.append(
    el('div', { class: 'item-main' },
      el('div', { class: 'item-line' }, el('h3', null, title), state),
      el('p', { class: 'item-meta' }, meta, waiting), brief, error),
    el('div', { class: 'item-actions' }, openChat, run),
    body);
  const optional = (element, content) => { element.hidden = !content; setText(element, content || ''); };
  return {
    node,
    update(item) {
      task = item;
      const pending = pendingDependencies(task), running = task.status === 'running', stopping = task.status === 'stopping', active = running || stopping;
      node.className = 'item task-card st-' + task.status + (body.hidden ? '' : ' open');
      setTitle(task.title || '');
      const label = PROJECT_TASK_STATUS[task.status] || task.status;
      if (state.textContent !== label) state.replaceChildren(statusDot(DOT[task.status] || 'idle', label));
      setText(meta, `${ROLE_LABEL[task.role] || task.role} · ${task.profile || 'профиль подберётся сам'}`);
      optional(waiting, pending.length ? 'Ждёт: ' + pending.map(titleOf).join(', ') : '');
      optional(brief, task.brief);
      // The whole text stays in the node; the collapsed row clamps it to one line.
      optional(error, task.error);
      depsBlock.hidden = !task.dependencies?.length;
      keyedList(deps, task.dependencies || [], (dep) => dep, (dep) => {
        const li = el('li');
        return { node: li, update: () => setText(li, `${titleOf(dep)} · ${PROJECT_TASK_STATUS[S.projectTasks.get(dep)?.status] || 'нет в проекте'}`) };
      });
      outputBlock.hidden = !task.result;
      if (rendered !== task.result) output.replaceChildren(...(task.result ? [markdown(task.result)] : []));
      rendered = task.result;
      role.setAttribute('aria-label', 'Роль для задачи ' + task.title);
      profile.setAttribute('aria-label', 'Профиль для задачи ' + task.title);
      // A selection follows the task only when the saved value changes, so an unsaved choice survives.
      // A running task shows what it actually runs with.
      if (active) saved = {};
      if (saved.role !== task.role) role.value = task.role;
      const savedProfile = task.profile || '';
      syncProfileOptions(profile, saved.profile !== savedProfile ? savedProfile : profile.value);
      saved = { role: task.role, profile: savedProfile };
      role.disabled = profile.disabled = active;
      changed();
      openChat.hidden = !task.chatId;
      run.className = active ? 'danger' : '';
      setText(run.firstChild, stopping ? 'Останавливается…' : running ? 'Остановить' : 'Запустить');
      run.disabled = stopping || (!running && pending.length > 0);
      run.title = pending.length && !active ? 'Сначала завершите зависимости' : running ? 'Остановить этого проектного агента' : 'Назначить выбранную роль указанному или автоматически выбранному профилю';
    },
  };
}
function emptyBoard() {
  const title = el('h3'), text = el('p');
  const create = button({ label: 'Новая задача', icon: 'plus', onclick: openCreate });
  const all = button({ label: 'Показать все', onclick: () => setFilter('') });
  return {
    node: el('div', { class: 'list-empty', role: 'status' }, title, text, create, all),
    update({ total }) {
      setText(title, total ? 'Нет задач с этим статусом' : 'Задач пока нет');
      setText(text, total ? 'Остальные задачи скрыты фильтром.' : 'Задачи — это план проекта: что сделать, кто это делает и в каком порядке.');
      create.hidden = !!total;
      all.hidden = !total;
    },
  };
}
export function renderProjectTasks() {
  const tasks = [...S.projectTasks.values()].sort((a, b) => String(b.updatedAt || '').localeCompare(String(a.updatedAt || '')));
  const active = tasks.filter((task) => ['pending', 'blocked', 'running', 'stopping', 'interrupted'].includes(task.status)).length;
  const badge = $('nav-task-count');
  badge.textContent = active > 9 ? '9+' : String(active || '');
  if (active) badge.parentElement.setAttribute('aria-description', 'Активных задач: ' + active);
  else badge.parentElement.removeAttribute('aria-description');
  if ($('view-tasks').hidden) return;
  const lead = $('project-task-project');
  setText(lead, S.project ? `${S.project.name} · ${shortPath(S.project.path, 72)}` : 'Текущий проект');
  lead.title = S.project?.path || '';
  document.querySelectorAll('[data-task-filter]').forEach((item) => {
    setText(item, `${item.dataset.label} ${tasks.filter((task) => matches(task, item.dataset.taskFilter)).length}`);
    item.setAttribute('aria-pressed', String(item.dataset.taskFilter === S.taskFilter));
  });
  syncProfileOptions($('pt-profile'), $('pt-profile').value);
  renderTaskDependencies();
  const shown = tasks.filter((task) => matches(task, S.taskFilter));
  keyedList($('project-task-list'), shown.length ? shown : [{ total: tasks.length }], (task) => task.id || '',
    (task) => (task.id ? projectTaskRow(task) : emptyBoard()));
}
function setFilter(filter) {
  S.taskFilter = filter;
  renderProjectTasks();
}
function openCreate() {
  $('pt-error').textContent = '';
  openDialog($('task-dialog'));
}
let creating = false;
async function createProjectTask(e) {
  e.preventDefault();
  const formNode = e.currentTarget;
  if (creating || !formNode.reportValidity()) return;
  const data = new FormData(formNode);
  creating = true;
  $('pt-submit').disabled = true;
  $('pt-error').textContent = '';
  try {
    const result = await api('POST', '/api/project-tasks', {
      title: String(data.get('title') || '').trim(), brief: String(data.get('brief') || '').trim(),
      role: String(data.get('role') || 'implementer'), profile: data.get('profile') || null,
      dependencies: data.getAll('dependency').map(String),
    });
    upsertProjectTask(result.task);
    toast('Задача добавлена в проект', 'ok');
    formNode.reset();
    closeDialog($('task-dialog'));
    if (!matches(result.task, S.taskFilter)) S.taskFilter = '';
    renderProjectTasks();
    $('btn-new-task').focus();
  } catch (x) {
    $('pt-error').textContent = x.message;
  } finally {
    creating = false;
    $('pt-submit').disabled = false;
  }
}

export function init() {
  $('btn-new-task').addEventListener('click', openCreate);
  $('pt-cancel').addEventListener('click', () => { $('project-task-create').reset(); closeDialog($('task-dialog')); });
  $('pt-close').addEventListener('click', () => closeDialog($('task-dialog')));
  $('project-task-create').addEventListener('submit', createProjectTask);
  document.querySelectorAll('[data-task-filter]').forEach((item) => item.addEventListener('click', () => setFilter(item.dataset.taskFilter)));
  subscribe('tasks', renderProjectTasks);
}
