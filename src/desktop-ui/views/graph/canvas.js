import { $, el, svgEl, icon, keyedList } from '../../core/dom.js';
import { plural, oneLine, STATUS_LABEL } from '../../core/format.js';
import { S, subscribe, agentRef } from '../../core/store.js';
import { NODE, layout, edgePath } from './layout.js';
import { renderDetail, relation } from './detail.js';
import { actions } from '../../core/actions.js';
import { statusDot } from '../../ui/status.js';

const graph = { x: 0, y: 0, k: 1, fitted: false, manual: false, selectedId: null, w: 0, h: 0 };

export function renderGraph() {
  if ($('view-graph').hidden) return;
  let rootChat = S.chats.get(S.selectedChatId) || S.chats.get(S.status.chatId) || [...S.chats.values()].findLast(c => c.agentId === 'main');
  const visited = new Set();
  while (rootChat && !visited.has(rootChat.id)) {
    visited.add(rootChat.id);
    const childTask = [...S.tasks.values()].find(t => t.chatId === rootChat.id && S.links.some(l => ['spawn', 'failover'].includes(l.kind) && l.to === t.id));
    const parentId = S.links.find(l => ['spawn', 'failover'].includes(l.kind) && l.to === childTask?.id)?.from;
    const parentChat = S.chats.get(S.tasks.get(parentId)?.chatId);
    if (!parentChat) break;
    rootChat = parentChat;
  }
  const chats = rootChat ? [{ ...rootChat, type: 'chat', parentId: null }] : [];
  const visibleTasks = new Map([...S.tasks.values()].filter(t => t.chatId === rootChat?.id).map(t => [t.id, t]));
  let added;
  do {
    added = false;
    for (const link of S.links) {
      if (!['spawn', 'failover'].includes(link.kind) || !visibleTasks.has(link.from) || visibleTasks.has(link.to) || !S.tasks.has(link.to)) continue;
      visibleTasks.set(link.to, S.tasks.get(link.to)); added = true;
    }
  } while (added);
  const tasks = [...visibleTasks.values()].map(t => ({ ...t, type: 'task', taskId: t.id, parentId: S.links.find(l => ['spawn', 'failover'].includes(l.kind) && l.to === t.id && visibleTasks.has(l.from))?.from || rootChat?.id }));
  const taskById = new Map(tasks.map(t => [t.id, t]));
  const nodes = [...chats, ...tasks];
  const nodeById = new Map(nodes.map((n) => [n.id, n]));
  $('graph-empty').hidden = nodes.length > 0;
  $('graph-layout').classList.toggle('empty', !nodes.length);
  $('graph-count').textContent = nodes.length ? nodes.length + ' ' + plural(nodes.length, 'узел', 'узла', 'узлов') : '';
  const links = S.links.filter(l => nodeById.has(l.from) && nodeById.has(l.to));
  for (const t of tasks) if (t.parentId === rootChat?.id) links.push({ from: rootChat.id, to: t.id, kind: 'contains' });
  const nameOf = (id) => nodeById.get(id)?.title || nodeById.get(id)?.label || id;
  setList([
    ...nodes.map((n) => `${n.type === 'chat' ? 'Чат' : 'Задача'}: ${n.title || n.label || n.id}; профиль ${n.profile || 'не указан'}; ${STATUS_LABEL[n.status] || n.status || 'ожидает'}`),
    ...links.map((l) => relation(l, nameOf)),
  ]);
  const { pos, width, height } = layout(nodes);
  const geometryChanged = graph.w !== width || graph.h !== height;
  graph.w = width; graph.h = height;
  if (!nodeById.has(graph.selectedId)) graph.selectedId = tasks.findLast(t => t.status === 'running')?.id || tasks.at(-1)?.id || rootChat?.id || null;
  renderDetail(nodeById.get(graph.selectedId), { links, nameOf, taskById });
  keyedList($('graph-edges'), links.filter((l) => pos.has(l.from) && pos.has(l.to)).map((l) => {
    const live = ['spawn', 'assign'].includes(l.kind) && nodeById.get(l.to)?.status === 'running';
    const kind = live ? 'live' : (['result', 'failover'].includes(l.kind) ? l.kind : 'spawn');
    return { from: l.from, key: `${l.from} ${l.to} ${l.kind}`, kind, d: edgePath(pos.get(l.from), pos.get(l.to), l.kind), text: relation(l, nameOf) };
  }), (e) => e.key, createEdge);
  keyedList($('graph-nodes'), nodes.map((a) => ({ a, p: pos.get(a.id), sel: graph.selectedId === a.id })), (n) => n.a.id, createNode);
  if ((!graph.fitted || (geometryChanged && !graph.manual)) && nodes.length) fitGraph();
  applyView();
}

