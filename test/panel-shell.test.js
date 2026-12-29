'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const browserCache = process.env.PLAYWRIGHT_BROWSERS_PATH || path.join(os.homedir(), '.cache', 'ms-playwright');

const home = fs.mkdtempSync(path.join(os.tmpdir(), 'dsa-panel-shell-'));
process.env.HOME = process.env.USERPROFILE = home;
process.env.PLAYWRIGHT_BROWSERS_PATH = browserCache;
const server = require('../src/desktop');
const { emit, setStatus } = require('../src/events');
const { createWindow } = require('../src/window');
test.after(() => fs.rmSync(home, { recursive: true, force: true }));

test('window frame: rail, projects column, drawer and chat menu', async t => {
  const agent = { busy: false, ready: true, starting: false, getHistory: () => [], browserStates: () => ({}), newChat: async () => {}, publishStatus() {} };
  setStatus({ busy: false, browserRunning: true, browserReady: true, workingDir: process.cwd() });
  const panel = await server.start(agent);
  const window = createWindow(panel, { userDataDir: path.join(home, 'window'), headless: true });
  t.after(async () => { await window.close(); panel.close(); });
  const page = await window.open();
  await page.setViewportSize({ width: 1120, height: 680 });
  const errors = [];
  page.on('pageerror', err => errors.push(err.message));
  page.on('console', msg => { if (msg.type() === 'error') errors.push(msg.text()); });
  await page.waitForSelector('#conn-chip.ok');
  const long = 'Очень длинное название чата, которое не помещается в колонку проектов';
  const longDir = path.join(home, 'очень-длинное-название-проекта-для-проверки-обрезки');
  fs.mkdirSync(longDir);
  emit('chat', { id: 'chat-long', title: long, status: 'error' });
  emit('chat', { id: 'chat-done', title: 'Готовый чат', status: 'done' });
  emit('chat', { id: 'chat-far', projectDir: longDir, title: 'Другой', status: 'done' });
  const sidebar = page.locator('#projects-sidebar');
  const row = page.locator('.project-chat-row').filter({ hasText: long });
  await row.waitFor();
  assert.equal(await sidebar.isVisible(), true);
  assert.equal(await page.locator('#btn-projects').isVisible(), false);
  assert.equal(await row.locator('.dot').isVisible(), true);
  const done = page.locator('.project-chat-row').filter({ hasText: 'Готовый чат' });
  assert.equal(await done.locator('.dot').isVisible(), false);
  assert.equal(await done.locator('.project-chat .visually-hidden').textContent() !== '', true);

  // Long titles stay left of the actions button.
  const [title, more] = [await row.locator('.project-chat span').first().boundingBox(), await row.locator('.project-chat-more').boundingBox()];
  assert.ok(title.x + title.width <= more.x);
  const heading = page.locator('.project-heading').filter({ hasText: 'очень-длинное' });
  const headingBox = await heading.boundingBox(), sidebarBox = await sidebar.boundingBox();
  assert.ok(headingBox.x + headingBox.width <= sidebarBox.x + sidebarBox.width);

  // Menu from the keyboard; it stays open across a 'chat' event.
  await row.locator('.project-chat-more').focus();
  await page.keyboard.press('Enter');
  const menu = row.getByRole('menu');
  await menu.waitFor();
  // Focus moves on the popover's toggle event, which fires after it is already visible.
  await page.waitForFunction(() => document.activeElement.textContent === 'Архивировать');
  await page.keyboard.press('ArrowDown');
  assert.equal(await page.evaluate(() => document.activeElement.textContent), 'Удалить');
  emit('chat', { id: 'chat-done', title: 'Готовый чат, обновлён', status: 'running', updatedAt: new Date().toISOString() });
  await page.locator('.project-chat-row').filter({ hasText: 'обновлён' }).waitFor();
  assert.equal(await menu.isVisible(), true);
  assert.equal(await page.evaluate(() => document.activeElement.textContent), 'Удалить');
  await page.keyboard.press('Escape');
  assert.equal(await menu.isVisible(), false);
  assert.equal(await row.locator('.project-chat-more').evaluate(b => b === document.activeElement), true);

  // Rail tooltip on keyboard focus.
  const tip = page.locator('#nav [data-view="graph"] .tip');
  assert.equal(await tip.isVisible(), false);
  await page.locator('#nav [data-view="chat"]').focus();
  await page.keyboard.press('Tab');
  assert.equal(await tip.isVisible(), true);
  assert.equal(await page.locator('#nav [data-view="graph"]').getAttribute('title'), null);

  setStatus({ busy: true });
  await page.waitForFunction(() => document.querySelector('#btn-new').disabled && document.querySelector('#btn-new').title);
  await page.waitForFunction(() => [...document.querySelectorAll('.project-new-chat')].every(b => b.disabled && b.title.startsWith('Нельзя')));
  setStatus({ busy: false });
  await page.waitForFunction(() => !document.querySelector('#btn-new').disabled && !document.querySelector('.project-new-chat:disabled'));

  // The plus on a project heading starts a chat there without toggling the group.
  // The panel talks to the server over a bridge, so calls are observed on the agent.
  const calls = [];
  agent.newChat = async () => { calls.push(['new-chat']); };
  agent.setWorkingDir = async dir => { calls.push(['workdir', dir]); };
  const groups = page.locator('.project-group');
  const other = groups.filter({ hasText: 'очень-длинное' }), current = groups.filter({ hasNotText: 'очень-длинное' });
  const expanded = await current.locator('.project-heading').getAttribute('aria-expanded');
  assert.equal(await other.locator('.project-heading').getAttribute('aria-expanded'), 'false');
  await current.getByRole('button', { name: /^Новый чат в проекте: / }).click();
  assert.equal(await current.locator('.project-heading').getAttribute('aria-expanded'), expanded);
  await other.locator('.project-new-chat').dblclick();
  await other.locator('.project-heading[aria-expanded="true"]').waitFor();
  assert.deepEqual(calls, [['new-chat'], ['workdir', fs.realpathSync(longDir)]]);

  for (const width of [380, 640, 900, 1120, 1440, 1920]) {
    await page.setViewportSize({ width, height: 700 });
    for (const view of ['chat', 'graph', 'tasks', 'settings', 'profiles']) {
      await page.locator(`#nav [data-view="${view}"]`).click();
      assert.equal(await sidebar.isVisible(), view === 'chat' && width >= 900, `${view} ${width}`);
      const overflow = await page.evaluate(() => [document.documentElement, document.querySelector('#col'), document.querySelector('.view:not([hidden])')]
        .filter(node => node.scrollWidth > node.clientWidth + 1).map(node => node.id || node.tagName));
      assert.deepEqual(overflow, [], `${view} ${width}`);
    }
    for (const button of await page.locator('#nav > button').all()) {
      const box = await button.boundingBox();
      assert.ok(box.x >= 0 && box.x + box.width <= width && box.y + box.height <= 700);
    }
  }

  // Drawer below 900px: focus moves in, the rest is inert, Escape and backdrop return focus.
  await page.locator('#nav [data-view="chat"]').click();
  await page.setViewportSize({ width: 899, height: 680 });
  assert.equal(await sidebar.isVisible(), false);
  const opener = page.locator('#btn-projects');
  const focused = locator => locator.evaluate(node => node === document.activeElement);
  await opener.click();
  assert.equal(await sidebar.isVisible(), true);
  assert.equal(await focused(page.locator('#btn-projects-close')), true);
  assert.equal(await page.locator('#col').evaluate(node => node.inert), true);
  await page.keyboard.press('Escape');
  assert.equal(await sidebar.isVisible(), false);
  assert.equal(await focused(opener), true);
  await opener.click();
  await page.mouse.click(880, 400);
  assert.equal(await sidebar.isVisible(), false);
  assert.equal(await focused(opener), true);
  await opener.click();
  await page.locator('#btn-new').click();
  await sidebar.waitFor({ state: 'hidden' });
  await opener.click();
  await page.setViewportSize({ width: 900, height: 680 });
  await page.waitForFunction(() => !document.querySelector('#col').inert && !document.querySelector('#nav').inert);
  assert.equal(await sidebar.isVisible(), true);
  assert.deepEqual(errors, []);
});
