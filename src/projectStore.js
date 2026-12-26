// src/projectStore.js — durable per-working-directory chat graph and project backlog
'use strict';

const fs = require('fs');
const os = require('os');
const path = require('path');
const crypto = require('crypto');

const SCHEMA_VERSION = 1;
const MAX_BYTES = 64 * 1024 * 1024;
const ROLES = new Set(['architect', 'implementer', 'reviewer', 'tester', 'researcher']);
const TASK_STATUSES = new Set(['pending', 'blocked', 'running', 'stopping', 'completed', 'failed', 'stopped', 'interrupted']);
const FINAL_STATUSES = new Set(['completed', 'failed', 'stopped', 'interrupted']);

// A login prompt is true only while it is on screen: never replay it from the store.
const LOGIN_PROMPT = /^Login (?:is still )?required for profile /;
const isLoginPrompt = event => event.type === 'log' && LOGIN_PROMPT.test(event.text);

const clone = value => JSON.parse(JSON.stringify(value));
const now = () => new Date().toISOString();
const text = (value, field, max, { optional = false } = {}) => {
  if (value == null && optional) return '';
  if (typeof value !== 'string') throw new Error(`${field} must be a string`);
  if (optional && !value.trim()) return '';
  if (!value.trim()) throw new Error(`${field} must be a non-empty string`);
  const clean = value.trim();
  if (Buffer.byteLength(clean) > max) throw new Error(`${field} is too long`);
  return clean;
};

class ProjectStore {
  constructor({ home = os.homedir(), maxBytes = MAX_BYTES } = {}) {
    this.root = path.join(home, '.deepseek-agent', 'projects');
    this.historyFile = path.join(home, '.deepseek-agent', 'history.json');
    this.maxBytes = maxBytes;
    this.cache = new Map();
  }

  canonical(dir) {
    if (typeof dir !== 'string' || !dir.trim()) throw new Error('project directory is required');
    const resolved = path.resolve(dir);
    try { return fs.realpathSync(resolved); } catch { return resolved; }
  }

  projectId(dir) {
    return `project-${crypto.createHash('sha256').update(this.canonical(dir)).digest('hex').slice(0, 20)}`;
  }

  fileFor(dir) { return path.join(this.root, this.projectId(dir) + '.json'); }

  _empty(dir) {
    const canonical = this.canonical(dir);
    const stamp = now();
    return {
      schemaVersion: SCHEMA_VERSION,
      revision: 0,
      project: { id: this.projectId(canonical), path: canonical, name: path.basename(canonical) || canonical, createdAt: stamp, updatedAt: stamp },
      chats: [], tasks: [], agents: [], links: [], messages: [], todos: [], projectTasks: [], deletedChats: [],
    };
  }

  _validate(data, file) {
    if (!data || data.schemaVersion !== SCHEMA_VERSION || !data.project || !Array.isArray(data.chats) ||
        !Array.isArray(data.tasks) || !Array.isArray(data.agents) || !Array.isArray(data.links) ||
        !Array.isArray(data.messages) || !Array.isArray(data.todos) || !Array.isArray(data.projectTasks) ||
        (data.deletedChats != null && !Array.isArray(data.deletedChats))) {
      throw new Error(`Project store is corrupt or unsupported: ${file}`);
    }
    return data;
  }

  _legacyEntries(dir) {
    let rows;
    try {
      rows = JSON.parse(fs.readFileSync(this.historyFile, 'utf8'));
      if (!Array.isArray(rows)) throw new Error('not an array');
    } catch (err) {
      if (err.code === 'ENOENT') return [];
      throw new Error(`Legacy history is corrupt: ${this.historyFile}`);
    }
    const canonical = this.canonical(dir);
    return rows.filter(row => row && typeof row.url === 'string' && row.dir && this.canonical(row.dir) === canonical).map(row => {
      const id = `legacy-${crypto.createHash('sha256').update(`${row.url}\0${canonical}`).digest('hex').slice(0, 20)}`;
      return {
        id, projectId: this.projectId(canonical), agentId: 'main', title: String(row.title || 'Legacy chat').slice(0, 120),
        profile: null, status: 'done', legacy: true, url: row.url, dir: canonical,
        chars: Number.isFinite(row.chars) ? row.chars : 0, createdAt: row.updated || now(), updatedAt: row.updated || now(),
      };
    });
  }

