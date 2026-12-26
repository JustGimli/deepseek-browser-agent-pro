import { $, el, svgEl } from '../../core/dom.js';
import { plural, trunc, oneLine, STATUS_LABEL } from '../../core/format.js';
import { S, subscribe, agentRef } from '../../core/store.js';
import { NODE, layout, edgePath } from './layout.js';
import { renderDetail } from './detail.js';
import { statusDot } from '../../ui/status.js';

const graph = { x: 0, y: 0, k: 1, fitted: false, manual: false, selectedId: null, w: 0, h: 0 };

export function renderGraph() {
  if ($('view-graph').hidden) return;
  const svg = $('graph'); svg.textContent = '';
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
  const graphList = $('graph-list'); graphList.textContent = '';
  for (const n of nodes) graphList.append(el('li', { text: `${n.type === 'chat' ? 'Чат' : n.type === 'task' ? 'Задача' : 'Агент'}: ${n.title || n.label || n.id}; профиль ${n.profile || 'не указан'}; ${STATUS_LABEL[n.status] || n.status || 'ожидает'}` }));
  $('graph-empty').hidden = nodes.length > 0;
  $('graph-count').textContent = nodes.length ? nodes.length + ' ' + plural(nodes.length, 'узел', 'узла', 'узлов') : '';
  const links = S.links.filter(l => nodeById.has(l.from) && nodeById.has(l.to));
  for (const t of tasks) if (t.parentId === rootChat?.id) links.push({ from: rootChat.id, to: t.id, kind: 'contains' });
  for (const link of links) graphList.append(el('li', { text: `${link.kind}: ${taskById.get(link.from)?.title || link.from} → ${taskById.get(link.to)?.title || link.to}` }));
  const { pos, width, height } = layout(nodes);
  const geometryChanged = graph.w !== width || graph.h !== height;
  graph.w = width; graph.h = height;
  if (!nodeById.has(graph.selectedId)) graph.selectedId = tasks.findLast(t => t.status === 'running')?.id || tasks.at(-1)?.id || rootChat?.id || null;
  renderDetail(nodeById.get(graph.selectedId), { links, nodeById, taskById });
  const root = svgEl('g', { id: 'graph-root' });
  const defs = svgEl('defs', {});
  for (const k of ['spawn', 'result', 'failover', 'live']) {
    const mk = svgEl('marker', { id: 'ar-' + k, viewBox: '0 0 10 10', refX: 9, refY: 5, markerWidth: 7, markerHeight: 7, orient: 'auto' });
    mk.append(svgEl('path', { d: 'M0 0L10 5L0 10z', class: 'arrow ' + k })); defs.append(mk);
  }
  root.append(defs);
  for (const l of links) {
    const a = pos.get(l.from), b = pos.get(l.to); if (!a || !b) continue;
    const live = ['spawn', 'assign'].includes(l.kind) && nodeById.get(l.to)?.status === 'running';
    const kind = live ? 'live' : (['result', 'failover'].includes(l.kind) ? l.kind : 'spawn');
    const p = svgEl('path', { d: edgePath(a, b, l.kind), class: 'edge ' + kind, 'marker-end': `url(#ar-${kind})` });
    p.append(svgEl('title', {}, `${l.from} → ${l.to} (${l.kind})`));
    root.append(p);
  }
  for (const a of nodes) {
    const p = pos.get(a.id); if (!p) continue;
    const st = a.status || 'idle', task = oneLine(a.title || a.task || '');
    const kindLabel = a.type === 'chat' ? 'Чат' : a.type === 'task' ? 'Задача' : 'Агент';
    const logicalAgent = a.agentId || a.id;
    const who = a.type === 'chat' && !a.agentId ? null : agentRef(logicalAgent);
    const title = a.title || a.id;
    const attrs = { class: `gnode type-${a.type} st-${st}` + (graph.selectedId === a.id ? ' sel' : ''), role: 'button', tabindex: 0, 'data-node-id': a.id, 'aria-label': `${kindLabel} ${title}, ${STATUS_LABEL[st] || st}. ${task}`, transform: `translate(${p.x},${p.y})` };
    const g = svgEl('g', attrs);
    g.append(svgEl('rect', { class: 'halo', width: NODE.w, height: NODE.h, rx: 12 }));
    g.append(svgEl('rect', { class: 'card', width: NODE.w, height: NODE.h, rx: 12 }));
    g.append(svgEl('circle', { class: 'led', cx: 16, cy: 19, r: 4.5 }));
    g.append(svgEl('text', { class: 'kind', x: 30, y: 22 }, kindLabel));
    g.append(svgEl('text', { class: 'state', x: NODE.w - 12, y: 23, 'text-anchor': 'end' }, STATUS_LABEL[st] || st));
    const cut = title.length > 23 ? Math.max(title.lastIndexOf(' ', 23), 12) : title.length;
    g.append(svgEl('text', { class: 'title', x: 14, y: 45 }, trunc(title.slice(0, cut), 23)));
    g.append(svgEl('text', { class: 'title', x: 14, y: 62 }, trunc(title.slice(cut).trim(), 23)));
    g.append(svgEl('text', { class: 'sub', x: 14, y: 79 }, trunc([a.profile, who?.short].filter(Boolean).join(' · '), 30)));
    g.append(svgEl('title', {}, `${kindLabel}: ${title} [${STATUS_LABEL[st] || st}]\n${task}${who ? '\n' + who.hint : ''}`));
    const go = () => { graph.selectedId = a.id; renderGraph(); };
    g.addEventListener('click', go);
    g.addEventListener('keydown', (e) => { if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); go(); document.querySelectorAll('.gnode').forEach((node) => { if (node.dataset.nodeId === a.id) node.focus(); }); } });
    root.append(g);
  }
  svg.append(root);
  if ((!graph.fitted || (geometryChanged && !graph.manual)) && nodes.length) fitGraph();
  applyView();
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
function renderLegend() {
  const lg = $('legend');
  lg.append(el('span', null, el('i', { class: 'shape chat' }), 'чат'), el('span', null, el('i', { class: 'shape task' }), 'задача'));
  lg.append(el('i', { class: 'sep' }));
  for (const k of ['running', 'waiting', 'done', 'error', 'failover', 'stopped']) lg.append(statusDot(k));
  lg.append(el('i', { class: 'sep' }));
  for (const [k, t] of [['spawn', 'запуск'], ['result', 'результат'], ['failover', 'перенос при сбое']]) {
    const s = svgEl('svg', { viewBox: '0 0 26 8', 'aria-hidden': 'true' }); s.append(svgEl('line', { x1: 0, y1: 4, x2: 26, y2: 4, class: 'edge ' + k }));
    lg.append(el('span', null, s, t));
  }
}

/** The next render re-fits the whole graph into the view. */
export function refit() {
  graph.fitted = false;
}
export function init() {
  initGraphInput();
  renderLegend();
  subscribe('fit', refit);
  subscribe('graph', renderGraph);
}
