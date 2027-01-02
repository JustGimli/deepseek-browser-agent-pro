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
test.after(() => fs.rmSync(home, { recursive: true, force: true }));

test('panel prevents duplicate sends, refreshes dirty settings on profile switch and renders chat-task-profile graph', async t => {
  profiles.create('worker-a', { MAX_ITERATIONS: 17, PROXY: 'http://user:secret@proxy.local:3128' });
  const calls = [];
  const openProfiles = new Set();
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
    resume: async ref => { calls.push(['resume', ref.id]); setStatus({ chatId: ref.id }); }, getHistory: () => [], restartBrowser: async () => {}, setWorkingDir: async d => d,
    browserStates: () => Object.fromEntries([...openProfiles].map(name => [name, true])),
    startProfile(name) { openProfiles.add(name); this.publishStatus(); return Promise.resolve(); },
    async closeProfile(name) { openProfiles.delete(name); this.publishStatus(); },
    runProjectTask: async task => {
      calls.push(['project', task.title, task.role, task.profile]);
      return { result: 'review complete', chatId: 'chat-project', taskId: 'attempt-project' };
    },
    publishStatus() { setStatus({ profile: profiles.activeName(), busy: this.busy, headless: false, subagents: profiles.publicValues().SUBAGENTS_ENABLED, workingDir: process.cwd(), profileBrowsers: this.browserStates() }); },
  };
  agent.publishStatus();
  const panel = await server.start(agent);
  const call = panel.call;
  let delayedSettingsSave;
  let settingsSaveStarted;
  panel.call = async (method, route, body) => {
    if (route === '/api/task') await new Promise(resolve => setTimeout(resolve, 150));
    if (method === 'PUT' && route === '/api/settings' && delayedSettingsSave) {
      settingsSaveStarted();
      await new Promise(resolve => { delayedSettingsSave = resolve; });
    }
    return call(method, route, body);
  };
  const window = createWindow(panel, { userDataDir: path.join(home, 'panel-window'), headless: true });
  t.after(async () => { await window.close(); panel.close(); });
  const page = await window.open();
  await page.setViewportSize({ width: 1200, height: 800 });
  const browserErrors = [];
  page.on('console', msg => { if (msg.type() === 'error') browserErrors.push(msg.text()); });
  page.on('pageerror', err => browserErrors.push(err.message));
  await page.waitForSelector('#conn-chip.ok');
  assert.equal(await page.locator('[data-view="browser"]').count(), 0);
  assert.equal(await page.locator('#composer-hint').count(), 0);
  const initialSubagents = await page.locator('#composer-subagents').isChecked();
  await page.locator('.composer-subagents').click();
  await page.waitForFunction(value => document.querySelector('#composer-subagents').checked === !value, initialSubagents);
  assert.equal(profiles.publicValues().SUBAGENTS_ENABLED, !initialSubagents);
  if (process.env.PANEL_UI_COMPOSER_SCREENSHOT) await page.screenshot({ path: process.env.PANEL_UI_COMPOSER_SCREENSHOT, fullPage: true });
  await page.locator('.composer-subagents').click();
  await page.waitForFunction(value => document.querySelector('#composer-subagents').checked === value, initialSubagents);
  await page.locator('#input').fill('keep draft');
  await page.locator('#composer-subagents').focus();
  await page.keyboard.press('Enter');
  await page.waitForTimeout(200);
  assert.equal(await page.locator('#input').inputValue(), 'keep draft');
  assert.deepEqual(calls, []);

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
  assert.equal(await defaultCard.getByText('Используется', { exact: true }).count(), 1);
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
  assert.equal(await workerCard.getByText('Прокси: http://proxy.local:3128').count(), 1);
  setStatus({ loginRequired: true, loginProfile: 'worker-a' });
  await workerCard.getByText('требуется вход', { exact: true }).waitFor();
  assert.match(await page.locator('#login-banner').textContent(), /worker-a/);
  assert.match(await page.locator('#chat-status-label').textContent(), /Нужен вход · worker-a/);
  await page.locator('#btn-login').click();
  await page.getByText('Ожидание входа уже завершилось. Обновите состояние профиля.').waitFor();
  setStatus({ loginRequired: false, loginProfile: null });
  await workerCard.getByRole('button', { name: 'Запустить профиль worker-a' }).click();
  await workerCard.getByText('запущен', { exact: true }).waitFor();
  assert.equal(await defaultCard.getByText('Используется', { exact: true }).count(), 1, 'starting another browser keeps the main profile');
  await page.setViewportSize({ width: 899, height: 800 });
  assert.equal(await page.locator('#projects-sidebar').isVisible(), false);
  await page.getByRole('button', { name: 'Чат' }).click();
  if (process.env.PANEL_UI_NARROW_SCREENSHOT) await page.screenshot({ path: process.env.PANEL_UI_NARROW_SCREENSHOT });
  await page.locator('#btn-projects').click();
  assert.equal(await page.locator('#projects-sidebar').isVisible(), true);
  await page.locator('#btn-projects-close').click();
  assert.equal(await page.evaluate(() => document.documentElement.scrollWidth <= document.documentElement.clientWidth), true);
  await page.getByRole('button', { name: 'Профили' }).click();
  await page.setViewportSize({ width: 640, height: 800 });
  assert.equal(await page.evaluate(() => document.documentElement.scrollWidth <= document.documentElement.clientWidth), true);
  assert.equal(await workerCard.getByRole('button', { name: 'Закрыть профиль worker-a' }).isVisible(), true);
  await page.setViewportSize({ width: 1200, height: 800 });
  await workerCard.getByRole('button', { name: 'Закрыть профиль worker-a' }).click();
  await workerCard.getByText('не запущен', { exact: true }).waitFor();
  await workerCard.getByRole('button', { name: 'Запустить профиль worker-a' }).click();
  await workerCard.getByText('запущен', { exact: true }).waitFor();
  await workerCard.getByRole('button', { name: 'Активировать' }).click();
  await page.waitForFunction(() => document.querySelector('#st-profile b')?.textContent === 'worker-a');
  await page.getByRole('button', { name: 'Настройки' }).click();
  await page.waitForSelector('#set-MAX_ITERATIONS');
  assert.equal(await page.locator('#set-MAX_ITERATIONS').inputValue(), '17');
  assert.equal(await page.locator('#nav-settings-dot').isHidden(), true);
  const rate = page.locator('#set-SUBAGENT_RATE');
  assert.equal(await rate.inputValue(), '120');
  if (process.env.PANEL_UI_SETTINGS_SCREENSHOT) {
    await rate.scrollIntoViewIfNeeded();
    await page.screenshot({ path: process.env.PANEL_UI_SETTINGS_SCREENSHOT });
  }
  await rate.fill('0');
  assert.equal(await page.locator('#btn-save').isDisabled(), true);
  assert.equal(await rate.getAttribute('aria-invalid'), 'true');
  await rate.fill('7');
  const pendingSettingsSave = new Promise(resolve => { settingsSaveStarted = resolve; });
  delayedSettingsSave = true;
  await page.locator('#btn-save').click();
  await pendingSettingsSave;
  assert.equal(await rate.isDisabled(), true, 'fields cannot change while the save is pending');
  const releaseSettingsSave = delayedSettingsSave;
  delayedSettingsSave = null;
  releaseSettingsSave();
  await page.waitForFunction(() => document.querySelector('#set-SUBAGENT_RATE')?.value === '7' && document.querySelector('#nav-settings-dot')?.hidden);
  assert.deepEqual(profiles.runtime('worker-a').SUBAGENT_RATE, { perSec: 2, perMin: 7 });
  assert.equal(profiles.runtime('default').SUBAGENT_RATE.perMin, 120);
  assert.equal(await page.locator('#set-API_KEY').getAttribute('type'), 'password');
  await page.locator('#set-PROVIDER').selectOption('api');
  await page.locator('#set-API_BASE_URL').fill('bad-url');
  assert.equal(await page.locator('#btn-save').isDisabled(), true);
  await page.locator('#set-API_BASE_URL').fill('https://api.example.test/v1');
  await page.locator('#set-API_MODEL').fill('test-model');
  await page.locator('#set-API_KEY').fill('test-secret');
  await page.locator('#btn-save').click();
  await page.waitForFunction(() => document.querySelector('#set-API_KEY')?.value === '__DSA_SECRET__');
  assert.equal(profiles.runtime('worker-a').PROVIDER, 'api');
  await page.locator('#set-PROVIDER').selectOption('browser');
  await page.locator('#btn-save').click();
  await page.waitForFunction(() => document.querySelector('#set-PROVIDER')?.value === 'browser' && document.querySelector('#nav-settings-dot')?.hidden);

  await page.getByRole('button', { name: 'Профили' }).click();
  await page.getByRole('button', { name: 'Новый профиль' }).click();
  await page.locator('#pc-name').fill('proxy-only');
  await page.locator('#pc-proxy').fill('http://alice:panel-secret@proxy.example:8080');
  await page.locator('#pc-instructions').fill('Use this account only for tests.');
  await page.getByRole('button', { name: 'Создать профиль' }).click();
  await page.locator('.profile').filter({ hasText: 'proxy-only' }).waitFor();
  assert.equal(JSON.stringify(profiles.publicList()).includes('panel-secret'), false, 'proxy credentials never return to the panel');
  assert.equal((await page.locator('body').textContent()).includes('panel-secret'), false, 'proxy credentials are not retained in rendered DOM');
  await page.getByRole('button', { name: 'Новый профиль' }).click();
  await page.locator('#pc-name').fill('other@example.com');
  await page.locator('#pc-proxy').fill('http://another:password@proxy.example:8080');
  await page.getByRole('button', { name: 'Создать профиль' }).click();
  await page.locator('#pc-proxy-err').getByText(/already used by profile/).waitFor();
  await page.locator('#pc-proxy').fill('http://proxy-other.example:8080');
  await page.getByRole('button', { name: 'Создать профиль' }).click();
  await page.locator('.profile').filter({ hasText: 'other@example.com' }).waitFor();

  const until = new Date(Date.now() + 60_000).toISOString();
  await workerCard.getByRole('button', { name: 'Действия с профилем worker-a' }).click();
  await workerCard.getByRole('menuitem', { name: 'Настроить' }).click();
  const draftInstructions = workerCard.locator('#profile-worker-a-instructions');
  await draftInstructions.fill('Unsaved account instructions');
  profiles.pause('worker-a', until);
  emit('profiles', { profiles: profiles.publicList() });
  await workerCard.getByText(/Пауза до/).waitFor();
  assert.equal(await draftInstructions.inputValue(), 'Unsaved account instructions');
  assert.match(await workerCard.textContent(), /Пауза до/);
  assert.equal(await page.locator('#st-profile b').textContent().then(s => s.includes('пауза до')), true);
  profiles.pause('worker-a', new Date(Date.now() + 1_000).toISOString());
  emit('profiles', { profiles: profiles.publicList() });
  await page.waitForFunction(() => !document.querySelector('#st-profile b')?.textContent.includes('пауза до'));
  assert.equal(await workerCard.getByText(/Пауза до/).count(), 0);
  assert.equal(await draftInstructions.inputValue(), 'Unsaved account instructions');

  await page.locator('#nav [data-view="tasks"]').click();
  await page.getByRole('button', { name: 'Новая задача' }).first().click();
  await page.locator('#pt-title').fill('Review persistence');
  await page.locator('#pt-brief').fill('Check chat history and graph restoration.');
  await page.getByLabel('Ревьюер').check();
  await page.locator('#pt-profile').selectOption('worker-a');
  await page.getByRole('button', { name: 'Создать задачу' }).click();
  const taskCard = page.locator('.task-card').filter({ hasText: 'Review persistence' });
  await taskCard.waitFor();
  await taskCard.getByRole('button', { name: 'Запустить' }).click();
  await page.waitForFunction(() => document.querySelector('.task-card')?.textContent.includes('Готово'));
  assert.ok(calls.some(call => call[0] === 'project' && call[2] === 'reviewer' && call[3] === 'worker-a'));
  if (process.env.PANEL_UI_TASK_SCREENSHOT) await page.screenshot({ path: process.env.PANEL_UI_TASK_SCREENSHOT, fullPage: true });

  emit('chat', { id: 'chat-e2e', agentId: 'main', title: 'Release work', profile: 'default', status: 'running', url: 'https://chat.deepseek.com/a/chat/s/release' });
  emit('chat', { id: 'chat-sub', agentId: 'sub-e2e', title: 'Audit panel', profile: 'worker-a', status: 'running' });
  emit('task', { id: 'task-e2e', chatId: 'chat-sub', agentId: 'sub-e2e', agentLabel: 'Panel auditor', title: 'Audit panel', profile: 'worker-a', role: 'reviewer', status: 'running' });
  emit('agent', { id: 'sub-e2e', taskId: 'task-e2e', chatId: 'chat-sub', label: 'Panel auditor', profile: 'worker-a', status: 'running' });
  emit('task', { id: 'task-main-old', chatId: 'chat-e2e', agentId: 'main', agentLabel: 'Main agent', title: 'Prepare release', profile: 'default', status: 'done' });
  emit('task', { id: 'task-main-current', chatId: 'chat-e2e', agentId: 'main', agentLabel: 'Main agent', title: 'Ship release', profile: 'default', status: 'running' });
  emit('agent', { id: 'main', taskId: 'task-main-current', chatId: 'chat-e2e', label: 'Main agent', profile: 'default', status: 'running' });
  emit('link', { from: 'task-main-current', to: 'task-e2e', kind: 'spawn' });
  emit('link', { from: 'task-e2e', to: 'task-main-current', kind: 'result' });
  emit('message', { id: 'message-e2e', chatId: 'chat-e2e', taskId: 'task-main-current', agentId: 'main', role: 'user', text: 'Persist this chat', ts: Date.now() });
  emit('message', { id: 'prompt-e2e', chatId: 'chat-e2e', taskId: 'task-main-current', agentId: 'main', role: 'prompt', text: 'Complete prompt sent to DeepSeek' });
  emit('message', { id: 'response-e2e', chatId: 'chat-e2e', taskId: 'task-main-current', agentId: 'main', role: 'response', text: 'Complete raw response' });
  emit('message', { id: 'sub-response-e2e', chatId: 'chat-sub', taskId: 'task-e2e', agentId: 'sub-e2e', role: 'response', text: 'Audit found a missing state' });
  setStatus({ chatId: 'chat-e2e', ctx: '51%', step: '25/300', headless: false, subagents: true });
  setStatus({ chatId: 'chat-unrecorded' });
  await page.getByRole('button', { name: 'Граф' }).click();
  assert.deepEqual(browserErrors, []);
  await page.waitForSelector('.gnode.type-task');
  assert.equal(await page.locator('.gnode.type-chat').count(), 1, 'show the current chat without duplicate subagent chats');
  assert.equal(await page.locator('.gnode.type-task').count(), 3);
  assert.equal(await page.locator('.gnode.type-agent').count(), 0, 'task cards already show their executor');
  assert.match(await page.locator('#graph-list').textContent(), /Audit panel.*worker-a/);
  assert.equal(await page.locator('.edge-label').count(), 0, 'edge labels do not overlap task cards');
  assert.match(await page.locator('#graph-list').textContent(), /запустил.*вернул результат/s);
  const resultRoute = await page.locator('#graph .edge.result').evaluate(edge => {
    const path = edge.getBoundingClientRect();
    const parent = document.querySelector('.gnode[data-node-id="task-main-current"]').getBoundingClientRect();
    const child = document.querySelector('.gnode[data-node-id="task-e2e"]').getBoundingClientRect();
    return { topGap: Math.abs(path.top - parent.bottom), bottomGap: Math.abs(path.bottom - child.top) };
  });
  assert.ok(resultRoute.topGap < 6 && resultRoute.bottomGap < 6, 'result arrow runs directly between card edges');
  const chatStarts = await page.locator('#graph .edge.spawn').evaluateAll(edges => edges
    .filter(edge => edge.dataset.from === 'chat-e2e')
    .map(edge => edge.getPointAtLength(0).x));
  assert.equal(chatStarts.length, 2);
  assert.notEqual(chatStarts[0], chatStarts[1], 'chat arrows leave at separate points');
  assert.match(await page.locator('.gnode[data-node-id="task-e2e"] .title').allTextContents().then(x => x.join(' ')), /Audit panel/);
  assert.equal(await page.locator('.gnode[data-node-id="chat-sub"]').count(), 0);
  if (process.env.PANEL_UI_SCREENSHOT) await page.screenshot({ path: process.env.PANEL_UI_SCREENSHOT, fullPage: true });
  await page.locator('.gnode[data-node-id="task-e2e"]').focus();
  await page.locator('.gnode[data-node-id="task-e2e"]').press('Enter');
  assert.match(await page.locator('#graph-detail').textContent(), /Субагент 1.*worker-a.*Ревьюер/);
  assert.match(await page.locator('#graph-detail').textContent(), /Последние сообщения.*Audit found a missing state/s);
  assert.match(await page.locator('#graph-detail').textContent(), /запустил.*вернул результат/);
  await page.locator('#graph-detail').getByRole('button', { name: 'Открыть чат' }).click();
  await page.waitForFunction(() => !document.querySelector('#view-chat').hidden);
  assert.match(await page.locator('#chat-title').textContent(), /Audit panel/);
  assert.equal(await page.locator('#btn-history').count(), 0);
  const otherProject = path.join(home, 'other-project');
  fs.mkdirSync(otherProject);
  emit('chat', { id: 'chat-other', projectDir: otherProject, title: 'Separate project chat', status: 'done' });
  emit('message', { id: 'other-message', projectDir: otherProject, chatId: 'chat-other', role: 'user', text: 'Only in other project' });
  const otherHeading = page.locator('#project-list .project-heading').filter({ hasText: 'other-project' });
  await otherHeading.click();
  await page.locator('#project-list .project-chat').filter({ hasText: 'Separate project chat' }).click();
  assert.match(await page.locator('#messages').textContent(), /Only in other project/);
  assert.equal((await panel.call('GET', '/api/project')).project.path, fs.realpathSync(process.cwd()), 'viewing another project stays local');
  await page.locator('#project-list .project-chat').filter({ hasText: 'Release work' }).click();
  await page.waitForFunction(() => document.querySelector('#chat-title')?.textContent.includes('Release work'));
  assert.match(await page.locator('#messages').textContent(), /Persist this chat/);
  assert.match(await page.locator('.chat-task-history').textContent(), /Prepare release.*Ship release/s);
  assert.match(await page.locator('#messages').textContent(), /Промпт, отправленный в DeepSeek.*Полный ответ DeepSeek/s);
  assert.equal(await page.locator('#chat-status-label').textContent(), 'Последняя запись: работал, шаг 25 из 300');
  assert.equal(await page.locator('#btn-resume-chat').isVisible(), true);
  await page.locator('#chat-status-btn').click();
  assert.equal(await page.locator('#st-ctx b').textContent(), '51%');
  assert.equal(await page.locator('#composer-subagents').isDisabled(), true);
  if (process.env.PANEL_UI_CHAT_SCREENSHOT) {
    await page.locator('#toasts').evaluate(node => node.replaceChildren());
    await page.screenshot({ path: process.env.PANEL_UI_CHAT_SCREENSHOT, fullPage: true });
  }
  assert.equal(await page.locator('#input').isDisabled(), true, 'archive view cannot accidentally send into the live chat');
  await page.getByRole('button', { name: 'Граф' }).click();
  assert.equal(await page.locator('.gnode.type-chat').count(), 1, 'selected archive keeps one chat and its linked tasks');
  await page.setViewportSize({ width: 640, height: 800 });
  assert.equal(await page.evaluate(() => document.documentElement.scrollWidth <= document.documentElement.clientWidth), true);
  if (process.env.PANEL_UI_MOBILE_SCREENSHOT) await page.screenshot({ path: process.env.PANEL_UI_MOBILE_SCREENSHOT, fullPage: true });
  await page.getByRole('button', { name: 'Чат', exact: true }).click();
  assert.equal(await page.evaluate(() => document.documentElement.scrollWidth <= document.documentElement.clientWidth), true);
  if (process.env.PANEL_UI_CHAT_MOBILE_SCREENSHOT) await page.screenshot({ path: process.env.PANEL_UI_CHAT_MOBILE_SCREENSHOT, fullPage: true });
  await page.locator('#btn-projects').click();
  assert.equal(await page.locator('#projects-sidebar').isVisible(), true);
  assert.equal(await page.locator('#col').evaluate(node => node.inert), true);
  if (process.env.PANEL_UI_DRAWER_SCREENSHOT) await page.screenshot({ path: process.env.PANEL_UI_DRAWER_SCREENSHOT, fullPage: true });
  await page.locator('#btn-projects-close').click();
  assert.equal(await page.locator('#col').evaluate(node => node.inert), false);
  await page.locator('#btn-live-chat').click();
  assert.equal(await page.locator('#input').isDisabled(), false);
  await page.setViewportSize({ width: 1200, height: 800 });
  const managedChat = () => page.locator('.project-chat-row').filter({ hasText: 'Separate project chat' });
  await managedChat().locator('.project-chat-more').click();
  if (process.env.PANEL_UI_CHAT_ACTION_SCREENSHOT) await page.screenshot({ path: process.env.PANEL_UI_CHAT_ACTION_SCREENSHOT, fullPage: true });
  await managedChat().getByRole('menuitem', { name: 'Архивировать' }).click();
  await page.waitForFunction(() => !document.querySelector('#project-list')?.textContent.includes('Separate project chat'));
  await page.locator('#btn-show-archived').click();
  await managedChat().waitFor();
  await managedChat().locator('.project-chat-more').click();
  await managedChat().getByRole('menuitem', { name: 'Восстановить' }).click();
  await page.locator('#btn-show-archived').click();
  await managedChat().waitFor();
  await managedChat().locator('.project-chat-more').click();
  await managedChat().getByRole('menuitem', { name: 'Удалить' }).click();
  assert.match(await page.locator('#confirm-text').textContent(), /DeepSeek не удаляется/);
  await page.locator('#confirm-ok').click();
  await page.waitForFunction(() => !document.querySelector('#project-list')?.textContent.includes('Separate project chat'));
  const deletedProject = (await panel.call('GET', '/api/projects')).projects.find(item => item.path === fs.realpathSync(otherProject));
  assert.equal(deletedProject.chats.length, 0);
  emit('chat', { id: 'chat-local-only-ui', title: 'Local only chat', status: 'done' });
  emit('message', { id: 'local-only-message', chatId: 'chat-local-only-ui', role: 'user', text: 'Previous work' });
  await page.locator('#project-list .project-chat').filter({ hasText: 'Local only chat' }).click();
  assert.match(await page.locator('#history-resume-text').textContent(), /новый чат с контекстом локальной переписки/);
  await page.locator('#btn-resume-chat').click();
  assert.ok(calls.some(row => row[0] === 'resume' && row[1] === 'chat-local-only-ui'));
  assert.equal(await page.locator('#input').isDisabled(), false);
  await page.setViewportSize({ width: 640, height: 800 });
  assert.equal(await page.evaluate(() => document.documentElement.scrollWidth <= document.documentElement.clientWidth), true);
  assert.deepEqual(browserErrors, []);
});

