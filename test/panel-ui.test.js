'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const browserCache = process.env.PLAYWRIGHT_BROWSERS_PATH || path.join(os.homedir(), '.cache', 'ms-playwright');

const home = fs.mkdtempSync(path.join(os.tmpdir(), 'dsa-panel-ui-'));
process.env.HOME = process.env.USERPROFILE = home;
process.env.PLAYWRIGHT_BROWSERS_PATH = browserCache;
const profiles = require('../src/profiles');
const server = require('../src/desktop');
const { emit, setStatus } = require('../src/events');
const { createWindow } = require('../src/window');

test('panel prevents duplicate sends, refreshes dirty settings on profile switch and renders chat-task-profile graph', async t => {
  profiles.create('worker-a', { MAX_ITERATIONS: 17, PROXY: 'http://user:secret@proxy.local:3128' });
  const calls = [];
  let finishRun;
  let runStarted;
  const firstRun = new Promise(resolve => { runStarted = resolve; });
  const agent = {
    busy: false, ready: true, starting: false,
    run(text) {
      calls.push(['run', text]); this.busy = true; runStarted();
      return new Promise(resolve => { finishRun = () => { this.busy = false; resolve('done'); }; });
    },
    queue: text => calls.push(['queue', text]), stop() {}, continue: async () => {}, newChat: async () => {},
    resume: async () => {}, getHistory: () => [], restartBrowser: async () => {}, setWorkingDir: async d => d,
    runProjectTask: async task => {
      calls.push(['project', task.title, task.role, task.profile]);
      return { result: 'review complete', chatId: 'chat-project', taskId: 'attempt-project' };
    },
    publishStatus() { setStatus({ profile: profiles.activeName(), busy: this.busy, headless: false, subagents: true, workingDir: process.cwd() }); },
  };
  agent.publishStatus();
  const panel = await server.start(agent);
  const call = panel.call;
  panel.call = async (method, route, body) => {
    if (route === '/api/task') await new Promise(resolve => setTimeout(resolve, 150));
    return call(method, route, body);
  };
  const window = createWindow(panel, { userDataDir: path.join(home, 'panel-window'), headless: true });
  t.after(async () => { await window.close(); panel.close(); fs.rmSync(home, { recursive: true, force: true }); });
  const page = await window.open();
  await page.setViewportSize({ width: 1200, height: 800 });
  const browserErrors = [];
  page.on('console', msg => { if (msg.type() === 'error') browserErrors.push(msg.text()); });
  page.on('pageerror', err => browserErrors.push(err.message));
  await page.waitForSelector('#conn-chip.ok');

  await page.locator('#input').fill('first task');
  await page.locator('#input').press('Enter');
  await page.locator('#input').fill('draft typed during send');
  await page.locator('#input').press('Enter');
  await firstRun;
  assert.deepEqual(calls, [['run', 'first task']]);
  assert.equal(await page.locator('#input').inputValue(), 'draft typed during send');
  finishRun();

  await page.getByRole('button', { name: 'Настройки' }).click();
  await page.locator('#set-MAX_ITERATIONS').fill('999');
  emit('profiles', {
    profiles: profiles.publicList(),
    settings: { values: profiles.publicValues(), schema: profiles.SCHEMA },
    status: { profile: profiles.activeName(), busy: false },
  });
  await page.waitForTimeout(20);
  assert.equal(await page.locator('#set-MAX_ITERATIONS').inputValue(), '999', 'same-profile event must preserve a dirty form');
  await page.getByRole('button', { name: 'Профили' }).click();
  const defaultCard = page.locator('.profile').filter({ hasText: 'default' });
  assert.equal(await defaultCard.getByText('выбран', { exact: true }).count(), 1);
  assert.equal(await defaultCard.getByText('не запущен', { exact: true }).count(), 1);
  assert.equal(await defaultCard.getByRole('button', { name: 'Запустить' }).isEnabled(), true);
  setStatus({ browserRunning: true, browserReady: false, browserStarting: false, loginRequired: true, loginProfile: 'default' });
  await defaultCard.getByText('требуется вход', { exact: true }).waitFor();
  assert.equal(await defaultCard.getByRole('button', { name: 'Открыт' }).isDisabled(), true);
  setStatus({ loginRequired: false, loginProfile: null });
  await defaultCard.getByText('не готов', { exact: true }).waitFor();
  assert.equal(await defaultCard.getByRole('button', { name: 'Перезапустить' }).isEnabled(), true);
  setStatus({ browserStarting: true });
  await defaultCard.getByText('запускается', { exact: true }).waitFor();
  setStatus({ browserStarting: false, browserReady: true });
  await defaultCard.getByText('запущен', { exact: true }).waitFor();
  const workerCard = page.locator('.profile').filter({ hasText: 'worker-a' });
  await workerCard.getByRole('button', { name: 'Активировать' }).click();
  await page.waitForFunction(() => document.querySelector('#st-profile b')?.textContent === 'worker-a');
  await page.getByRole('button', { name: 'Настройки' }).click();
  await page.waitForSelector('#set-MAX_ITERATIONS');
  assert.equal(await page.locator('#set-MAX_ITERATIONS').inputValue(), '17');
  assert.equal(await page.locator('#nav-settings-dot').isHidden(), true);

  await page.getByRole('button', { name: 'Профили' }).click();
  await page.locator('#pc-name').fill('proxy-only');
  await page.locator('#pc-proxy').fill('http://alice:panel-secret@proxy.example:8080');
  await page.locator('#pc-instructions').fill('Use this account only for tests.');
  await page.getByRole('button', { name: 'Создать профиль' }).click();
  await page.locator('.profile').filter({ hasText: 'proxy-only' }).waitFor();
  assert.equal(JSON.stringify(profiles.publicList()).includes('panel-secret'), false, 'proxy credentials never return to the panel');
  assert.equal((await page.locator('body').textContent()).includes('panel-secret'), false, 'proxy credentials are not retained in rendered DOM');

  const until = new Date(Date.now() + 60_000).toISOString();
  profiles.pause('worker-a', until);
  emit('profiles', { profiles: profiles.publicList() });
  await workerCard.getByText('пауза', { exact: true }).waitFor();
  assert.match(await workerCard.textContent(), /Пауза до/);
  assert.equal(await page.locator('#st-profile b').textContent().then(s => s.includes('пауза до')), true);
  profiles.pause('worker-a', new Date(Date.now() + 1_000).toISOString());
  emit('profiles', { profiles: profiles.publicList() });
  await page.waitForFunction(() => !document.querySelector('#st-profile b')?.textContent.includes('пауза до'));
  assert.equal(await workerCard.getByText('пауза', { exact: true }).count(), 0);

  await page.locator('#nav [data-view="tasks"]').click();
  await page.locator('#pt-title').fill('Review persistence');
  await page.locator('#pt-brief').fill('Check chat history and graph restoration.');
  await page.getByLabel('Ревьюер').check();
  await page.locator('#pt-profile').selectOption('worker-a');
  await page.getByRole('button', { name: 'Добавить задачу' }).click();
  const taskCard = page.locator('.task-card').filter({ hasText: 'Review persistence' });
  await taskCard.waitFor();
  await taskCard.getByRole('button', { name: 'Запустить' }).click();
  await page.waitForFunction(() => document.querySelector('.task-card')?.textContent.includes('Готово'));
  assert.ok(calls.some(call => call[0] === 'project' && call[2] === 'reviewer' && call[3] === 'worker-a'));
  if (process.env.PANEL_UI_TASK_SCREENSHOT) await page.screenshot({ path: process.env.PANEL_UI_TASK_SCREENSHOT, fullPage: true });

  emit('chat', { id: 'chat-e2e', agentId: 'main', title: 'Release work', profile: 'default', status: 'running' });
  emit('task', { id: 'task-e2e', chatId: 'chat-e2e', agentId: 'sub-e2e', title: 'Audit panel', profile: 'worker-a', status: 'running' });
  emit('agent', { id: 'sub-e2e', taskId: 'task-e2e', chatId: 'chat-e2e', label: 'Panel auditor', profile: 'worker-a', status: 'running' });
  emit('task', { id: 'task-main-old', chatId: 'chat-e2e', agentId: 'main', agentLabel: 'Main agent', title: 'Prepare release', profile: 'default', status: 'done' });
  emit('task', { id: 'task-main-current', chatId: 'chat-e2e', agentId: 'main', agentLabel: 'Main agent', title: 'Ship release', profile: 'default', status: 'running' });
  emit('agent', { id: 'main', taskId: 'task-main-current', chatId: 'chat-e2e', label: 'Main agent', profile: 'default', status: 'running' });
  emit('message', { id: 'message-e2e', chatId: 'chat-e2e', taskId: 'task-main-current', agentId: 'main', role: 'user', text: 'Persist this chat', ts: Date.now() });
  await page.getByRole('button', { name: 'Граф' }).click();
  await page.waitForSelector('.gnode.type-task');
  assert.equal(await page.locator('.gnode.type-chat').count(), 1);
  assert.equal(await page.locator('.gnode.type-task').count(), 3);
  assert.ok(await page.locator('.gnode.type-agent').count() >= 3, 'historical task executions remain visible');
  assert.match(await page.locator('#graph-list').textContent(), /Audit panel.*worker-a/);
  if (process.env.PANEL_UI_SCREENSHOT) await page.screenshot({ path: process.env.PANEL_UI_SCREENSHOT, fullPage: true });
  await page.locator('.gnode.type-task').first().focus();
  await page.locator('.gnode.type-task').first().press('Enter');
  await page.waitForFunction(() => !document.querySelector('#view-chat').hidden);
  assert.equal(await page.locator('#agent-chips button[aria-pressed="true"]').textContent(), 'sub-e2e · Panel auditor');
  await page.locator('#btn-history').click();
  const historyRow = page.locator('#history-list li').filter({ hasText: 'Release work' });
  await historyRow.getByRole('button', { name: 'Просмотреть' }).click();
  await page.waitForFunction(() => document.querySelector('#chat-context')?.textContent.includes('Release work'));
  assert.match(await page.locator('#messages').textContent(), /Persist this chat/);
  assert.equal(await page.locator('#input').isDisabled(), true, 'archive view cannot accidentally send into the live chat');
  await page.locator('#btn-live-chat').click();
  assert.equal(await page.locator('#input').isDisabled(), false);
  await page.setViewportSize({ width: 640, height: 800 });
  assert.equal(await page.evaluate(() => document.documentElement.scrollWidth <= document.documentElement.clientWidth), true);
  assert.deepEqual(browserErrors, []);
});
