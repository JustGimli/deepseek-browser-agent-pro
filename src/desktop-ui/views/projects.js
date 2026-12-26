import { $, el, icon, setText, keyedList } from '../core/dom.js';
import { STATUS_LABEL } from '../core/format.js';
import { S, subscribe } from '../core/store.js';
import { actions } from '../core/actions.js';
import { act } from '../ui/act.js';
import { confirmDialog } from '../ui/dialog.js';

function chatRow(projectId) {
  let chat;
  const title = el('span'), archivedMark = el('small', { text: 'архив' }), dot = el('i', { 'aria-hidden': 'true' }), state = el('span', { class: 'visually-hidden' });
  const open = el('button', { type: 'button', class: 'project-chat', onclick: async () => { if (await actions.selectProjectChat(projectId, chat.id)) { closeProjects(); actions.show('chat'); } } });
  const summary = el('summary', { title: 'Действия с чатом' }, icon('more'));
  const menuAction = (fn) => () => { menu.open = false; fn(projectId, chat); };
  const toggleArchive = el('button', { type: 'button', onclick: menuAction(changeChatArchive) });
  const menu = el('details', { class: 'project-chat-actions' }, summary,
    el('div', { class: 'project-chat-menu' }, toggleArchive, el('button', { type: 'button', class: 'danger', text: 'Удалить', onclick: menuAction(deleteProjectChat) })));
  const node = el('div', { class: 'project-chat-row' }, open, menu);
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
      const mark = chat.archivedAt ? archivedMark : dot;
      if (open.children[1] !== mark) open.replaceChildren(title, mark, state);
      dot.className = 'dot st st-' + status;
      setText(state, stale ? 'последняя запись: работал' : STATUS_LABEL[status] || status);
      summary.setAttribute('aria-label', 'Действия с чатом: ' + name);
      setText(toggleArchive, chat.archivedAt ? 'Восстановить' : 'Архивировать');
    },
  };
}
function projectGroup({ id }) {
  const label = el('span');
  const heading = el('button', { type: 'button', class: 'project-heading', 'data-project': id, onclick: () => {
    if (!S.expandedProjects.delete(id)) S.expandedProjects.add(id);
    renderProjects();
  } }, icon('folder'), label);
  const node = el('section', { class: 'project-group' });
  const createRow = (row) => {
    if (row.key === 'heading') return { node: heading, update() {} };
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
      const rows = [{ key: 'heading' }];
      if (expanded) {
        if (!chats.length) rows.push({ key: 'empty', text: [...chatsById.values()].some(chat => chat.archivedAt) ? 'Чаты в архиве' : 'Чатов пока нет' });
        for (const chat of chats) rows.push({ key: 'chat:' + chat.id, chat });
      }
      keyedList(node, rows, (row) => row.key, createRow);
    },
  };
}
export function renderProjects() {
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
  $('projects-sidebar').classList.remove('open');
  $('projects-sidebar').removeAttribute('role');
  $('projects-sidebar').removeAttribute('aria-modal');
  $('projects-backdrop').hidden = true;
  $('col').inert = false; $('nav').inert = false;
  $('btn-projects').setAttribute('aria-expanded', 'false');
}
function openProjects() {
  if (window.innerWidth > 1160) return;
  $('projects-sidebar').classList.add('open');
  $('projects-sidebar').setAttribute('role', 'dialog');
  $('projects-sidebar').setAttribute('aria-modal', 'true');
  $('projects-backdrop').hidden = false;
  $('col').inert = true; $('nav').inert = true;
  $('btn-projects').setAttribute('aria-expanded', 'true');
  $('btn-projects-close').focus();
}

export function init() {
  $('btn-projects').addEventListener('click', openProjects);
  $('btn-show-archived').addEventListener('click', () => { S.showArchived = !S.showArchived; renderProjects(); });
  $('btn-projects-close').addEventListener('click', () => { closeProjects(); $('btn-projects').focus(); });
  $('projects-backdrop').addEventListener('click', () => { closeProjects(); $('btn-projects').focus(); });
  window.addEventListener('resize', () => { if (window.innerWidth > 1160 && $('projects-sidebar').classList.contains('open')) closeProjects(); });
  subscribe('projects', renderProjects);
}