  _load(dir) {
    const canonical = this.canonical(dir);
    const id = this.projectId(canonical);
    if (this.cache.has(id)) return this.cache.get(id);
    const file = this.fileFor(canonical);
    let data;
    try {
      data = this._validate(JSON.parse(fs.readFileSync(file, 'utf8')), file);
    } catch (err) {
      if (err.code !== 'ENOENT') {
        if (err instanceof SyntaxError) throw new Error(`Project store is corrupt: ${file}`);
        throw err;
      }
      data = this._empty(canonical);
    }
    let changed = false;
    const durableUrls = new Set(data.chats.filter(chat => !chat.legacy && chat.url).map(chat => chat.url));
    const withoutDuplicateLegacy = data.chats.filter(chat => !chat.legacy || !durableUrls.has(chat.url));
    if (withoutDuplicateLegacy.length !== data.chats.length) { data.chats = withoutDuplicateLegacy; changed = true; }
    const kept = data.messages.filter(message => !isLoginPrompt(message));
    if (kept.length !== data.messages.length) { data.messages = kept; changed = true; }
    const known = new Set([...data.chats.map(chat => chat.id), ...(data.deletedChats || [])]);
    for (const chat of this._legacyEntries(canonical)) {
      if (!known.has(chat.id) && !durableUrls.has(chat.url)) { data.chats.push(chat); known.add(chat.id); changed = true; }
    }
    for (const items of [data.chats, data.tasks, data.agents]) {
      for (const item of items) {
        if (!['running', 'waiting', 'failover'].includes(item.status)) continue;
        item.status = 'stopped';
        item.updatedAt = now();
        changed = true;
      }
    }
    for (const task of data.projectTasks) {
      if (task.status === 'running' || task.status === 'stopping') {
        task.status = 'interrupted';
        task.runToken = null;
        task.error = 'Application restarted while this task was running.';
        task.updatedAt = now(); task.revision = (task.revision || 0) + 1; changed = true;
      }
    }
    if (changed) this._write(data);
    this.cache.set(id, data);
    return data;
  }

  _write(data) {
    data.revision = (data.revision || 0) + 1;
    data.project.updatedAt = now();
    const raw = JSON.stringify(data, null, 2) + '\n';
    if (Buffer.byteLength(raw) > this.maxBytes) throw new Error(`Project store exceeds ${this.maxBytes} bytes`);
    const managedRoot = path.dirname(this.root);
    fs.mkdirSync(managedRoot, { recursive: true, mode: 0o700 });
    if (fs.lstatSync(managedRoot).isSymbolicLink()) throw new Error('Project store directory is a symbolic link');
    fs.chmodSync(managedRoot, 0o700);
    fs.mkdirSync(this.root, { recursive: true, mode: 0o700 });
    if (fs.lstatSync(this.root).isSymbolicLink()) throw new Error('Project store directory is a symbolic link');
    fs.chmodSync(this.root, 0o700);
    const file = path.join(this.root, data.project.id + '.json');
    const tmp = `${file}.${process.pid}.${crypto.randomBytes(6).toString('hex')}.tmp`;
    let fd;
    try {
      fd = fs.openSync(tmp, 'wx', 0o600);
      fs.writeFileSync(fd, raw, 'utf8');
      fs.fsyncSync(fd);
      fs.closeSync(fd); fd = undefined;
      fs.renameSync(tmp, file);
      fs.chmodSync(file, 0o600);
      try {
        const dirfd = fs.openSync(this.root, 'r');
        fs.fsyncSync(dirfd); fs.closeSync(dirfd);
      } catch { /* directory fsync is unavailable on some platforms */ }
    } catch (err) {
      if (fd !== undefined) try { fs.closeSync(fd); } catch {}
      try { fs.unlinkSync(tmp); } catch {}
      throw err;
    }
  }

  snapshot(dir) { return clone(this._load(dir)); }

  listProjects() {
    let names = [];
    try { names = fs.readdirSync(this.root).filter(name => /^project-[\da-f]+\.json$/.test(name)); } catch (err) { if (err.code !== 'ENOENT') throw err; }
    return names.map(name => {
      const file = path.join(this.root, name);
      try {
        const data = this._validate(JSON.parse(fs.readFileSync(file, 'utf8')), file);
        return { ...data.project, chats: data.chats.map(chat => ({
          id: chat.id, title: chat.title, status: chat.status, profile: chat.profile,
          agentId: chat.agentId, legacy: chat.legacy, archivedAt: chat.archivedAt, updatedAt: chat.updatedAt,
        })).sort((a, b) => String(b.updatedAt || '').localeCompare(String(a.updatedAt || ''))) };
      }
      catch { return null; }
    }).filter(Boolean).sort((a, b) => String(b.updatedAt).localeCompare(String(a.updatedAt)));
  }

