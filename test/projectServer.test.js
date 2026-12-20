'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const http = require('node:http');
const os = require('node:os');
const path = require('node:path');

const home = fs.mkdtempSync(path.join(os.tmpdir(), 'dsa-project-server-'));
const project = path.join(home, 'workspace');
fs.mkdirSync(project);
process.env.HOME = process.env.USERPROFILE = home;

const config = require('../src/config');
config.WORKING_DIR = project;
const server = require('../src/server');
const { emit, setStatus } = require('../src/events');

function fakeAgent() {
  const calls = [];
  return {
    calls, busy: false, ready: true, starting: false,
    run: async text => calls.push(['run', text]), queue: text => calls.push(['queue', text]), stop() {},
    continue: async () => {}, newChat: async () => {}, resume: async ref => calls.push(['resume', ref]), getHistory: () => [],
    restartBrowser: async () => {}, publishStatus() {}, setWorkingDir: async dir => { config.WORKING_DIR = dir; return dir; },
    runProjectTask: async task => {
      calls.push(['runProjectTask', task.id, task.role, task.profile]);
      return { result: 'role completed', chatId: 'chat-worker', taskId: 'run-worker' };
    },
  };
}

function call(panel, method, url, body) {
  return new Promise((resolve, reject) => {
    const raw = body === undefined ? null : JSON.stringify(body);
    const req = http.request({
      host: '127.0.0.1', port: panel.port, path: url, method,
      headers: { Host: `127.0.0.1:${panel.port}`, 'X-Panel-Token': panel.token, ...(raw && { 'Content-Type': 'application/json' }) },
    }, res => {
      let text = '';
      res.on('data', chunk => { text += chunk; });
      res.on('end', () => resolve({ status: res.statusCode, json: () => JSON.parse(text) }));
    });
    req.on('error', reject);
    if (raw) req.write(raw);
    req.end();
  });
}

function snapshot(panel) {
  return new Promise((resolve, reject) => {
    const req = http.get({
      host: '127.0.0.1', port: panel.port, path: `/api/events?token=${panel.token}`,
      headers: { Host: `127.0.0.1:${panel.port}` },
    }, res => {
      let raw = '';
      res.on('data', chunk => {
        raw += chunk;
        if (!raw.includes('\n\n')) return;
        req.destroy();
        resolve(JSON.parse(raw.split('\n\n')[0].replace(/^data: /, '')));
      });
    });
    req.on('error', err => err.code === 'ECONNRESET' ? undefined : reject(err));
  });
}

test('server restores a project chat timeline and graph after restart', async t => {
  setStatus({ workingDir: project, chatId: 'chat-persisted' });
  const first = await server.start(fakeAgent(), { port: 20000 + (process.pid % 10000), open: false });
  emit('chat', { id: 'chat-persisted', title: 'Saved chat', profile: 'default', status: 'done', url: 'https://chat.deepseek.com/a/chat/s/persisted' });
  emit('task', { id: 'run-persisted', chatId: 'chat-persisted', agentId: 'main', title: 'Saved task', status: 'done' });
  emit('message', { id: 'message-persisted', chatId: 'chat-persisted', taskId: 'run-persisted', agentId: 'main', role: 'user', text: 'survive restart' });
  emit('link', { from: 'run-persisted', to: 'run-child', kind: 'spawn' });
  await first.close();

  const secondAgent = fakeAgent();
  const second = await server.start(secondAgent, { port: 21000 + (process.pid % 10000), open: false });
  t.after(async () => { await second.close(); fs.rmSync(home, { recursive: true, force: true }); });
  const snap = await snapshot(second);
  assert.equal(snap.project.path, fs.realpathSync(project));
  assert.equal(snap.chats.find(x => x.id === 'chat-persisted').title, 'Saved chat');
  assert.equal(snap.messages.find(x => x.id === 'message-persisted').text, 'survive restart');
  assert.ok(snap.links.some(x => x.kind === 'spawn'));

  const bundle = await call(second, 'GET', '/api/chats/chat-persisted');
  assert.equal(bundle.status, 200);
  assert.equal(bundle.json().messages[0].text, 'survive restart');
  const resumed = await call(second, 'POST', '/api/chats/chat-persisted/resume', {});
  assert.equal(resumed.status, 200);
  assert.equal(secondAgent.calls.find(row => row[0] === 'resume')[1].url, 'https://chat.deepseek.com/a/chat/s/persisted');
});

test('project task API creates, assigns and runs a role on a named profile', async t => {
  const agent = fakeAgent();
  const panel = await server.start(agent, { port: 22000 + (process.pid % 10000), open: false });
  t.after(async () => { await panel.close(); });

  const created = await call(panel, 'POST', '/api/project-tasks', {
    title: 'Review the graph', brief: 'Check persisted edges', role: 'reviewer', profile: 'default', dependencies: [],
  });
  assert.equal(created.status, 201);
  assert.equal(created.json().task.role, 'reviewer');

  const run = await call(panel, 'POST', `/api/project-tasks/${created.json().task.id}/run`, {});
  assert.equal(run.status, 202);
  await new Promise(resolve => setTimeout(resolve, 30));
  const listed = await call(panel, 'GET', '/api/project-tasks');
  const task = listed.json().tasks.find(item => item.id === created.json().task.id);
  assert.equal(task.status, 'completed');
  assert.equal(task.result, 'role completed');
  assert.deepEqual(agent.calls.find(row => row[0] === 'runProjectTask').slice(1), [task.id, 'reviewer', 'default']);
});

test('project task API stops a running attempt and ignores its late completion', async t => {
  let release;
  const agent = fakeAgent();
  agent.runProjectTask = task => new Promise(resolve => { release = () => resolve({ result: 'late result', taskId: task.id }); });
  agent.stopProjectTask = () => true;
  const panel = await server.start(agent, { port: 23000 + (process.pid % 10000), open: false });
  t.after(async () => { await panel.close(); });

  const created = await call(panel, 'POST', '/api/project-tasks', { title: 'Long review', role: 'reviewer' });
  const id = created.json().task.id;
  assert.equal((await call(panel, 'POST', `/api/project-tasks/${id}/run`, {})).status, 202);
  assert.equal((await call(panel, 'POST', `/api/project-tasks/${id}/stop`, {})).status, 200);
  release();
  await new Promise(resolve => setTimeout(resolve, 20));
  const listed = await call(panel, 'GET', '/api/project-tasks');
  assert.equal(listed.json().tasks.find(task => task.id === id).status, 'stopped');
});

test('project task cannot start during an exclusive chat or profile transition', async t => {
  let release;
  const agent = fakeAgent();
  agent.newChat = () => new Promise(resolve => { release = resolve; });
  const panel = await server.start(agent, { port: 24000 + (process.pid % 10000), open: false });
  t.after(async () => { await panel.close(); });
  const created = await call(panel, 'POST', '/api/project-tasks', { title: 'Do not cross projects' });
  const transition = call(panel, 'POST', '/api/new-chat', {});
  await new Promise(resolve => setImmediate(resolve));
  const run = await call(panel, 'POST', `/api/project-tasks/${created.json().task.id}/run`, {});
  assert.equal(run.status, 409);
  release();
  assert.equal((await transition).status, 200);
});
