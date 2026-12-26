'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const browserCache = process.env.PLAYWRIGHT_BROWSERS_PATH || path.join(os.homedir(), '.cache', 'ms-playwright');

const home = fs.mkdtempSync(path.join(os.tmpdir(), 'dsa-panel-render-'));
process.env.HOME = process.env.USERPROFILE = home;
process.env.PLAYWRIGHT_BROWSERS_PATH = browserCache;
const server = require('../src/desktop');
const { createWindow } = require('../src/window');
test.after(() => fs.rmSync(home, { recursive: true, force: true }));

test('panel rendering is batched and keeps view state', async t => {
  const agent = { busy: false, ready: true, starting: false, getHistory: () => [], publishStatus() {} };
  const panel = await server.start(agent);
  const window = createWindow(panel, { userDataDir: path.join(home, 'panel-window'), headless: true });
  t.after(async () => { await window.close(); panel.close(); });
  const page = await window.open();
  await page.setViewportSize({ width: 1200, height: 800 });
  const errors = [];
  page.on('console', msg => { if (msg.type() === 'error') errors.push(msg.text()); });
  page.on('pageerror', err => errors.push(err.message));
  await page.waitForSelector('#conn-chip.ok');
  // Helpers bound to the live store of the page.
  await page.evaluate(async () => {
    window.store = await import(new URL('core/store.js', location.href).href);
    window.snapshot = extra => ({ type: 'snapshot', status: {}, ...extra });
    window.send = (...events) => events.forEach(event => window.store.onEvent(event));
  });

  await t.test('a large snapshot renders quickly and ends at the bottom', async t => {
    const result = await page.evaluate(() => {
      const messages = [];
      for (let i = 0; i < 800; i += 5) messages.push(
        { type: 'message', role: 'user', text: 'Request ' + i },
        { type: 'message', role: 'assistant', text: '## Answer\n\n- **one** `two`\n\n```js\nconst a = 1;\n```' },
        { type: 'message', role: 'tool', phase: 'call', name: 'read_file', text: '{"path":"a.js"}', ts: 1 },
        { type: 'message', role: 'tool', phase: 'result', text: 'done', ts: 2 },
        { type: 'log', level: 'info', text: 'step ' + i });
      const start = performance.now();
      window.store.loadSnapshot(window.snapshot({ messages }));
      window.store.flush?.();
      const box = document.querySelector('#messages');
      const height = box.scrollHeight;
      return { ms: performance.now() - start, gap: height - box.scrollTop - box.clientHeight, count: box.querySelectorAll('.msg.user').length };
    });
    t.diagnostic(`800 messages rendered in ${Math.round(result.ms)} ms`);
    assert.equal(result.count, 160);
    assert.ok(result.gap < 2, `not at the bottom: ${result.gap}px`);
    assert.ok(result.ms < 1000, `too slow: ${result.ms} ms`);
  });

  await t.test('an open chat menu survives an event for another chat', async () => {
    const same = await page.evaluate(() => {
      window.send({ type: 'chat', id: 'one', title: 'First', status: 'done', ts: 2 }, { type: 'chat', id: 'two', title: 'Second', status: 'done', ts: 1 });
      window.store.flush();
      const find = () => [...document.querySelectorAll('.project-chat-row')].find(row => row.textContent.includes('Second')).querySelector('.menu');
      const menu = find();
      menu.showPopover();
      window.send({ type: 'chat', id: 'one', title: 'Renamed', status: 'running', updatedAt: '2030-01-01' });
      window.store.flush();
      return { sameNode: find() === menu, open: menu.matches(':popover-open'), renamed: document.querySelector('#project-list').textContent.includes('Renamed') };
    });
    assert.deepEqual(same, { sameNode: true, open: true, renamed: true });
  });

  await t.test('an unsaved role selection survives task events', async () => {
    await page.locator('#nav [data-view="tasks"]').click();
    const result = await page.evaluate(() => {
      const task = (id, extra) => ({ type: 'project_task', task: { id, title: id, role: 'implementer', status: 'pending', revision: 1, ...extra } });
      window.send(task('alpha'), task('beta'));
      window.store.flush();
      const select = () => document.querySelector('select[name="alpha-role"]');
      const node = select();
      node.value = 'tester';
      window.send(task('beta', { status: 'completed', revision: 2 }));
      window.store.flush();
      const afterOther = select().value;
      window.send(task('alpha', { brief: 'changed', revision: 2 }));
      window.store.flush();
      const afterSame = [select() === node, select().value];
      window.send(task('alpha', { role: 'reviewer', revision: 3 }));
      window.store.flush();
      return { afterOther, afterSame, afterSaved: select().value };
    });
    assert.deepEqual(result, { afterOther: 'tester', afterSame: [true, 'tester'], afterSaved: 'reviewer' });
    await page.locator('#nav [data-view="chat"]').click();
  });

  await t.test('profile fields follow saved values until edited', async () => {
    await page.locator('#nav [data-view="profiles"]').click();
    await page.locator('#profiles-list .profile').waitFor();
    const values = await page.evaluate(() => {
      const profiles = extra => ({ type: 'profiles', profiles: { active: 'default', profiles: [{ name: 'default', settings: { EXTRA_INSTRUCTIONS: extra, MAX_ITERATIONS: extra.length } }] } });
      const field = name => document.querySelector('#profile-default-' + name);
      window.send(profiles('old'));
      window.store.flush();
      field('instructions').value = 'draft';
      window.send(profiles('newer'));
      window.store.flush();
      return [field('instructions').value, JSON.parse(field('advanced').value).MAX_ITERATIONS];
    });
    assert.deepEqual(values, ['draft', 5]);
    await page.locator('#nav [data-view="chat"]').click();
  });

  await t.test('a burst of events keeps order and tool pairing', async () => {
    const rows = await page.evaluate(() => {
      window.store.loadSnapshot(window.snapshot({}));
      window.store.flush();
      const msg = (role, extra) => ({ type: 'message', role, agentId: 'main', ts: 1, ...extra });
      window.send(
        msg('user', { text: 'go' }),
        msg('tool', { phase: 'call', name: 'first', text: '{}' }),
        msg('tool', { phase: 'result', text: 'ok' }),
        msg('tool', { phase: 'call', name: 'lost', text: '{}' }),
        { type: 'agent', id: 'main', status: 'done' },
        msg('tool', { phase: 'call', name: 'next', text: '{}' }),
        msg('tool', { phase: 'result', text: 'bad', isError: true }),
        msg('assistant', { text: 'end' }));
      window.store.flush();
      return [...document.querySelectorAll('#messages .msg, #messages .tool')].map(node => node.matches('.tool')
        ? node.querySelector('.tool-name').textContent + ':' + ['run', 'ok', 'err', 'lost'].find(state => node.classList.contains(state))
        : node.textContent);
    });
    assert.deepEqual(rows, ['go', 'first:ok', 'lost:lost', 'next:err', 'end']);
  });

  await t.test('a snapshot covering queued events does not duplicate them', async () => {
    const texts = await page.evaluate(() => {
      window.store.loadSnapshot(window.snapshot({}));
      window.store.flush();
      const messages = ['a', 'b'].map(text => ({ type: 'message', role: 'user', text }));
      window.send(...messages);
      window.store.loadSnapshot(window.snapshot({ messages: messages.map(message => ({ ...message })) }));
      window.store.flush();
      return [...document.querySelectorAll('#messages .msg')].map(node => node.textContent);
    });
    assert.deepEqual(texts, ['a', 'b']);
  });

  assert.deepEqual(errors, []);
});
