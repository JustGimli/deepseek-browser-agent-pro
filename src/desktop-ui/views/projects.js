import { $, el, icon, setText, keyedList, atLeast } from '../core/dom.js';
import { STATUS_LABEL } from '../core/format.js';
import { S, subscribe } from '../core/store.js';
import { actions } from '../core/actions.js';
import { act } from '../ui/act.js';
import { confirmDialog } from '../ui/dialog.js';
import { iconButton } from '../ui/button.js';
import { menu } from '../ui/menu.js';

const NOTABLE = new Set(['running', 'waiting', 'error', 'failover']);

function chatRow(projectId) {
  let chat;
  const title = el('span'), archivedMark = el('small', { text: 'архив' }), dot = el('i', { 'aria-hidden': 'true' }), state = el('span', { class: 'visually-hidden' });
  const open = el('button', { type: 'button', class: 'project-chat', onclick: async () => {
    if (await actions.selectProjectChat(projectId, chat.id)) { closeProjects(); actions.show('chat'); }
  } }, title, archivedMark, dot, state);
  const more = iconButton({ label: 'Действия с чатом', icon: 'more', class: 'project-chat-more' });
  const list = menu(more, [
    { label: 'Архивировать', onclick: () => changeChatArchive(projectId, chat) },
    { label: 'Удалить', danger: true, onclick: () => deleteProjectChat(projectId, chat) },
  ]);
  const archiveLabel = list.firstChild.lastChild;
  const node = el('div', { class: 'project-chat-row' }, open, more, list);
  return {
    node,
    update(item) {
      chat = item.chat;
      const current = projectId === S.project?.id && !S.archive && chat.id === S.status.chatId;
      const selected = S.archive?.project.id === projectId && S.archive.chat.id === chat.id;
      const stale = chat.status === 'running' && !current;
      const status = current && S.status.busy ? 'running' : stale ? 'idle' : chat.status || 'idle';
      const name = chat.title || 'Новый чат';
      node.classList.toggle('archived', !!chat.archivedAt);
      if (selected || current) open.setAttribute('aria-current', 'page'); else open.removeAttribute('aria-current');
      open.title = chat.title || chat.id;
      setText(title, name);
      archivedMark.hidden = !chat.archivedAt;
      dot.className = 'dot st st-' + status;
      dot.hidden = !!chat.archivedAt || !NOTABLE.has(status);
      setText(state, stale ? 'последняя запись: работал' : STATUS_LABEL[status] || status);
      more.setAttribute('aria-label', 'Действия с чатом: ' + name);
      more.title = 'Действия с чатом';
      list.setAttribute('aria-label', 'Действия с чатом: ' + name);
      setText(archiveLabel, chat.archivedAt ? 'Восстановить' : 'Архивировать');
    },
  };
}
function projectGroup({ id }) {
  const label = el('span');
  const heading = el('button', { type: 'button', class: 'project-heading', 'data-project': id, onclick: () => {
    if (!S.expandedProjects.delete(id)) S.expandedProjects.add(id);
    renderProjects();
  } }, icon('chevron', 'chev'), icon('folder'), label);
  let target;
  const plus = iconButton({ label: 'Новый чат в проекте', icon: 'plus', class: 'project-new-chat', onclick: () => newChat(target) });
  const headingRow = el('div', { class: 'project-heading-row' }, heading, plus);
  const node = el('section', { class: 'project-group' });
  const createRow = (row) => {
    if (row.key === 'heading') return { node: headingRow, update() {} };
    if (row.key === 'empty') { const n = el('div', { class: 'project-empty' }); return { node: n, update: (item) => setText(n, item.text) }; }
    return chatRow(id);
  };
  return {
    node,
    update(project) {
      const chatsById = new Map((project.chats || []).map(chat => [chat.id, chat]));
      if (project.id === S.project?.id) for (const chat of S.chats.values()) chatsById.set(chat.id, { ...chatsById.get(chat.id), ...chat });
      const chats = [...chatsById.values()].filter(chat => S.showArchived || !chat.archivedAt)
        .sort((a, b) => String(b.updatedAt || b.ts || '').localeCompare(String(a.updatedAt || a.ts || '')));
      const expanded = S.expandedProjects.has(project.id);
      heading.setAttribute('aria-expanded', String(expanded));
      heading.title = project.path;
      setText(label, project.name || project.path);
      target = project;
      plus.setAttribute('aria-label', 'Новый чат в проекте: ' + (project.name || project.path));
      blockWhileBusy(plus, 'Новый чат в проекте');
      const rows = [{ key: 'heading' }];
      if (expanded) {
        if (!chats.length) rows.push({ key: 'empty', text: [...chatsById.values()].some(chat => chat.archivedAt) ? 'Чаты в архиве' : 'Чатов пока нет' });
        for (const chat of chats) rows.push({ key: 'chat:' + chat.id, chat });
      }
      keyedList(node, rows, (row) => row.key, createRow);
    },
  };
}
function renderProjects() {
  $('btn-show-archived').setAttribute('aria-pressed', String(S.showArchived));
  const projects = S.projects.slice();
  if (S.project && !projects.some(project => project.id === S.project.id)) projects.unshift({ ...S.project, chats: [] });
  S.expandedProjects ||= new Set(S.project ? [S.project.id] : []);
  keyedList($('project-list'), projects, (project) => project.id, projectGroup);
}

