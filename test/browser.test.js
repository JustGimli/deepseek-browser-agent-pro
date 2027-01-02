'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const Browser = require('../src/browser');
const config = require('../src/config');
const logger = require('../src/logger');
const { bus } = require('../src/events');

function fakeBrowser(t, { count = 0, text = 'Old response with tool instructions', generating = false } = {}) {
  let now = 1;
  const originalNow = Date.now;
  const oldConfig = { RESPONSE_TIMEOUT: config.RESPONSE_TIMEOUT, STABLE_DELAY: config.STABLE_DELAY };
  Date.now = () => now;
  Object.assign(config, { RESPONSE_TIMEOUT: 2000, STABLE_DELAY: 100 });
  t.after(() => { Date.now = originalNow; Object.assign(config, oldConfig); });
  const browser = new Browser();
  browser._sent = true;
  browser.page = { waitForTimeout: async ms => { now += ms; } };
  browser._getMessageCount = async () => count;
  browser._extractLastMessage = async () => text;
  browser._isGenerating = async () => generating;
  browser._handleServerBusy = async () => false;
  browser._clickStop = async () => {};
  return browser;
}

test('no new reply times out without returning the old tool call', async t => {
  const b = fakeBrowser(t);
  b.sendMessage = async () => {};
  b._extractLastMessage = async () => { assert.fail('must not read an old reply'); };
  await assert.rejects(b.waitForResponse(), err => err.code === 'RESPONSE_TIMEOUT' && /no new response/.test(err.message));
});

test('a stopped turn gets one typed continuation and can then receive a reply', async t => {
  const b = fakeBrowser(t);
  let count = 0;
  const sent = [];
  b._getMessageCount = async () => count;
  b.sendMessage = async text => { sent.push(text); count = 1; };
  assert.equal(await b.waitForResponse(), 'Old response with tool instructions');
  assert.deepEqual(sent, ['Please continue from where you stopped. Do not repeat completed steps.']);
});

test('a still generating turn is not interrupted by a follow-up', async t => {
  const b = fakeBrowser(t, { generating: true });
  let sends = 0;
  b.sendMessage = async () => { sends++; };
  await assert.rejects(b.waitForResponse(), { code: 'RESPONSE_TIMEOUT' });
  assert.equal(sends, 0);
});

test('an immediate reply is accepted even if its text equals the previous reply', async t => {
  const b = fakeBrowser(t, { count: 2, text: 'Exactly the same response' });
  assert.equal(await b.waitForResponse(), 'Exactly the same response');
  assert.equal(await b.waitForResponse(false), 'Exactly the same response');
});

test('response must finish, even when its text is stable', async t => {
  const b = fakeBrowser(t, { count: 2, generating: true });
  await assert.rejects(b.waitForResponse(), /response unfinished/);
});

test('response timeout measures inactivity while text is still arriving', async t => {
  const b = fakeBrowser(t, { count: 1 });
  let reads = 0;
  b._extractLastMessage = async () => 'x'.repeat(Math.min(++reads, 5));
  b._isGenerating = async () => reads < 5;
  assert.equal(await b.waitForResponse(), 'xxxxx');
});

test('incomplete tool JSON is never returned on timeout', async t => {
  const b = fakeBrowser(t, { count: 2, text: 'tool_call\n{"name":"write_file","args":{"content":"partial' });
  b.sendMessage = async () => {};
  await assert.rejects(b.waitForResponse(), /response unfinished/);
});

