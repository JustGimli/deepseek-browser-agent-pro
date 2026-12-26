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

test('API provider starts without a model and refuses to send until one is chosen', async () => {
  await assert.rejects(new ApiBrowser({ ...config, API_MODEL: 'model', API_KEY: '' }).launch(), /Set the API key in Settings/);
  const browser = new ApiBrowser({ ...config, API_MODEL: '', API_KEY: 'key' });
  await browser.launch();
  let takes = 0;
  browser.rateLimiter = { take: async () => { takes++; } };
  await assert.rejects(browser.sendMessage('hello'), error => error.apiError === true && /Choose an API model/.test(error.message));
  assert.deepEqual(browser.messages, []);
  assert.equal(takes, 0);
  await browser.close();
});

test('the first request after choosing a model still carries the system prompt', async t => {
  const requests = [];
  const base = await serve(t, async (req, res) => {
    let body = '';
    for await (const chunk of req) body += chunk;
    requests.push(JSON.parse(body));
    res.end(JSON.stringify({ choices: [{ message: { content: 'Finished.' } }] }));
  });
  const settings = { ...config, PROVIDER: 'api', API_BASE_URL: base, API_MODEL: '', API_KEY: 'key', WORKING_DIR: home };
  const browser = new ApiBrowser(settings);
  await browser.launch();
  const agent = new Agent({ runtimeConfig: settings, browser });
  await assert.rejects(agent.run('First try'), /Choose an API model/);
  settings.API_MODEL = 'chosen';
  await agent.run('Second try');
  assert.equal(requests[0].messages.length, 1);
  assert.match(requests[0].messages[0].content, /USER TASK:/);
  await browser.close();
});

test('listModels returns sorted unique ids and never leaks the key in errors', async t => {
  let status = 200;
  let body = JSON.stringify({ data: [{ id: 'b' }, { id: 'a' }, { id: 'b' }, { id: '' }, { name: 'no id' }, null] });
  const requests = [];
  const base = await serve(t, (req, res) => {
    requests.push([req.method, req.url, req.headers.authorization]);
    res.writeHead(status);
    res.end(body);
  });
  const settings = { ...config, API_BASE_URL: base, API_MODEL: '', API_KEY: 'very-secret' };
  assert.deepEqual(await ApiBrowser.listModels(settings), ['a', 'b']);
  assert.deepEqual(requests[0], ['GET', '/v1/models', 'Bearer very-secret']);
  const fails = async (pattern, overrides) => assert.rejects(ApiBrowser.listModels({ ...settings, ...overrides }),
    error => pattern.test(error.message) && !error.message.includes('secret'));
  for (const code of [401, 403]) { status = code; await fails(new RegExp(`rejected the key \\(HTTP ${code}\\)`)); }
  status = 500; await fails(/HTTP 500/);
  status = 200; body = 'very-secret not json'; await fails(/invalid JSON/);
  body = '{"models":[]}'; await fails(/unexpected model list/);
  await fails(/Could not reach/, { API_BASE_URL: 'http://127.0.0.1:1/v1' });
  await fails(/Could not reach/, { API_KEY: 'very-secret-\u0451' });
  await fails(/API key/, { API_KEY: '' });
  await fails(/API_BASE_URL/, { API_BASE_URL: 'file:///tmp' });
  const browser = new ApiBrowser({ ...settings, API_MODEL: 'm' });
  await browser.launch();
  await browser.sendMessage('hi');
  status = 401;
  await assert.rejects(browser.waitForResponse(), error => error.apiError === true && /rejected the key \(HTTP 401\)/.test(error.message));
  await browser.close();
});

test('changing the model on the live transport keeps the conversation', async t => {
  const requests = [];
  const base = await serve(t, async (req, res) => {
    let body = '';
    for await (const chunk of req) body += chunk;
    requests.push(JSON.parse(body));
    res.end(JSON.stringify({ choices: [{ message: { content: 'ok' } }] }));
  });
  profiles.saveActive({ PROVIDER: 'api', API_BASE_URL: base, API_MODEL: 'first', API_KEY: 'key' });
  t.after(() => profiles.saveActive({ PROVIDER: 'browser', API_MODEL: '', API_KEY: '' }));
  const browser = new ApiBrowser(profiles.runtime(profiles.activeName()));
  await browser.launch();
  const agent = new Agent({ browser });
  await browser.sendMessage('one');
  await browser.waitForResponse();
  profiles.saveActive({ API_MODEL: 'second' });
  agent.refreshRuntimeSettings();
  await browser.sendMessage('two');
  await browser.waitForResponse();
  assert.equal(requests[1].model, 'second');
  assert.deepEqual(requests[1].messages.map(m => m.content), ['one', 'ok', 'two']);
  await browser.close();
});