const projectChatPath = (projectId, id) => `/api/projects/${encodeURIComponent(projectId)}/chats/${encodeURIComponent(id)}`;
async function changeChatArchive(projectId, chat) {
  const archived = !chat.archivedAt;
  if (!await act('PATCH', projectChatPath(projectId, chat.id), { archived }, archived ? 'Чат в архиве' : 'Чат восстановлен')) return;
  if (S.archive?.project.id === projectId && S.archive.chat.id === chat.id) actions.showLiveChat();
}
async function deleteProjectChat(projectId, chat) {
  if (!await confirmDialog('Удалить чат?', `Локальная переписка «${chat.title || 'Новый чат'}» и её история задач будут удалены без возможности восстановления. Чат в DeepSeek не удаляется.`, 'Удалить')) return;
  if (!await act('DELETE', projectChatPath(projectId, chat.id), undefined, 'Локальный чат удалён')) return;
  if (S.archive?.project.id === projectId && S.archive.chat.id === chat.id) actions.showLiveChat();
}

export function closeProjects() {
  const sidebar = $('projects-sidebar');
  if (!sidebar.classList.contains('open')) return;
  sidebar.classList.remove('open');
  sidebar.removeAttribute('role');
  sidebar.removeAttribute('aria-modal');
  $('projects-backdrop').hidden = true;
  $('col').inert = false; $('nav').inert = false;
  $('btn-projects').setAttribute('aria-expanded', 'false');
  $('btn-projects').focus();
}
function openProjects() {
  if (atLeast().matches) return;
  $('projects-sidebar').classList.add('open');
  $('projects-sidebar').setAttribute('role', 'dialog');
  $('projects-sidebar').setAttribute('aria-modal', 'true');
  $('projects-backdrop').hidden = false;
  $('col').inert = true; $('nav').inert = true;
  $('btn-projects').setAttribute('aria-expanded', 'true');
  $('btn-projects-close').focus();
}

function blockWhileBusy(button, title) {
  button.disabled = !!S.status.busy;
  button.title = button.disabled ? 'Нельзя начать новый чат, пока агент работает' : title;
}
function renderNewChat() {
  blockWhileBusy($('btn-new'), '');
  for (const plus of $('project-list').querySelectorAll('.project-new-chat')) blockWhileBusy(plus, 'Новый чат в проекте');
}
let startingChat = false;
/** Starts a chat in the given project (default: the current one); switching folders opens it server-side. */
async function newChat(project) {
  if (startingChat) return;
  startingChat = true;
  try {
    const elsewhere = project && project.id !== S.project?.id;
    if (!await act('POST', elsewhere ? '/api/workdir' : '/api/new-chat', elsewhere ? { path: project.path } : undefined)) return;
    if (project) { S.expandedProjects.add(project.id); renderProjects(); }
    closeProjects();
    actions.showLiveChat();
    if (project) actions.show('chat');
  } finally { startingChat = false; }
}

export function init() {
  $('btn-projects').addEventListener('click', openProjects);
  $('btn-new').addEventListener('click', () => newChat());
  $('btn-show-archived').addEventListener('click', () => { S.showArchived = !S.showArchived; renderProjects(); });
  $('btn-projects-close').addEventListener('click', closeProjects);
  $('projects-backdrop').addEventListener('click', closeProjects);
  atLeast().addEventListener('change', (e) => { if (e.matches) closeProjects(); });
  subscribe('projects', renderProjects);
  subscribe('status', renderNewChat);
}
