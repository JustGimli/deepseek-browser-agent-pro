'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const browserCache = process.env.PLAYWRIGHT_BROWSERS_PATH || path.join(os.homedir(), '.cache', 'ms-playwright');

const home = fs.mkdtempSync(path.join(os.tmpdir(), 'dsa-panel-graph-'));
process.env.HOME = process.env.USERPROFILE = home;
process.env.PLAYWRIGHT_BROWSERS_PATH = browserCache;
const server = require('../src/desktop');
const { emit, setStatus } = require('../src/events');
const { createWindow } = require('../src/window');
test.after(() => fs.rmSync(home, { recursive: true, force: true }));

test('graph view', async t => {
  const agent = { busy: false, ready: true, starting: false, getHistory: () => [], browserStates: () => ({}), publishStatus() {} };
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

  await page.locator('#nav [data-view="graph"]').click();
  assert.equal(await page.locator('#graph-detail').isVisible(), false);
  await page.locator('#graph-empty').getByRole('button', { name: 'Открыть чат' }).click();
  assert.equal(await page.locator('#view-chat').isVisible(), true);

  const long = 'Проверить переполнение широкими буквами ЩЩЩЩЩЩЩЩЩЩЩЩЩЩЩЩЩЩЩЩЩЩЩЩЩЩЩЩЩЩ и ещё много очень длинных слов подряд';
  emit('chat', { id: 'c1', agentId: 'main', title: 'Выпуск версии', status: 'running' });
  emit('task', { id: 't1', chatId: 'c1', agentId: 'main', title: long, profile: 'ivan.petrov.development@example-company.com', status: 'running' });
  emit('task', { id: 't2', chatId: 'c2', agentId: 'sub-1', title: 'Ревью', profile: 'work', status: 'error' });
  emit('task', { id: 't3', chatId: 'c3', agentId: 'sub-2', title: 'Повтор ревью', profile: 'work', status: 'done' });
  emit('agent', { id: 'sub-1', status: 'error' });
  emit('link', { from: 't1', to: 't2', kind: 'spawn' });
  emit('link', { from: 't2', to: 't3', kind: 'failover' });
  emit('link', { from: 't3', to: 't1', kind: 'result' });
  setStatus({ chatId: 'c1' });
  await page.locator('#nav [data-view="graph"]').click();
  await page.locator('.gnode[data-node-id="t3"]').waitFor();

  const list = await page.locator('#graph-list').textContent();
  assert.match(list, /перенос после сбоя: из «Ревью» в «Повтор ревью»/);
  assert.match(list, /«Повтор ревью» вернул результат в/);
  assert.match(list, /«Выпуск версии» содержит/);
  assert.doesNotMatch(list, /→|spawn|result|failover|contains/);

  // Long titles stay inside their node, on two lines at most.
  const fit = await page.locator('.gnode[data-node-id="t1"]').evaluate(node => {
    const card = node.querySelector('.card').getBoundingClientRect();
    return [...node.querySelectorAll('.title, .sub, .node-head > *')].every(part => {
      const box = part.getBoundingClientRect();
      return box.left >= card.left && box.right <= card.right + 0.5 && box.top >= card.top && box.bottom <= card.bottom + 0.5;
    }) && node.querySelector('.title').clientHeight <= 36;
  });
  assert.equal(fit, true);
  assert.equal(await page.locator('.gnode[data-node-id="t2"] .sub').textContent(), 'Субагент 1 · work');
  const stroke = selector => page.locator(selector).evaluate(card => getComputedStyle(card).stroke);
  assert.notEqual(await stroke('.gnode[data-node-id="t2"] .card'), await stroke('.gnode[data-node-id="t3"] .card'), 'error node has its own border');

  // Focus and hover survive a re-render caused by an event.
  const failed = page.locator('.gnode[data-node-id="t2"]');
  await failed.focus();
  await failed.press('Enter');
  assert.match(await page.locator('#graph-detail').textContent(), /запустил «Ревью».*перенос после сбоя/);
  await page.locator('.gnode[data-node-id="t3"]').hover();
  const node = await failed.elementHandle();
  emit('task', { id: 't3', title: 'Повтор ревью кода' });
  await page.locator('.gnode[data-node-id="t3"] .title', { hasText: 'кода' }).waitFor();
  assert.equal(await node.evaluate(el => el.isConnected), true, 'unchanged nodes are kept');
  assert.equal(await page.evaluate(() => document.activeElement.dataset.nodeId), 't2');
  await page.waitForFunction(() => document.querySelector('.gnode[data-node-id="t3"]').matches(':hover'));

  // Legend popover.
  const legendButton = page.locator('#btn-legend');
  await legendButton.click();
  await page.locator('#btn-legend[aria-expanded="true"]').waitFor();
  for (const text of ['Узлы', 'чат', 'задача', 'Состояния', 'ожидает', 'ошибка', 'Связи', 'перенос при сбое']) {
    assert.equal(await page.locator('#legend').getByText(text, { exact: true }).first().isVisible(), true, text);
  }
  await page.keyboard.press('Escape');
  assert.equal(await page.locator('#legend').isVisible(), false);

  for (const width of [380, 900, 1120]) {
    await page.setViewportSize({ width, height: 700 });
    const rows = await page.locator('.graph-top').evaluate(bar => ({
      height: bar.offsetHeight,
      tops: new Set([...bar.querySelectorAll(':scope > button')].map(b => b.offsetTop)).size,
      overflow: bar.scrollWidth > bar.clientWidth || document.documentElement.scrollWidth > document.documentElement.clientWidth,
      wrap: document.getElementById('graph-wrap').clientWidth,
    }));
    assert.deepEqual([rows.height, rows.tops, rows.overflow], [44, 1, false], 'width ' + width);
    assert.ok(rows.wrap >= 320, `canvas ${rows.wrap} at ${width}`);
    await legendButton.click();
    const box = await page.locator('#legend').boundingBox();
    assert.ok(box.x >= 0 && box.x + box.width <= width, `legend ${box.x}+${box.width} at ${width}`);
    await page.keyboard.press('Escape');
  }
  assert.deepEqual(errors, []);
});