test('chat switches between browser and API mode and picks a model without losing drafts', async t => {
  let modelsStatus = 200;
  const api = require('node:http').createServer((_req, res) => {
    res.writeHead(modelsStatus);
    res.end(JSON.stringify({ data: [{ id: 'vendor/alpha' }, { id: 'vendor/beta-with-a-very-long-model-identifier-2026-preview' }] }));
  });
  await new Promise(resolve => api.listen(0, '127.0.0.1', resolve));
  const base = `http://127.0.0.1:${api.address().port}/v1`;
  profiles.create('api-ui', {});
  profiles.activate('api-ui');
  const calls = [];
  const agent = {
    busy: false, ready: true, starting: false,
    run: async text => { calls.push(['run', text]); }, getHistory: () => [],
    restartBrowser: async () => { calls.push(['restart']); }, browserStates: () => ({}),
    publishStatus() { setStatus({ profile: profiles.activeName(), busy: this.busy, headless: false, browserRunning: true, browserReady: true, browserStarting: false, loginRequired: false, chatId: null, workingDir: process.cwd() }); },
  };
  agent.publishStatus();
  const panel = await server.start(agent);
  const window = createWindow(panel, { userDataDir: path.join(home, 'api-window'), headless: true });
  t.after(async () => { await window.close(); panel.close(); api.closeAllConnections(); api.close(); });
  const page = await window.open();
  await page.setViewportSize({ width: 1200, height: 800 });
  const browserErrors = [];
  page.on('pageerror', err => browserErrors.push(err.message));
  await page.waitForSelector('#conn-chip.ok');
  const provider = page.locator('#composer-provider');
  const modelButton = page.locator('#btn-model');
  const runtime = () => profiles.runtime('api-ui');
  const shot = async name => { if (process.env.PANEL_UI_API_SCREENSHOTS) await page.screenshot({ path: path.join(process.env.PANEL_UI_API_SCREENSHOTS, name + '.png') }); };
  assert.equal(await modelButton.isHidden(), true);

  // No key yet: the switch reverts and Settings open on the key field.
  await provider.selectOption('api');
  await page.waitForFunction(() => document.activeElement?.id === 'set-API_KEY');
  assert.equal(await provider.inputValue(), 'browser');
  assert.equal(await page.locator('#set-PROVIDER').inputValue(), 'api');
  assert.equal(runtime().PROVIDER, 'browser');

  // Enabling API without a key suggests DeepSeek as an unsaved draft; a typed address is never replaced.
  const address = page.locator('#set-API_BASE_URL'), mode = page.locator('#set-PROVIDER');
  assert.equal(await address.inputValue(), 'https://api.deepseek.com');
  assert.equal(await page.getByRole('button', { name: 'Вернуть: Адрес API' }).isVisible(), true);
  await mode.selectOption('browser');
  assert.equal(await address.inputValue(), 'https://api.openai.com/v1');
  assert.equal(await page.locator('#nav-settings-dot').isHidden(), true);
  await address.fill('https://api.deepseek.com');
  await mode.selectOption('api');
  await mode.selectOption('browser');
  assert.equal(await address.inputValue(), 'https://api.deepseek.com', 'a typed address survives switching back');
  await address.fill('https://typed.example.test/v1');
  await mode.selectOption('api');
  assert.equal(await address.inputValue(), 'https://typed.example.test/v1');
  await page.getByRole('button', { name: 'Вернуть: Адрес API' }).click();

  await page.locator('#set-API_BASE_URL').fill(base);
  await page.locator('#set-API_KEY').fill('ui-secret');
  await page.locator('#btn-save').click();
  await page.waitForFunction(() => document.querySelector('#nav-settings-dot').hidden);
  await page.getByRole('button', { name: 'Чат', exact: true }).click();
  await page.waitForFunction(() => document.querySelector('#composer-provider').value === 'api');
  assert.equal(await modelButton.textContent(), 'Выберите модель');
  assert.equal(await page.locator('#st-headless').textContent(), 'API');

  // Sending without a model opens the picker and keeps the draft.
  await page.locator('#input').fill('keep this draft');
  await page.locator('#input').press('Enter');
  await page.locator('#model-dialog[open]').waitFor();
  assert.equal(await page.locator('#input').inputValue(), 'keep this draft');
  assert.equal(calls.filter(c => c[0] === 'run').length, 0);
  await page.locator('#model-list button').first().waitFor();
  await shot('dialog');
  await page.locator('#model-list button').filter({ hasText: 'vendor/alpha' }).click();
  await page.waitForFunction(() => !document.querySelector('#model-dialog').open);
  assert.equal(runtime().API_MODEL, 'vendor/alpha');
  assert.equal(await modelButton.textContent(), 'Модель: vendor/alpha');
  await page.locator('#input').press('Enter');
  await page.waitForFunction(() => document.querySelector('#input').value === '');
  assert.deepEqual(calls.filter(c => c[0] === 'run'), [['run', 'keep this draft']]);

  // Enter does nothing while several models match; the current one is marked.
  await modelButton.click();
  await page.locator('#model-list button').first().waitFor();
  assert.equal(await page.locator('#model-list button[aria-current="true"]').textContent(), 'vendor/alpha');
  await page.locator('#model-search').fill('vendor/');
  await page.locator('#model-search').press('Enter');
  assert.equal(await page.locator('#model-dialog').evaluate(d => d.open), true);
  await page.locator('#model-search').fill('beta');
  await page.locator('#model-search').press('Enter');
  await page.waitForFunction(() => !document.querySelector('#model-dialog').open);
  assert.match(runtime().API_MODEL, /beta/);
  await shot('wide');
  await page.setViewportSize({ width: 380, height: 700 });
  assert.equal(await page.evaluate(() => document.documentElement.scrollWidth <= document.documentElement.clientWidth), true);
  const box = await modelButton.boundingBox();
  assert.ok(box.x >= 0 && box.x + box.width <= 380);
  await shot('narrow');
  await page.setViewportSize({ width: 1200, height: 800 });

  // The list fails: the error shows and a typed ID still works.
  modelsStatus = 401;
  await modelButton.click();
  await page.locator('#model-err').getByText(/rejected the key/).waitFor();
  await page.locator('#model-search').fill('my-custom-model');
  await page.getByRole('button', { name: 'Использовать введённый ID' }).click();
  await page.waitForFunction(() => !document.querySelector('#model-dialog').open);
  assert.equal(runtime().API_MODEL, 'my-custom-model');

  // Changes made in the chat keep unsaved edits in the settings form.
  modelsStatus = 200;
  await page.getByRole('button', { name: 'Настройки' }).click();
  await page.locator('#set-MAX_ITERATIONS').fill('123');
  await page.getByRole('button', { name: 'Чат', exact: true }).click();
  await modelButton.click();
  await page.locator('#model-list button').filter({ hasText: 'vendor/alpha' }).click();
  await page.waitForFunction(() => !document.querySelector('#model-dialog').open);
  await provider.selectOption('browser');
  await page.waitForFunction(() => document.querySelector('#btn-model').hidden);
  assert.equal(runtime().PROVIDER, 'browser');
  await page.getByRole('button', { name: 'Настройки' }).click();
  assert.equal(await page.locator('#set-MAX_ITERATIONS').inputValue(), '123');
  assert.equal(await page.locator('#set-API_MODEL').inputValue(), 'vendor/alpha');
  assert.equal(await page.locator('#set-PROVIDER').inputValue(), 'browser');
  assert.equal(await page.locator('#nav-settings-dot').isHidden(), false);
  assert.deepEqual(browserErrors, []);

  for (const [stored, kept] of [
    [{ API_KEY: 'stored-secret' }, 'https://api.openai.com/v1'],
    [{ API_BASE_URL: 'https://stored.example.test/v1' }, 'https://stored.example.test/v1'],
  ]) {
    profiles.update('api-ui', stored);
    await page.reload();
    await page.waitForSelector('#conn-chip.ok');
    await page.locator('#nav-settings-dot').locator('..').click();
    await page.locator('#set-PROVIDER').selectOption('api');
    assert.equal(await page.locator('#set-API_BASE_URL').inputValue(), kept);
    await page.locator('#btn-reset').click();
  }
  assert.deepEqual(browserErrors, []);
});
