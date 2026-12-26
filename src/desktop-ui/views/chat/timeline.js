import { $, el, icon } from '../../core/dom.js';
import { agentColor, fmtDur, oneLine, trunc, STATUS_LABEL } from '../../core/format.js';
import { S, ACTIVE, subscribe, visible, notify } from '../../core/store.js';
import { copyButton } from '../../ui/button.js';
import { markdown } from '../../ui/markdown.js';
import { createToolCard, setToolState, toolSection } from './tool-card.js';
import { resetAsks, syncAsks, updateTitle } from './asks.js';

const MAX_NODES = 1500;
const chat = { stick: true, unseen: 0, sys: null, pending: new Map() };
const box = () => $('messages');
let target = null; // detached container while the whole timeline is rebuilt
let queue = []; // live { ev } and { settle: agentId }, in arrival order

function agentTag(id) {
  if (S.filter || !id || id === 'main') return null;
  const t = el('span', { class: 'agent-tag', text: id });
  t.style.setProperty('--ag', agentColor(id));
  return t;
}
function appendNode(n, isSys) {
  const b = target || box();
  // hint stays until the first user message
  if (n.classList.contains('user') || S.filter) { if (b.firstElementChild?.classList.contains('empty')) b.firstElementChild.remove(); }
  if (!isSys) chat.sys = null;
  let ask = null; // ask cards stay last
  for (let c = b.lastElementChild; c?.classList.contains('ask'); c = c.previousElementSibling) ask = c;
  b.insertBefore(n, ask);
}
function trim(b) {
  while (b.children.length > MAX_NODES) b.firstElementChild.remove();
}
function clearTimeline() {
  box().textContent = ''; chat.sys = null; chat.pending = new Map(); resetAsks();
}
function flushQueue() {
  let ops = queue; queue = [];
  if (ops.length > MAX_NODES) { ops = ops.slice(-MAX_NODES); clearTimeline(); syncAsks(follow); } // the rest would be trimmed anyway
  let added = 0;
  for (const op of ops) {
    if (!op.ev) settleTools(op.settle, 'lost');
    else if (addEvent(op.ev)) added++;
  }
  if (!added) return;
  trim(box());
  if (chat.stick) scrollEnd();
  else { chat.unseen += added; updateJump(); }
}
export function scrollEnd() {
  const b = box();
  b.scrollTop = b.scrollHeight;
  chat.stick = true; chat.unseen = 0; updateJump();
}
function updateJump() {
  $('jump').hidden = chat.stick;
  $('jump-n').textContent = chat.unseen ? String(chat.unseen) : '';
}

function settleTools(agentId, st) {
  const list = chat.pending.get(agentId);
  if (!list) return;
  for (const c of list) setToolState(c, st);
  chat.pending.delete(agentId);
}
function startTool(ev) {
  const id = ev.agentId || 'main';
  settleTools(id, 'lost'); // one call per response: an older call without a result never got one
  const card = createToolCard(ev, agentTag(ev.agentId));
  chat.pending.set(id, [card]);
  appendNode(card.node);
}
function finishTool(ev) {
  const id = ev.agentId || 'main';
  const list = chat.pending.get(id);
  const text = ev.text == null ? '' : String(ev.text);
  let card = list && list.shift();
  if (list && !list.length) chat.pending.delete(id);
  if (!card) { card = createToolCard({ name: ev.name || 'result', text: '{}', ts: ev.ts }, agentTag(id)); appendNode(card.node); }
  card.resultText = text;
  card.durNode.textContent = fmtDur(ev.ts - card.ts);
  setToolState(card, ev.isError ? 'err' : 'ok');
  if (ev.isError) card.node.insertBefore(el('div', { class: 'tool-note', text: trunc(oneLine(text), 240) }), card.body || null);
  if (card.body) card.body.append(toolSection('Результат', text || '(пусто)'));
}

