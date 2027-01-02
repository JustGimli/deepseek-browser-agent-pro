// src/desktop.js — in-process commands and events for the local desktop panel
'use strict';

const config   = require('./config');
const logger   = require('./logger');
const profiles = require('./profiles');
const workdir  = require('./workdir');
const browser  = require('./browser');
const ApiBrowser = require('./apiBrowser');
const { ProjectStore } = require('./projectStore');
const projectTaskTools = require('./tools/projectTasks');
const { bus, emit, getStatus } = require('./events');

const MAX_BODY  = 1024 * 1024;
const MAX_MSGS  = 500;
const MAX_LOGS  = 300;
const MAX_AGENTS = 200;
const MAX_CHATS = 100;
const MAX_TASKS = 1000;
const FINISHED = new Set(['done', 'stopped', 'error']);
const RELAUNCH_KEYS = ['HEADLESS', 'PROXY', 'PROVIDER'];
// The model and key are read on every request, so they need a restart only when the agent failed to start.
// A changed address always starts a new chat: chat histories are not portable between platforms.
const API_KEYS = ['API_BASE_URL', 'API_MODEL', 'API_KEY'];

class HttpError extends Error {
  constructor(status, message) { super(message); this.status = status; }
}

// ── ask_user: pending questions live here, answered via POST /api/ask/:id ─────

const pendingAsks = new Map(); // id -> { agentId, question, options, resolve }
let askCounter = 0;

/** Ask the user a question in the panel. Rejects when `signal` aborts (task stopped). */
function askUser(agentId, question, options, signal) {
  return new Promise((resolve, reject) => {
    if (signal?.aborted) return reject(new Error('Stopped.'));
    const id = `ask-${++askCounter}`;
    const done = () => { pendingAsks.delete(id); emit('ask_done', { id }); };
    const onAbort = () => { done(); reject(new Error('Stopped.')); };
    signal?.addEventListener('abort', onAbort, { once: true });
    pendingAsks.set(id, {
      agentId, question, options,
      resolve: answer => { signal?.removeEventListener('abort', onAbort); done(); resolve(answer); },
    });
    emit('ask', { id, agentId, question, ...(options && { options }) });
  });
}

const asksView = () => [...pendingAsks].map(([id, a]) => ({ id, agentId: a.agentId, question: a.question, ...(a.options && { options: a.options }) }));

// ── State replayed to a client that (re)connects ───────────────────────────────

function newState(saved) {
  const state = {
    agents: new Map([['main', { id: 'main', parentId: null, label: 'Main agent', status: 'idle' }]]),
    chats: new Map(), tasks: new Map(), links: [], messages: [], logs: [], todos: {}, projectTasks: new Map(), project: null,
  };
  if (!saved) return state;
  state.project = saved.project || null;
  state.chats = new Map((saved.chats || []).map(item => [item.id, item]));
  state.tasks = new Map((saved.tasks || []).map(item => [item.id, item]));
  state.agents = new Map((saved.agents || []).map(item => [item.id, item]));
  if (!state.agents.has('main')) state.agents.set('main', { id: 'main', parentId: null, label: 'Main agent', status: 'idle' });
  state.links = saved.links || [];
  for (const item of saved.messages || []) (item.type === 'log' ? state.logs : state.messages).push(item);
  for (const todo of saved.todos || []) state.todos[todo.agentId] = todo.items || [];
  state.projectTasks = new Map((saved.projectTasks || []).map(item => [item.id, item]));
  return state;
}

function collect(state, ev) {
  switch (ev.type) {
    case 'chat':
      state.chats.set(ev.id, { ...state.chats.get(ev.id), ...ev });
      evictHistory(state);
      break;
    case 'task':
      state.tasks.set(ev.id, { ...state.tasks.get(ev.id), ...ev });
      evictHistory(state);
      break;
    case 'agent':
      state.agents.set(ev.id, { ...state.agents.get(ev.id), ...ev });
      if (state.agents.size > MAX_AGENTS) { // long sessions: forget the oldest FINISHED agents (Map keeps insertion order); live ones and 'main' stay
        for (const [id, a] of state.agents) {
          if (id === 'main' || !FINISHED.has(a.status)) continue;
          state.agents.delete(id);
          state.links = state.links.filter(l => l.from !== id && l.to !== id);
          break;
        }
      }
      break;
    case 'link':
      if (!state.links.some(l => l.from === ev.from && l.to === ev.to && l.kind === ev.kind)) state.links.push(ev);
      break;
    case 'message':
      state.messages.push(ev);
      if (state.messages.length > MAX_MSGS) state.messages.shift();
      break;
    case 'log':
      state.logs.push(ev);
      if (state.logs.length > MAX_LOGS) state.logs.shift();
      break;
    case 'todo': state.todos[ev.agentId] = ev.items; break;
    case 'project_task':
      if (ev.task?.id) state.projectTasks.set(ev.task.id, ev.task);
      break;
  }
}

