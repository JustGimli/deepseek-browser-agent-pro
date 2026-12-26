'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const { ProjectStore } = require('../src/projectStore');

function fixture() {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'dsa-project-store-'));
  const a = path.join(home, 'project-a');
  const b = path.join(home, 'project-b');
  fs.mkdirSync(a); fs.mkdirSync(b);
  return { home, a, b, clean: () => fs.rmSync(home, { recursive: true, force: true }) };
}

test('project snapshots persist chat timelines and graph independently per working directory', t => {
  const f = fixture(); t.after(f.clean);
  const store = new ProjectStore({ home: f.home });
  fs.mkdirSync(store.root, { recursive: true });
  fs.chmodSync(path.dirname(store.root), 0o755); fs.chmodSync(store.root, 0o755);
  store.recordEvent(f.a, { type: 'chat', id: 'chat-a', title: 'Persistent chat', profile: 'default', status: 'running', ts: 1 });
  if (process.platform !== 'win32') {
    for (const dir of [path.dirname(store.root), store.root]) assert.equal(fs.statSync(dir).mode & 0o777, 0o700);
  }
  store.recordEvent(f.a, { type: 'task', id: 'run-a', chatId: 'chat-a', agentId: 'main', title: 'Build it', status: 'done', ts: 2 });
  store.recordEvent(f.a, { type: 'agent', id: 'main', chatId: 'chat-a', taskId: 'run-a', label: 'Main', status: 'done', ts: 3 });
  store.recordEvent(f.a, { type: 'link', from: 'run-a', to: 'run-b', kind: 'spawn', ts: 4 });
  store.recordEvent(f.a, { type: 'message', id: 'msg-a', chatId: 'chat-a', taskId: 'run-a', agentId: 'main', role: 'user', text: 'Keep me', ts: 5 });
  store.recordEvent(f.a, { type: 'message', id: 'prompt-a', chatId: 'chat-a', taskId: 'run-a', agentId: 'main', role: 'prompt', text: 'Exact prompt', ts: 6 });
  store.recordEvent(f.a, { type: 'status', chatId: 'chat-a', ctx: '51%', step: '2/10', headless: true, subagents: true, ts: 7 });

  const restored = new ProjectStore({ home: f.home });
  const a = restored.snapshot(f.a);
  assert.equal(a.project.path, fs.realpathSync(f.a));
  assert.deepEqual(a.chats.map(x => x.id), ['chat-a']);
  assert.deepEqual(a.tasks.map(x => x.id), ['run-a']);
  assert.deepEqual(a.messages.map(x => x.text), ['Keep me', 'Exact prompt']);
  assert.equal(a.chats[0].ctx, '51%');
  assert.equal(store.listProjects()[0].chats[0].title, 'Persistent chat');
  assert.equal(store.chatBundleForProject(a.project.id, 'chat-a').messages[1].role, 'prompt');
  assert.equal(store.chatBundleForProject(a.project.id, 'chat-a').tasks[0].title, 'Build it');
  assert.equal(store.chatBundleForProject('project-00000000000000000000', 'chat-a'), null);
  assert.equal(a.links[0].kind, 'spawn');
  assert.deepEqual(restored.snapshot(f.b).chats, []);
  assert.equal(fs.statSync(restored.fileFor(f.a)).mode & 0o777, 0o600);
});

test('a restarted app marks abandoned chat work stopped while retaining its transcript', t => {
  const f = fixture(); t.after(f.clean);
  const store = new ProjectStore({ home: f.home });
  store.recordEvent(f.a, { type: 'chat', id: 'chat-running', status: 'running', title: 'Continue me' });
  store.recordEvent(f.a, { type: 'task', id: 'task-running', chatId: 'chat-running', status: 'running' });
  store.recordEvent(f.a, { type: 'agent', id: 'sub-running', chatId: 'chat-running', status: 'waiting' });
  store.recordEvent(f.a, { type: 'message', chatId: 'chat-running', role: 'user', text: 'Keep this context' });
  assert.equal(store.getChat(f.a, 'chat-running').status, 'running');
  const restored = new ProjectStore({ home: f.home }).snapshot(f.a);
  assert.equal(restored.chats[0].status, 'stopped');
  assert.equal(restored.tasks[0].status, 'stopped');
  assert.equal(restored.agents[0].status, 'stopped');
  assert.equal(restored.messages[0].text, 'Keep this context');
});

