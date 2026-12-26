import { $, el, icon } from '../core/dom.js';
import { STATUS_LABEL } from '../core/format.js';
import { S, subscribe } from '../core/store.js';
import { actions } from '../core/actions.js';
import { act } from '../ui/toast.js';
import { confirmDialog } from '../ui/dialog.js';

export function renderProjects() {
  const list = $('project-list'), scroll = list.scrollTop;
  list.textContent = '';
  $('btn-show-archived').setAttribute('aria-pressed', String(S.showArchived));
  const projects = S.projects.slice();
  if (S.project && !projects.some(project => project.id === S.project.id)) projects.unshift({ ...S.project, chats: [] });
  S.expandedProjects ||= new Set(S.project ? [S.project.id] : []);
  for (const project of projects) {
    const chatsById = new Map((project.chats || []).map(chat => [chat.id, chat]));
    if (project.id === S.project?.id) for (const chat of S.chats.values()) chatsById.set(chat.id, { ...chatsById.get(chat.id), ...chat });
    const chats = [...chatsById.values()].filter(chat => S.showArchived || !chat.archivedAt)
      .sort((a, b) => String(b.updatedAt || b.ts || '').localeCompare(String(a.updatedAt || a.ts || '')));
    const expanded = S.expandedProjects.has(project.id);
    const group = el('section', { class: 'project-group' });
    const heading = el('button', { type: 'button', class: 'project-heading', 'data-project': project.id, 'aria-expanded': String(expanded), title: project.path, onclick: () => {
      if (expanded) S.expandedProjects.delete(project.id); else S.expandedProjects.add(project.id);
      renderProjects();
      [...document.querySelectorAll('.project-heading')].find(item => item.dataset.project === project.id)?.focus();
    } }, icon('folder'), el('span', { text: project.name || project.path }));
    group.append(heading);
    if (expanded) {
      if (!chats.length) group.append(el('div', { class: 'project-empty', text: [...chatsById.values()].some(chat => chat.archivedAt) ? 'Чаты в архиве' : 'Чатов пока нет' }));
      for (const chat of chats) {
        const current = project.id === S.project?.id && !S.archive && chat.id === S.status.chatId;
        const selected = S.archive?.project.id === project.id && S.archive.chat.id === chat.id;
        const stale = chat.status === 'running' && !current;
        const state = current && S.status.busy ? 'running' : stale ? 'idle' : chat.status || 'idle';
        const title = chat.title || 'Новый чат';
        group.append(el('div', { class: 'project-chat-row' + (chat.archivedAt ? ' archived' : '') },
          el('button', { type: 'button', class: 'project-chat', 'aria-current': selected || current ? 'page' : null, title: chat.title || chat.id, onclick: async () => { if (await actions.selectProjectChat(project.id, chat.id)) { closeProjects(); actions.show('chat'); } } },
            el('span', { text: title }), chat.archivedAt ? el('small', { text: 'архив' }) : el('i', { class: 'dot st st-' + state, 'aria-hidden': 'true' }), el('span', { class: 'visually-hidden', text: stale ? 'последняя запись: работал' : STATUS_LABEL[state] || state })),
          el('details', { class: 'project-chat-actions' },
            el('summary', { 'aria-label': 'Действия с чатом: ' + title, title: 'Действия с чатом' }, '⋯'),
            el('div', { class: 'project-chat-menu' },
              el('button', { type: 'button', text: chat.archivedAt ? 'Восстановить' : 'Архивировать', onclick: () => changeChatArchive(project.id, chat) }),
              el('button', { type: 'button', class: 'danger-text', text: 'Удалить', onclick: () => deleteProjectChat(project.id, chat) })))));
      }
    }
    list.append(group);
  }
  list.scrollTop = scroll;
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
