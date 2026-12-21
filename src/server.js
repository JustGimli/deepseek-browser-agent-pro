// src/server.js — local web panel: REST + SSE over node:http, bound to 127.0.0.1 and protected by a per-start token handed over via a one-time bootstrap code
'use strict';

const http     = require('http');
const fs       = require('fs');
const path     = require('path');
const os       = require('os');
const crypto   = require('crypto');
const { spawn } = require('child_process');
const config   = require('./config');
const logger   = require('./logger');
const profiles = require('./profiles');
const workdir  = require('./workdir');
const browser  = require('./browser');
const { ProjectStore } = require('./projectStore');
const projectTaskTools = require('./tools/projectTasks');
const { bus, emit, getStatus } = require('./events');

const WEB_DIR   = path.join(__dirname, 'web');
const MAX_BODY  = 1024 * 1024;
const MAX_MSGS  = 500;
const MAX_LOGS  = 300;
const MAX_AGENTS = 200;
const MAX_CHATS = 100;
const MAX_TASKS = 1000;
const FINISHED = new Set(['done', 'stopped', 'error']);
const TYPES = { '.html': 'text/html; charset=utf-8', '.js': 'text/javascript; charset=utf-8', '.css': 'text/css; charset=utf-8', '.svg': 'image/svg+xml', '.ico': 'image/x-icon' };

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

// ── Opening the panel ───────────────────────────────────────────────────────────

function openUrl(url) {
  const [cmd, args, opts] =
    process.platform === 'win32'  ? ['cmd', ['/c', 'start', '""', `"${url}"`], { windowsVerbatimArguments: true }] :
    process.platform === 'darwin' ? ['open', [url], {}] :
                                    ['xdg-open', [url], {}];
  try {
    spawn(cmd, args, { stdio: 'ignore', detached: true, ...opts }).on('error', () => {}).unref();
  } catch {}
}

function chromiumLockPid(dir) {
  try {
    const pid = Number(fs.readlinkSync(path.join(dir, 'SingletonLock')).split('-').pop());
    return Number.isInteger(pid) && pid > 0 ? pid : null;
  } catch { return null; }
}

function processAlive(pid) {
  if (!pid) return false;
  try { process.kill(pid, 0); return true; }
  catch (err) { return err.code === 'EPERM'; }
}

function clearStaleChromiumLocks(dir) {
  const pid = chromiumLockPid(dir);
  if (!pid || processAlive(pid)) return false;
  for (const name of ['SingletonLock', 'SingletonCookie', 'SingletonSocket']) {
    try { fs.unlinkSync(path.join(dir, name)); } catch (err) { if (err.code !== 'ENOENT') throw err; }
  }
  return true;
}

/** Open the panel in a Chromium app window (the one Playwright manages). Returns true if it started. */
function openAppWindow(getUrl, onExit, { reopen = false } = {}) {
  try {
    const url = getUrl();
    const exe = require('playwright').chromium.executablePath();
    if (!exe || !fs.existsSync(exe)) return false;
    const panelDir = path.join(os.homedir(), '.deepseek-agent', 'panel-window');
    clearStaleChromiumLocks(panelDir);
    const child = spawn(exe, [
      `--app=${url}`, `--user-data-dir=${panelDir}`,
      '--no-first-run', '--no-default-browser-check', '--window-size=1280,860',
    ], { stdio: 'ignore', detached: false });
    let failed = false;
    const started = Date.now();
    child.on('error', () => { failed = true; openUrl(getUrl()); }); // fallbacks get a fresh single-use code
    // A handoff exits immediately but leaves a live profile owner; a crash does not, so it needs the fallback.
    if (reopen) {
      child.on('exit', () => {
        if (!failed && Date.now() - started < 5_000 && !processAlive(chromiumLockPid(panelDir))) openUrl(getUrl());
      });
      child.unref();
      return true;
    }
    // Exiting within seconds means Chromium handed the URL to an already-running window
    // on this profile (e.g. one left over from a crash): keep the app running and open
    // the panel the plain way instead of quitting at once.
    child.on('exit', () => {
      if (failed) return;
      if (Date.now() - started < 5_000) openUrl(getUrl());
      else onExit?.();
    });
    // Close the window together with the app (normal exit, SIGINT, SIGTERM).
    process.once('exit', () => { try { child.kill(); } catch {} });
    return true;
  } catch { return false; }
}

