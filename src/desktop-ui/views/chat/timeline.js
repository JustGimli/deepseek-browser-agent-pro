import { $, el, icon, setText } from '../../core/dom.js';
import { agentColor, fmtDur, oneLine, plural, shortPath, trunc, ROLE_LABEL, STATUS_LABEL } from '../../core/format.js';
import { S, ACTIVE, subscribe, visible, notify, agentRef } from '../../core/store.js';
import { copyButton } from '../../ui/button.js';
import { markdown } from '../../ui/markdown.js';
import { createToolCard, setToolState, toolSection } from './tool-card.js';
import { resetAsks, syncAsks, updateTitle } from './asks.js';

const MAX_NODES = 1500;
const chat = { stick: true, unseen: 0, pending: new Map(), live: null };
const box = () => $('messages');
let target = null; // detached container while the whole timeline is rebuilt
let queue = []; // live { ev } and { settle: agentId }, in arrival order

function agentTag(id) {
  if (S.filter || !id || id === 'main') return null;
  const ref = agentRef(id);
  const t = el('span', { class: 'agent-tag', title: ref.hint, text: ref.short });
  t.style.setProperty('--ag', agentColor(id));
  return t;
}

// The timeline is texts (.msg, .final) and, between them, groups of steps on the work rail (.work).
// Question cards and the "waiting for the model" row always stay below both.
const isTail = (n) => n.classList.contains('ask') || n.classList.contains('live-row');
function tailStart(b) {
  let tail = null;
  for (let c = b.lastElementChild; c && isTail(c); c = c.previousElementSibling) tail = c;
  return tail;
}
const lastContent = (b) => { const tail = tailStart(b); return tail ? tail.previousElementSibling : b.lastElementChild; };
const dropHint = (b) => { if (b.firstElementChild?.classList.contains('empty')) b.firstElementChild.remove(); };

function appendText(n) {
  const b = target || box();
  // hint stays until the first user message
  if (n.classList.contains('user') || S.filter) dropHint(b);
  const prev = lastContent(b);
  b.insertBefore(n, tailStart(b));
  if (prev?.classList.contains('work')) syncGroup(prev);
}
function appendStep(n) {
  const b = target || box();
  if (S.filter) dropHint(b);
  let group = lastContent(b);
  if (!group?.classList.contains('work')) {
    group = createGroup();
    b.insertBefore(group, tailStart(b));
  }
  group.lastElementChild.append(n);
}
/** The agent's prompt and response rows right before a call move inside it, shown only while it is open. */
function appendTool(card, agentId) {
  appendStep(card.node);
  const raws = [];
  for (let p = card.node.previousElementSibling; p?.matches('.raw-message') && p.dataset.agent === agentId; p = p.previousElementSibling) raws.unshift(p);
  if (raws.length) card.node.append(card.raws = el('div', { class: 'tool-raw' }, ...raws));
}
function createGroup() {
  const sum = el('button', { class: 'step work-sum', type: 'button', hidden: true }, el('span', { class: 'glyph' }, icon('chevron')), el('span'));
  const node = el('div', { class: 'work' }, sum, el('div', { class: 'work-steps' }));
  sum.addEventListener('click', () => { node.dataset.user = node.lastElementChild.hidden ? 'open' : 'closed'; syncGroup(node); });
  return node;
}
/** A long group that text already follows folds into one row, unless the user opened it. */
const FOLD_OVER = 8;
function syncGroup(group) {
  const [sum, steps] = group.children;
  const count = steps.children.length;
  const next = group.nextElementSibling;
  const fold = count > FOLD_OVER && !!next && !isTail(next) && !steps.querySelector('.tool.run');
  const open = !fold || group.dataset.user === 'open';
  sum.hidden = !fold;
  steps.hidden = !open;
  if (!fold) return;
  const errors = steps.querySelectorAll('.tool.err, .alert.error').length;
  sum.setAttribute('aria-expanded', String(open));
  sum.lastElementChild.replaceChildren(count + ' ' + plural(count, 'шаг', 'шага', 'шагов'));
  if (errors) sum.lastElementChild.append(', ', el('b', { text: errors + ' ' + plural(errors, 'ошибка', 'ошибки', 'ошибок') }));
}
/** Keep MAX_NODES texts and steps; an emptied group goes with its last step. */
function trim(b) {
  const nodes = b.querySelectorAll(':scope > .msg, :scope > .final, :scope > .work > .work-steps > *');
  const touched = new Set();
  for (let i = 0; i < nodes.length - MAX_NODES; i++) {
    const group = nodes[i].closest('.work');
    nodes[i].remove();
    if (group) touched.add(group);
  }
  for (const group of touched) if (group.lastElementChild.children.length) syncGroup(group); else group.remove();
}
function clearTimeline() {
  box().textContent = ''; chat.pending = new Map(); resetAsks();
}