  _upsert(list, value) {
    const i = list.findIndex(item => item.id === value.id);
    if (i < 0) list.push(value); else list[i] = { ...list[i], ...value };
  }

  recordEvent(dir, event) {
    if (!event || typeof event !== 'object' || isLoginPrompt(event)) return;
    const data = clone(this._load(dir));
    const ev = clone(event);
    if ((ev.id && ev.type === 'chat' && data.deletedChats?.includes(ev.id)) || (ev.chatId && data.deletedChats?.includes(ev.chatId))) return;
    const stamp = ev.ts ? new Date(ev.ts).toISOString() : now();
    if (ev.type === 'chat' && ev.id) {
      const old = data.chats.find(x => x.id === ev.id);
      if (ev.url) data.chats = data.chats.filter(chat => chat.id === ev.id || !chat.legacy || chat.url !== ev.url);
      this._upsert(data.chats, { ...ev, projectId: data.project.id, createdAt: old?.createdAt || stamp, updatedAt: stamp });
    } else if (ev.type === 'task' && ev.id) {
      this._upsert(data.tasks, { ...ev, projectId: data.project.id, updatedAt: stamp });
    } else if (ev.type === 'agent' && ev.id) {
      this._upsert(data.agents, { ...ev, projectId: data.project.id, updatedAt: stamp });
    } else if (ev.type === 'link' && ev.from && ev.to) {
      if (!data.links.some(link => link.from === ev.from && link.to === ev.to && link.kind === ev.kind)) data.links.push(ev);
    } else if ((ev.type === 'message' || ev.type === 'log') && ev.chatId) {
      ev.id ||= `msg-${Date.now().toString(36)}-${crypto.randomBytes(5).toString('hex')}`;
      if (!data.messages.some(message => message.id === ev.id)) data.messages.push({ ...ev, projectId: data.project.id, createdAt: stamp });
    } else if (ev.type === 'todo') {
      const key = `${ev.agentId || 'main'}\0${ev.taskId || ''}`;
      const value = { agentId: ev.agentId || 'main', chatId: ev.chatId || null, taskId: ev.taskId || null, items: ev.items || [], updatedAt: stamp, _key: key };
      const i = data.todos.findIndex(todo => todo._key === key);
      if (i < 0) data.todos.push(value); else data.todos[i] = value;
    } else if (ev.type === 'status' && ev.chatId) {
      const chat = data.chats.find(item => item.id === ev.chatId);
      if (!chat) return;
      const runtime = { ctx: ev.ctx, step: ev.step, headless: ev.headless, subagents: ev.subagents, browserRunning: ev.browserRunning, browserReady: ev.browserReady };
      if (Object.keys(runtime).every(key => chat[key] === runtime[key])) return;
      Object.assign(chat, runtime);
    } else return;
    this._write(data);
    this.cache.set(data.project.id, data);
  }

  listChats(dir) {
    return clone(this._load(dir).chats).sort((a, b) => String(b.updatedAt || '').localeCompare(String(a.updatedAt || '')));
  }

  getChat(dir, id) { return clone(this._load(dir).chats.find(chat => chat.id === id) || null); }

  setChatArchived(dir, id, archived) {
    const data = clone(this._load(dir));
    const chat = data.chats.find(item => item.id === id);
    if (!chat) return null;
    if (archived) chat.archivedAt = now(); else delete chat.archivedAt;
    this._write(data); this.cache.set(data.project.id, data);
    return clone(chat);
  }

