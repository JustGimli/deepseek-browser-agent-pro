'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { pathToFileURL } = require('node:url');
const browserCache = process.env.PLAYWRIGHT_BROWSERS_PATH || path.join(os.homedir(), '.cache', 'ms-playwright');

const home = fs.mkdtempSync(path.join(os.tmpdir(), 'dsa-panel-pages-'));
process.env.HOME = process.env.USERPROFILE = home;
process.env.PLAYWRIGHT_BROWSERS_PATH = browserCache;
const profiles = require('../src/profiles');
const server = require('../src/desktop');
const { emit, setStatus } = require('../src/events');
const { createWindow } = require('../src/window');
test.after(() => fs.rmSync(home, { recursive: true, force: true }));

const LONG = 'ivan.petrov.development.and.testing@very-long-company-name-for-layout.example.com';

test('every settings key has a Russian label', async () => {
  const { TEXT } = await import(pathToFileURL(path.join(__dirname, '../src/desktop-ui/views/settings.js')).href);
  for (const { key } of profiles.SCHEMA) assert.match(TEXT[key]?.label || '', /[а-яё]/i, key);
});

test('task, profile and settings pages', async t => {
  profiles.create(LONG, { MAX_ITERATIONS: 9 });
  profiles.create('secret', { PROXY: 'http://user:hidden-pass@proxy.local:3128' });
  const agent = {
    busy: false, ready: true, starting: false, getHistory: () => [], browserStates: () => ({}), startProfile: async () => {}, restartBrowser: async () => agent.publishStatus(), newChat: async () => {},
    publishStatus() { setStatus({ profile: profiles.activeName(), busy: false, headless: false, workingDir: process.cwd() }); },
    runProjectTask: async () => {
      emit('chat', { id: 'chat-project', agentId: 'main', title: 'Recorded attempt', profile: 'default', status: 'done' });
      return { result: '**bold result**', chatId: 'chat-project', taskId: 'attempt' };
    },
  };
  agent.publishStatus();
  const panel = await server.start(agent);
  const window = createWindow(panel, { userDataDir: path.join(home, 'panel-window'), headless: true });
  t.after(async () => { await window.close(); panel.close(); });
  const page = await window.open();
  await page.setViewportSize({ width: 1120, height: 700 });
  const errors = [];
  page.on('pageerror', err => errors.push(err.message));
  await page.waitForSelector('#conn-chip.ok');
  const nav = view => page.locator(`#nav [data-view="${view}"]`).click();
  const focused = () => page.evaluate(() => document.activeElement.id);
  const fits = () => page.evaluate(() => [document.documentElement, ...document.querySelectorAll('.view:not([hidden]), dialog[open]')]
    .every(node => node.scrollWidth <= node.clientWidth));

  await t.test('a task is created in a dialog that keeps the input after a server error', async () => {
    await nav('tasks');
    assert.equal(await page.locator('#task-dialog').isVisible(), false);
    await page.locator('#btn-new-task').click();
    assert.equal(await page.locator('#pt-dependency-field').isVisible(), false, 'no other tasks yet');
    await page.locator('#pt-title').fill('   ');
    await page.locator('#pt-brief').fill('typed text');
    await page.locator('#pt-submit').click();
    await page.locator('#pt-error').getByText(/\S/).waitFor();
    assert.equal(await page.locator('#task-dialog').isVisible(), true);
    assert.equal(await page.locator('#pt-brief').inputValue(), 'typed text');
    await page.locator('#pt-title').fill('A very long task title '.repeat(6));
    await page.locator('#pt-submit').click();
    await page.locator('.task-card').waitFor();
    assert.equal(await page.locator('#task-dialog').isVisible(), false);
    assert.equal(await focused(), 'btn-new-task');
    assert.equal(await page.getByRole('button', { name: 'Все 1' }).count(), 1);
    await page.locator('#btn-new-task').click();
    assert.equal(await page.locator('#pt-dependency-field').isVisible(), true);
    assert.equal(await page.locator('#pt-title').inputValue(), '');
    await page.locator('#pt-cancel').click();
  });

  const card = page.locator('.task-card');
  await t.test('expansion and an unsaved assignment survive a task event', async () => {
    const title = card.locator('.item-title');
    assert.equal(await card.getByRole('button', { name: 'Сохранить назначение' }).count(), 0);
    await title.click();
    await card.locator('select').first().selectOption('tester');
    const [{ id }] = (await panel.call('GET', '/api/project-tasks')).tasks;
    await panel.call('PATCH', '/api/project-tasks/' + id, { title: 'Renamed task' });
    await card.getByText('Renamed task').waitFor();
    assert.equal(await title.getAttribute('aria-expanded'), 'true');
    assert.equal(await card.locator('select').first().inputValue(), 'tester');
    assert.equal(await card.getByRole('button', { name: 'Сохранить назначение' }).isVisible(), true);
  });

  await t.test('the chat of a task opens from its row', async () => {
    await card.getByRole('button', { name: 'Запустить' }).click();
    await card.getByText('Готово', { exact: true }).waitFor();
    assert.equal(await card.locator('.task-output strong').textContent(), 'bold result');
    await card.getByRole('button', { name: 'Открыть чат' }).click();
    await page.waitForFunction(() => !document.querySelector('#view-chat').hidden);
    assert.match(await page.locator('#chat-title').textContent(), /Recorded attempt/);
  });

  await t.test('profile menu and new-profile dialog', async () => {
    await nav('profiles');
    const row = page.locator('.profile').filter({ hasText: 'secret' });
    await row.getByRole('button', { name: 'Действия с профилем secret' }).click();
    await row.getByRole('menuitem', { name: 'Настроить' }).click();
    assert.equal(await row.locator('.item-title').getAttribute('aria-expanded'), 'true');
    assert.equal(await focused(), 'profile-secret-proxy');
    const main = page.locator('.profile[data-profile="default"]');
    await main.getByRole('button', { name: 'Действия с профилем default' }).click();
    assert.equal(await main.getByRole('menuitem', { name: 'Удалить' }).isDisabled(), true);
    await page.keyboard.press('Escape');
    await page.locator('#btn-new-profile').click();
    await page.locator('#pc-name').fill('secret');
    await page.locator('#pc-submit').click();
    await page.locator('#pc-name-err').getByText(/already exists/).waitFor();
    assert.equal(await page.locator('#pc-name').inputValue(), 'secret');
    await page.locator('#pc-cancel').click();
    assert.equal(await focused(), 'btn-new-profile');
  });

  await t.test('settings show the save bar on change, revert one field and hide secrets', async () => {
    await nav('settings');
    const bar = page.locator('#savebar'), steps = page.locator('#set-MAX_ITERATIONS');
    await steps.waitFor();
    assert.equal(await bar.isVisible(), false);
    assert.equal(await page.locator('#set-API_KEY').getAttribute('type'), 'password');
    assert.equal(await page.locator('#set-PROXY').getAttribute('type'), 'password');
    const before = await steps.inputValue();
    await steps.fill('12');
    await page.locator('#set-DEBUG').press('Space');
    assert.equal(await bar.isVisible(), true);
    assert.match(await page.locator('#save-state').textContent(), /изменений: 2/);
    await page.getByRole('button', { name: 'Вернуть: Шагов на задачу' }).click();
    assert.equal(await steps.inputValue(), before);
    assert.match(await page.locator('#save-state').textContent(), /изменений: 1/);
    await page.locator('#btn-reset').click();
    assert.equal(await bar.isVisible(), false);
    await page.locator('.settings-nav').getByRole('button', { name: 'MCP' }).click();
    assert.equal(await page.locator('.settings-nav [aria-current="true"]').textContent(), 'MCP');
  });

  await t.test('a stored secret is never shown as text', async () => {
    await nav('profiles');
    await page.locator('.profile[data-profile="secret"] .profile-activate').click();
    await page.locator('.profile.active[data-profile="secret"]').waitFor();
    await nav('settings');
    const proxy = page.locator('#set-PROXY');
    await page.waitForFunction(() => document.querySelector('#set-PROXY')?.value === '__DSA_SECRET__');
    const field = page.locator('.field').filter({ has: proxy });
    assert.equal(await field.getByRole('button', { name: 'Показать' }).count(), 0);
    await proxy.focus();
    await page.keyboard.type('http://new.local:1');
    assert.equal(await proxy.inputValue(), 'http://new.local:1', 'typing replaces the marker');
    await field.getByRole('button', { name: 'Показать' }).click();
    assert.equal(await proxy.getAttribute('type'), 'text');
    await page.locator('#btn-reset').click();
  });

  await t.test('long names never widen the pages', async () => {
    for (const width of [380, 900, 1120]) {
      await page.setViewportSize({ width, height: 700 });
      for (const view of ['tasks', 'profiles', 'settings']) {
        await nav(view);
        assert.equal(await fits(), true, `${view} at ${width}`);
      }
      for (const [view, trigger, close] of [['tasks', '#btn-new-task', '#pt-close'], ['profiles', '#btn-new-profile', '#pc-close']]) {
        await nav(view);
        await page.locator(trigger).click();
        assert.equal(await fits(), true, `${view} dialog at ${width}`);
        await page.locator(close).click();
      }
    }
  });

  await t.test('the API composer stays in one row from 900px', async () => {
    await panel.call('PUT', '/api/settings', { values: { PROVIDER: 'api', API_KEY: 'k', API_MODEL: 'openrouter/vendor/a-very-long-model-identifier-preview-2026' } });
    await nav('chat');
    if (await page.locator('#btn-live-chat').isVisible()) await page.locator('#btn-live-chat').click();
    await page.locator('#btn-model').waitFor();
    for (const width of [900, 1120]) {
      await page.setViewportSize({ width, height: 700 });
      const tops = await page.evaluate(() => ['#btn-dir', '#btn-model', '#btn-send'].map(id => {
        const box = document.querySelector(id).getBoundingClientRect();
        return Math.round(box.top + box.height / 2);
      }));
      assert.ok(Math.max(...tops) - Math.min(...tops) <= 2, `${width}: ${tops}`);
    }
  });

  assert.deepEqual(errors, []);
});