test('legacy history is imported once as metadata without inventing a profile or transcript', t => {
  const f = fixture(); t.after(f.clean);
  const root = path.join(f.home, '.deepseek-agent');
  fs.mkdirSync(root, { recursive: true });
  fs.writeFileSync(path.join(root, 'history.json'), JSON.stringify([
    { url: 'https://chat.deepseek.com/a/chat/s/legacy', title: 'Old chat', dir: f.a, chars: 42, updated: '2026-01-02T03:04:05.000Z' },
  ]));

  const first = new ProjectStore({ home: f.home }).snapshot(f.a);
  const second = new ProjectStore({ home: f.home }).snapshot(f.a);
  assert.equal(first.chats.length, 1);
  assert.deepEqual(first.chats[0], second.chats[0]);
  assert.equal(first.chats[0].legacy, true);
  assert.equal(first.chats[0].profile, null);
  assert.equal(first.messages.length, 0);

  const store = new ProjectStore({ home: f.home });
  store.recordEvent(f.a, { type: 'chat', id: 'chat-modern', url: first.chats[0].url, title: 'Modern chat', profile: 'default', ts: 2 });
  const migrated = new ProjectStore({ home: f.home }).snapshot(f.a);
  assert.deepEqual(migrated.chats.map(chat => chat.id), ['chat-modern'], 'modern durable chat replaces its imported legacy duplicate');
});

test('archiving preserves a chat; deleting removes its local timeline without reimporting legacy history', t => {
  const f = fixture(); t.after(f.clean);
  const root = path.join(f.home, '.deepseek-agent');
  fs.mkdirSync(root, { recursive: true });
  fs.writeFileSync(path.join(root, 'history.json'), JSON.stringify([
    { url: 'https://chat.deepseek.com/old', title: 'Old', dir: f.a },
  ]));
  const store = new ProjectStore({ home: f.home });
  const legacy = store.snapshot(f.a).chats[0];
  store.recordEvent(f.a, { type: 'chat', id: 'chat-delete', title: 'Delete me', status: 'done' });
  store.recordEvent(f.a, { type: 'task', id: 'task-delete', chatId: 'chat-delete', status: 'done' });
  store.recordEvent(f.a, { type: 'message', chatId: 'chat-delete', text: 'Private prompt' });
  store.recordEvent(f.a, { type: 'todo', chatId: 'chat-delete', agentId: 'main', taskId: 'task-delete', items: [{ content: 'Private todo' }] });
  store.recordEvent(f.a, { type: 'link', from: 'task-delete', to: 'task-other', kind: 'spawn' });
  const projectTask = store.createTask(f.a, { title: 'Keep project task' });
  const claimed = store.claimTask(f.a, projectTask.id, { chatId: 'chat-delete', attemptTaskId: 'task-delete' });
  store.finishTask(f.a, projectTask.id, { status: 'completed', expectedRunToken: claimed.runToken });
  assert.ok(store.setChatArchived(f.a, 'chat-delete', true).archivedAt);
  assert.ok(store.listProjects()[0].chats.find(chat => chat.id === 'chat-delete').archivedAt);
  assert.equal(store.setChatArchived(f.a, 'chat-delete', false).archivedAt, undefined);
  assert.equal(store.deleteChat(f.a, 'chat-delete'), true);
  assert.equal(store.deleteChat(f.a, legacy.id), true);
  assert.deepEqual(JSON.parse(fs.readFileSync(path.join(root, 'history.json'), 'utf8')), []);
  const restored = new ProjectStore({ home: f.home }).snapshot(f.a);
  assert.deepEqual(restored.chats, []);
  assert.deepEqual(restored.tasks, []);
  assert.deepEqual(restored.messages, []);
  assert.deepEqual(restored.todos, []);
  assert.deepEqual(restored.links, []);
  assert.equal(restored.projectTasks[0].title, 'Keep project task');
  assert.equal(restored.projectTasks[0].chatId, null);
  store.recordEvent(f.a, { type: 'chat', id: 'chat-delete', title: 'Late event' });
  assert.equal(store.getChat(f.a, 'chat-delete'), null);
});

