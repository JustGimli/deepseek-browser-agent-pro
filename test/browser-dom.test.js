'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const { chromium } = require('playwright');
const Browser = require('../src/browser');
const config = require('../src/config');

test('Chromium sends through textarea and contenteditable and sees immediate replies', {
  skip: !fs.existsSync(chromium.executablePath()) && 'Install Chromium with npx playwright install chromium',
}, async t => {
  const browser = await chromium.launch({ headless: true });
  const oldStable = config.STABLE_DELAY;
  config.STABLE_DELAY = 1;
  t.after(async () => { config.STABLE_DELAY = oldStable; await browser.close(); });
  for (const input of ['<textarea id="chat-input"></textarea>', '<div id="chat-input" contenteditable="true" role="textbox"></div>']) {
    const page = await browser.newPage();
    await page.route('https://chat.deepseek.com/', route => route.fulfill({ contentType: 'text/html', body: `${input}<button type="submit">Send</button><div class="ds-markdown">Identical answer</div>` }));
    await page.goto('https://chat.deepseek.com/');
    await page.evaluate(() => document.querySelector('button').onclick = () => {
      const reply = document.createElement('div');
      reply.className = 'ds-markdown';
      reply.textContent = 'Identical answer';
      document.body.append(reply);
    });
    const agentBrowser = new Browser();
    agentBrowser.page = page;
    const message = 'Unicode: привет 🌍\n"quoted",} and <tags>';
    await page.locator('#chat-input').evaluate(el => {
      if ('value' in el) el.value = 'old draft';
      else el.textContent = 'old draft';
    });
    await page.locator('#chat-input').evaluate(el => {
      el.addEventListener('paste', () => { el.dataset.pasted = 'yes'; });
    });
    await agentBrowser.sendMessage(message);
    const value = await page.locator('#chat-input').evaluate(el => el.value ?? el.innerText);
    assert.equal(value, message);
    assert.equal(await page.locator('#chat-input').getAttribute('data-pasted'), 'yes',
      'prompt is pasted with the browser clipboard');
    assert.equal(await agentBrowser.waitForResponse(), 'Identical answer');
    await page.evaluate(() => {
      const user = document.createElement('div');
      user.dataset.role = 'user';
      user.innerHTML = '<div class="ds-markdown">user message</div>';
      document.body.append(user);
    });
    assert.equal(await agentBrowser._getMessageCount(), 1, 'user markdown must not count as an assistant reply');
    await page.evaluate(() => {
      const emptyReply = document.createElement('div');
      emptyReply.className = 'ds-markdown';
      document.body.append(emptyReply);
    });
    assert.equal(await agentBrowser._getMessageCount(), 2);
    assert.equal(await agentBrowser._extractLastMessage(), '', 'empty new reply must not fall back to old content');
    await page.close();
  }
});

test('Chromium keeps parallel tab prompts separate when pasting', {
  skip: !fs.existsSync(chromium.executablePath()) && 'Install Chromium with npx playwright install chromium',
}, async t => {
  const browser = await chromium.launch({ headless: true });
  t.after(() => browser.close());
  const pages = await Promise.all(Array.from({ length: 4 }, async () => {
    const page = await browser.newPage();
    await page.route('https://chat.deepseek.com/', route => route.fulfill({ contentType: 'text/html', body: '<textarea id="chat-input"></textarea><button type="submit">Send</button>' }));
    await page.goto('https://chat.deepseek.com/');
    return page;
  }));
  const agents = pages.map(page => { const agent = new Browser(); agent.page = page; return agent; });
  await Promise.all(agents.map((agent, index) => agent.sendMessage(`message ${index}`)));
  assert.deepEqual(await Promise.all(pages.map(page => page.locator('#chat-input').inputValue())),
    ['message 0', 'message 1', 'message 2', 'message 3']);
});

