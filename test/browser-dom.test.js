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
    await page.setContent(`${input}<button type="submit">Send</button><div class="ds-markdown">Identical answer</div>`);
    await page.evaluate(() => document.querySelector('button').onclick = () => {
      const reply = document.createElement('div');
      reply.className = 'ds-markdown';
      reply.textContent = 'Identical answer';
      document.body.append(reply);
    });
    const agentBrowser = new Browser();
    agentBrowser.page = page;
    const message = 'Unicode: привет 🌍\n"quoted",} and <tags>';
    await agentBrowser.sendMessage(message);
    const value = await page.locator('#chat-input').evaluate(el => el.value ?? el.innerText);
    assert.equal(value, message);
    assert.equal(await agentBrowser.waitForResponse(), 'Identical answer');
    await page.evaluate(() => {
      const user = document.createElement('div');
      user.dataset.role = 'user';
      user.innerHTML = '<div class="ds-markdown">user message</div>';
      document.body.append(user);
    });
    assert.equal(await agentBrowser._getMessageCount(), 2, 'user markdown must not count as an assistant reply');
    await page.evaluate(() => {
      const emptyReply = document.createElement('div');
      emptyReply.className = 'ds-markdown';
      document.body.append(emptyReply);
    });
    assert.equal(await agentBrowser._getMessageCount(), 3);
    assert.equal(await agentBrowser._extractLastMessage(), '', 'empty new reply must not fall back to old content');
    await page.close();
  }
});
