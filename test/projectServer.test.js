'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const home = fs.mkdtempSync(path.join(os.tmpdir(), 'dsa-project-server-'));
const project = path.join(home, 'workspace');
fs.mkdirSync(project);
process.env.HOME = process.env.USERPROFILE = home;

const config = require('../src/config');
config.WORKING_DIR = project;
const server = require('../src/desktop');
const { emit, setStatus } = require('../src/events');

function fakeAgent() {
  const calls = [];
  return {
    calls, busy: false, ready: true, starting: false,
    run: async text => calls.push(['run', text]), queue: text => calls.push(['queue', text]), stop() {},
    continue: async () => {}, newChat: async () => {}, resume: async (ref, bundle) => calls.push(['resume', ref, bundle?.messages.length]), getHistory: () => [],
    restartBrowser: async () => {}, publishStatus() {}, setWorkingDir: async dir => { config.WORKING_DIR = dir; return dir; },
    runProjectTask: async task => {
      calls.push(['runProjectTask', task.id, task.role, task.profile]);
      return { result: 'role completed', chatId: 'chat-worker', taskId: 'run-worker' };
    },
  };
}

async function call(panel, method, url, body) {
  try {
    const value = await panel.call(method, url, body);
    return { ok: true, value };
  } catch (error) {
    return { ok: false, status: error.status };
  }
}

const snapshot = panel => panel.subscribe(() => {});

test('desktop restores a project chat timeline and graph after restart', async t => {
  setStatus({ workingDir: project, chatId: 'chat-persisted' });
  const first = await server.start(fakeAgent());
  emit('chat', { id: 'chat-persisted', title: 'Saved chat', profile: 'default', status: 'done', url: 'https://chat.deepseek.com/a/chat/s/persisted' });
  emit('task', { id: 'run-persisted', chatId: 'chat-persisted', agentId: 'main', title: 'Saved task', status: 'done' });
  emit('message', { id: 'message-persisted', chatId: 'chat-persisted', taskId: 'run-persisted', agentId: 'main', role: 'user', text: 'survive restart' });
  emit('link', { from: 'run-persisted', to: 'run-child', kind: 'spawn' });
  await first.close();

  const secondAgent = fakeAgent();
  const second = await server.start(secondAgent);
  t.after(async () => { await second.close(); fs.rmSync(home, { recursive: true, force: true }); });
  const snap = await snapshot(second);
  assert.equal(snap.project.path, fs.realpathSync(project));
  assert.equal(snap.chats.find(x => x.id === 'chat-persisted').title, 'Saved chat');
  assert.equal(snap.messages.find(x => x.id === 'message-persisted').text, 'survive restart');
  assert.ok(snap.links.some(x => x.kind === 'spawn'));

  const bundle = await call(second, 'GET', '/api/chats/chat-persisted');
  assert.equal(bundle.ok, true);
  assert.equal(bundle.value.messages[0].text, 'survive restart');
  const other = path.join(home, 'other-workspace');
  fs.mkdirSync(other);
  emit('chat', { id: 'chat-other', projectDir: other, title: 'Other project chat', status: 'done' });
  emit('message', { id: 'prompt-other', projectDir: other, chatId: 'chat-other', role: 'prompt', text: 'Local exact prompt' });
  const projects = await call(second, 'GET', '/api/projects');
  const otherProject = projects.value.projects.find(item => item.path === fs.realpathSync(other));
  assert.equal(otherProject.chats[0].title, 'Other project chat');
  const otherBundle = await call(second, 'GET', `/api/projects/${otherProject.id}/chats/chat-other`);
  assert.equal(otherBundle.value.messages[0].text, 'Local exact prompt');
  assert.equal(config.WORKING_DIR, project, 'reading another project does not switch the active browser');
  const resumed = await call(second, 'POST', '/api/chats/chat-persisted/resume', {});
  assert.equal(resumed.ok, true);
  assert.equal(secondAgent.calls.find(row => row[0] === 'resume')[1].url, 'https://chat.deepseek.com/a/chat/s/persisted');
});