test('Chromium pastes a long prompt without DeepSeek turning it into an attachment', {
  skip: !fs.existsSync(chromium.executablePath()) && 'Install Chromium with npx playwright install chromium',
}, async t => {
  const browser = await chromium.launch({ headless: true });
  t.after(() => browser.close());
  const page = await browser.newPage();
  await page.route('https://chat.deepseek.com/', route => route.fulfill({ contentType: 'text/html', body: `
    <textarea id="chat-input"></textarea><button type="submit">Send</button>
    <script>
      const input = document.querySelector('textarea');
      input.addEventListener('paste', event => {
        if (event.clipboardData.getData('text/plain').length <= 1000) return;
        event.preventDefault();
        document.body.insertAdjacentHTML('beforeend', '<div>Paste original</div>');
      });
      document.querySelector('button').onclick = () => { document.body.dataset.sent = input.value; input.value = ''; };
    </script>` }));
  await page.goto('https://chat.deepseek.com/');
  const agent = new Browser();
  agent.page = page;
  const message = 'x'.repeat(799) + '🌍' + 'y'.repeat(800);
  await agent.sendMessage(message);
  assert.equal(await page.locator('body').getAttribute('data-sent'), message);
  assert.equal(await page.getByText('Paste original').count(), 0);
});

test('Chromium does not claim a message was sent when paste becomes an attachment', {
  skip: !fs.existsSync(chromium.executablePath()) && 'Install Chromium with npx playwright install chromium',
}, async t => {
  const browser = await chromium.launch({ headless: true });
  t.after(() => browser.close());
  const page = await browser.newPage();
  await page.route('https://chat.deepseek.com/', route => route.fulfill({ contentType: 'text/html', body: `
    <textarea id="chat-input"></textarea><button type="submit" onclick="document.body.dataset.sent = 'yes'">Send</button>
    <script>document.querySelector('textarea').addEventListener('paste', event => { event.preventDefault(); document.body.insertAdjacentHTML('beforeend', '<div>Paste original</div>'); });</script>` }));
  await page.goto('https://chat.deepseek.com/');
  const agent = new Browser();
  agent.page = page;
  await assert.rejects(agent.sendMessage('hello'), /did not keep the pasted message/);
  assert.equal(await page.locator('body').getAttribute('data-sent'), null);
});

test('Chromium: reply detected when old reply unmounts, think block never counts or is read', {
  skip: !fs.existsSync(chromium.executablePath()) && 'Install Chromium with npx playwright install chromium',
}, async t => {
  const browser = await chromium.launch({ headless: true });
  const oldStable = config.STABLE_DELAY;
  config.STABLE_DELAY = 1;
  t.after(async () => { config.STABLE_DELAY = oldStable; await browser.close(); });
  const page = await browser.newPage();
  await page.setContent(`<textarea id="chat-input"></textarea><button type="submit">Send</button>
    <div class="ds-message" id="old"><div class="ds-markdown ds-assistant-message-main-content">old reply</div></div>
    <div class="ds-message"><div class="ds-markdown ds-assistant-message-main-content">kept reply</div></div>`);
  await page.evaluate(() => document.querySelector('button').onclick = () => {
    document.getElementById('old').remove(); // virtualized away: DOM count does not grow
    document.body.insertAdjacentHTML('beforeend',
      '<div class="ds-think-content"><div class="ds-markdown">reasoning</div></div>' +
      '<div class="ds-message"><div class="ds-markdown ds-assistant-message-main-content">the answer</div></div>');
  });
  const b = new Browser();
  b.page = page;
  await b.sendMessage('hi');
  assert.equal(await b._getMessageCount(), 1);
  assert.equal(await b.waitForResponse(), 'the answer');
  assert.equal(await b.waitForResponse(false), 'the answer');
  await page.close();
});