test('listModels drops models whose endpoints do not include chat completions', async t => {
  const data = [
    { id: 'chat', endpoints: ['/chat/completions'] },
    { id: 'video', endpoints: ['/video/generate'] },
    { id: 'mixed', endpoints: ['/images/generate', '/chat/completions'] },
    { id: 'missing' },
    { id: 'empty', endpoints: [] },
    { id: 'objects', endpoints: [{ provider: 'x' }] },
    { id: 'partly', endpoints: ['/audio', 1] },
    { id: 'shape', endpoints: '/video/generate' },
  ];
  const base = await serve(t, (_req, res) => res.end(JSON.stringify({ data })));
  assert.deepEqual(await ApiBrowser.listModels({ ...config, API_BASE_URL: base, API_KEY: 'key' }),
    ['chat', 'empty', 'missing', 'mixed', 'objects', 'partly', 'shape']);
});

test('HTTP errors carry the provider message, sanitized', async t => {
  let status, body, drop = false;
  const base = await serve(t, (_req, res) => {
    res.writeHead(status, drop ? { 'Content-Length': '100' } : {});
    if (drop) { res.write('{"error":'); setImmediate(() => res.destroy()); return; }
    res.end(body);
  });
  const key = 'very-secret-key';
  const browser = new ApiBrowser({ ...config, API_BASE_URL: base, API_MODEL: 'model', API_KEY: key });
  await browser.launch();
  await browser.sendMessage('test');
  const failure = async (code, payload) => {
    status = code;
    body = typeof payload === 'string' ? payload : JSON.stringify(payload);
    return browser.waitForResponse().then(() => assert.fail('expected an error'), error => error);
  };

  let error = await failure(429, { error: { message: 'free queue full.' } });
  assert.equal(error.message, 'API rate limit reached: free queue full.');
  assert.equal(error.code, 'RATE_LIMIT');
  error = await failure(503, { error: 'maintenance' });
  assert.equal(error.message, 'API provider unavailable (HTTP 503): maintenance.');
  assert.equal(error.code, 'SERVICE_UNAVAILABLE');
  error = await failure(400, { error: { message: ' bad\r\n\tmodel\u0000\u001b name ' } });
  assert.equal(error.message, 'API request failed (HTTP 400): bad model name.');
  assert.equal(error.apiError, true);

  error = await failure(400, { error: { message: 'x'.repeat(190) + key + 'y'.repeat(50) } });
  assert.equal(error.message, `API request failed (HTTP 400): ${'x'.repeat(190)}***${'y'.repeat(7)}.`);

  for (const payload of ['not json', 'null', {}, { error: { message: 5 } }, { error: { message: '  ' } }]) {
    assert.equal((await failure(429, payload)).message, 'API rate limit reached.');
    assert.equal((await failure(502, payload)).message, 'API provider unavailable (HTTP 502).');
    assert.equal((await failure(500, payload)).message, 'API request failed (HTTP 500).');
  }
  for (const code of [401, 403]) {
    assert.equal((await failure(code, { error: { message: 'echo' } })).message, `The API provider rejected the key (HTTP ${code}).`);
  }

  drop = true;
  error = await failure(429, '');
  assert.equal(error.message, 'API rate limit reached.');
  assert.equal(error.code, 'RATE_LIMIT');
  error = await failure(400, '');
  assert.equal(error.apiError, true);
  await browser.close();
});

test('reading an error body obeys the timeout and cancellation', async t => {
  const base = await serve(t, (_req, res) => { res.writeHead(429); res.write('{'); });
  const browser = new ApiBrowser({ ...config, API_BASE_URL: base, API_MODEL: 'model', API_KEY: 'key', RESPONSE_TIMEOUT: 200 });
  await browser.launch();
  await browser.sendMessage('test');
  await assert.rejects(browser.waitForResponse(), { code: 'RESPONSE_TIMEOUT' });
  const controller = new AbortController();
  const pending = browser.waitForResponse(true, { signal: controller.signal });
  setTimeout(() => controller.abort(), 50);
  await assert.rejects(pending, { name: 'AbortError' });
  await browser.close();
});
