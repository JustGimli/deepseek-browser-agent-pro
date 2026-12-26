'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { pathToFileURL } = require('node:url');
const browserCache = process.env.PLAYWRIGHT_BROWSERS_PATH || path.join(os.homedir(), '.cache', 'ms-playwright');

const home = fs.mkdtempSync(path.join(os.tmpdir(), 'dsa-panel-chat-'));
process.env.HOME = process.env.USERPROFILE = home;
process.env.PLAYWRIGHT_BROWSERS_PATH = browserCache;
const server = require('../src/desktop');
const { createWindow } = require('../src/window');
test.after(() => fs.rmSync(home, { recursive: true, force: true }));

test('agent names', async () => {
  const { agentName } = await import(pathToFileURL(path.join(__dirname, '..', 'src', 'desktop-ui', 'core', 'format.js')).href);
  assert.equal(agentName({ id: 'main', task: 'x' }, -1), 'Главный агент');
  assert.equal(agentName({ id: 'sub-4', task: ' Проверить граф \nподробности', label: 'Reviewer 1/2' }, 0), 'Субагент 1: Проверить граф');
  assert.equal(agentName({ id: 'sub-4', task: 'ORIGINAL TASK:\nПроверить граф\n\nPROGRESS' }, 1), 'Субагент 2: Проверить граф');
  assert.equal(agentName({ id: 'sub-4', task: 'x' }, 1, { title: 'Ревью' }), 'Субагент 2: Ревью');
  assert.equal(agentName({ id: 'sub-4', task: 'x' }, 1, { short: true }), 'Субагент 2');
  assert.equal(agentName({ id: 'sub-4' }, 2), 'Субагент 3');
  assert.equal(agentName({ id: 'sub-9' }, -1), 'Субагент');
});