  deleteChat(dir, id) {
    const data = clone(this._load(dir));
    const chat = data.chats.find(item => item.id === id);
    if (!chat) return false;
    let history;
    try { history = JSON.parse(fs.readFileSync(this.historyFile, 'utf8')); }
    catch (error) { if (error.code !== 'ENOENT') throw error; }
    if (Array.isArray(history)) {
      const remaining = history.filter(item => item?.id !== id && !(chat.url && item?.url === chat.url && item.dir && this.canonical(item.dir) === data.project.path));
      if (remaining.length !== history.length) {
        const tmp = `${this.historyFile}.${process.pid}.${crypto.randomBytes(6).toString('hex')}.tmp`;
        try { fs.writeFileSync(tmp, JSON.stringify(remaining, null, 2), { mode: 0o600 }); fs.renameSync(tmp, this.historyFile); }
        catch (error) { try { fs.unlinkSync(tmp); } catch {} throw error; }
      }
    }
    const taskIds = new Set(data.tasks.filter(task => task.chatId === id).map(task => task.id));
    data.deletedChats ||= [];
    data.deletedChats.push(id);
    data.chats = data.chats.filter(item => item.id !== id);
    data.tasks = data.tasks.filter(item => item.chatId !== id);
    data.agents = data.agents.filter(item => item.chatId !== id);
    data.links = data.links.filter(item => !taskIds.has(item.from) && !taskIds.has(item.to));
    data.messages = data.messages.filter(item => item.chatId !== id);
    data.todos = data.todos.filter(item => item.chatId !== id);
    for (const task of data.projectTasks) if (task.chatId === id) { task.chatId = null; task.attemptTaskId = null; }
    this._write(data); this.cache.set(data.project.id, data);
    return true;
  }

  chatBundleForProject(projectId, chatId) {
    const project = this.listProjects().find(item => item.id === projectId);
    return project ? this.chatBundle(project.path, chatId) : null;
  }

  chatBundle(dir, id) {
    const data = this._load(dir);
    const chat = data.chats.find(item => item.id === id);
    if (!chat) return null;
    const tasks = data.tasks.filter(task => task.chatId === id);
    const taskIds = new Set(tasks.map(task => task.id));
    return clone({
      project: data.project, chat, tasks,
      agents: data.agents.filter(agent => agent.chatId === id || taskIds.has(agent.taskId)),
      links: data.links.filter(link => taskIds.has(link.from) || taskIds.has(link.to)),
      messages: data.messages.filter(message => message.chatId === id),
      todos: data.todos.filter(todo => todo.chatId === id),
      projectTasks: data.projectTasks.filter(task => task.chatId === id),
    });
  }

  _taskInput(data, input, current = null) {
    const role = input.role ?? current?.role ?? 'implementer';
    if (!ROLES.has(role)) throw new Error(`role must be one of ${[...ROLES].join(', ')}`);
    const profile = input.profile === undefined ? current?.profile || null : input.profile;
    if (profile != null && (typeof profile !== 'string' || !profile.trim())) throw new Error('profile must be a non-empty string or null');
    const dependencies = input.dependencies === undefined ? current?.dependencies || [] : input.dependencies;
    if (!Array.isArray(dependencies) || dependencies.some(id => typeof id !== 'string' || !id)) throw new Error('dependencies must be an array of task IDs');
    for (const id of dependencies) if (!data.projectTasks.some(task => task.id === id)) throw new Error(`unknown dependency: ${id}`);
    return {
      title: input.title === undefined ? current.title : text(input.title, 'title', 200),
      brief: input.brief === undefined ? current?.brief || '' : text(input.brief, 'brief', 64 * 1024, { optional: true }),
      role, profile: profile == null ? null : profile.trim(), dependencies: [...new Set(dependencies)],
    };
  }

  _assertAcyclic(data) {
    const deps = new Map(data.projectTasks.map(task => [task.id, task.dependencies || []]));
    const visiting = new Set(), visited = new Set();
    const visit = id => {
      if (visiting.has(id)) throw new Error('dependency cycle detected');
      if (visited.has(id)) return;
      visiting.add(id);
      for (const dep of deps.get(id) || []) visit(dep);
      visiting.delete(id); visited.add(id);
    };
    for (const id of deps.keys()) visit(id);
  }

  createTask(dir, input = {}) {
    const data = clone(this._load(dir));
    const fields = this._taskInput(data, input, { title: '' });
    const stamp = now();
    const task = {
      id: `pt-${Date.now().toString(36)}-${crypto.randomBytes(5).toString('hex')}`, projectId: data.project.id,
      ...fields, status: 'pending', chatId: null, attemptTaskId: null, result: null, error: null,
      attempt: 0, runToken: null, revision: 1, createdAt: stamp, updatedAt: stamp,
    };
    data.projectTasks.push(task);
    this._assertAcyclic(data);
    this._write(data);
    this.cache.set(data.project.id, data);
    return clone(task);
  }

  listTasks(dir) { return clone(this._load(dir).projectTasks); }