test('send captures the reply baseline before submit, not after a fast reply', async t => {
  const b = fakeBrowser(t);
  const prompts = [];
  const onEvent = event => { if (event.role === 'prompt') prompts.push(event); };
  bus.on('event', onEvent);
  t.after(() => bus.off('event', onEvent));
  let count = 0;
  const calls = [];
  b._markSeen = async () => { calls.push(count); };
  b._getMessageCount = async () => count;
  b.page.url = () => 'https://chat.deepseek.com/a/chat/s/existing';
  b._findInput = async () => ({ el: { click: async () => {}, fill: async () => {} }, isTextarea: true });
  b.page.keyboard = { press: async () => {} };
  b.page.evaluate = async () => false; // no clipboard in this fake page: sendMessage falls back to fill
  b._clickSendButton = async () => { count++; return true; };
  await logger.withContext({ chatId: 'chat-local', taskId: 'task-local' }, () => b.sendMessage('hello'));
  assert.deepEqual(calls, [0], 'replies are marked before submit');
  assert.equal(b.chatUrl, b.page.url(), 'the active chat URL is remembered for login recovery');
  assert.deepEqual(prompts.map(({ chatId, taskId, text }) => [chatId, taskId, text]), [['chat-local', 'task-local', 'hello']]);
  assert.equal(await b.waitForResponse(), 'Old response with tool instructions');
});

test('cancel during input preparation prevents submission', async t => {
  const b = fakeBrowser(t);
  const controller = new AbortController();
  b._findInput = async () => ({ el: { fill: async () => controller.abort() }, isTextarea: true });
  b.page.evaluate = async () => false;
  b.page.keyboard = { press: async () => {} };
  b._clickSendButton = async () => assert.fail('must not submit after stop');
  await assert.rejects(b.sendMessage('hello', { signal: controller.signal }), { name: 'AbortError' });
});

test('a prompt after login returns to the remembered chat instead of using the home input', async () => {
  const b = new Browser();
  const chatUrl = 'https://chat.deepseek.com/a/chat/s/existing';
  let url = 'https://chat.deepseek.com/auth/login';
  let loginChecks = 0;
  b.chatUrl = chatUrl;
  b.page = { url: () => url, isClosed: () => false };
  b._ensureLoggedIn = async () => { loginChecks++; url = 'https://chat.deepseek.com/'; };
  b._navigate = async target => { url = target; };
  b._tryFindInput = async () => ({ el: {} }); // home also has a visible input
  await b._findInput();
  assert.equal(loginChecks, 1);
  assert.equal(url, chatUrl);
});

test('a stopped login wait does not send a prompt', async () => {
  const b = new Browser();
  const controller = new AbortController();
  b.chatUrl = 'https://chat.deepseek.com/a/chat/s/existing';
  b.page = { url: () => 'https://chat.deepseek.com/auth/login', isClosed: () => false };
  b._ensureLoggedIn = async () => controller.abort();
  b._navigate = async () => assert.fail('must not navigate after stop');
  b._tryFindInput = async () => assert.fail('must not find input after stop');
  await assert.rejects(b._findInput(controller.signal), { name: 'AbortError' });
});

test('a closed chat tab reopens the remembered URL before looking for input', async () => {
  const b = new Browser();
  const chatUrl = 'https://chat.deepseek.com/a/chat/s/existing';
  b.chatUrl = chatUrl;
  const reopened = { url: () => chatUrl, isClosed: () => false };
  b.page = { url: () => 'about:blank', isClosed: () => true };
  b.context = { newPage: async () => reopened };
  b._tryFindInput = async () => b.page === reopened ? { el: {} } : null;
  b._checkSuspension = async () => assert.fail('closed tab cannot be inspected');
  b._navigate = async url => assert.equal(url, chatUrl);
  await b._findInput();
  assert.equal(b.page, reopened);
});

test('cancel while waiting stops generation without returning any response', async t => {
  const b = fakeBrowser(t);
  const controller = new AbortController();
  let stopped = false;
  b._clickStop = async () => { stopped = true; };
  b.page.waitForTimeout = async () => controller.abort();
  await assert.rejects(b.waitForResponse(true, { signal: controller.signal }), { name: 'AbortError' });
  assert.equal(stopped, true);
});