// ── Server ──────────────────────────────────────────────────────────────────────

/**
 * Start the panel. `agent` needs: busy, run, stop, continue, queue, newChat, resume, getHistory,
 * restartBrowser, publishStatus. Resolves { port, token, url, newUrl(), close() }; `url` carries a single-use bootstrap code (`#code=`), never the token.
 * opts: { port, open = true, appWindow = false, onWindowClose, instanceSecret } — instanceSecret enables POST /api/instance/open; open=false skips opening and the console line (tests);
 * appWindow opens an app-mode Chromium window (falls back to the OS opener) and calls onWindowClose when it exits.
 */
async function start(agent, opts = {}) {
  const { port = config.PANEL_PORT, open = true, appWindow = false, onWindowClose } = opts;
  const projectStore = opts.projectStore || new ProjectStore();
  const token = crypto.randomBytes(24).toString('hex');
  const tokenBuf = Buffer.from(token);
  let state = newState(projectStore.snapshot(config.WORKING_DIR));
  let switching = false; // browser is being relaunched / profile switched
  const clients = new Set();
  let boundPort;
  // One-time codes that the panel page swaps for the token via POST /api/bootstrap (keeps the token out of argv / `ps`)
  const CODE_TTL = 120_000;
  const codes = new Map(); // code -> expiry (ms)
  const newCode = () => {
    const now = Date.now();
    for (const [c, exp] of codes) if (exp <= now) codes.delete(c);
    const code = crypto.randomBytes(24).toString('hex');
    codes.set(code, now + CODE_TTL);
    return code;
  };
  const redeem = code => {
    const exp = typeof code === 'string' ? codes.get(code) : undefined;
    if (exp === undefined) return false;
    codes.delete(code);
    return exp > Date.now();
  };
  const newUrl = () => `http://127.0.0.1:${boundPort}/#code=${newCode()}`;

  const sendJson = (res, status, body) => {
    const data = JSON.stringify(body ?? {});
    res.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store', 'X-Content-Type-Options': 'nosniff' });
    res.end(data);
  };

  const snapshot = () => ({
    type: 'snapshot', ts: Date.now(),
    agents: [...state.agents.values()], chats: [...state.chats.values()], tasks: [...state.tasks.values()], links: state.links, todos: state.todos,
    // Log lines ride along in `messages` (the panel renders both kinds from one list, as it does live)
    messages: [...state.messages, ...state.logs].sort((a, b) => a.ts - b.ts),
    asks: asksView(), status: getStatus(), settings: settingsView(), profiles: profiles.publicList(),
    project: state.project, projectTasks: [...state.projectTasks.values()], projects: projectStore.listProjects(),
  });
  const broadcast = obj => { const line = `data: ${JSON.stringify(obj)}\n\n`; for (const c of clients) c.write(line); };
  const currentProjectId = () => projectStore.projectId(config.WORKING_DIR);
  const onEvent = ev => {
    const dir = ev.projectDir || config.WORKING_DIR;
    try { projectStore.recordEvent(dir, ev); }
    catch (err) { broadcast({ type: 'storage_error', error: err.message, ts: Date.now() }); return; }
    if (projectStore.projectId(dir) === currentProjectId()) { collect(state, ev); broadcast(ev); }
  };
  bus.on('event', onEvent);
  const heartbeat = setInterval(() => { for (const c of clients) c.write(': ping\n\n'); }, 15_000);
  heartbeat.unref();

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

  /** Run fn with every other state-changing call refused (409) until it settles */
  const exclusive = async fn => {
    switching = true;
    try { return await fn(); }
    finally { switching = false; agent.publishStatus(); }
  };
  /** Same, but in the background (login may take minutes); problems go to the log */
  const background = (what, fn) =>
    exclusive(fn).catch(err => logger.error(`${what} failed: ${err.message}. Fix it in Settings/Profiles — that restarts the browser.`));

  const authorized = (req, url) => {
    let given = req.headers['x-panel-token'];
    if (!given && req.method === 'GET' && url.pathname === '/api/events') given = url.searchParams.get('token');
    if (typeof given !== 'string') return false;
    const buf = Buffer.from(given);
    return buf.length === tokenBuf.length && crypto.timingSafeEqual(buf, tokenBuf);
  };

  const readJson = req => new Promise((resolve, reject) => {
    const chunks = [];
    let size = 0;
    req.on('data', c => {
      size += c.length;
      if (size <= MAX_BODY) chunks.push(c);
      if (size > MAX_BODY) chunks.length = 0; // keep draining, store nothing more
    });
    req.on('end', () => {
      if (size > MAX_BODY) return reject(new HttpError(413, 'Body too large'));
      if (!size) return resolve({});
      if (!/^application\/json\b/i.test(req.headers['content-type'] || '')) return reject(new HttpError(415, 'JSON bodies only'));
      try {
        const body = JSON.parse(Buffer.concat(chunks).toString('utf8'));
        if (!body || typeof body !== 'object' || Array.isArray(body)) throw new Error();
        resolve(body);
      } catch { reject(new HttpError(400, 'Invalid JSON')); }
    });
    req.on('error', reject);
  });

  /** Show the panel again (second launch): a new app window, or the system opener; never shuts the app down */
  const reopen = () => { if (!(appWindow && openAppWindow(newUrl, undefined, { reopen: true }))) openUrl(newUrl()); };

  // ── API routes ──
  async function api(req, res, url) {
    const { pathname } = url;
    const m = req.method;
    const route = (method, p) => m === method && pathname === p;

    if (route('GET', '/api/events')) {
      res.writeHead(200, { 'Content-Type': 'text/event-stream', 'Cache-Control': 'no-store', Connection: 'keep-alive', 'X-Accel-Buffering': 'no' });
      res.write(`data: ${JSON.stringify(snapshot())}\n\n`);
      clients.add(res);
      req.on('close', () => clients.delete(res));
      return;
    }

    const body = m === 'GET' || m === 'DELETE' ? {} : await readJson(req);

    if (route('POST', '/api/task')) {
      const text = typeof body.text === 'string' ? body.text.trim() : '';
      if (!text) throw new HttpError(400, 'text is required');
      notRestarting();
      if (agent.ready === false) throw new HttpError(409, 'The browser is not running — fix the error in the log, then change a setting or switch the profile to restart it.');
      if (agent.mainBusy ?? agent.busy) { agent.queue(text); return sendJson(res, 200, { queued: true }); }
      agent.run(text).catch(err => logger.error(`Task failed: ${err.message}`));
      return sendJson(res, 200, { queued: false });
    }
    if (route('POST', '/api/stop')) { agent.stop(); return sendJson(res, 200, { ok: true }); }
    if (route('POST', '/api/continue')) {
      idleOnly();
      if (agent.ready === false) throw new HttpError(409, 'The browser is not running.');
      agent.continue().catch(err => logger.error(`Task failed: ${err.message}`));
      return sendJson(res, 200, { ok: true });
    }
    if (route('POST', '/api/new-chat')) {
      idleOnly();
      await resetThen(() => exclusive(() => agent.newChat()));
      return sendJson(res, 200, { ok: true });
    }
    if (route('GET', '/api/dirs')) {
      try { return sendJson(res, 200, { ...workdir.listDirs(url.searchParams.get('path') || ''), recent: workdir.recent(), current: config.WORKING_DIR }); }
      catch (err) { throw new HttpError(400, err.message); }
    }
    if (route('POST', '/api/workdir')) {
      idleOnly();
      if (typeof body.path !== 'string' || !body.path.trim()) throw new HttpError(400, 'path is required');
      let dir;
      try { dir = workdir.resolveDir(body.path); } catch (err) { throw new HttpError(400, err.message); }
      if (dir !== config.WORKING_DIR) await resetThen(() => exclusive(() => agent.setWorkingDir(dir))); // may open a fresh chat
      return sendJson(res, 200, { ok: true, dir });
    }
    if (route('GET', '/api/projects')) return sendJson(res, 200, { projects: projectStore.listProjects(), current: state.project?.id || null });
    if (route('GET', '/api/project')) return sendJson(res, 200, { project: state.project });

    const cm = pathname.match(/^\/api\/chats\/([\w-]+)(\/resume)?$/);
    if (cm && m === 'GET' && !cm[2]) {
      const bundle = projectStore.chatBundle(config.WORKING_DIR, cm[1]);
      if (!bundle) throw new HttpError(404, 'No such chat.');
      return sendJson(res, 200, bundle);
    }
    if (cm && m === 'POST' && cm[2]) {
      idleOnly();
      const chat = projectStore.getChat(config.WORKING_DIR, cm[1]);
      if (!chat) throw new HttpError(404, 'No such chat.');
      if (!chat.url) throw new HttpError(409, 'This recorded chat has no resumable DeepSeek URL.');
      if (chat.profile && !profiles.list().profiles.some(profile => profile.name === chat.profile)) throw new HttpError(409, `The recorded profile ${chat.profile} no longer exists.`);
      await resetThen(() => exclusive(async () => {
        if (chat.profile && chat.profile !== profiles.activeName()) {
          profiles.activate(chat.profile);
          await agent.restartBrowser();
          profilesChanged();
        }
        await agent.resume(chat);
      }));
      return sendJson(res, 200, { ok: true, id: chat.id });
    }

    if (route('GET', '/api/history')) {
      const durable = projectStore.listChats(config.WORKING_DIR);
      const legacy = typeof agent.getHistory === 'function' ? agent.getHistory() : [];
      const known = new Set(durable.map(chat => chat.id || chat.url));
      return sendJson(res, 200, [...durable, ...legacy.filter(chat => !known.has(chat.id || chat.url))]);
    }
    if (route('POST', '/api/resume')) {
      idleOnly();
      const ref = typeof body.id === 'string' && body.id ? body.id : body.index;
      if (!(typeof ref === 'string' || (Number.isInteger(ref) && ref >= 0))) throw new HttpError(400, 'id or a non-negative index is required');
      await resetThen(() => exclusive(() => agent.resume(ref)));
      return sendJson(res, 200, { ok: true });
    }

    if (route('GET', '/api/project-tasks')) return sendJson(res, 200, { project: state.project, tasks: projectStore.listTasks(config.WORKING_DIR) });
    if (route('POST', '/api/project-tasks')) {
      if (body.profile != null && !profiles.list().profiles.some(profile => profile.name === body.profile)) throw new HttpError(400, `No such profile: ${body.profile}`);
      let task;
      try { task = projectStore.createTask(config.WORKING_DIR, body); }
      catch (err) { throw new HttpError(400, err.message); }
      projectTaskChanged(task, config.WORKING_DIR);
      return sendJson(res, 201, { task });
    }
    const ptm = pathname.match(/^\/api\/project-tasks\/([\w-]+)(\/(?:run|stop))?$/);
    if (ptm && m === 'PATCH' && !ptm[2]) {
      if (body.profile != null && !profiles.list().profiles.some(profile => profile.name === body.profile)) throw new HttpError(400, `No such profile: ${body.profile}`);
      let task;
      try { task = projectStore.updateTask(config.WORKING_DIR, ptm[1], body); }
      catch (err) { throw new HttpError(/revision/i.test(err.message) ? 409 : /no such/i.test(err.message) ? 404 : 400, err.message); }
      projectTaskChanged(task, config.WORKING_DIR);
      return sendJson(res, 200, { task });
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
      return sendJson(res, 202, { task });
    }
    if (ptm && m === 'POST' && ptm[2] === '/stop') {
      const taskDir = config.WORKING_DIR;
      const task = projectStore.getTask(taskDir, ptm[1]);
      if (!task) throw new HttpError(404, 'No such project task.');
      if (task.status !== 'running' || !task.runToken) throw new HttpError(409, 'Project task is not running.');
      if (typeof agent.stopProjectTask !== 'function' || !agent.stopProjectTask(task.id)) throw new HttpError(409, 'Project task worker is not running.');
      const stopping = projectStore.requestStop(taskDir, task.id, task.runToken);
      projectTaskChanged(stopping, taskDir);
      return sendJson(res, 200, { task: stopping });
    }

    if (route('GET', '/api/settings')) return sendJson(res, 200, settingsView());
    if (route('PUT', '/api/settings')) {
      const clean = profiles.validate(profiles.restoreSecrets(body.values));
      const relaunch = ['HEADLESS', 'PROXY'].some(k => k in clean && clean[k] !== config[k]);
      if (relaunch) idleOnly();
      profiles.saveActive(clean);
      agent.publishStatus();
      profilesChanged();
      if (relaunch) background('Browser restart', () => agent.restartBrowser());
      return sendJson(res, 200, { ...settingsView(), relaunching: relaunch });
    }

    if (route('GET', '/api/profiles')) return sendJson(res, 200, profiles.publicList());
    if (route('POST', '/api/profiles')) {
      profiles.create(body.name, body.settings);
      profilesChanged();
      return sendJson(res, 201, profiles.publicList());
    }
    const pm = pathname.match(/^\/api\/profiles\/([\w-]{1,40})(\/activate)?$/);
    if (pm) {
      const name = pm[1];
      const known = profiles.list().profiles.some(p => p.name === name);
      if (!known) throw new HttpError(404, `no such profile: ${name}`);
      if (pm[2] && m === 'POST') {
        idleOnly();
        await resetThen(() => profiles.activate(name));
        background('Profile switch', () => agent.restartBrowser());
        profilesChanged();
        return sendJson(res, 200, { ok: true, active: name });
      }
      if (!pm[2] && m === 'PUT') {
        if (name !== profiles.activeName()) {
          profiles.update(name, profiles.restoreSecrets(body.settings, name));
          profilesChanged();
          return sendJson(res, 200, profiles.publicList());
        }
        // Editing the active profile changes the live config: HEADLESS / PROXY need a relaunch.
        idleOnly();
        const before = { HEADLESS: config.HEADLESS, PROXY: config.PROXY };
        profiles.update(name, profiles.restoreSecrets(body.settings, name));
        agent.publishStatus();
        profilesChanged();
        if (before.HEADLESS !== config.HEADLESS || before.PROXY !== config.PROXY) background('Browser restart', () => agent.restartBrowser());
        return sendJson(res, 200, profiles.publicList());
      }
      if (!pm[2] && m === 'DELETE') { profiles.remove(name); profilesChanged(); return sendJson(res, 200, profiles.publicList()); }
    }

    const am = pathname.match(/^\/api\/ask\/([\w-]+)$/);
    if (am && m === 'POST') {
      const ask = pendingAsks.get(am[1]);
      if (!ask) throw new HttpError(404, 'no such pending question');
      if (typeof body.answer !== 'string') throw new HttpError(400, 'answer must be a string');
      ask.resolve(body.answer);
      return sendJson(res, 200, { ok: true });
    }
    if (route('POST', '/api/login-done')) return sendJson(res, 200, { ok: browser.resolveLogin(body.profile) });

    throw new HttpError(404, 'Not found');
  }

  // ── Static files from src/web ──
  function serveStatic(req, res, url) {
    if (req.method !== 'GET' && req.method !== 'HEAD') throw new HttpError(405, 'Method not allowed');
    let rel;
    try { rel = decodeURIComponent(url.pathname); } catch { throw new HttpError(400, 'Bad path'); }
    if (rel === '/') rel = '/index.html';
    if (rel.includes('\0') || rel.includes('\\')) throw new HttpError(404, 'Not found');
    const file = path.resolve(WEB_DIR, '.' + rel);
    if (!file.startsWith(WEB_DIR + path.sep) || !fs.existsSync(file) || !fs.statSync(file).isFile()) throw new HttpError(404, 'Not found');
    const type = TYPES[path.extname(file).toLowerCase()];
    if (!type) throw new HttpError(404, 'Not found');
    res.writeHead(200, {
      'Content-Type': type, 'Cache-Control': 'no-store', 'X-Content-Type-Options': 'nosniff', 'Referrer-Policy': 'no-referrer',
      'Content-Security-Policy': "default-src 'self'; style-src 'self' 'unsafe-inline'; img-src 'self' data:; frame-ancestors 'none'",
    });
    res.end(req.method === 'HEAD' ? undefined : fs.readFileSync(file));
  }

  const server = http.createServer(async (req, res) => {
    try {
      // DNS-rebinding guard: only our own origin names are accepted
      const host = req.headers.host;
      if (host !== `127.0.0.1:${boundPort}` && host !== `localhost:${boundPort}`) throw new HttpError(403, 'Bad host');
      const origin = req.headers.origin; // sent by browsers on cross-origin and POST requests
      if (origin !== undefined && origin !== `http://${host}`) throw new HttpError(403, 'Bad origin');
      const url = new URL(req.url, `http://${host}`);
      if (!url.pathname.startsWith('/api/')) return serveStatic(req, res, url);
      if (req.method === 'POST' && url.pathname === '/api/bootstrap') {
        const body = await readJson(req);
        if (!redeem(body.code)) throw new HttpError(401, 'Invalid or expired code');
        return sendJson(res, 200, { token });
      }
      if (req.method === 'POST' && url.pathname === '/api/instance/open') {
        // Second launcher click: authenticated by the lock-file secret only; a browser page must never reach it
        if (origin !== undefined) throw new HttpError(403, 'Bad origin');
        const given = req.headers['x-instance-secret'];
        const want = Buffer.from(opts.instanceSecret || '');
        const got = Buffer.from(typeof given === 'string' ? given : '');
        if (!want.length || got.length !== want.length || !crypto.timingSafeEqual(got, want)) throw new HttpError(401, 'Bad instance secret');
        const body = await readJson(req);
        if (typeof body.dir === 'string' && body.dir) {
          try { await agent.setWorkingDir(body.dir); } catch (err) { logger.error(`Working folder: ${err.message}`); }
        }
        reopen();
        return sendJson(res, 200, { ok: true });
      }
      if (!authorized(req, url)) throw new HttpError(401, 'Missing or wrong token');
      await api(req, res, url);
    } catch (err) {
      if (res.headersSent) return res.end();
      sendJson(res, err.status || 400, { error: err.message });
    }
  });

  // Try the configured port, then the next 10
  for (let i = 0; ; i++) {
    try {
      await new Promise((resolve, reject) => {
        server.once('error', reject);
        server.listen(port + i, '127.0.0.1', () => { server.removeListener('error', reject); resolve(); });
      });
      boundPort = port + i;
      break;
    } catch (err) {
      if (err.code !== 'EADDRINUSE' || i >= 10) throw err;
    }
  }

  const url = newUrl();
  if (open) {
    console.log(`DeepSeek Agent panel: ${url}`);
    if (!(appWindow && openAppWindow(newUrl, onWindowClose))) openUrl(newUrl()); // every open gets its own single-use code
  }

  return {
    port: boundPort, token, url, newUrl, reopen,
    close() {
      clearInterval(heartbeat);
      bus.off('event', onEvent);
      for (const c of clients) c.end();
      return new Promise(resolve => { server.close(resolve); server.closeAllConnections?.(); });
    },
  };
}

module.exports = { start, askUser, collect, newState, clearStaleChromiumLocks, openAppWindow };