test('Chromium: send-failed banner after last user message resends; stale or in-progress cases do not', {
  skip: !fs.existsSync(chromium.executablePath()) && 'Install Chromium with npx playwright install chromium',
}, async t => {
  const browser = await chromium.launch({ headless: true });
  const oldDelay = config.BUSY_RETRY_DELAY;
  config.BUSY_RETRY_DELAY = 1;
  t.after(async () => { config.BUSY_RETRY_DELAY = oldDelay; await browser.close(); });
  const page = await browser.newPage();
  const banner = '<div class="note">Server is temporarily unavailable.</div>';
  const user = '<div data-role="user">tool result</div>';
  const reply = '<div class="ds-message"><div class="ds-markdown ds-assistant-message-main-content">partial</div></div>';
  const b = new Browser();
  b.page = page;
  b._lastSentText = 'tool result';
  const resent = [];
  b.sendMessage = async text => { resent.push(text); };
  const run = async html => { await page.setContent('<textarea id="chat-input"></textarea>' + html); return b._handleServerBusy(); };

  assert.equal(await run(banner + user), false, 'banner from a previous turn is ignored');
  assert.equal(await run(user + reply + banner), false, 'reply already streaming: no resend');
  assert.deepEqual(resent, []);
  assert.equal(await run(user + banner), true);
  assert.deepEqual(resent, ['tool result']);
  await page.close();
});

test('Chromium: _hitLimit only sees banners after the last user message', {
  skip: !fs.existsSync(chromium.executablePath()) && 'Install Chromium with npx playwright install chromium',
}, async t => {
  const browser = await chromium.launch({ headless: true });
  t.after(() => browser.close());
  const page = await browser.newPage();
  const b = new Browser();
  b.page = page;
  await page.setContent('<div>Too many requests, try again later</div><div data-role="user"><div>hi</div></div><div>fine</div>');
  assert.equal(await b._hitLimit(), false, 'old banner before the last user message');
  await page.evaluate(() => { const d = document.createElement('div'); d.textContent = 'Too many requests'; document.body.append(d); });
  assert.equal(await b._hitLimit(), true);
});

test('Chromium: a "too long" toast anywhere is seen; stale, quoted and user text is not', {
  skip: !fs.existsSync(chromium.executablePath()) && 'Install Chromium with npx playwright install chromium',
}, async t => {
  const browser = await chromium.launch({ headless: true });
  t.after(() => browser.close());
  const page = await browser.newPage();
  const b = new Browser();
  b.page = page;
  const toast = '<div style="position:fixed;top:0"><span>Content is too long. Please shorten it and try again.</span></div>';
  await page.setContent(toast + '<div data-role="user">hi</div>');
  assert.equal(await b._contentTooLong(), true, 'toast before the user message in the DOM');
  await b._contentTooLong(true);
  assert.equal(await b._contentTooLong(), false, 'stale notice');
  await page.evaluate(html => document.body.insertAdjacentHTML('beforeend', html),
    '<div class="ds-markdown"><p>Content is too long</p></div><div data-role="user"><div>message is too long</div></div>' +
    '<textarea>内容过长</textarea>');
  assert.equal(await b._contentTooLong(), false);
  await page.evaluate(() => document.body.insertAdjacentHTML('beforeend', '<div>内容太长</div>'));
  assert.equal(await b._contentTooLong(), true);
  await page.setContent('<textarea id="chat-input">unsent</textarea>');
  assert.equal(await b._inputHasText(), true);
});

test('Chromium: a "too long" notice raised by typing, before submit, is detected', {
  skip: !fs.existsSync(chromium.executablePath()) && 'Install Chromium with npx playwright install chromium',
}, async t => {
  const browser = await chromium.launch({ headless: true });
  t.after(() => browser.close());
  const page = await browser.newPage();
  await page.setContent('<textarea id="chat-input"></textarea><button type="submit">Send</button>');
  await page.evaluate(() => document.querySelector('textarea').addEventListener('input', () =>
    document.body.insertAdjacentHTML('beforeend', '<div>Content is too long</div>'), { once: true }));
  const b = new Browser();
  b.page = page;
  await b.sendMessage('hi');
  assert.equal(await b._contentTooLong(), true);
});