test('chat API archives, restores and deletes local history across projects', async t => {
  const agent = fakeAgent();
  const panel = await server.start(agent);
  t.after(() => panel.close());
  const other = path.join(home, 'archive-project');
  fs.mkdirSync(other, { recursive: true });
  emit('chat', { id: 'chat-manage', projectDir: other, title: 'Manage me', status: 'done' });
  emit('message', { id: 'message-manage', projectDir: other, chatId: 'chat-manage', role: 'user', text: 'Local history' });
  const id = (await call(panel, 'GET', '/api/projects')).value.projects.find(item => item.path === fs.realpathSync(other)).id;
  const url = `/api/projects/${id}/chats/chat-manage`;
  emit('task', { id: 'task-manage', projectDir: other, chatId: 'chat-manage', status: 'running' });
  agent.busy = true;
  assert.equal((await call(panel, 'DELETE', url)).status, 409);
  agent.busy = false;
  emit('task', { id: 'task-manage', projectDir: other, chatId: 'chat-manage', status: 'done' });
  assert.equal((await call(panel, 'PATCH', url, { archived: 'yes' })).status, 400);
  assert.equal((await call(panel, 'PATCH', url, { archived: true })).ok, true);
  assert.ok((await call(panel, 'GET', '/api/projects')).value.projects.find(item => item.id === id).chats[0].archivedAt);
  assert.equal((await call(panel, 'PATCH', url, { archived: false })).ok, true);
  assert.equal((await call(panel, 'GET', '/api/projects')).value.projects.find(item => item.id === id).chats[0].archivedAt, undefined);
  assert.equal((await call(panel, 'DELETE', url)).ok, true);
  assert.equal((await call(panel, 'GET', url)).status, 404);
  assert.equal(config.WORKING_DIR, project);
  assert.equal((await call(panel, 'DELETE', url)).status, 404);

  emit('chat', { id: 'chat-local-only', title: 'Local only', status: 'done' });
  emit('message', { id: 'message-local-only', chatId: 'chat-local-only', role: 'user', text: 'Saved locally' });
  const activeProjectId = (await call(panel, 'GET', '/api/projects')).value.current;
  assert.equal((await call(panel, 'PATCH', `/api/projects/${activeProjectId}/chats/chat-local-only`, { archived: true })).ok, true);
  assert.equal((await call(panel, 'POST', '/api/chats/chat-local-only/resume', {})).ok, true);
  assert.equal(agent.calls.at(-1)[0], 'resume');
  assert.equal(agent.calls.at(-1)[1].id, 'chat-local-only');
  assert.equal(agent.calls.at(-1)[2], 1);
  assert.equal((await call(panel, 'GET', '/api/chats/chat-local-only')).value.chat.archivedAt, undefined);

  setStatus({ chatId: 'chat-current' });
  emit('chat', { id: 'chat-current', title: 'Current', status: 'done' });
  agent.newChat = async () => { agent.calls.push(['newChat']); setStatus({ chatId: 'chat-fresh' }); };
  const currentId = (await call(panel, 'GET', '/api/projects')).value.current;
  agent.busy = true;
  assert.equal((await call(panel, 'DELETE', `/api/projects/${currentId}/chats/chat-current`)).status, 409);
  agent.busy = false;
  assert.equal((await call(panel, 'DELETE', `/api/projects/${currentId}/chats/chat-current`)).ok, true);
  assert.ok(agent.calls.some(row => row[0] === 'newChat'));
});

test('project task API creates, assigns and runs a role on a named profile', async t => {
  const agent = fakeAgent();
  const panel = await server.start(agent);
  t.after(async () => { await panel.close(); });

  const created = await call(panel, 'POST', '/api/project-tasks', {
    title: 'Review the graph', brief: 'Check persisted edges', role: 'reviewer', profile: 'default', dependencies: [],
  });
  assert.equal(created.ok, true);
  assert.equal(created.value.task.role, 'reviewer');

  const run = await call(panel, 'POST', `/api/project-tasks/${created.value.task.id}/run`, {});
  assert.equal(run.ok, true);
  await new Promise(resolve => setTimeout(resolve, 30));
  const listed = await call(panel, 'GET', '/api/project-tasks');
  const task = listed.value.tasks.find(item => item.id === created.value.task.id);
  assert.equal(task.status, 'completed');
  assert.equal(task.result, 'role completed');
  assert.deepEqual(agent.calls.find(row => row[0] === 'runProjectTask').slice(1), [task.id, 'reviewer', 'default']);
});

test('project task API stops a running attempt and ignores its late completion', async t => {
  let release;
  const agent = fakeAgent();
  agent.runProjectTask = task => new Promise(resolve => { release = () => resolve({ result: 'late result', taskId: task.id }); });
  agent.stopProjectTask = () => true;
  const panel = await server.start(agent);
  t.after(async () => { await panel.close(); });

  const created = await call(panel, 'POST', '/api/project-tasks', { title: 'Long review', role: 'reviewer' });
  const id = created.value.task.id;
  assert.equal((await call(panel, 'POST', `/api/project-tasks/${id}/run`, {})).ok, true);
  assert.equal((await call(panel, 'POST', `/api/project-tasks/${id}/stop`, {})).ok, true);
  release();
  await new Promise(resolve => setTimeout(resolve, 20));
  const listed = await call(panel, 'GET', '/api/project-tasks');
  assert.equal(listed.value.tasks.find(task => task.id === id).status, 'stopped');
});

test('project task cannot start during an exclusive chat or profile transition', async t => {
  let release;
  const agent = fakeAgent();
  agent.newChat = () => new Promise(resolve => { release = resolve; });
  const panel = await server.start(agent);
  t.after(async () => { await panel.close(); });
  const created = await call(panel, 'POST', '/api/project-tasks', { title: 'Do not cross projects' });
  const transition = call(panel, 'POST', '/api/new-chat', {});
  await new Promise(resolve => setImmediate(resolve));
  const run = await call(panel, 'POST', `/api/project-tasks/${created.value.task.id}/run`, {});
  assert.equal(run.status, 409);
  release();
  assert.equal((await transition).ok, true);
});