test('login wait ends (with an error) when the browser is closed, and resolves via resolveLogin()', async () => {
  const { EventEmitter } = require('node:events');
  const Browser = require('../src/browser');
  const config = require('../src/config');
  const oldHeadless = config.HEADLESS;
  config.HEADLESS = false;
  try {
    const make = () => {
      const b = new Browser();
      b.context = new EventEmitter();
      b.loggedIn = false;
      b.page = Object.assign(new EventEmitter(), { waitForTimeout: async () => {}, evaluate: async () => !b.loggedIn });
      return b;
    };
    const closing = make();
    closing.context.on('close', () => { closing.context = null; });
    const p = closing._ensureLoggedIn();
    await new Promise(r => setImmediate(r));
    const context = closing.context;
    context.emit('close');
    await assert.rejects(p, /closed before login/);
    assert.equal(Browser.resolveLogin(), false, 'no stale waiter is left behind');
    assert.equal(require('../src/events').getStatus().loginRequired, false);

    const pageClosing = make();
    const pageWait = pageClosing._ensureLoggedIn();
    await new Promise(r => setImmediate(r));
    pageClosing.page.emit('close');
    await assert.rejects(pageWait, /closed before login/);
    assert.equal(Browser.resolveLogin(), false, 'closing only the page also clears the waiter');
    assert.equal(require('../src/events').getStatus().loginRequired, false);

    const ok = make();
    ok.profileName = 'worker-a';
    ok.publishStatus = false;
    const q = ok._ensureLoggedIn();
    await new Promise(r => setImmediate(r));
    assert.equal(require('../src/events').getStatus().loginProfile, 'worker-a');
    assert.equal(Browser.resolveLogin('worker-a'), true);
    await new Promise(r => setImmediate(r));
    assert.equal(require('../src/events').getStatus().loginRequired, true, 'login page keeps the waiter after confirmation');
    ok.loggedIn = true;
    assert.equal(Browser.resolveLogin('worker-a'), true);
    await q;
    assert.equal(require('../src/events').getStatus().loginRequired, false);

    const first = make(), second = make();
    first.profileName = second.profileName = 'shared';
    for (const b of [first, second]) {
      let firstCheck = true;
      b.page.evaluate = async () => { const needsLogin = firstCheck; firstCheck = false; return needsLogin; };
    }
    const waits = [first._ensureLoggedIn(), second._ensureLoggedIn()];
    await new Promise(r => setImmediate(r));
    assert.equal(Browser.resolveLogin('shared'), true);
    await Promise.all(waits);
    assert.equal(Browser.resolveLogin('shared'), false);
  } finally { config.HEADLESS = oldHeadless; }
});

test('login wait is cancelled by Stop and leaves no pending confirmation', async () => {
  const { EventEmitter } = require('node:events');
  const controller = new AbortController();
  const b = new Browser();
  b.context = new EventEmitter();
  b.page = { waitForTimeout: async () => {}, evaluate: async () => true };
  const waiting = b._ensureLoggedIn(controller.signal);
  await new Promise(resolve => setImmediate(resolve));
  controller.abort();
  await assert.rejects(waiting, { name: 'AbortError' });
  assert.equal(Browser.resolveLogin(), false);
  assert.equal(b.context.listenerCount('close'), 0);
});

test('a subagent that reaches sign-in while waiting pauses for login and restores its chat', async () => {
  const b = new Browser();
  let url = 'https://chat.deepseek.com/sign_in';
  let restored = false;
  b._sent = true;
  b.chatUrl = 'https://chat.deepseek.com/a/chat/s/worker';
  b.config = { ...b.config, STABLE_DELAY: 0, RESPONSE_TIMEOUT: 1000 };
  b.page = { url: () => url, waitForTimeout: async () => {} };
  b._ensureLoggedIn = async () => { url = b.chatUrl; };
  b._restoreChat = async () => { restored = true; return true; };
  b._handleServerBusy = async () => false;
  b._hitLimit = async () => false;
  b._getMessageCount = async () => 1;
  b._extractLastMessage = async () => 'Work complete.';
  b._isGenerating = async () => false;
  assert.equal(await b.waitForResponse(), 'Work complete.');
  assert.equal(restored, true);
});

test('a redirected sign-in page is handled before searching for the chat input', async () => {
  const b = new Browser();
  let url = 'https://chat.deepseek.com/sign_in';
  const input = {};
  b.page = { url: () => url };
  b._ensureLoggedIn = async () => { url = 'https://chat.deepseek.com/a/chat/s/worker'; };
  b._restoreChat = async () => true;
  b._tryFindInput = async () => ({ el: input });
  assert.equal((await b._findInput()).el, input);
});