test('chat view', async t => {
  const calls = [];
  const agent = { busy: false, ready: true, starting: false, getHistory: () => [], publishStatus() {}, run: async text => { calls.push(text); } };
  const panel = await server.start(agent);
  const window = createWindow(panel, { userDataDir: path.join(home, 'panel-window'), headless: true });
  t.after(async () => { await window.close(); panel.close(); });
  const page = await window.open();
  await page.setViewportSize({ width: 1200, height: 800 });
  const errors = [];
  page.on('console', msg => { if (msg.type() === 'error') errors.push(msg.text()); });
  page.on('pageerror', err => errors.push(err.message));
  await page.waitForSelector('#conn-chip.ok');
  await page.evaluate(async () => {
    window.store = await import(new URL('core/store.js', location.href).href);
    window.send = (...events) => { events.forEach(event => window.store.onEvent(event)); window.store.flush(); };
    window.load = extra => { window.store.loadSnapshot({ type: 'snapshot', status: { workingDir: '/work/demo' }, ...extra }); window.store.flush(); };
    const msg = (role, extra) => ({ type: 'message', role, agentId: 'main', ts: 1, ...extra });
    window.msg = msg;
    window.steps = (n, fail) => Array.from({ length: n }, (_, i) => [msg('tool', { phase: 'call', name: 'read_file', text: '{"path":"f' + i + '"}' }),
      msg('tool', { phase: 'result', text: i === fail ? 'Error: boom\nstack' : 'ok', isError: i === fail })]).flat();
    window.shape = () => [...document.querySelector('#messages').children].map(node => node.matches('.work')
      ? `work(${node.lastElementChild.children.length}${node.lastElementChild.hidden ? ' folded' : ''}) ${node.firstElementChild.hidden ? '' : node.firstElementChild.textContent}`.trim()
      : node.className);
  });
  const run = (fn, arg) => page.evaluate(fn, arg);

  await t.test('empty chat: an example fills the input and sends nothing', async () => {
    await run(() => window.load({}));
    assert.match(await page.locator('#messages .empty').textContent(), /Что нужно сделать\?.*\/work\/demo/);
    const example = page.locator('.examples button').first();
    const text = await example.textContent();
    await example.click();
    assert.equal(await page.locator('#input').inputValue(), text);
    assert.equal(await page.locator('#btn-send').isEnabled(), true);
    assert.deepEqual(calls, []);
  });

  await t.test('the composer keeps its draft across events', async () => {
    await page.locator('#input').fill('черновик\nиз двух строк');
    await run(() => {
      window.send(window.msg('assistant', { text: 'hi' }), { type: 'status', busy: true }, { type: 'agent', id: 'main', status: 'running' }, { type: 'status', busy: false });
      window.load({});
    });
    assert.equal(await page.locator('#input').inputValue(), 'черновик\nиз двух строк');
    await page.locator('#input').fill('');
  });

  await t.test('agents are named the same way everywhere; the filter needs more than one agent', async () => {
    await run(() => window.load({ agents: [{ id: 'main', label: 'Main agent', status: 'running' }] }));
    assert.equal(await page.locator('#agent-chips').isVisible(), false);
    await run(() => {
      window.send(
        { type: 'agent', id: 'sub-7', label: 'Reviewer 1/2 (retry 1)', role: 'reviewer', status: 'running', task: 'Проверить граф\nи всё остальное' },
        { type: 'agent', id: 'sub-8', label: 'Implementer 2/2', role: 'implementer', status: 'done', task: 'x', projectTaskId: 'pt' },
        { type: 'project_task', task: { id: 'pt', title: 'Обновить стили', status: 'running', revision: 1 } },
        window.msg('user', { text: 'go' }), window.msg('assistant', { agentId: 'sub-7', text: 'report' }),
        { type: 'todo', agentId: 'main', items: [{ content: 'a', status: 'completed' }] }, { type: 'todo', agentId: 'sub-8', items: [{ content: 'b', status: 'pending' }] },
        { type: 'ask', id: 'q', agentId: 'sub-8', question: 'Да?' },
        { type: 'task', id: 't1', chatId: 'c', agentId: 'sub-7', agentLabel: 'Reviewer 1/2', title: 'Проверить граф', status: 'running' },
        { type: 'chat', id: 'c', agentId: 'main', title: 'Chat', status: 'running' }, { type: 'status', chatId: 'c' });
    });
    const tag = page.locator('#messages .msg .agent-tag');
    assert.equal(await tag.textContent(), 'Субагент 1');
    assert.match(await tag.getAttribute('title'), /Субагент 1: Проверить граф · sub-7 · Ревьюер · повтор 1/);
    assert.equal(await page.locator('.ask .agent-tag').textContent(), 'Субагент 2');
    assert.equal(await page.locator('#agent-chips > button .lbl').textContent(), 'Все агенты');
    assert.match(await page.locator('#agent-chips > button small').textContent(), /1 работает|2 работают/);
    await page.locator('#agent-chips > button').click();
    const rows = page.getByRole('menuitemradio');
    assert.deepEqual(await rows.locator('span').allTextContents(), ['Все агенты', 'Главный агент', 'Субагент 1: Проверить граф', 'Субагент 2: Обновить стили']);
    assert.equal(await rows.first().getAttribute('aria-checked'), 'true');
    await rows.nth(2).click();
    await run(() => window.store.flush());
    assert.equal(await page.locator('#agent-chips > button .lbl').textContent(), 'Субагент 1');
    await page.locator('#agent-chips > button').click();
    assert.equal(await rows.nth(2).getAttribute('aria-checked'), 'true');
    await rows.first().click();
    await run(() => window.store.flush());
    await page.locator('#btn-todos').click();
    assert.deepEqual(await page.locator('.todo-agent').allTextContents(), ['Главный агент', 'Субагент 2: Обновить стили']);
    await page.locator('#btn-todos-close').click();
    await run(() => window.send({ type: 'status', chatId: 'c' }));
    await page.locator('#nav [data-view="graph"]').click();
    assert.match(await page.locator('.gnode[data-node-id="t1"] .sub').textContent(), /Субагент 1/);
    await page.locator('.gnode[data-node-id="t1"]').press('Enter');
    assert.match(await page.locator('#graph-detail').textContent(), /Субагент 1: Проверить граф/);
    assert.doesNotMatch(await page.locator('#graph').textContent(), /Reviewer|Main agent/);
    await page.locator('#nav [data-view="chat"]').click();
  });

  await t.test('steps group the same after a rebuild and after a live append; long finished groups fold', async () => {
    const built = () => run(() => {
      const messages = [window.msg('user', { text: 'go' }), { type: 'log', level: 'info', agentId: 'main', text: 'one' }, { type: 'log', level: 'info', agentId: 'main', text: 'two' },
        ...window.steps(10, 3), { type: 'log', level: 'error', agentId: 'main', text: 'bad' }, window.msg('assistant', { text: 'middle' }), ...window.steps(2), window.msg('final', { text: 'done' })];
      window.load({ messages });
      const rebuilt = window.shape();
      window.load({});
      for (const event of messages) window.send({ ...event });
      return { rebuilt, live: window.shape() };
    });
    const { rebuilt, live } = await built();
    assert.deepEqual(rebuilt, ['msg user', 'work(12 folded) 12 шагов, 2 ошибки', 'msg assistant', 'work(2)', 'final']);
    assert.deepEqual(live, rebuilt);
    assert.equal(await page.locator('.work-sum b').first().textContent(), '2 ошибки');
    assert.equal(await page.locator('.work-sum b').first().evaluate(node => getComputedStyle(node).color === getComputedStyle(document.querySelector('.alert.error')).color), true);
    assert.equal(await page.locator('.tool-note').textContent(), 'Error: boom');
    assert.equal(await page.locator('.alert.error').getAttribute('role'), 'alert');

    await page.locator('.work-sum').first().click();
    await run(() => window.send(...window.steps(9), window.msg('assistant', { text: 'again' })));
    assert.deepEqual(await run(() => window.shape().filter(s => s.startsWith('work'))), ['work(12) 12 шагов, 2 ошибки', 'work(2)', 'work(9 folded) 9 шагов']);

    // A group with a running step stays open even when text follows it.
    await run(() => window.send(...window.steps(9), window.msg('tool', { phase: 'call', name: 'run_command', text: '{}' }),
      window.msg('assistant', { agentId: 'sub-1', text: 'aside' })));
    assert.equal(await run(() => window.shape().at(-2)), 'work(10)');
    await run(() => window.send(window.msg('tool', { phase: 'result', text: 'ok' })));
    assert.equal(await run(() => window.shape().at(-2)), 'work(10 folded) 10 шагов');
  });

  await t.test('prompt and response rows move inside the tool step that follows them', async () => {
    const result = await run(() => {
      const raw = (agentId = 'main') => ['prompt', 'response'].map(role => window.msg(role, { agentId, text: role + ' of ' + agentId }));
      const turn = () => [...raw(), ...window.steps(1)];
      const messages = [window.msg('user', { text: 'go' }), ...Array.from({ length: 9 }, turn).flat(),
        ...raw('sub-1'), ...raw(), ...window.steps(1), ...raw(), window.msg('final', { text: 'done' })];
      const list = document.querySelector('#messages');
      window.load({ messages });
      const rebuilt = list.innerHTML, shape = window.shape();
      window.load({});
      for (const event of messages) window.send({ ...event });
      return { rebuilt, live: list.innerHTML, shape };
    });
    assert.equal(result.live, result.rebuilt);
    // 9 tools, the other agent's 2 rows, 1 tool, 2 rows before the answer.
    assert.deepEqual(result.shape, ['msg user', 'work(14 folded) 14 шагов', 'final']);
    assert.equal(await page.locator('.tool .raw-message').count(), 20);
    assert.equal(await page.locator('.tool .raw-message[data-agent="sub-1"]').count(), 0);
    assert.equal(await page.locator('.work-steps > .raw-message').count(), 4);
    await page.locator('.work-sum').click();
    assert.equal(await page.locator('.work-steps > .raw-message:visible').count(), 4);
    assert.equal(await page.locator('.tool .raw-message:visible').count(), 0);
    const tool = page.locator('.tool').first();
    await tool.locator(':scope > button').click();
    assert.equal(await tool.locator('.raw-message:visible').count(), 2);
    assert.deepEqual(await tool.evaluate(node => [...node.children].map(child => child.className)), ['step', 'tool-body', 'tool-raw']);
  });

  await t.test('trimming counts steps, not groups', async () => {
    const result = await run(() => {
      window.load({ messages: [window.msg('user', { text: 'go' }), ...window.steps(1600)] });
      window.send(window.msg('assistant', { text: 'end' }));
      return { rows: document.querySelectorAll('#messages :is(.msg, .tool)').length, shape: window.shape() };
    });
    assert.equal(result.rows, 1500);
    assert.match(result.shape[0], /^work\(1499 folded\)/, 'the oldest text goes like any step');
  });

  await t.test('a quiet live row shows while the model is awaited', async () => {
    await run(() => window.load({ messages: [window.msg('user', { text: 'go' })], status: { busy: true } }));
    const row = page.locator('.live-row');
    assert.equal(await row.textContent(), 'Ждёт ответа DeepSeek…');
    assert.equal(await row.getAttribute('aria-hidden'), 'true');
    await run(() => window.send(window.msg('tool', { phase: 'call', name: 'x', text: '{}' })));
    assert.equal(await row.count(), 0);
    await run(() => window.send(window.msg('tool', { phase: 'result', text: 'ok' })));
    assert.equal(await run(() => document.querySelector('#messages').lastElementChild.className), 'step live-row');
    await run(() => window.send({ type: 'status', busy: false }));
    assert.equal(await row.count(), 0);
  });

  await t.test('«Продолжить» is offered only after an interrupted or failed run', async () => {
    const visible = events => run(list => { window.load({}); window.send(...list); return !document.querySelector('#btn-continue').hidden; }, events);
    const main = status => ({ type: 'agent', id: 'main', status });
    assert.equal(await visible([]), false);
    assert.equal(await visible([main('done')]), false);
    assert.equal(await visible([main('stopped')]), true);
    assert.equal(await visible([main('error')]), true);
    assert.equal(await visible([main('stopped'), { type: 'status', busy: true }]), false);
    assert.equal(await visible([{ type: 'chat', id: 'c', status: 'error' }, { type: 'status', chatId: 'c' }]), true);
    assert.equal(await run(() => !document.querySelector('#btn-todos').hidden), false, 'no list, no button');
  });

  await t.test('one header row and no overflow at any width', async () => {
    await run(() => window.load({
      agents: [{ id: 'main', status: 'stopped' }, { id: 'sub-1', status: 'running', task: 'Очень длинное название задачи субагента, которое не помещается' }],
      chats: [{ id: 'c', title: 'Очень длинный заголовок чата, который обязан обрезаться многоточием в шапке' }],
      todos: { main: [{ content: 'a', status: 'pending' }] },
      status: { chatId: 'c', browserRunning: true, browserReady: true, step: '7/60', workingDir: '/work/очень-длинное-название-папки-проекта' },
      messages: [window.msg('user', { text: 'x'.repeat(400) }), ...window.steps(2, 1), window.msg('final', { text: '`' + 'y'.repeat(300) + '`' })],
    }));
    for (const width of [380, 900, 1120]) {
      await page.setViewportSize({ width, height: 700 });
      const size = await run(() => {
        const header = document.querySelector('.chat-top').getBoundingClientRect();
        const inside = [...document.querySelectorAll('.chat-top > *, .composer-meta > *, .composer-send > *')].filter(n => n.checkVisibility() && !n.matches('[popover]'))
          .every(n => { const r = n.getBoundingClientRect(); return r.left >= header.left - 1 && r.right <= header.right + 1; });
        const column = sel => { const r = document.querySelector(sel).getBoundingClientRect(); return [Math.round(r.left), Math.round(r.right)]; };
        const list = document.querySelector('#messages');
        return { height: header.height, inside, page: document.documentElement.scrollWidth <= document.documentElement.clientWidth,
          timeline: list.scrollWidth <= list.clientWidth, column: column('.final'), composer: column('.composer-card') };
      });
      assert.equal(size.height, 44, `header at ${width}`);
      assert.equal(size.inside, true, `controls inside at ${width}`);
      assert.equal(size.page && size.timeline, true, `no overflow at ${width}`);
      assert.deepEqual(size.column, size.composer, `column edges at ${width}`);
    }
    // As a column the to-do list moves the timeline and the composer together.
    await page.setViewportSize({ width: 1440, height: 800 });
    await page.locator('#btn-todos').click();
    assert.equal(await page.locator('#todos').isVisible(), true);
    assert.deepEqual(await run(() => ['.final', '.composer-card'].map(sel => Math.round(document.querySelector(sel).getBoundingClientRect().left)))
      .then(([a, b]) => a - b), 0, 'column edges with the to-do column');
    await page.locator('#btn-todos-close').click();
    await page.setViewportSize({ width: 1120, height: 700 });
    // Below 1280px the to-do list lies over the chat: Escape closes it and returns focus.
    await page.locator('#btn-todos').click();
    await page.locator('#input').focus();
    await page.keyboard.press('Escape');
    assert.equal(await page.locator('#todos').isVisible(), false);
    assert.equal(await run(() => document.activeElement.id), 'btn-todos');
  });

  assert.deepEqual(errors, []);
});
