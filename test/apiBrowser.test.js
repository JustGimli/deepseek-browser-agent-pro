// Local Chat Completions server exercises the provider without external credentials.
'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const http = require('node:http');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const home = fs.mkdtempSync(path.join(os.tmpdir(), 'dsa-api-test-'));
process.env.HOME = home;
const config = require('../src/config');
const profiles = require('../src/profiles');
const ApiBrowser = require('../src/apiBrowser');
const Agent = require('../src/agent');
const { SubagentPool } = require('../src/subagents');
test.after(() => fs.rmSync(home, { recursive: true, force: true }));

async function serve(t, handler) {
  const server = http.createServer(handler);
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  t.after(() => { server.closeAllConnections(); server.close(); });
  return `http://127.0.0.1:${server.address().port}/v1/`;
}

test('API profile secrets are masked and preserved on settings saves', () => {
  profiles.create('api-worker', { PROVIDER: 'api', API_KEY: 'secret-key', API_MODEL: 'test-model' });
  const visible = profiles.publicList().profiles.find(p => p.name === 'api-worker').settings;
  assert.equal(visible.API_KEY, profiles.SECRET_MASK);
  assert.doesNotMatch(JSON.stringify(visible), /secret-key/);
  profiles.update('api-worker', profiles.restoreSecrets(visible, 'api-worker'));
  assert.equal(profiles.runtime('api-worker').API_KEY, 'secret-key');
  profiles.activate('api-worker');
  assert.equal(profiles.publicValues().API_KEY, profiles.SECRET_MASK);
  profiles.activate('default');
  for (const url of ['file:///tmp/api', 'https://user:pass@example.com/v1', 'https://example.com/v1?key=x']) {
    assert.throws(() => profiles.validate({ API_BASE_URL: url }), /API_BASE_URL/);
  }
  assert.throws(() => profiles.validate({ PROVIDER: 'unknown' }), /PROVIDER/);
});

test('agent uses Chat Completions for tool feedback and preserves chat history', async t => {
  const requests = [];
  const base = await serve(t, async (req, res) => {
    let body = '';
    for await (const chunk of req) body += chunk;
    requests.push({ path: req.url, auth: req.headers.authorization, body: JSON.parse(body) });
    const fence = '\x60'.repeat(3);
    const content = requests.length === 1
      ? fence + 'tool_call\n{"name":"list_directory","args":{"path":"."}}\n' + fence
      : 'Finished.';
    res.setHeader('Content-Type', 'application/json');
    res.end(JSON.stringify({ choices: [{ message: { role: 'assistant', content } }] }));
  });
  const settings = { ...config, PROVIDER: 'api', API_BASE_URL: base, API_MODEL: 'test-model', API_KEY: 'private-key', WORKING_DIR: home };
  const browser = new ApiBrowser(settings);
  await browser.launch();
  const agent = new Agent({ runtimeConfig: settings, browser });
  assert.equal(await agent.run('Inspect directory'), 'Finished.');
  assert.equal(requests.length, 2);
  assert.equal(requests[0].path, '/v1/chat/completions');
  assert.equal(requests[0].auth, 'Bearer private-key');
  assert.equal(requests[0].body.model, 'test-model');
  assert.deepEqual(requests[1].body.messages.map(m => m.role), ['user', 'assistant', 'user']);
  assert.match(requests[1].body.messages[2].content, /TOOL RESULT: list_directory/);
  assert.equal(await agent.run('Follow up'), 'Finished.');
  assert.equal(requests[2].body.messages.length, 5);
  await browser.close();
});

test('API requests preserve rate-limit, timeout and cancellation behavior', async t => {
  let mode = 'limit';
  const base = await serve(t, (req, res) => {
    if (mode === 'limit') { res.writeHead(429); res.end('secret provider detail'); }
  });
  const browser = new ApiBrowser({ ...config, API_BASE_URL: base, API_MODEL: 'model', API_KEY: 'key', RESPONSE_TIMEOUT: 30 });
  await browser.launch();
  await browser.sendMessage('test');
  await assert.rejects(browser.waitForResponse(), error => error.code === 'RATE_LIMIT' && !error.message.includes('secret'));
  mode = 'hang';
  await assert.rejects(browser.waitForResponse(), { code: 'RESPONSE_TIMEOUT' });
  const controller = new AbortController();
  const pending = browser.waitForResponse(true, { signal: controller.signal });
  controller.abort();
  await assert.rejects(pending, { name: 'AbortError' });
  await browser.close();
});