  getTask(dir, id) { return clone(this._load(dir).projectTasks.find(task => task.id === id) || null); }

  updateTask(dir, id, patch = {}) {
    const data = clone(this._load(dir));
    const task = data.projectTasks.find(item => item.id === id);
    if (!task) throw new Error(`no such project task: ${id}`);
    if (patch.expectedRevision != null && patch.expectedRevision !== task.revision) throw new Error(`revision conflict for ${id}`);
    const keys = Object.keys(patch).filter(key => key !== 'expectedRevision');
    if (!keys.length) return clone(task);
    if (task.status === 'running' || task.status === 'stopping') throw new Error('active task cannot be edited');
    if (['running', 'stopping'].includes(patch.status) || FINAL_STATUSES.has(patch.status)) throw new Error('use claimTask/requestStop/finishTask for lifecycle transitions');
    Object.assign(task, this._taskInput(data, patch, task));
    if (patch.status !== undefined) {
      if (!TASK_STATUSES.has(patch.status)) throw new Error(`invalid task status: ${patch.status}`);
      task.status = patch.status;
    }
    task.updatedAt = now(); task.revision++;
    this._assertAcyclic(data);
    this._write(data);
    this.cache.set(data.project.id, data);
    return clone(task);
  }

  claimTask(dir, id, meta = {}) {
    const data = clone(this._load(dir));
    const task = data.projectTasks.find(item => item.id === id);
    if (!task) throw new Error(`no such project task: ${id}`);
    if (task.status === 'running' || task.status === 'stopping') throw new Error('task is already running');
    const missing = (task.dependencies || []).filter(dep => data.projectTasks.find(item => item.id === dep)?.status !== 'completed');
    if (missing.length) throw new Error(`task dependencies are not completed: ${missing.join(', ')}`);
    task.status = 'running'; task.error = null; task.result = null;
    task.attempt = (task.attempt || 0) + 1;
    task.runToken = crypto.randomBytes(16).toString('hex');
    task.chatId = meta.chatId || null; task.attemptTaskId = meta.attemptTaskId || null;
    task.updatedAt = now(); task.revision++;
    this._write(data);
    this.cache.set(data.project.id, data);
    return clone(task);
  }

  requestStop(dir, id, expectedRunToken) {
    const data = clone(this._load(dir));
    const task = data.projectTasks.find(item => item.id === id);
    if (!task) throw new Error(`no such project task: ${id}`);
    if (task.status !== 'running' || !expectedRunToken || task.runToken !== expectedRunToken) throw new Error(`stale task attempt for ${id}`);
    task.status = 'stopping';
    task.updatedAt = now(); task.revision++;
    this._write(data);
    this.cache.set(data.project.id, data);
    return clone(task);
  }

  finishTask(dir, id, result = {}) {
    const data = clone(this._load(dir));
    const task = data.projectTasks.find(item => item.id === id);
    if (!task) throw new Error(`no such project task: ${id}`);
    if (result.expectedRevision != null && result.expectedRevision !== task.revision) throw new Error(`revision conflict for ${id}`);
    if (['running', 'stopping'].includes(task.status) && result.expectedRunToken == null) throw new Error(`run token is required to finish running task ${id}`);
    if (result.expectedRunToken != null && (!['running', 'stopping'].includes(task.status) || result.expectedRunToken !== task.runToken)) throw new Error(`stale task attempt for ${id}`);
    const status = result.status || 'completed';
    if (!FINAL_STATUSES.has(status)) throw new Error(`invalid final status: ${status}`);
    if (status === 'completed') {
      const missing = (task.dependencies || []).filter(dep => data.projectTasks.find(item => item.id === dep)?.status !== 'completed');
      if (missing.length) throw new Error(`task dependencies are not completed: ${missing.join(', ')}`);
    }
    task.status = status;
    task.runToken = null;
    task.result = result.result == null ? null : String(result.result).slice(0, 512 * 1024);
    task.error = result.error == null ? null : String(result.error).slice(0, 64 * 1024);
    if (result.chatId !== undefined) task.chatId = result.chatId;
    if (result.attemptTaskId !== undefined) task.attemptTaskId = result.attemptTaskId;
    task.updatedAt = now(); task.revision++;
    this._write(data);
    this.cache.set(data.project.id, data);
    return clone(task);
  }
}

module.exports = { ProjectStore, ROLES, TASK_STATUSES };