/** Bound replay history without ever discarding work that is still active. */
function evictFinished(items, limit, canEvict = () => true) {
  const removed = [];
  while (items.size > limit) {
    const oldest = [...items].find(([id, item]) => FINISHED.has(item.status) && canEvict(id, item));
    if (!oldest) break;
    items.delete(oldest[0]);
    removed.push(oldest[0]);
  }
  return removed;
}

function evictHistory(state) {
  const removedTasks = new Set();
  const removedChats = evictFinished(state.chats, MAX_CHATS, id =>
    ![...state.tasks.values()].some(task => task.chatId === id && !FINISHED.has(task.status)));
  for (const chatId of removedChats) {
    for (const [taskId, task] of state.tasks) {
      if (task.chatId === chatId && FINISHED.has(task.status)) {
        state.tasks.delete(taskId);
        removedTasks.add(taskId);
      }
    }
  }
  for (const taskId of evictFinished(state.tasks, MAX_TASKS)) removedTasks.add(taskId);
  if (removedTasks.size) state.links = state.links.filter(link => !removedTasks.has(link.from) && !removedTasks.has(link.to));
}

const settingsView = () => ({ values: profiles.publicValues(), schema: profiles.SCHEMA });

/** In-process controller. Persist events before notifying any UI subscriber. */
async function start(agent, opts = {}) {
  const projectStore = opts.projectStore || new ProjectStore();
  const cleanupRolledChats = dir => {
    const data = projectStore.snapshot(dir);
    const tasks = new Map(data.tasks.map(task => [task.id, task]));
    const replied = id => data.messages.some(message => message.chatId === id && message.type === 'message' && ['response', 'final'].includes(message.role) && message.text);
    for (const chat of data.chats) {
      if (chat.transferredTo && chat.status !== 'running' && replied(chat.transferredTo)) projectStore.deleteChat(dir, chat.id);
    }
    for (const link of data.links.filter(link => link.kind === 'continuation')) {
      const old = tasks.get(link.from), next = tasks.get(link.to);
      if (old?.chatId && next?.chatId && old.chatId !== next.chatId &&
          data.chats.some(chat => chat.id === old.chatId && chat.status === 'done') &&
          replied(next.chatId)) projectStore.deleteChat(dir, old.chatId);
    }
  };
  for (const project of projectStore.listProjects()) {
    try { cleanupRolledChats(project.path); }
    catch (err) { logger.warn(`Old chat cleanup failed for ${project.name}: ${err.message}`); }
  }
  let state = newState(projectStore.snapshot(config.WORKING_DIR));
  let switching = false;
  const clients = new Set();
  const sendJson = (_status, body) => body ?? {};

  const projectsView = () => {
    const projects = projectStore.listProjects();
    if (state.project && !projects.some(project => project.id === state.project.id)) projects.unshift({ ...state.project, chats: [...state.chats.values()] });
    return projects;
  };
  const snapshot = () => ({
    type: 'snapshot', ts: Date.now(),
    agents: [...state.agents.values()], chats: [...state.chats.values()], tasks: [...state.tasks.values()], links: state.links, todos: state.todos,
    // Log lines ride along in `messages` (the panel renders both kinds from one list, as it does live)
    messages: [...state.messages, ...state.logs].sort((a, b) => a.ts - b.ts),
    asks: asksView(), status: getStatus(), settings: settingsView(), profiles: profiles.publicList(),
    project: state.project, projectTasks: [...state.projectTasks.values()], projects: projectsView(),
  });
  const broadcast = obj => {
    for (const listener of clients) {
      try { listener(obj); } catch { clients.delete(listener); }
    }
  };
  const currentProjectId = () => projectStore.projectId(config.WORKING_DIR);
  const onEvent = ev => {
    const dir = ev.projectDir || config.WORKING_DIR;
    if (ev.type === 'chat_cleanup') {
      try {
        const destination = ev.to && projectStore.chatBundle(dir, ev.to);
        if (destination?.messages.some(message => message.type === 'message' && ['response', 'final'].includes(message.role) && message.text) && projectStore.deleteChat(dir, ev.id)) {
          if (projectStore.projectId(dir) === currentProjectId()) resetState();
          else broadcast({ type: 'projects', projects: projectsView() });
        }
      } catch (err) { broadcast({ type: 'storage_error', error: err.message, ts: Date.now() }); }
      return;
    }
    try { projectStore.recordEvent(dir, ev); }
    catch (err) { broadcast({ type: 'storage_error', error: err.message, ts: Date.now() }); }
    if (projectStore.projectId(dir) === currentProjectId()) { collect(state, ev); broadcast(ev); }
    else if (ev.type === 'chat') broadcast({ type: 'projects', projects: projectsView() });
  };
  bus.on('event', onEvent);

  /** Reload the selected project's durable state and tell every client to rebuild. */
  const resetState = () => {
    state = newState(projectStore.snapshot(config.WORKING_DIR));
    broadcast(snapshot());
  };
  const profilesChanged = () => broadcast({ type: 'profiles', profiles: profiles.publicList(), settings: settingsView(), status: getStatus() });
  /** Reset up front (events from fn belong to the new chat), but put the old chat back if fn throws */
  const resetThen = async fn => {
    const old = state;
    try { const result = await fn(); resetState(); return result; }
    catch (err) { state = old; broadcast(snapshot()); throw err; }
  };

  const projectTaskChanged = (task, dir = config.WORKING_DIR) => {
    if (projectStore.projectId(dir) !== currentProjectId()) return;
    state.projectTasks.set(task.id, task);
    broadcast({ type: 'project_task', task, ts: Date.now() });
  };
  projectTaskTools.bind({ store: projectStore, getDir: () => config.WORKING_DIR, profiles, onChange: projectTaskChanged });

  const notRestarting = () => {
    if (switching || agent.starting) throw new HttpError(409, 'The browser is restarting.');
  };
  const idleOnly = () => {
    if (agent.busy) throw new HttpError(409, 'The agent is busy — stop it first.');
    notRestarting();
  };

  /** `after` may be partial: only the settings it contains can have changed. */
  const needsRelaunch = (before, after) => {
    const changed = key => key in after && after[key] !== before[key];
    return RELAUNCH_KEYS.some(changed) || ((after.PROVIDER ?? before.PROVIDER) === 'api' &&
      (changed('API_BASE_URL') || (agent.ready === false && API_KEYS.some(changed))));
  };

  /** Run fn with every other state-changing call refused (409) until it settles */
  const exclusive = async fn => {
    switching = true;
    try { return await fn(); }
    finally { switching = false; agent.publishStatus(); }
  };
  /** Same, but in the background (login may take minutes); problems go to the log */
  const background = (what, fn) =>
    exclusive(fn).catch(err => logger.error(`${what} failed: ${err.message}. Fix it in Settings/Profiles — that restarts the browser.`));

  const isPaused = name => profiles.list().profiles.some(profile => profile.name === name && Date.parse(profile.pauseUntil) > Date.now());
  const transfers = new Set();
  const hasHistory = bundle => !!bundle?.messages.some(item => item.type === 'message' && item.role !== 'prompt');
  const hasTransferable = bundle => !!bundle?.messages.some(item => item.type === 'message' && item.role !== 'prompt' && !item.isError);
  const movable = chat => !chat.archivedAt && !chat.transferredTo && !transfers.has(chat.id) && chat.status !== 'running';
  /** On a paused active profile the open main chat moves, whatever its status. */
  const openChatToMove = chats => {
    const chat = chats.find(item => item.id === getStatus().chatId);
    return chat && (!chat.agentId || chat.agentId === 'main') && movable(chat) &&
      hasTransferable(projectStore.chatBundle(config.WORKING_DIR, chat.id)) ? chat : null;
  };
  const pausedChatForContinue = (agentId, continuing = true) => {
    const chats = projectStore.listChats(config.WORKING_DIR);
    const eligible = chat => movable(chat) && chat.status !== 'done';
    if (agentId && agentId !== 'main') return chats.find(chat => chat.agentId === agentId && eligible(chat));
    const active = profiles.activeName();
    if (isPaused(active)) return openChatToMove(chats) || (continuing ? chats.find(chat => chat.profile === active && eligible(chat)) : null);
    if (!continuing) return null;
    const current = projectStore.chatBundle(config.WORKING_DIR, getStatus().chatId);
    if (!current) return null;
    const parentTasks = new Set(current.tasks.map(task => task.id));
    const childTasks = new Set(current.links.filter(link => parentTasks.has(link.from) && ['spawn', 'failover'].includes(link.kind)).map(link => link.to));
    return chats.find(chat => eligible(chat) && chat.agentId && chat.agentId !== 'main' && isPaused(chat.profile) &&
      projectStore.chatBundle(config.WORKING_DIR, chat.id)?.tasks.some(task => childTasks.has(task.id)));
  };
  const transferPausedChat = (chat, message) => {
    if (transfers.has(chat.id)) throw new HttpError(409, 'This chat is already being transferred.');
    const bundle = projectStore.chatBundle(config.WORKING_DIR, chat.id);
    if (!hasTransferable(bundle)) throw new HttpError(409, 'This chat has no messages to transfer.');
    if (chat.agentId && chat.agentId !== 'main') {
      let handoff;
      try { handoff = agent.continueSubagentFromHistory(bundle); }
      catch (err) { throw new HttpError(409, err.message); }
      transfers.add(chat.id);
      logger.warn(`Continuing subagent chat from "${chat.profile}" on "${handoff.profile}".`);
      const attempted = [handoff.profile];
      const failedChats = [];
      const finish = async current => {
        try { return await current.completion; }
        catch (err) {
          if (err.webLimit || err.code !== 'RATE_LIMIT' || !err.safeToRetryProfile) throw err;
          if (err.failedChatId) failedChats.push(err.failedChatId);
          const next = agent.continueSubagentFromHistory(bundle, attempted);
          attempted.push(next.profile);
          logger.warn(`DeepSeek limited profile "${current.profile}" — continuing the subagent on "${next.profile}".`);
          return finish(next);
        }
      };
      finish(handoff).then(result => {
        if (bundle.tasks.at(-1)?.id && result.taskId) emit('link', { from: bundle.tasks.at(-1).id, to: result.taskId, kind: 'failover' });
        if (result.status === 'done' && result.chatId) for (const id of [chat.id, ...failedChats]) emit('chat_cleanup', { id, to: result.chatId, projectDir: bundle.project.path });
      }).catch(err => logger.error(`Subagent transfer failed: ${err.message}`)).finally(() => transfers.delete(chat.id));
      return { ok: true, transferring: true, profile: handoff.profile };
    }
    // The chat's own profile qualifies when it is not paused: here it is the active one that is.
    const available = profiles.list().profiles.filter(profile => !(Date.parse(profile.pauseUntil) > Date.now()));
    const target = available.find(profile => profile.name === profiles.activeName()) || available[0];
    if (!target) throw new HttpError(409, 'No available profile to continue this chat.');
    transfers.add(chat.id);
    logger.warn(`Profile "${chat.profile}" is paused. Transferring chat to "${target.name}".`);
    exclusive(async () => {
      if (target.name !== profiles.activeName()) {
        if (await agent.startProfile(target.name) === null) return; // the user cancelled the start
        profiles.activate(target.name);
        await agent.restartBrowser();
      } else if (!agent.ready) await agent.restartBrowser();
      profilesChanged();
      await agent.resume(chat, bundle); // same chat id, so there is nothing to clean up
      resetState();
      const task = message ? agent.run(message) : agent.continue();
      task.catch(err => logger.error(`Transferred chat failed: ${err.message}`));
    }).catch(err => logger.error(`Chat transfer failed: ${err.message}`)).finally(() => transfers.delete(chat.id));
    return { ok: true, transferring: true, profile: target.name };
  };
  /** Restart into the active profile and take the open chat along. False if it could not be carried. */
  const restartKeepingChat = async () => {
    const previousId = agent.chatId ?? getStatus().chatId;
    const bundle = previousId && projectStore.chatBundle(config.WORKING_DIR, previousId);
    await agent.restartBrowser();
    if (!bundle || agent.chatId === previousId) return true;
    // Without local messages only the saved URL of this same profile can bring the chat back.
    if (!hasHistory(bundle) && !(bundle.chat.url && bundle.chat.profile === agent.profileName)) return true;
    try { await agent.resume(bundle.chat, bundle); }
    catch (err) { logger.error(`Could not carry the chat over: ${err.message}`); return false; }
    resetState();
    return true;
  };
  const restartThenContinue = message => {
    background('Browser restart', async () => {
      if (!await restartKeepingChat()) return;
      const task = message ? agent.run(message) : agent.continue();
      task.catch(err => logger.error(`Task failed: ${err.message}`));
    });
    return { ok: true, starting: true };
  };

  // ── Desktop commands ──
  async function api(m, url, body) {
    const { pathname } = url;
    const route = (method, p) => m === method && pathname === p;

    if (route('GET', '/api/events')) return snapshot();

    if (route('POST', '/api/task')) {
      const text = typeof body.text === 'string' ? body.text.trim() : '';
      if (!text) throw new HttpError(400, 'text is required');
      notRestarting();
      const continuing = /^(?:продолж(?:ить|ай|и)|continue)(?:\b|\s|[.!?]|$)/i.test(text);
      if (continuing && transfers.size) throw new HttpError(409, 'Chat transfer is already in progress.');
      // On a paused active profile any message moves the open chat, not only "continue".
      const moving = continuing || (isPaused(profiles.activeName()) && (!body.agentId || body.agentId === 'main') && !(agent.mainBusy ?? agent.busy));
      const pausedChat = moving && pausedChatForContinue(body.agentId, continuing);
      if (continuing && body.agentId && body.agentId !== 'main' && !pausedChat) throw new HttpError(409, 'No stopped chat was found for the selected subagent.');
      if (pausedChat) {
        idleOnly();
        return sendJson(200, transferPausedChat(pausedChat, text));
      }
      if (agent.ready === false) return sendJson(200, restartThenContinue(text));
      if (agent.mainBusy ?? agent.busy) { agent.queue(text); return sendJson(200, { queued: true }); }
      agent.run(text).catch(err => logger.error(`Task failed: ${err.message}`));
      return sendJson(200, { queued: false });
    }
    if (route('POST', '/api/stop')) { agent.stop(); return sendJson(200, { ok: true }); }
    if (route('POST', '/api/continue')) {
      idleOnly();
      if (transfers.size) throw new HttpError(409, 'Chat transfer is already in progress.');
      const pausedChat = pausedChatForContinue(body.agentId);
      if (body.agentId && body.agentId !== 'main' && !pausedChat) throw new HttpError(409, 'No stopped chat was found for the selected subagent.');
      if (pausedChat) return sendJson(200, transferPausedChat(pausedChat));
      if (agent.ready === false) return sendJson(200, restartThenContinue());
      agent.continue().catch(err => logger.error(`Task failed: ${err.message}`));
      return sendJson(200, { ok: true });
    }
    if (route('POST', '/api/new-chat')) {
      idleOnly();
      await resetThen(() => exclusive(() => agent.newChat()));
      return sendJson(200, { ok: true });
    }
    if (route('GET', '/api/dirs')) {
      try { return sendJson(200, { ...workdir.listDirs(url.searchParams.get('path') || ''), recent: workdir.recent(), current: config.WORKING_DIR }); }
      catch (err) { throw new HttpError(400, err.message); }
    }
    if (route('POST', '/api/workdir')) {
      idleOnly();
      if (typeof body.path !== 'string' || !body.path.trim()) throw new HttpError(400, 'path is required');
      let dir;
      try { dir = workdir.resolveDir(body.path); } catch (err) { throw new HttpError(400, err.message); }
      if (dir !== config.WORKING_DIR) await resetThen(() => exclusive(() => agent.setWorkingDir(dir))); // may open a fresh chat
      return sendJson(200, { ok: true, dir });
    }
    if (route('GET', '/api/projects')) return sendJson(200, { projects: projectsView(), current: state.project?.id || null });
    if (route('GET', '/api/project')) return sendJson(200, { project: state.project });

    const pcm = pathname.match(/^\/api\/projects\/(project-[\da-f]{20})\/chats\/([\w-]+)$/);
    if (pcm && m === 'GET') {
      const bundle = projectStore.chatBundleForProject(pcm[1], pcm[2]);
      if (!bundle) throw new HttpError(404, 'No such project chat.');
      return sendJson(200, bundle);
    }
    if (pcm && (m === 'PATCH' || m === 'DELETE')) {
      if (m === 'PATCH' && typeof body.archived !== 'boolean') throw new HttpError(400, 'archived must be a boolean');
      const bundle = projectStore.chatBundleForProject(pcm[1], pcm[2]);
      if (!bundle) throw new HttpError(404, 'No such project chat.');
      if ((agent.busy && bundle.tasks.some(task => !FINISHED.has(task.status))) || bundle.projectTasks.some(task => task.status === 'running' || task.status === 'stopping')) {
        throw new HttpError(409, 'Wait for the chat tasks to finish.');
      }
      const current = pcm[1] === currentProjectId() && pcm[2] === getStatus().chatId;
      if (current) {
        idleOnly();
        await resetThen(() => exclusive(() => agent.newChat()));
      }
      if (m === 'PATCH') {
        projectStore.setChatArchived(bundle.project.path, pcm[2], body.archived);
      } else projectStore.deleteChat(bundle.project.path, pcm[2]);
      if (pcm[1] === currentProjectId()) resetState();
      else broadcast({ type: 'projects', projects: projectsView() });
      return sendJson(200, { ok: true });
    }

    const cm = pathname.match(/^\/api\/chats\/([\w-]+)(\/resume)?$/);
    if (cm && m === 'GET' && !cm[2]) {
      const bundle = projectStore.chatBundle(config.WORKING_DIR, cm[1]);
      if (!bundle) throw new HttpError(404, 'No such chat.');
      return sendJson(200, bundle);
    }
    if (cm && m === 'POST' && cm[2]) {
      idleOnly();
      const chat = projectStore.getChat(config.WORKING_DIR, cm[1]);
      if (!chat) throw new HttpError(404, 'No such chat.');
      const bundle = projectStore.chatBundle(config.WORKING_DIR, cm[1]);
      if (!chat.url && !hasHistory(bundle) && !bundle.tasks.length) throw new HttpError(409, 'This chat has no saved URL or local conversation to continue.');
      // With local history the chat continues in the active profile; a URL alone is bound to its own.
      const urlOnly = !!chat.url && !hasHistory(bundle);
      if (urlOnly && chat.profile && !profiles.list().profiles.some(profile => profile.name === chat.profile)) throw new HttpError(409, `The recorded profile ${chat.profile} no longer exists.`);
      const paused = urlOnly ? chat.profile && isPaused(chat.profile) : isPaused(profiles.activeName());
      if ((chat.agentId && chat.agentId !== 'main') || paused) return sendJson(200, transferPausedChat(chat));
      let carried;
      await resetThen(() => exclusive(async () => {
        if (urlOnly && chat.profile && chat.profile !== profiles.activeName()) {
          profiles.activate(chat.profile);
          await agent.restartBrowser();
          profilesChanged();
        }
        carried = await agent.resume(chat, bundle);
      }));
      if (chat.archivedAt) { projectStore.setChatArchived(config.WORKING_DIR, chat.id, false); resetState(); }
      // A new DeepSeek chat knows nothing yet: send the history now unless there is nothing left to do.
      const continued = !!carried && chat.status !== 'done';
      if (continued) agent.continue().catch(err => logger.error(`Task failed: ${err.message}`));
      return sendJson(200, { ok: true, id: chat.id, continued });
    }

    if (route('GET', '/api/history')) {
      const durable = projectStore.listChats(config.WORKING_DIR);
      const legacy = typeof agent.getHistory === 'function' ? agent.getHistory() : [];
      const known = new Set(durable.map(chat => chat.id || chat.url));
      return sendJson(200, [...durable, ...legacy.filter(chat => !known.has(chat.id || chat.url))]);
    }
    if (route('POST', '/api/resume')) {
      idleOnly();
      const ref = typeof body.id === 'string' && body.id ? body.id : body.index;
      if (!(typeof ref === 'string' || (Number.isInteger(ref) && ref >= 0))) throw new HttpError(400, 'id or a non-negative index is required');
      const history = agent.getHistory?.() || [];
      const entry = typeof ref === 'string' ? history.find(item => item.id === ref) : history[ref];
      const bundle = entry?.id && projectStore.chatBundle(entry.dir || config.WORKING_DIR, entry.id);
      await resetThen(() => exclusive(() => agent.resume(ref, bundle || undefined)));
      return sendJson(200, { ok: true });
    }

    if (route('GET', '/api/project-tasks')) return sendJson(200, { project: state.project, tasks: projectStore.listTasks(config.WORKING_DIR) });
    if (route('POST', '/api/project-tasks')) {
      if (body.profile != null && !profiles.list().profiles.some(profile => profile.name === body.profile)) throw new HttpError(400, `No such profile: ${body.profile}`);
      let task;
      try { task = projectStore.createTask(config.WORKING_DIR, body); }
      catch (err) { throw new HttpError(400, err.message); }
      projectTaskChanged(task, config.WORKING_DIR);
      return sendJson(201, { task });
    }
    const ptm = pathname.match(/^\/api\/project-tasks\/([\w-]+)(\/(?:run|stop))?$/);
    if (ptm && m === 'PATCH' && !ptm[2]) {
      if (body.profile != null && !profiles.list().profiles.some(profile => profile.name === body.profile)) throw new HttpError(400, `No such profile: ${body.profile}`);
      let task;
      try { task = projectStore.updateTask(config.WORKING_DIR, ptm[1], body); }
      catch (err) { throw new HttpError(/revision/i.test(err.message) ? 409 : /no such/i.test(err.message) ? 404 : 400, err.message); }
      projectTaskChanged(task, config.WORKING_DIR);
      return sendJson(200, { task });
    }
    if (ptm && m === 'POST' && ptm[2] === '/run') {
      if (typeof agent.runProjectTask !== 'function') throw new HttpError(501, 'Project task execution is not available.');
      notRestarting();
      const taskDir = config.WORKING_DIR;
      const stored = projectStore.getTask(taskDir, ptm[1]);
      if (!stored) throw new HttpError(404, 'No such project task.');
      if (stored.profile && !profiles.list().profiles.some(profile => profile.name === stored.profile)) throw new HttpError(400, `No such profile: ${stored.profile}`);
      let task;
      try { task = projectStore.claimTask(taskDir, stored.id); }
      catch (err) { throw new HttpError(409, err.message); }
      projectTaskChanged(task, taskDir);
      const finishAttempt = result => {
        try {
          const current = projectStore.getTask(taskDir, task.id);
          const finalResult = current?.status === 'stopping' ? { status: 'stopped', error: 'Stopped by user.' } : result;
          projectTaskChanged(projectStore.finishTask(taskDir, task.id, { ...finalResult, expectedRunToken: task.runToken }), taskDir);
        }
        catch (err) {
          if (!/stale task attempt/i.test(err.message)) broadcast({ type: 'storage_error', error: err.message, ts: Date.now() });
        }
      };
      let execution;
      try { execution = agent.runProjectTask(task); }
      catch (err) { finishAttempt({ status: 'failed', error: err.message }); execution = Promise.resolve(null); }
      Promise.resolve(execution).then(outcome => {
        if (outcome == null) return;
        const out = outcome && typeof outcome === 'object' ? outcome : { result: outcome };
        finishAttempt({
          status: 'completed', result: out.result == null ? '' : out.result, chatId: out.chatId, attemptTaskId: out.taskId,
        });
      }).catch(err => {
        finishAttempt({ status: 'failed', error: err.message });
      });
      return sendJson(202, { task });
    }
    if (ptm && m === 'POST' && ptm[2] === '/stop') {
      const taskDir = config.WORKING_DIR;
      const task = projectStore.getTask(taskDir, ptm[1]);
      if (!task) throw new HttpError(404, 'No such project task.');
      if (task.status !== 'running' || !task.runToken) throw new HttpError(409, 'Project task is not running.');
      if (typeof agent.stopProjectTask !== 'function' || !agent.stopProjectTask(task.id)) throw new HttpError(409, 'Project task worker is not running.');
      const stopping = projectStore.requestStop(taskDir, task.id, task.runToken);
      projectTaskChanged(stopping, taskDir);
      return sendJson(200, { task: stopping });
    }

    if (route('GET', '/api/models')) {
      try { return sendJson(200, { models: await ApiBrowser.listModels(profiles.runtime(profiles.activeName())) }); }
      catch (err) { throw new HttpError(502, err.message); }
    }

    if (route('GET', '/api/settings')) return sendJson(200, settingsView());
    if (route('PUT', '/api/settings')) {
      notRestarting();
      if (body.profile != null && body.profile !== profiles.activeName()) throw new HttpError(409, 'The active profile changed. Reload Settings.');
      const clean = profiles.validate(profiles.restoreSecrets(body.values));
      const relaunch = needsRelaunch(config, clean);
      if (relaunch) idleOnly();
      profiles.saveActive(clean);
      if (!relaunch) agent.refreshRuntimeSettings?.();
      agent.publishStatus();
      profilesChanged();
      if (relaunch) background('Browser restart', () => agent.restartBrowser());
      return sendJson(200, { ...settingsView(), relaunching: relaunch });
    }

    if (route('GET', '/api/profiles')) return sendJson(200, profiles.publicList());
    if (route('POST', '/api/profiles')) {
      profiles.create(body.name, body.settings);
      profilesChanged();
      return sendJson(201, profiles.publicList());
    }
    const pm = pathname.match(/^\/api\/profiles\/([^/]+)(\/(?:activate|start|stop))?$/);
    if (pm) {
      let name;
      try { name = decodeURIComponent(pm[1]); } catch { throw new HttpError(400, 'Invalid profile name'); }
      const known = profiles.list().profiles.some(p => p.name === name);
      if (!known) throw new HttpError(404, `no such profile: ${name}`);
      if (pm[2] === '/start' && m === 'POST') {
        notRestarting();
        if (name === profiles.activeName()) throw new HttpError(409, 'This profile is already active.');
        agent.startProfile(name).catch(err => logger.error(`Profile ${name} failed to start: ${err.message}`));
        return sendJson(202, { ok: true });
      }
      if (pm[2] === '/stop' && m === 'POST') {
        if (name === profiles.activeName()) throw new HttpError(409, 'The active profile cannot be stopped here.');
        await agent.closeProfile(name);
        return sendJson(200, { ok: true });
      }
      if (pm[2] === '/activate' && m === 'POST') {
        // A login wait keeps the browser "restarting": close it, so that a dead account can be left.
        const { loginRequired, loginProfile } = getStatus();
        if (loginRequired && loginProfile === profiles.activeName() && name !== loginProfile && !agent.busy) {
          await agent.browser.close();
          for (let i = 0; i < 100 && (switching || agent.starting); i++) await new Promise(resolve => setTimeout(resolve, 50));
        }
        idleOnly();
        background('Profile switch', async () => {
          if (await agent.startProfile(name) === null) return; // the user cancelled the start
          await resetThen(() => profiles.activate(name));
          await restartKeepingChat();
          profilesChanged();
        });
        return sendJson(200, { ok: true, starting: true });
      }
      if (!pm[2] && m === 'PUT') {
        if (name !== profiles.activeName()) {
          const settings = profiles.validate(profiles.restoreSecrets(body.settings, name));
          if (agent.hasProfileBrowser?.(name)) { idleOnly(); await agent.closeProfile(name); }
          profiles.update(name, settings);
          profilesChanged();
          return sendJson(200, profiles.publicList());
        }
        // Editing the active profile can change its transport or browser session.
        idleOnly();
        const before = { ...config };
        profiles.update(name, profiles.restoreSecrets(body.settings, name));
        const relaunch = needsRelaunch(before, config);
        if (!relaunch) agent.refreshRuntimeSettings?.();
        agent.publishStatus();
        profilesChanged();
        if (relaunch) background('Browser restart', () => agent.restartBrowser());
        return sendJson(200, profiles.publicList());
      }
      if (!pm[2] && m === 'DELETE') {
        if (name === 'default') throw new HttpError(400, 'the default profile cannot be deleted');
        if (agent.hasProfileBrowser?.(name)) { idleOnly(); await agent.closeProfile(name); }
        profiles.remove(name); profilesChanged(); return sendJson(200, profiles.publicList());
      }
    }

    const am = pathname.match(/^\/api\/ask\/([\w-]+)$/);
    if (am && m === 'POST') {
      const ask = pendingAsks.get(am[1]);
      if (!ask) throw new HttpError(404, 'no such pending question');
      if (typeof body.answer !== 'string') throw new HttpError(400, 'answer must be a string');
      ask.resolve(body.answer);
      return sendJson(200, { ok: true });
    }
    if (route('POST', '/api/login-done')) {
      if (!browser.resolveLogin(body.profile)) throw new HttpError(409, 'Ожидание входа уже завершилось. Обновите состояние профиля.');
      return sendJson(200, { ok: true });
    }

    throw new HttpError(404, 'Not found');
  }

  function subscribe(listener) {
    if (typeof listener !== 'function') throw new TypeError('listener must be a function');
    clients.add(listener);
    return snapshot();
  }

  async function call(method, route, body = {}) {
    if (!['GET', 'POST', 'PUT', 'PATCH', 'DELETE'].includes(method) ||
        typeof route !== 'string' || !route.startsWith('/api/')) throw new HttpError(404, 'Not found');
    if (!body || typeof body !== 'object' || Array.isArray(body) || Buffer.byteLength(JSON.stringify(body)) > MAX_BODY) {
      throw new HttpError(400, 'Invalid command body');
    }
    return api(method, new URL(route, 'http://desktop.local'), body);
  }

  return {
    call, subscribe,
    close() {
      bus.off('event', onEvent);
      clients.clear();
    },
  };
}

module.exports = { start, askUser, collect, newState };