test('opening a subagent tab exposes its login requirement to the panel', async () => {
  const { EventEmitter } = require('node:events');
  const b = new Browser();
  b.profileName = 'worker-login';
  let loggedIn = false;
  const page = Object.assign(new EventEmitter(), {
    addInitScript: async () => {}, goto: async () => {}, waitForTimeout: async () => {},
    url: () => loggedIn ? 'https://chat.deepseek.com/' : 'https://chat.deepseek.com/sign_in',
    evaluate: async () => !loggedIn, close: async () => {},
  });
  b.context = Object.assign(new EventEmitter(), { newPage: async () => page });
  const opening = b.openTab();
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(require('../src/events').getStatus().loginProfile, 'worker-login');
  loggedIn = true;
  assert.equal(Browser.resolveLogin('worker-login'), true);
  const tab = await opening;
  assert.equal(tab.page, page);
  assert.equal(require('../src/events').getStatus().loginRequired, false);
});

test('Stop during login detection never installs a login waiter', async () => {
  const controller = new AbortController();
  const b = new Browser();
  b.page = { waitForTimeout: async () => {}, evaluate: async () => { controller.abort(); return true; } };
  await assert.rejects(b._ensureLoggedIn(controller.signal), { name: 'AbortError' });
  assert.equal(Browser.resolveLogin(), false);
});

test('a redirected restored chat does not replace the expected chat URL', async () => {
  const b = new Browser();
  const expected = 'https://chat.deepseek.com/a/chat/s/expected';
  let url = 'https://chat.deepseek.com/';
  b.chatUrl = expected;
  b.page = { url: () => url, isClosed: () => false };
  b._ensureLoggedIn = async () => {};
  b._navigate = async () => { url = 'https://chat.deepseek.com/a/chat/s/other'; b.chatUrl = url; };
  await assert.rejects(b._restoreChat(), /Could not reopen/);
  assert.equal(b.chatUrl, expected);
});

test('newChat reports a failed fallback navigation', async () => {
  const b = new Browser();
  b.page = { url: () => 'https://chat.deepseek.com/a/chat/s/old', $: async () => null,
    goto: async () => { throw new Error('network unavailable'); } };
  await assert.rejects(b.newChat(), /network unavailable/);
});

test('newChat refuses to reuse the current chat after a home redirect', async () => {
  const b = new Browser();
  b.page = { url: () => 'https://chat.deepseek.com/a/chat/s/old', $: async () => null,
    goto: async () => {}, waitForTimeout: async () => {} };
  await assert.rejects(b.newChat(), /did not open a new chat/);
});

test('suspension message pauses the profile until its stated date', async t => {
  const profiles = require('../src/profiles');
  const oldPause = profiles.pause;
  const paused = [];
  profiles.pause = (name, until) => paused.push([name, until]);
  t.after(() => { profiles.pause = oldPause; });
  const b = new Browser();
  b.profileName = 'worker-a';
  b.page = { evaluate: async () => 'Due to violation of user policies, your account has been suspended until December 21, 2099 19:53. If you have any questions, please .' };
  await assert.rejects(b._checkSuspension(), /paused until/);
  assert.equal(paused[0][0], 'worker-a');
  assert.equal(paused[0][1], new Date(2099, 11, 21, 19, 53).toISOString());
});

test('abort before persistent context launch resolves still closes the eventual context', async () => {
  let finishLaunch;
  let closed = false;
  const context = { close: async () => { closed = true; }, pages: () => [] };
  const chromium = { launchPersistentContext: () => new Promise(resolve => { finishLaunch = () => resolve(context); }) };
  const runtime = { ...config, SESSION_DIR: `/tmp/dsa-launch-abort-${process.pid}-${Date.now()}` };
  const b = new Browser(runtime, { chromium, publishStatus: false, profileName: 'test-launch-abort' });
  const ctrl = new AbortController();
  const launch = b.launch({ signal: ctrl.signal });
  await new Promise(resolve => setImmediate(resolve));
  ctrl.abort();
  finishLaunch();
  await assert.rejects(launch, { name: 'AbortError' });
  assert.equal(closed, true);
});