test('temporary API outage retries in a fresh chat', async t => {
  let requests = 0;
  const base = await serve(t, (_req, res) => {
    requests++;
    if (requests === 1) { res.writeHead(503); res.end(); return; }
    res.setHeader('Content-Type', 'application/json');
    res.end(JSON.stringify({ choices: [{ message: { content: 'Recovered.' } }] }));
  });
  const settings = { ...config, PROVIDER: 'api', API_BASE_URL: base, API_MODEL: 'model', API_KEY: 'key', SUBAGENT_RETRY_DELAY: 0 };
  const browser = new ApiBrowser(settings);
  await browser.launch();
  const agent = new Agent({ runtimeConfig: settings, browser });
  assert.equal(await agent.run('Continue after outage'), 'Recovered.');
  assert.equal(requests, 2);
  await browser.close();
});

test('saved active settings update the browser runtime without a relaunch', t => {
  const before = profiles.runtime(profiles.activeName()).RESPONSE_TIMEOUT;
  t.after(() => profiles.saveActive({ RESPONSE_TIMEOUT: before }));
  const agent = new Agent();
  agent.browser.config = { ...config, RESPONSE_TIMEOUT: -1 };
  profiles.saveActive({ RESPONSE_TIMEOUT: before + 1000 });
  agent.refreshRuntimeSettings();
  assert.equal(agent.browser.config.RESPONSE_TIMEOUT, before + 1000);
});

test('API tabs share the limiter and keep separate conversation state', async () => {
  const browser = new ApiBrowser({ ...config, API_MODEL: 'model', API_KEY: 'key' });
  await browser.launch();
  let takes = 0;
  browser.rateLimiter = { take: async () => { takes++; } };
  const tab = await browser.openTab();
  await browser.sendMessage('main');
  await tab.sendMessage('worker');
  assert.equal(takes, 2);
  assert.deepEqual(browser.messages.map(m => m.content), ['main']);
  assert.deepEqual(tab.messages.map(m => m.content), ['worker']);
  await tab.page.close();
  assert.ok(browser.context);
  await browser.close();
});

test('a subagent can work through the API provider', async t => {
  const base = await serve(t, (_req, res) => {
    res.setHeader('Content-Type', 'application/json');
    res.end(JSON.stringify({ choices: [{ message: { content: 'Subagent finished.' } }] }));
  });
  const settings = { ...config, PROVIDER: 'api', API_BASE_URL: base, API_MODEL: 'model', API_KEY: 'key' };
  const browser = new ApiBrowser(settings);
  await browser.launch();
  const profileStore = { activeName: () => 'api-worker', list: () => ({ profiles: [{ name: 'api-worker' }] }) };
  const pool = new SubagentPool(browser, { profileStore });
  assert.equal(await pool.spawn('Finish the task', 0, 1, null, 'api-worker'), 'Subagent finished.');
  const separateProfiles = {
    activeName: () => 'browser-main',
    list: () => ({ profiles: [{ name: 'browser-main' }, { name: 'api-worker' }] }),
    runtime: () => settings,
  };
  const mixedPool = new SubagentPool({ config, rateLimiter: null }, { profileStore: separateProfiles });
  assert.equal(await mixedPool.spawn('Finish through another profile', 0, 1, null, 'api-worker'), 'Subagent finished.');
  await browser.close();
});

test('switching providers restarts the backend and resets the conversation', async () => {
  class Browser {
    constructor(settings) { this.config = settings; this.context = null; }
    async launch() { this.context = {}; }
    async close() { this.context = null; }
    async relaunch() { await this.close(); await this.launch(); }
    async newChat() {}
  }
  const agent = new Agent({ Browser });
  await agent.init({ mcp: false });
  try {
    profiles.saveActive({ PROVIDER: 'api', API_MODEL: 'model', API_KEY: 'key' });
    await agent.restartBrowser();
    assert.ok(agent.browser instanceof ApiBrowser);
    assert.equal(agent.conversation.primed, false);
    assert.equal(agent._subagentPool.mainBrowser, agent.browser);
    profiles.saveActive({ PROVIDER: 'browser' });
    await agent.restartBrowser();
    assert.ok(agent.browser instanceof Browser);
    assert.equal(agent._subagentPool.mainBrowser, agent.browser);
  } finally {
    profiles.saveActive({ PROVIDER: 'browser', API_MODEL: '', API_KEY: '' });
    await agent.shutdown();
  }
});