function addSys(ev) {
  const text = oneLine(ev.text == null ? '' : ev.text);
  if (!text) return;
  if (!chat.sys) {
    const sum = el('button', { class: 'sys-sum', type: 'button', 'aria-expanded': 'false' }, el('i', { class: 'dot' }), el('span', { class: 't' }), el('span', { class: 'n' }));
    const ul = el('ul', { class: 'sys-lines', hidden: true });
    const node = el('div', { class: 'sys' }, sum, ul);
    sum.addEventListener('click', () => { ul.hidden = !ul.hidden; sum.setAttribute('aria-expanded', String(!ul.hidden)); });
    chat.sys = { node, sum, ul, count: 0 };
    appendNode(node, true);
  }
  const g = chat.sys;
  g.count++;
  g.ul.append(el('li', { class: ev.level === 'dim' ? 'dim' : '', text }));
  g.node.classList.toggle('success', ev.level === 'success');
  g.sum.querySelector('.t').textContent = text;
  g.sum.querySelector('.n').textContent = g.count > 1 ? '+' + (g.count - 1) : '';
  g.sum.title = g.count > 1 ? 'Показать все ' + g.count + ' строк' : text;
}
function addAlert(ev) {
  const bad = ev.level === 'error';
  const body = el('div');
  const tag = agentTag(ev.agentId); if (tag) body.append(tag);
  body.append(ev.text == null ? '' : String(ev.text));
  appendNode(el('div', { class: 'alert ' + (bad ? 'error' : 'warn'), role: bad ? 'alert' : null }, icon('alert'), body));
}
function addFinal(ev) {
  const text = ev.text == null ? '' : String(ev.text);
  const head = el('div', { class: 'final-head' }, el('span', { text: 'Итог' }));
  const tag = agentTag(ev.agentId); if (tag) head.append(tag);
  head.append(copyButton(() => text, 'Копировать'));
  appendNode(el('article', { class: 'final' }, head, markdown(text)));
}
function addEvent(ev) {
  const text = ev.text == null ? '' : String(ev.text);
  if (ev.type === 'log') {
    if (/^\s*Task:/i.test(text)) return false; // already shown as the user message
    if (ev.level === 'warn' || ev.level === 'error') addAlert(ev); else addSys(ev);
  } else if (ev.role === 'user' || ev.role === 'assistant') {
    const n = el('div', { class: 'msg ' + ev.role }); const tag = agentTag(ev.agentId);
    if (tag) n.append(tag);
    n.append(ev.role === 'user' ? text : markdown(text)); appendNode(n);
  } else if (ev.role === 'prompt' || ev.role === 'response') {
    appendNode(el('details', { class: 'raw-message' }, el('summary', { text: ev.role === 'prompt' ? 'Промпт, отправленный в DeepSeek' : 'Полный ответ DeepSeek' }), el('pre', { text })));
  } else if (ev.role === 'tool') {
    if (ev.phase === 'result' || (ev.phase == null && !ev.name)) finishTool(ev); else startTool(ev);
  } else if (ev.role === 'final') addFinal(ev);
  else addSys({ level: 'info', text });
  return true;
}

function emptyState() {
  if (S.filter) return el('div', { class: 'empty' }, el('p', { text: 'У агента ' + S.filter + ' пока нет сообщений.' }));
  if (S.archive) return el('div', { class: 'empty' }, el('p', { text: S.archive.chat.legacy ? 'Для этого старого чата локальная переписка недоступна.' : 'В этом чате пока нет сохранённых сообщений.' }));
  return el('div', { class: 'empty' },
    el('div', { class: 'logo', text: 'DS' }),
    el('h2', { text: 'Что нужно сделать?' }));
}
export function renderMessages() {
  const source = S.archive?.messages || S.messages;
  // Drop queued events this render already includes. An archive view may still be owed newer ones.
  const covered = new Set(source);
  queue = S.archive ? queue.filter((op) => op.ev && !covered.has(op.ev) && visible(op.ev)) : [];
  clearTimeline();
  const b = box();
  const visibleMessages = source.filter(visible);
  target = new DocumentFragment();
  for (const ev of visibleMessages) addEvent(ev);
  trim(target);
  b.append(target);
  target = null;
  const archiveTasks = S.archive ? [...(S.archive.tasks || []), ...(S.archive.projectTasks || [])] : [];
  if (archiveTasks.length) b.prepend(el('section', { class: 'chat-task-history' },
    el('h3', { text: 'Задачи чата' }),
    el('ul', null, ...archiveTasks.map(task => el('li', null,
      el('span', { text: task.title || task.id }),
      el('small', { text: [STATUS_LABEL[task.status] || task.status, task.agentLabel || task.role || task.agentId].filter(Boolean).join(' · ') }))))));
  for (const [id, a] of S.agents) if (!ACTIVE.has(a.status)) settleTools(id, 'lost');
  syncAsks(follow);
  if (S.archive ? !visibleMessages.length && !archiveTasks.length : S.filter ? !b.children.length : !visibleMessages.some((m) => m.role === 'user')) b.prepend(emptyState());
  scrollEnd();
}

const follow = () => { if (chat.stick) scrollEnd(); };

export function init() {
  $('jump').addEventListener('click', scrollEnd);
  box().addEventListener('scroll', () => {
    const b = box(); chat.stick = b.scrollHeight - b.scrollTop - b.clientHeight < 60;
    if (chat.stick) chat.unseen = 0;
    updateJump();
  }, { passive: true });
  const enqueue = (op) => { queue.push(op); notify('timeline'); };
  subscribe('event', (ev) => { if (visible(ev)) enqueue({ ev }); });
  subscribe('timeline', flushQueue);
  subscribe('ask-count', updateTitle);
  subscribe('messages', renderMessages);
  subscribe('asks', () => syncAsks(follow));
  subscribe('settle', (agentId) => enqueue({ settle: agentId }));
}