test('browser close clears the live session and reports that it stopped', async () => {
  const { EventEmitter } = require('node:events');
  const page = { addInitScript: async () => {} };
  const context = new EventEmitter();
  context.pages = () => [page];
  context.close = async () => context.emit('close');
  const browser = new Browser({ ...config, SESSION_DIR: `/tmp/dsa-close-${process.pid}-${Date.now()}` }, {
    chromium: { launchPersistentContext: async () => context }, publishStatus: false, profileName: 'test-live-close',
  });
  const changes = [];
  browser.onStateChange = running => changes.push(running);
  browser._navigate = async () => {};
  browser._checkSuspension = async () => {};
  browser._ensureLoggedIn = async () => {};
  await browser.launch();
  assert.deepEqual(changes, [true]);
  context.emit('close');
  assert.equal(browser.context, null);
  assert.deepEqual(changes, [true, false]);
});

test('closing the main page reports an unexpected exit, but an intentional close does not', async () => {
  const { EventEmitter } = require('node:events');
  const pages = [];
  const context = new EventEmitter();
  context.pages = () => [];
  context.newPage = async () => {
    const page = new EventEmitter();
    page.addInitScript = async () => {};
    pages.push(page);
    return page;
  };
  context.close = async () => context.emit('close');
  const browser = new Browser({ ...config, SESSION_DIR: `/tmp/dsa-page-close-${process.pid}-${Date.now()}` }, {
    chromium: { launchPersistentContext: async () => context }, publishStatus: false, profileName: 'test-page-close',
  });
  browser._navigate = async () => {};
  browser._checkSuspension = async () => {};
  browser._ensureLoggedIn = async () => {};
  let exits = 0;
  browser.onMainPageClosed = () => exits++;
  await browser.launch();
  pages[0].emit('close');
  assert.equal(exits, 1);
  await browser.close();
  assert.equal(exits, 1);
  await browser.relaunch();
  await browser.close();
  pages[1].emit('close');
  assert.equal(exits, 1);
});

test('a limit banner next to an already finished reply does not fail the turn', async t => {
  const b = fakeBrowser(t, { count: 1, text: 'done answer' });
  b._hitLimit = async () => true;
  assert.equal(await b.waitForResponse(), 'done answer');
});

test('a limit banner with no finished reply still raises RATE_LIMIT', async t => {
  for (const opts of [{ count: 0 }, { count: 1, generating: true }]) {
    const b = fakeBrowser(t, opts);
    b._hitLimit = async () => true;
    await assert.rejects(b.waitForResponse(), { code: 'RATE_LIMIT' });
  }
});

