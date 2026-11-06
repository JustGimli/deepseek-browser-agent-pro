'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const Browser = require('../src/browser');
const config = require('../src/config');

function fakeBrowser(t, { count = 1, text = 'Old response with tool instructions', generating = false } = {}) {
  let now = 1;
  const originalNow = Date.now;
  const oldConfig = { RESPONSE_TIMEOUT: config.RESPONSE_TIMEOUT, STABLE_DELAY: config.STABLE_DELAY };
  Date.now = () => now;
  Object.assign(config, { RESPONSE_TIMEOUT: 2000, STABLE_DELAY: 100 });
  t.after(() => { Date.now = originalNow; Object.assign(config, oldConfig); });
  const browser = new Browser();
  browser._responseBaseline = 1;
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
  b._extractLastMessage = async () => { assert.fail('must not read an old reply'); };
  await assert.rejects(b.waitForResponse(), /no new response/);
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

test('incomplete tool JSON is never returned on timeout', async t => {
  const b = fakeBrowser(t, { count: 2, text: 'tool_call\n{"name":"write_file","args":{"content":"partial' });
  await assert.rejects(b.waitForResponse(), /response unfinished/);
});

test('send captures the reply baseline before submit, not after a fast reply', async t => {
  const b = fakeBrowser(t);
  let count = 3;
  b._getMessageCount = async () => count;
  b._findInput = async () => ({ el: { click: async () => {}, fill: async () => {} }, isTextarea: true });
  b.page.keyboard = { press: async () => {} };
  b._clickSendButton = async () => { count++; return true; };
  await b.sendMessage('hello');
  assert.equal(b._responseBaseline, 3);
  assert.equal(await b.waitForResponse(), 'Old response with tool instructions');
});

test('cancel during input preparation prevents submission', async t => {
  const b = fakeBrowser(t);
  const controller = new AbortController();
  b._findInput = async () => ({ el: { click: async () => {}, fill: async () => controller.abort() }, isTextarea: true });
  b.page.keyboard = { press: async () => {} };
  b._clickSendButton = async () => assert.fail('must not submit after stop');
  await assert.rejects(b.sendMessage('hello', { signal: controller.signal }), { name: 'AbortError' });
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
