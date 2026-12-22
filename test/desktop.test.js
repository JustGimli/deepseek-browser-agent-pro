'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const browserCache = path.join(os.homedir(), '.cache', 'ms-playwright');
const home = fs.mkdtempSync(path.join(os.tmpdir(), 'dsa-desktop-'));
process.env.HOME = process.env.USERPROFILE = home;
process.env.PLAYWRIGHT_BROWSERS_PATH = browserCache;
const config = require('../src/config');
const { emit } = require('../src/events');
const desktop = require('../src/desktop');
const { createWindow } = require('../src/window');

test('desktop commands and events keep project state without a web server', async t => {
  const project = fs.mkdtempSync(path.join(home, 'project-'));
  config.WORKING_DIR = project;
  const calls = [];
  const agent = {
    busy: false, ready: true, starting: false,
    run: async text => calls.push(text), queue() {}, stop() {},
    continue: async () => {}, newChat: async () => {}, resume: async () => {},
    getHistory: () => [], restartBrowser: async () => {}, publishStatus() {},
    setWorkingDir: async dir => { config.WORKING_DIR = dir; },
  };
  const panel = await desktop.start(agent);
  t.after(() => panel.close());
  const events = [];
  const snapshot = panel.subscribe(event => events.push(event));
  assert.equal(snapshot.type, 'snapshot');
  assert.equal(snapshot.project.path, fs.realpathSync(project));
  assert.deepEqual(await panel.call('POST', '/api/task', { text: 'hello' }), { queued: false });
  assert.deepEqual(calls, ['hello']);
  emit('message', { id: 'm1', text: 'persisted', role: 'user' });
  assert.equal(events.at(-1).text, 'persisted');
  assert.equal(panel.subscribe(() => {}).messages.at(-1).text, 'persisted');
  await assert.rejects(panel.call('POST', '/api/task', { text: '' }), /text is required/);
  await assert.rejects(panel.call('POST', '/api/test-browser', {}), /Not found/);
  await assert.rejects(panel.call('GET', '/not-api'), /Not found/);
});

test('local app window connects to the in-process panel', async t => {
  config.WORKING_DIR = fs.mkdtempSync(path.join(home, 'window-project-'));
  const agent = {
    busy: false, ready: true, starting: false, stop() {},
    getHistory: () => [], publishStatus() {},
  };
  const panel = await desktop.start(agent);
  const window = createWindow(panel, { userDataDir: path.join(home, 'panel-window'), headless: true });
  t.after(async () => { await window.close(); panel.close(); });
  const page = await window.open();
  await page.waitForSelector('#conn-chip.ok');
  assert.equal(new URL(page.url()).protocol, 'file:');
  assert.equal(await page.evaluate(() => window.desktopBridge.call('GET', '/api/projects').then(x => x.current)), panel.subscribe(() => {}).project.id);
  await page.evaluate(() => document.body.append(document.createElement('iframe')));
  const childFrame = page.frames().find(frame => frame !== page.mainFrame());
  await assert.rejects(childFrame.evaluate(() => window.desktopBridge.call('GET', '/api/projects')), /unavailable outside the panel/);
  emit('message', { id: 'window-message', role: 'assistant', text: 'window event' });
  await page.getByText('window event').waitFor();
  await page.close();
  const reopened = await window.open();
  await reopened.waitForSelector('#conn-chip.ok');
  await reopened.getByText('window event').waitFor();
});

test('completed context rollover leaves only the destination chat', async t => {
  const { ProjectStore } = require('../src/projectStore');
  const dir = fs.mkdtempSync(path.join(home, 'rollover-project-'));
  config.WORKING_DIR = dir;
  const store = new ProjectStore({ home });
  store.recordEvent(dir, { type: 'chat', id: 'old', status: 'done' });
  store.recordEvent(dir, { type: 'chat', id: 'new', status: 'running' });
  store.recordEvent(dir, { type: 'task', id: 'old-task', chatId: 'old' });
  store.recordEvent(dir, { type: 'task', id: 'new-task', chatId: 'new' });
  store.recordEvent(dir, { type: 'message', chatId: 'new', role: 'response', text: 'Work continued' });
  store.recordEvent(dir, { type: 'link', from: 'old-task', to: 'new-task', kind: 'continuation' });
  store.recordEvent(dir, { type: 'chat', id: 'transferred-old', status: 'stopped', transferredTo: 'new' });
  const agent = { getHistory: () => [], publishStatus() {} };
  const panel = await desktop.start(agent, { projectStore: store });
  t.after(() => panel.close());
  assert.equal(store.getChat(dir, 'old'), null, 'startup removes an older completed rollover chat');
  assert.equal(store.getChat(dir, 'transferred-old'), null, 'startup removes an already transferred chat');
  assert.ok(store.getChat(dir, 'new'));
  store.recordEvent(dir, { type: 'chat', id: 'second-old', status: 'done' });
  emit('chat_cleanup', { id: 'second-old', to: 'new', projectDir: dir });
  assert.equal(store.getChat(dir, 'second-old'), null, 'successful handoff cleanup removes a chat immediately');
});

test('storage failure is reported without freezing live chat events', async t => {
  const { ProjectStore } = require('../src/projectStore');
  const dir = fs.mkdtempSync(path.join(home, 'storage-error-project-'));
  config.WORKING_DIR = dir;
  const store = new ProjectStore({ home });
  store.recordEvent = () => { throw new Error('disk full'); };
  const panel = await desktop.start({ getHistory: () => [], publishStatus() {} }, { projectStore: store });
  t.after(() => panel.close());
  const seen = [];
  panel.subscribe(event => seen.push(event));
  emit('chat', { id: 'live-chat', title: 'Still visible', status: 'running' });
  assert.ok(seen.some(event => event.type === 'storage_error' && /disk full/.test(event.error)));
  assert.ok(seen.some(event => event.type === 'chat' && event.id === 'live-chat'));
  assert.ok(panel.subscribe(() => {}).chats.some(chat => chat.id === 'live-chat'));
});