test('an oversized message is saved whole to a private file and sent as head, notice and tail', async t => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'dsa-outbox-'));
  const oldHome = process.env.HOME;
  process.env.HOME = home;
  t.after(() => { process.env.HOME = oldHome; fs.rmSync(home, { recursive: true, force: true }); });
  const b = fakeBrowser(t);
  let filled;
  b._findInput = async () => ({ el: { click: async () => {}, fill: async text => { filled = text; } } });
  b.page.keyboard = { press: async () => {} };
  b.page.evaluate = async () => false; // no clipboard in this fake page: sendMessage falls back to fill
  b._clickSendButton = async () => true;
  b._markSeen = async () => {};
  b._learnedLimit = 30_000;
  Date.now = () => 30 * 86_400_000; // fakeBrowser froze the clock at 1; it restores it afterwards
  const stale = path.join(home, '.deepseek-agent', 'outbox', 'stale.txt');
  fs.mkdirSync(path.dirname(stale), { recursive: true });
  fs.writeFileSync(stale, 'x');
  fs.utimesSync(stale, new Date(0), new Date(0));
  const text = 'HEAD\r\n' + '🌍'.repeat(30_000) + '\r\nTAIL';
  await b.sendMessage(text);
  assert.ok(filled.length <= 30_000 && filled.length > 29_000);
  assert.ok(filled.startsWith('HEAD\n') && filled.endsWith('\nTAIL'));
  assert.ok(filled.isWellFormed?.() ?? true, 'no split surrogate pair');
  const file = /The full text is in (\S+\.txt)/.exec(filled)[1];
  assert.equal(path.dirname(file), path.dirname(stale));
  assert.equal(fs.statSync(file).mode & 0o777, process.platform === 'win32' ? 0o666 : 0o600);
  const saved = fs.readFileSync(file, 'utf8');
  assert.equal(saved.replace(/\n/g, ''), text.replace(/\r?\n/g, ''));
  assert.ok(saved.split('\n').every(line => line.length <= 4000));
  assert.ok(!fs.existsSync(stale), 'week-old files are removed');
  assert.equal(b._lastSentText, text);
  assert.equal(b._sentLength, filled.length);

  fs.rmSync(path.dirname(stale), { recursive: true });
  fs.writeFileSync(path.dirname(stale), 'not a directory');
  filled = null;
  await assert.rejects(b.sendMessage(text), /could not be saved/);
  assert.equal(filled, null, 'nothing is silently dropped');
});

test('a rejected message is resent smaller, then answered', async t => {
  const b = fakeBrowser(t);
  let count = 0;
  const resent = [];
  b._sentLength = 30_000;
  b._lastSentText = 'original';
  b._contentTooLong = async () => count === 0;
  b._getMessageCount = async () => count;
  b.sendMessage = async text => { resent.push([text, b.messageLimit]); count = 1; };
  assert.equal(await b.waitForResponse(), 'Old response with tool instructions');
  assert.deepEqual(resent, [['original', 22_500]]);
});

test('a message still rejected after two resends, or a short one, ends with MESSAGE_TOO_LONG', async t => {
  for (const [length, expected] of [[60_000, [40_000, 30_000]], [9_000, []]]) {
    const b = fakeBrowser(t);
    const limits = [];
    b._sentLength = length;
    b._contentTooLong = async () => true;
    b.sendMessage = async () => { limits.push(b.messageLimit); b._sentLength = b.messageLimit; };
    await assert.rejects(b.waitForResponse(), err => err.code === 'MESSAGE_TOO_LONG' && /MAX_MESSAGE_CHARS/.test(err.message));
    assert.deepEqual(limits, expected);
    assert.equal(b.messageLimit, config.MAX_MESSAGE_CHARS, 'the learned limit is forgotten');
  }
});

test('no "continue" nudge when the message is still in the input', async t => {
  const b = fakeBrowser(t);
  b._inputHasText = async () => true;
  b.sendMessage = async () => assert.fail('must not nudge an empty chat');
  await assert.rejects(b.waitForResponse(), { code: 'RESPONSE_TIMEOUT' });
});

test('installChromium is async, logs progress per 10 %, and reports failures', async () => {
  const events = require('../src/events');
  const lines = [];
  const on = ev => { if (ev.type === 'log') lines.push(ev.text); };
  events.bus.on('event', on);
  try {
    const script = "let p=0;const t=setInterval(()=>{p+=3;process.stderr.write(`|■■| ${Math.min(p,100)}% of 170 MiB\\r`);if(p>=100){clearInterval(t)}},1)";
    let ticks = 0; const iv = setInterval(() => ticks++, 1); // event loop must keep spinning meanwhile
    await Browser.installChromium([process.execPath, '-e', script]);
    clearInterval(iv);
    assert.ok(ticks > 0, 'event loop not blocked');
    assert.deepEqual(lines.filter(l => /Downloading/.test(l)).map(l => l.match(/\d+%/)[0]), ['0%', '10%', '20%', '30%', '40%', '50%', '60%', '70%', '80%', '90%', '100%']);
    await assert.rejects(Browser.installChromium([process.execPath, '-e', "console.error('no network');process.exit(3)"]), /exit 3.*no network/s);
  } finally { events.bus.off('event', on); }
});