let listed = '';
function setList(rows) {
  const key = rows.join('\n');
  if (key === listed) return;
  listed = key;
  $('graph-list').replaceChildren(...rows.map((text) => el('li', { text })));
}

/** Rows persist across renders (focus, hover); `draw` runs only when `key` changes. */
function row(node, keyOf, draw) {
  let last;
  return { node, update(item) { const key = keyOf(item); if (key !== last) { last = key; draw(item); } } };
}

function createEdge() {
  const path = svgEl('path', {}), title = svgEl('title', {});
  path.append(title);
  return row(path, (e) => [e.kind, e.d, e.text].join('|'), (e) => {
    path.setAttribute('d', e.d);
    path.setAttribute('class', 'edge ' + e.kind);
    path.setAttribute('marker-end', `url(#ar-${e.kind})`);
    path.setAttribute('data-from', e.from);
    title.textContent = e.text;
  });
}

function createNode({ a: { id } }) {
  const g = svgEl('g', { role: 'button', tabindex: 0, 'data-node-id': id });
  const go = () => { graph.selectedId = id; renderGraph(); };
  g.addEventListener('click', go);
  g.addEventListener('keydown', (e) => { if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); go(); } });
  const who = (a) => a.type === 'chat' && !a.agentId ? null : agentRef(a.agentId || a.id);
  const keyOf = ({ a, p, sel }) => JSON.stringify([a.type, a.status, a.title, a.task, a.profile, who(a), p.x, p.y, sel]);
  return row(g, keyOf, ({ a, p, sel }) => {
    const st = a.status || 'idle', label = STATUS_LABEL[st] || st;
    const kind = a.type === 'chat' ? 'Чат' : 'Задача';
    const title = a.title || a.id, task = oneLine(a.title || a.task || ''), agent = who(a);
    g.setAttribute('class', `gnode type-${a.type} st-${st}` + (sel ? ' sel' : ''));
    g.setAttribute('aria-label', `${kind} ${title}, ${label}. ${task}`);
    g.setAttribute('transform', `translate(${p.x},${p.y})`);
    const state = statusDot(st);
    state.classList.add('state');
    const body = svgEl('foreignObject', { width: NODE.w, height: NODE.h });
    body.append(el('div', { class: 'node-body' },
      el('div', { class: 'node-head' }, a.type === 'chat' ? icon('chat') : null, el('span', { class: 'kind', text: kind }), state),
      el('div', { class: 'title', text: title }),
      el('div', { class: 'sub', text: [agent?.short, a.profile].filter(Boolean).join(' · ') })));
    g.replaceChildren(
      svgEl('rect', { class: 'card', width: NODE.w, height: NODE.h, rx: 10 }),
      body,
      svgEl('title', {}, `${kind}: ${title} [${label}]\n${task}${agent ? '\n' + agent.hint : ''}`));
  });
}