/** One quiet row while the agent thinks. Hidden from the log's announcements: the header says it already. */
function syncLive() {
  const waiting = !S.archive && S.status.busy && !chat.pending.size && !S.asks.size &&
    (!S.filter || S.agents.get(S.filter)?.status === 'running');
  if (!waiting) { chat.live?.remove(); return; }
  chat.live ||= el('div', { class: 'step live-row', 'aria-hidden': 'true' }, el('span', { class: 'glyph spin' }), el('span'));
  const what = S.settings?.values?.PROVIDER === 'api' ? 'ответа модели…' : 'ответа DeepSeek…';
  setText(chat.live.lastElementChild, S.agents.size > 1 ? `${agentRef(S.filter || 'main').short} ждёт ${what}` : 'Ждёт ' + what);
  if (box().lastElementChild !== chat.live) { box().append(chat.live); follow(); }
}

function flushQueue() {
  let ops = queue; queue = [];
  if (ops.length > MAX_NODES) { ops = ops.slice(-MAX_NODES); clearTimeline(); syncAsks(follow); } // the rest would be trimmed anyway
  let added = 0;
  for (const op of ops) {
    if (!op.ev) settleTools(op.settle, 'lost');
    else if (addEvent(op.ev)) added++;
  }
  syncLive();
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

/** A step that changed may change its group's summary. */
function syncCard(card) {
  const group = card.node.parentNode?.parentNode;
  if (group) syncGroup(group);
}
function settleTools(agentId, st) {
  const list = chat.pending.get(agentId);
  if (!list) return;
  for (const c of list) { setToolState(c, st); syncCard(c); }
  chat.pending.delete(agentId);
}
function startTool(ev) {
  const id = ev.agentId || 'main';
  settleTools(id, 'lost'); // one call per response: an older call without a result never got one
  const card = createToolCard(ev, agentTag(ev.agentId));
  chat.pending.set(id, [card]);
  appendTool(card, id);
}
function finishTool(ev) {
  const id = ev.agentId || 'main';
  const list = chat.pending.get(id);
  const text = ev.text == null ? '' : String(ev.text);
  let card = list && list.shift();
  if (list && !list.length) chat.pending.delete(id);
  if (!card) { card = createToolCard({ name: ev.name || 'result', text: '{}', ts: ev.ts }, agentTag(id)); appendTool(card, id); }
  card.resultText = text;
  card.durNode.textContent = fmtDur(ev.ts - card.ts);
  setToolState(card, ev.isError ? 'err' : 'ok');
  if (ev.isError) card.node.insertBefore(el('div', { class: 'tool-note', text: trunc(oneLine(text.trim().split('\n')[0]), 240) }), card.body || card.raws || null);
  if (card.body) card.body.append(toolSection('Результат', text || '(пусто)'));
  syncCard(card);
}

/** Consecutive log lines of one agent share a row that expands to all of them. */
function addSys(ev) {
  const text = oneLine(ev.text == null ? '' : ev.text);
  if (!text) return;
  const agent = ev.agentId || 'main';
  const last = lastContent(target || box());
  let node = last?.classList.contains('work') ? last.lastElementChild.lastElementChild : null;
  if (!node?.classList.contains('sys') || node.dataset.agent !== agent) {
    const sum = el('button', { class: 'step sys-sum', type: 'button', 'aria-expanded': 'false' },
      el('span', { class: 'glyph' }), agentTag(ev.agentId), el('span', { class: 't' }), el('span', { class: 'n' }));
    const ul = el('ul', { class: 'sys-lines', hidden: true });
    node = el('div', { class: 'sys', 'data-agent': agent }, sum, ul);
    sum.addEventListener('click', () => { ul.hidden = !ul.hidden; sum.setAttribute('aria-expanded', String(!ul.hidden)); });
    appendStep(node);
  }
  const sum = node.firstElementChild, ul = node.lastElementChild;
  ul.append(el('li', { class: ev.level === 'dim' ? 'dim' : '', text }));
  const count = ul.children.length;
  const ok = ev.level === 'success';
  node.classList.toggle('success', ok);
  sum.querySelector('.glyph').replaceChildren(...(ok ? [icon('check')] : []));
  sum.querySelector('.t').textContent = text;
  sum.querySelector('.n').textContent = count > 1 ? '+' + (count - 1) : '';
  sum.title = count > 1 ? 'Показать все ' + count + ' ' + plural(count, 'строку', 'строки', 'строк') : text;
}
function addAlert(ev) {
  const bad = ev.level === 'error';
  appendStep(el('div', { class: 'step alert ' + (bad ? 'error' : 'warn'), role: bad ? 'alert' : null },
    el('span', { class: 'glyph', role: 'img', 'aria-label': bad ? 'ошибка' : 'предупреждение' }, icon('alert')),
    el('div', null, agentTag(ev.agentId), ev.text == null ? '' : String(ev.text))));
}
function addFinal(ev) {
  const text = ev.text == null ? '' : String(ev.text);
  const head = el('div', { class: 'final-head' }, el('span', { text: 'Итог' }), agentTag(ev.agentId), copyButton(() => text, 'Копировать'));
  appendText(el('article', { class: 'final' }, head, markdown(text)));
}
function addRaw(ev, text) {
  appendStep(el('details', { class: 'raw-message', 'data-agent': ev.agentId || 'main' },
    el('summary', { class: 'step' }, el('span', { class: 'glyph' }, icon('chevron')), agentTag(ev.agentId),
      el('span', { text: ev.role === 'prompt' ? 'Промпт, отправленный в DeepSeek' : 'Полный ответ DeepSeek' })),
    el('pre', { text })));
}
function addEvent(ev) {
  const text = ev.text == null ? '' : String(ev.text);
  if (ev.type === 'log') {
    if (/^\s*Task:/i.test(text)) return false; // already shown as the user message
    if (ev.level === 'warn' || ev.level === 'error') addAlert(ev); else addSys(ev);
  } else if (ev.role === 'user' || ev.role === 'assistant') {
    appendText(el('div', { class: 'msg ' + ev.role }, agentTag(ev.agentId), ev.role === 'user' ? text : markdown(text)));
  } else if (ev.role === 'prompt' || ev.role === 'response') {
    addRaw(ev, text);
  } else if (ev.role === 'tool') {
    if (ev.phase === 'result' || (ev.phase == null && !ev.name)) finishTool(ev); else startTool(ev);
  } else if (ev.role === 'final') addFinal(ev);
  else addSys({ level: 'info', text });
  return true;
}

const EXAMPLES = [
  'Разберись в структуре проекта и объясни, как он устроен.',
  'Запусти тесты и исправь то, что падает.',
  'Проверь незакоммиченные изменения и найди в них ошибки.',
];
const folderLine = () => (S.status.workingDir ? 'Агент будет работать в папке ' + shortPath(S.status.workingDir) : 'Опишите задачу в поле внизу.');
function fillInput(text) {
  const input = $('input');
  input.value = text;
  input.dispatchEvent(new Event('input', { bubbles: true }));
  input.focus();
}
function emptyState() {
  if (S.filter) return el('div', { class: 'empty' }, el('p', { text: `У агента «${agentRef(S.filter).name}» пока нет сообщений.` }));
  if (S.archive) return el('div', { class: 'empty' }, el('p', { text: S.archive.chat.legacy ? 'Для этого старого чата локальная переписка недоступна.' : 'В этом чате пока нет сохранённых сообщений.' }));
  return el('div', { class: 'empty' },
    el('h2', { text: 'Что нужно сделать?' }),
    el('p', { class: 'empty-dir', title: S.status.workingDir, text: folderLine() }),
    el('div', { class: 'examples', role: 'group', 'aria-label': 'Примеры задач' },
      ...EXAMPLES.map((text) => el('button', { type: 'button', text, onclick: () => fillInput(text) }))));
}
function syncEmpty() {
  const line = box().querySelector('.empty-dir');
  if (line) { setText(line, folderLine()); line.title = S.status.workingDir || ''; }
}
export function renderMessages() {
  const source = S.archive?.messages || S.messages;
  // Drop queued events this render already includes. An archive view may still be owed newer ones.
  const covered = new Set(source);
  queue = S.archive ? queue.filter((op) => op.ev && !covered.has(op.ev) && visible(op.ev)) : [];
  clearTimeline();
  const b = box();
  const visibleMessages = source.filter(visible);
  target = el('div');
  for (const ev of visibleMessages) addEvent(ev);
  trim(target);
  b.append(...target.childNodes);
  target = null;
  const archiveTasks = S.archive ? [...(S.archive.tasks || []), ...(S.archive.projectTasks || [])] : [];
  if (archiveTasks.length) b.prepend(el('section', { class: 'chat-task-history' },
    el('h3', { text: 'Задачи чата' }),
    el('ul', null, ...archiveTasks.map(task => {
      const who = task.agentId ? agentRef(task.agentId) : null;
      return el('li', null,
        el('span', { text: task.title || task.id }),
        el('small', { title: who?.hint, text: [STATUS_LABEL[task.status] || task.status, who?.name || ROLE_LABEL[task.role] || task.role].filter(Boolean).join(' · ') }));
    }))));
  for (const [id, a] of S.agents) if (!ACTIVE.has(a.status)) settleTools(id, 'lost');
  syncAsks(follow);
  if (S.archive ? !visibleMessages.length && !archiveTasks.length : S.filter ? !b.children.length : !visibleMessages.some((m) => m.role === 'user')) b.prepend(emptyState());
  syncLive();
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
  subscribe('asks', () => { syncAsks(follow); syncLive(); });
  subscribe(['status', 'agents'], () => { syncLive(); syncEmpty(); });
  subscribe('settle', (agentId) => enqueue({ settle: agentId }));
}
