import { agentName, ROLE_LABEL } from './format.js';

export const S = {
  agents: new Map(), chats: new Map(), tasks: new Map(), links: [], messages: [], todos: new Map(), asks: new Map(),
  projectTasks: new Map(), project: null, projects: [], status: {}, settings: null, profiles: null,
  filter: '', taskFilter: '', selectedChatId: null, archive: null, showArchived: false, expandedProjects: null, selectionSeq: 0, todosOpen: null,
};
export const MAX_MSGS = 2000;
export const ACTIVE = new Set(['running', 'waiting']);
export function upsertProjectTask(task) {
  if (!task?.id) return;
  const current = S.projectTasks.get(task.id);
  if (!current || (task.revision || 0) >= (current.revision || 0)) S.projectTasks.set(task.id, task);
}

const subscribers = new Map();
export function subscribe(topics, fn) {
  for (const topic of [topics].flat()) subscribers.set(topic, [...(subscribers.get(topic) || []), fn]);
}
export function publish(topic, payload) {
  for (const fn of subscribers.get(topic) || []) fn(payload);
}

// Flush order: the order loadSnapshot lists the topics in.
const ORDER = ['fit', 'status', 'projects', 'agents', 'messages', 'timeline', 'asks', 'todos', 'graph', 'profiles', 'tasks', 'context', 'settings', 'runtime'];
const dirty = new Set();
let timer = 0, frame = 0;

/** Mark topics dirty; their subscribers run once on the next frame. */
export function notify(...topics) {
  for (const topic of topics) dirty.add(topic);
  if (timer) return;
  // The timer covers hidden windows, where animation frames stop.
  timer = setTimeout(flush, 100);
  if (globalThis.requestAnimationFrame && !globalThis.document?.hidden) frame = requestAnimationFrame(flush);
}

/** Run pending work now, for callers that need the DOM right after a state change. */
export function flush() {
  clearTimeout(timer);
  if (frame) cancelAnimationFrame(frame);
  timer = frame = 0;
  const topics = new Set([...ORDER.filter((topic) => dirty.has(topic)), ...dirty]);
  const run = new Set([...topics].flatMap((topic) => subscribers.get(topic) || []));
  dirty.clear();
  for (const fn of run) {
    try { fn(); } catch (error) { console.error(error); }
  }
}

export const activeChatId = () => S.selectedChatId || S.status.chatId || null;
const belongsToSelectedChat = (ev) => {
  const id = activeChatId();
  if (!id) return true;
  return ev.chatId === id || (!ev.chatId && !S.selectedChatId);
};
export const visible = (ev) => belongsToSelectedChat(ev) && (!S.filter || (ev.agentId || 'main') === S.filter);

/** Names of agent `id`, resolved against the open archive or the live agents; `hint` is the tooltip. */
export function agentRef(id = 'main') {
  let list = S.archive?.agents;
  if (!list?.some((a) => a.id === id)) list = [...S.agents.values()];
  const subs = list.filter((a) => a.id !== 'main');
  const index = subs.findIndex((a) => a.id === id);
  const agent = subs[index] || { id };
  const task = agent.projectTaskId && (S.archive?.projectTasks?.find((t) => t.id === agent.projectTaskId) || S.projectTasks.get(agent.projectTaskId));
  const name = agentName(agent, index, { title: task?.title });
  const retry = /\(retry (\d+)\)/.exec(agent.label || '')?.[1];
  return {
    name,
    short: agentName(agent, index, { short: true }),
    hint: [name, id, ROLE_LABEL[agent.role], retry && 'повтор ' + retry].filter(Boolean).join(' · '),
  };
}

export function loadSnapshot(s) {
  const previousProfile = S.profiles?.active || S.status.profile;
  S.agents = new Map((s.agents || []).map((a) => [a.id, a]));
  S.chats = new Map((s.chats || []).map((c) => [c.id, c]));
  S.tasks = new Map((s.tasks || []).map((t) => [t.id, t]));
  S.links = s.links || [];
  S.messages = s.messages || [];
  const t = s.todos || {};
  S.todos = new Map(Array.isArray(t) ? t.map((x) => [x.agentId, x.items]) : Object.entries(t));
  S.asks = new Map((s.asks || []).map((a) => [a.id, a]));
  S.status = s.status || {};
  S.settings = s.settings || S.settings;
  S.profiles = s.profiles || S.profiles;
  S.project = s.project || S.project;
  S.projects = s.projects || S.projects;
  S.projectTasks = new Map((s.projectTasks || []).map((task) => [task.id, task]));
  if (!S.archive) S.selectedChatId = null;
  if (previousProfile && previousProfile !== (S.profiles?.active || S.status.profile)) publish('profile-reset');
  if (S.filter && !S.agents.has(S.filter)) S.filter = '';
  publish('ask-count');
  notify('fit', 'status', 'projects', 'agents', 'messages', 'todos', 'graph', 'profiles', 'tasks', 'context', 'settings');
}

export function onEvent(ev) {
  switch (ev.type) {
    case 'snapshot': return loadSnapshot(ev);
    case 'agent':
      S.agents.set(ev.id, Object.assign(S.agents.get(ev.id) || {}, ev));
      if (!ACTIVE.has(ev.status)) publish('settle', ev.id);
      notify('agents', 'graph'); return;
    case 'chat': S.chats.set(ev.id, Object.assign(S.chats.get(ev.id) || {}, ev)); notify('projects', 'status', 'graph'); return;
    case 'projects': S.projects = ev.projects || []; notify('projects'); return;
    case 'task': S.tasks.set(ev.id, Object.assign(S.tasks.get(ev.id) || {}, ev)); notify('graph'); return;
    case 'project_task':
      upsertProjectTask(ev.task);
      notify('tasks'); return;
    case 'profiles': {
      const changed = S.profiles?.active && S.profiles.active !== ev.profiles?.active;
      S.profiles = ev.profiles || S.profiles; S.settings = ev.settings || S.settings; S.status = ev.status || S.status;
      if (changed) publish('profile-reset');
      notify('profiles', 'status', 'settings');
      return;
    }
    case 'link':
      if (!S.links.some((l) => l.from === ev.from && l.to === ev.to && l.kind === ev.kind)) S.links.push(ev);
      notify('graph'); return;
    case 'message': case 'log':
      S.messages.push(ev);
      if (S.messages.length > MAX_MSGS) S.messages.splice(0, S.messages.length - MAX_MSGS);
      publish('event', ev);
      if (ev.type === 'message') notify('graph');
      return;
    case 'todo': S.todos.set(ev.agentId, ev.items || []); notify('todos'); return;
    case 'ask': S.asks.set(ev.id, ev); publish('ask-count'); notify('asks'); return;
    case 'ask_done': S.asks.delete(ev.id); publish('ask-count'); notify('asks'); return;
    case 'status': {
      const changed = S.status.chatId !== ev.chatId || S.status.busy !== ev.busy;
      S.status = ev; notify('status', 'context', 'runtime'); if (changed) notify('projects'); return;
    }
    case 'storage_error': publish('storage-error', ev.error); return;
    default:
  }
}
