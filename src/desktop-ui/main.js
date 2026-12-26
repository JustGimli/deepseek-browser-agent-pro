import { $ } from './core/dom.js';
import { S, subscribe, notify, flush } from './core/store.js';
import { connect, retry } from './core/bridge.js';
import { actions } from './core/actions.js';
import { act } from './ui/act.js';
import { toast } from './ui/toast.js';
import * as dialog from './ui/dialog.js';
import * as projects from './views/projects.js';
import * as tasks from './views/tasks.js';
import * as settings from './views/settings.js';
import * as profiles from './views/profiles.js';
import * as header from './views/chat/header.js';
import * as timeline from './views/chat/timeline.js';
import * as todos from './views/chat/todos.js';
import * as composer from './views/chat/composer.js';
import * as folderDialog from './views/chat/folder-dialog.js';
import * as modelDialog from './views/chat/model-dialog.js';
import * as graph from './views/graph/canvas.js';

let overlayTimer = 0;
function setOnline(ok, text) {
  $('conn-chip').className = 'nav-foot ' + (ok ? 'ok' : 'bad');
  $('conn-text').textContent = text || (ok ? 'онлайн' : 'нет связи');
  clearTimeout(overlayTimer);
  if (ok) { $('conn-overlay').hidden = true; return; }
  overlayTimer = setTimeout(() => { $('conn-overlay').hidden = false; }, 700);
}

function show(view) {
  flush(); // while the old view is still the visible one, so nothing renders twice
  if (view !== 'chat') $('chat-status-details').open = false;
  $('shell').dataset.view = view; // the projects column belongs to the chat
  document.querySelectorAll('#nav > button').forEach((b) => { if (b.dataset.view === view) b.setAttribute('aria-current', 'page'); else b.removeAttribute('aria-current'); });
  document.querySelectorAll('.view').forEach((v) => { v.hidden = v.id !== 'view-' + view; });
  if (view === 'graph') graph.renderGraph();
  if (view === 'tasks') tasks.renderProjectTasks();
  if (view === 'settings') settings.refreshSettings();
  if (view === 'profiles') { profiles.renderProfiles(); profiles.reloadProfiles(); }
  if (view === 'chat') { todos.renderTodos(); if (!S.selectedChatId) $('input').focus(); }
}

async function selectProjectChat(projectId, id) {
  const request = ++S.selectionSeq;
  if (projectId === S.project?.id && id === S.status.chatId) { showLiveChat(); return true; }
  const bundle = await act('GET', `/api/projects/${encodeURIComponent(projectId)}/chats/${encodeURIComponent(id)}`);
  if (!bundle) return false;
  if (request !== S.selectionSeq) return false;
  $('chat-status-details').open = false;
  S.archive = bundle; S.selectedChatId = id; S.filter = ''; graph.refit();
  notify('status', 'agents', 'messages', 'todos', 'context', 'projects', 'graph');
  flush();
  return true;
}
const selectChat = (id) => selectProjectChat(S.project?.id, id);
function showLiveChat() {
  $('chat-status-details').open = false;
  S.selectionSeq++; S.archive = null; S.selectedChatId = null; S.filter = ''; graph.refit();
  notify('status', 'agents', 'messages', 'todos', 'context', 'projects', 'graph');
  flush();
}

Object.assign(actions, { show, selectProjectChat, selectChat, showLiveChat, focusApiSettings: settings.focusApiSettings });

document.addEventListener('keydown', (e) => {
  if (e.key === 'Escape' && $('projects-sidebar').classList.contains('open') && !document.querySelector('dialog[open]')) { e.preventDefault(); projects.closeProjects(); return; }
  if (e.key === 'Escape' && S.status.busy && !document.querySelector('dialog[open]')) { e.preventDefault(); act('POST', '/api/stop'); }
});
document.addEventListener('click', (event) => { if (!event.target.closest('#chat-status-details')) $('chat-status-details').open = false; });
$('conn-retry').addEventListener('click', retry);
document.querySelectorAll('#nav > button').forEach((b) => b.addEventListener('click', () => show(b.dataset.view)));
subscribe('connection', ({ ok, text, detail }) => {
  setOnline(ok, text);
  if (detail) $('conn-detail').textContent = detail;
});
subscribe('storage-error', (error) => toast('Не удалось сохранить проект: ' + (error || 'неизвестная ошибка'), 'bad'));

for (const module of [dialog, projects, tasks, settings, profiles, header, timeline, todos, composer, folderDialog, modelDialog, graph]) module.init();
header.renderStatus(); header.renderAgentChips(); todos.renderTodos(); timeline.renderMessages(); settings.renderSettings(); composer.autoGrow();
connect();