test('project tasks validate revisions and dependency cycles before becoming runnable', t => {
  const f = fixture(); t.after(f.clean);
  const store = new ProjectStore({ home: f.home });
  const architecture = store.createTask(f.a, { title: 'Architecture', role: 'architect', profile: 'account-a' });
  const implementation = store.createTask(f.a, { title: 'Implementation', role: 'implementer', profile: 'account-b', dependencies: [architecture.id] });

  assert.throws(() => store.claimTask(f.a, implementation.id), /dependencies/i);
  assert.throws(() => store.updateTask(f.a, architecture.id, { dependencies: [implementation.id] }), /cycle/i);
  assert.throws(() => store.updateTask(f.a, architecture.id, { title: 'stale', expectedRevision: 999 }), /revision/i);

  const running = store.claimTask(f.a, architecture.id, { attemptTaskId: 'run-1', chatId: 'chat-1' });
  assert.equal(running.status, 'running');
  assert.throws(() => store.updateTask(f.a, architecture.id, { status: 'pending' }), /active task/i);
  assert.throws(() => store.finishTask(f.a, architecture.id, { status: 'completed' }), /run token is required/i);
  assert.throws(() => store.finishTask(f.a, architecture.id, { status: 'completed', expectedRunToken: 'stale' }), /stale task attempt/i);
  const stopping = store.requestStop(f.a, architecture.id, running.runToken);
  assert.equal(stopping.status, 'stopping');
  assert.throws(() => store.claimTask(f.a, architecture.id), /already running/i);
  store.finishTask(f.a, architecture.id, { status: 'stopped', expectedRunToken: running.runToken });
  const rerun = store.claimTask(f.a, architecture.id);
  const completed = store.finishTask(f.a, architecture.id, { status: 'completed', result: 'Approved', expectedRunToken: rerun.runToken });
  assert.equal(completed.status, 'completed');
  assert.equal(store.claimTask(f.a, implementation.id).status, 'running');
  assert.deepEqual(store.listTasks(f.b), []);
});

test('project tasks accept an omitted description and cannot complete before dependencies', t => {
  const f = fixture(); t.after(f.clean);
  const store = new ProjectStore({ home: f.home });
  const prerequisite = store.createTask(f.a, { title: 'Prerequisite' });
  const dependent = store.createTask(f.a, { title: 'Dependent', brief: '', dependencies: [prerequisite.id] });
  assert.equal(dependent.brief, '');
  assert.throws(() => store.finishTask(f.a, dependent.id, { status: 'completed' }), /dependencies/i);
  assert.throws(() => store.updateTask(f.a, dependent.id, { status: 'completed' }), /lifecycle transitions/i);
  assert.throws(() => store.updateTask(f.a, dependent.id, { status: 'stopping' }), /lifecycle transitions/i);
});

test('a corrupt project file is reported and never replaced with an empty store', t => {
  const f = fixture(); t.after(f.clean);
  const store = new ProjectStore({ home: f.home });
  const file = store.fileFor(f.a);
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, '{broken', { mode: 0o600 });
  assert.throws(() => store.snapshot(f.a), /corrupt/i);
  assert.equal(fs.readFileSync(file, 'utf8'), '{broken');
});

test('login prompts are neither recorded nor kept, other log lines stay', t => {
  const f = fixture(); t.after(f.clean);
  const store = new ProjectStore({ home: f.home });
  const login = 'Login required for profile "p": log in to DeepSeek in the browser window.';
  const again = 'Login is still required for profile "p". Finish signing in.';
  store.recordEvent(f.a, { type: 'log', chatId: 'c', text: login });
  store.recordEvent(f.a, { type: 'log', chatId: 'c', text: again });
  store.recordEvent(f.a, { type: 'log', chatId: 'c', text: 'Browser failed' });
  store.recordEvent(f.a, { type: 'message', chatId: 'c', role: 'user', text: login });
  assert.deepEqual(store.snapshot(f.a).messages.map(m => m.text), ['Browser failed', login]);

  const file = store.fileFor(f.a);
  const data = JSON.parse(fs.readFileSync(file, 'utf8'));
  data.messages.push({ id: 'old', type: 'log', chatId: 'c', text: login });
  fs.writeFileSync(file, JSON.stringify(data));
  assert.deepEqual(new ProjectStore({ home: f.home }).snapshot(f.a).messages.map(m => m.text), ['Browser failed', login]);
  assert.doesNotMatch(fs.readFileSync(file, 'utf8'), /"old"/);
});