function applyView() {
  const r = document.getElementById('graph-root');
  if (r) r.setAttribute('transform', `translate(${graph.x} ${graph.y}) scale(${graph.k})`);
}
function fitGraph() {
  const r = $('graph').getBoundingClientRect();
  if (!r.width || !graph.w) return;
  graph.k = Math.max(0.15, Math.min(1, (r.width - 24) / graph.w, (r.height - 24) / graph.h));
  graph.x = (r.width - graph.w * graph.k) / 2;
  graph.y = 16;
  graph.fitted = true; graph.manual = false; applyView();
}
function zoomAt(f, cx, cy) {
  const k = Math.max(0.15, Math.min(2.5, graph.k * f)), r = k / graph.k;
  graph.x = cx - (cx - graph.x) * r; graph.y = cy - (cy - graph.y) * r; graph.k = k;
  graph.fitted = true; graph.manual = true; applyView();
}
function initGraphInput() {
  const svg = $('graph');
  let drag = null;
  svg.addEventListener('pointerdown', (e) => { if (e.button === 0) drag = { x: e.clientX, y: e.clientY, gx: graph.x, gy: graph.y, moved: false, id: e.pointerId }; });
  svg.addEventListener('pointermove', (e) => {
    if (!drag) return;
    const dx = e.clientX - drag.x, dy = e.clientY - drag.y;
    if (!drag.moved && Math.hypot(dx, dy) < 5) return;
    if (!drag.moved) { drag.moved = true; svg.setPointerCapture(drag.id); svg.classList.add('panning'); }
    graph.x = drag.gx + dx; graph.y = drag.gy + dy; graph.fitted = true; graph.manual = true; applyView();
  });
  const end = () => { drag = null; svg.classList.remove('panning'); };
  svg.addEventListener('pointerup', end); svg.addEventListener('pointercancel', end);
  svg.addEventListener('wheel', (e) => {
    e.preventDefault();
    const r = svg.getBoundingClientRect();
    zoomAt(e.deltaY < 0 ? 1.12 : 1 / 1.12, e.clientX - r.left, e.clientY - r.top);
  }, { passive: false });
  const center = (f) => { const r = svg.getBoundingClientRect(); zoomAt(f, r.width / 2, r.height / 2); };
  $('btn-zoom-in').addEventListener('click', () => center(1.25));
  $('btn-zoom-out').addEventListener('click', () => center(1 / 1.25));
  $('btn-fit').addEventListener('click', fitGraph);
  new ResizeObserver(() => { if (!graph.manual && !$('view-graph').hidden) fitGraph(); }).observe($('graph-wrap'));
}
/** The persistent skeleton: arrow heads, then edges under nodes. */
function initCanvas() {
  const defs = svgEl('defs', {});
  for (const k of ['spawn', 'result', 'failover', 'live']) {
    const mk = svgEl('marker', { id: 'ar-' + k, viewBox: '0 0 10 10', refX: 9, refY: 5, markerWidth: 7, markerHeight: 7, markerUnits: 'userSpaceOnUse', orient: 'auto' });
    mk.append(svgEl('path', { d: 'M0 0L10 5L0 10z', class: 'arrow ' + k })); defs.append(mk);
  }
  const root = svgEl('g', { id: 'graph-root' });
  root.append(defs, svgEl('g', { id: 'graph-edges' }), svgEl('g', { id: 'graph-nodes' }));
  $('graph').append(root);
}
function renderLegend() {
  const group = (title, ...rows) => el('div', null, el('h3', { text: title }), ...rows);
  const shape = (cls, text) => el('span', null, el('i', { class: 'shape ' + cls, 'aria-hidden': 'true' }), text);
  const line = ([kind, text]) => {
    const s = svgEl('svg', { viewBox: '0 0 26 8', 'aria-hidden': 'true' }); s.append(svgEl('line', { x1: 0, y1: 4, x2: 26, y2: 4, class: 'edge ' + kind }));
    return el('span', null, s, text);
  };
  $('legend').append(
    group('Узлы', shape('chat', 'чат'), shape('task', 'задача'), shape('sel', 'выбран')),
    group('Состояния', ...['idle', 'running', 'waiting', 'done', 'error', 'failover', 'stopped'].map((k) => statusDot(k))),
    group('Связи', ...[['spawn', 'запуск'], ['live', 'идёт работа'], ['result', 'результат'], ['failover', 'перенос при сбое']].map(line)));
  $('legend').addEventListener('toggle', (e) => $('btn-legend').setAttribute('aria-expanded', String(e.newState === 'open')));
}

/** The next render re-fits the whole graph into the view. */
export function refit() {
  graph.fitted = false;
}
export function init() {
  initCanvas();
  initGraphInput();
  renderLegend();
  $('btn-graph-chat').addEventListener('click', () => actions.show('chat'));
  subscribe('fit', refit);
  subscribe('graph', renderGraph);
}
