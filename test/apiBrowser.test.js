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
  assert.match(requests[1].body.messages[2].content, new RegExp(`${config.RESULT_TAG} list_directory`));
  assert.equal(await agent.run('Follow up'), 'Finished.');
  assert.equal(requests[2].body.messages.length, 5);
  await browser.close();
});

test('API requests preserve rate-limit, timeout and cancellation behavior', async t => {
  let mode = 'limit';
  const base = await serve(t, (req, res) => {
    if (mode === 'limit') { res.writeHead(429); res.end('secret provider detail'); }
  });
  const browser = new ApiBrowser({ ...config, API_BASE_URL: base, API_MODEL: 'model', API_KEY: 'key', RESPONSE_TIMEOUT: 2000 });
  await browser.launch();
  await browser.sendMessage('test');
  await assert.rejects(browser.waitForResponse(), error => error.code === 'RATE_LIMIT' && !error.message.includes('secret'));
  mode = 'hang';
  browser.config.RESPONSE_TIMEOUT = 50;
  await assert.rejects(browser.waitForResponse(), { code: 'RESPONSE_TIMEOUT' });
  browser.config.RESPONSE_TIMEOUT = 2000;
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

const sse = (res, ...parts) => {
  res.writeHead(200, { 'Content-Type': 'text/event-stream; charset=utf-8' });
  for (const part of parts) res.write(part);
};
const chunk = (delta, finish_reason = null, extra = {}) =>
  `data: ${JSON.stringify({ choices: [{ delta, finish_reason }], ...extra })}\n\n`;
const DONE = 'data: [DONE]\n\n';
const interrupted = { code: 'SERVICE_UNAVAILABLE', message: 'The API provider interrupted the response.' };

async function apiChat(t, handler, overrides = {}) {
  const base = await serve(t, handler);
  const browser = new ApiBrowser({ ...config, API_BASE_URL: base, API_MODEL: 'model', API_KEY: 'very-secret-key', ...overrides });
  await browser.launch();
  await browser.sendMessage('test');
  return browser;
}

test('streamed replies survive arbitrary network splits', async t => {
  const usage = { prompt_tokens: 3, completion_tokens: 2 };
  const text = [
    ': keep-alive\n\n',
    'event: message\r\n',
    chunk({ role: 'assistant', content: '' }).replaceAll('\n', '\r\n'),
    chunk({ reasoning_content: 'думаю' }),
    chunk({ content: 'Привет, ' }, null, { usage: null }),
    chunk({ tool_calls: [{ index: 0, id: 'a', type: 'function', function: { name: 'read', arguments: '' } }] }),
    chunk({ tool_calls: [{ index: 0, function: { arguments: '{}' } }] }),
    chunk({ content: 'мир' }).replaceAll('\n', '\r\n'),
    chunk({}, 'stop'),
    `data: ${JSON.stringify({ choices: [], usage })}`,
  ].join('');
  const bytes = Buffer.from(text);
  const requests = [];
  const browser = await apiChat(t, async (req, res) => {
    let body = '';
    for await (const part of req) body += part;
    requests.push(JSON.parse(body));
    sse(res);
    for (let i = 0; i < bytes.length; i += 7) {
      res.write(bytes.subarray(i, i + 7));
      await new Promise(resolve => setImmediate(resolve));
    }
    res.end();
  });
  assert.equal(await browser.waitForResponse(), 'Привет, мир');
  assert.deepEqual(browser.usage, usage);
  assert.deepEqual(Object.keys(requests[0]).sort(), ['messages', 'model', 'stream']);
  assert.equal(requests[0].stream, true);
  await browser.sendMessage('again');
  await browser.waitForResponse();
  assert.deepEqual(requests[1].messages, [
    { role: 'user', content: 'test' }, { role: 'assistant', content: 'Привет, мир' }, { role: 'user', content: 'again' },
  ]);
  await browser.newChat();
  assert.equal(browser.usage, null);
  browser.usage = usage;
  await browser.close();
  assert.equal(browser.usage, null);
});

test('[DONE] ends the stream without a finish_reason or a closed connection', async t => {
  const browser = await apiChat(t, (_req, res) => sse(res, chunk({ content: 'ok' }), DONE), { RESPONSE_TIMEOUT: 2000 });
  assert.equal(await browser.waitForResponse(), 'ok');
  assert.equal(browser.usage, null);
  await browser.close();
});

test('the stream timeout counts inactivity, and keep-alives are not activity', async t => {
  let mode = 'text';
  const browser = await apiChat(t, (_req, res) => {
    sse(res);
    let sent = 0;
    const timer = setInterval(() => {
      if (mode !== 'text') return res.write(mode === 'comment' ? ': keep-alive\n\n' : chunk({ content: '', reasoning_content: null }));
      res.write(chunk(sent % 2 ? { reasoning_content: 'r' } : { tool_calls: [{ index: 0, function: { arguments: 'a' } }] }));
      if (++sent === 19) res.end(chunk({ content: 'done' }, 'stop'));
    }, 50);
    res.on('close', () => clearInterval(timer));
  }, { RESPONSE_TIMEOUT: 600 });
  assert.equal(await browser.waitForResponse(), 'done');
  await browser.sendMessage('more');
  for (mode of ['comment', 'empty']) {
    await assert.rejects(browser.waitForResponse(), { code: 'RESPONSE_TIMEOUT' });
  }
  await browser.close();
});

test('a broken or cancelled stream leaves the history without an assistant message', async t => {
  let mode;
  const browser = await apiChat(t, (_req, res) => {
    sse(res, chunk({ content: 'half' }));
    if (mode === 'end') res.end();
    if (mode === 'destroy') setTimeout(() => res.destroy(), 20);
  });
  for (mode of ['end', 'destroy']) await assert.rejects(browser.waitForResponse(), interrupted);
  mode = 'hang';
  const controller = new AbortController();
  const pending = browser.waitForResponse(true, { signal: controller.signal });
  setTimeout(() => controller.abort(), 50);
  await assert.rejects(pending, { name: 'AbortError' });
  assert.deepEqual(browser.messages, [{ role: 'user', content: 'test' }]);
  await browser.close();
});

test('errors inside a stream are sanitized provider errors', async t => {
  let line;
  const browser = await apiChat(t, (_req, res) => sse(res, chunk({ content: 'half' }), line));
  line = `data: ${JSON.stringify({ error: { message: 'bad\r\n very-secret-key' } })}\n\n`;
  await assert.rejects(browser.waitForResponse(), { apiError: true, message: 'The API provider reported an error: bad ***.' });
  line = 'data: very-secret-key{\n\n';
  await assert.rejects(browser.waitForResponse(), { apiError: true, message: 'API returned invalid JSON.' });
  assert.equal(browser.messages.length, 1);
  await browser.close();
});

test('finish_reason is handled the same for streamed and plain replies', async t => {
  const logger = require('../src/logger');
  const warn = t.mock.method(logger, 'warn', () => {});
  let stream, reason, content;
  const browser = await apiChat(t, (_req, res) => {
    if (stream) { sse(res, chunk({ content }, reason), DONE); return; }
    res.end(JSON.stringify({ choices: [{ message: { content }, finish_reason: reason }], usage: { total_tokens: 1 } }));
  });
  for (stream of [true, false]) {
    content = 'partial';
    for (reason of ['insufficient_system_resource', 'aborted']) await assert.rejects(browser.waitForResponse(), interrupted);
    content = '';
    reason = 'length';
    await assert.rejects(browser.waitForResponse(), { apiError: true, message: 'The reply hit the output limit before any text.' });
    reason = 'stop';
    await assert.rejects(browser.waitForResponse(), { apiError: true, message: 'API returned no text response.' });
    assert.equal(browser.messages.at(-1).role, 'user');
    const before = warn.mock.callCount();
    content = 'partial';
    reason = 'length';
    assert.equal(await browser.waitForResponse(), 'partial');
    assert.equal(warn.mock.callCount(), before + 1);
    await browser.sendMessage('next');
  }
  assert.deepEqual(browser.usage, { total_tokens: 1 });
  await browser.close();
});

test('an empty balance is reported plainly', async t => {
  const browser = await apiChat(t, (_req, res) => { res.writeHead(402); res.end('{"error":{"message":"Insufficient Balance"}}'); });
  await assert.rejects(browser.waitForResponse(), {
    apiError: true, message: 'The API account has run out of balance (HTTP 402). Top it up with the provider.',
  });
  await browser.close();
});

// ── Native tool calls: only for https://api.deepseek.com ────────────────────

const DEEPSEEK = 'https://api.deepseek.com';
const native = { PROVIDER: 'api', API_BASE_URL: DEEPSEEK, API_MODEL: 'deepseek-model', API_KEY: 'key', RESPONSE_TIMEOUT: 1000, SUBAGENT_RETRIES: 0 };
const toolCall = (index, id, name, args) => ({ index, id, type: 'function', function: { name, arguments: args } });
const calls = (...list) => chunk({ reasoning_content: 'plan' }) + chunk({ tool_calls: list }, 'tool_calls') + DONE;
const final = (text, extra) => chunk({ reasoning_content: 'sure' }) + chunk({ content: text }, 'stop', extra) + DONE;

// Every request ever sent must answer each tool call at once and in order.
function assertAnswered(bodies) {
  for (const { messages } of bodies) {
    let open = [];
    for (const m of messages) {
      if (m.role === 'tool') { assert.equal(m.tool_call_id, open.shift()); continue; }
      assert.deepEqual(open, [], 'unanswered tool call');
      if (m.role === 'assistant') assert.equal(typeof m.reasoning_content, 'string');
      open = (m.tool_calls || []).map(call => call.id);
    }
    assert.deepEqual(open, [], 'unanswered tool call');
  }
}

// An agent on the real DeepSeek URL, with fetch redirected to a local server that plays `replies`.
async function deepseekAgent(t, replies, { tools = {}, ...overrides } = {}) {
  const bodies = [];
  const base = await serve(t, async (req, res) => {
    let body = '';
    for await (const part of req) body += part;
    bodies.push(JSON.parse(body));
    sse(res);
    res.end(replies[bodies.length - 1] ?? final('Out of replies.'));
  });
  const real = globalThis.fetch;
  globalThis.fetch = (url, init) => real(String(url).replace(DEEPSEEK + '/', base), init);
  t.after(() => { globalThis.fetch = real; });
  const ran = [];
  const { TOOLS, registerTool } = require('../src/tools');
  for (const name of ['probe_one', 'probe_two']) {
    registerTool(name, {
      description: 'probe', parameters: { value: { type: 'string' } },
      execute: async args => { ran.push([name, args]); return tools[name] ? tools[name](agent, args) : `${name} got ${args.value}`; },
    });
    t.after(() => { delete TOOLS[name]; });
  }
  const settings = { ...config, ...native, WORKING_DIR: home, ...overrides };
  const browser = new ApiBrowser(settings);
  await browser.launch();
  const agent = new Agent({ runtimeConfig: settings, browser });
  t.after(() => browser.close());
  return { agent, browser, bodies, ran };
}

test('native tool calls run in order and keep the history DeepSeek requires', async t => {
  const { agent, bodies, ran } = await deepseekAgent(t, [
    chunk({ reasoning_content: 'plan' }) + chunk({ content: 'Looking.' })
      + chunk({ tool_calls: [toolCall(0, 'a', 'probe_one', '{"val'), toolCall(1, 'b', 'probe_two', '')] })
      + chunk({ tool_calls: [{ index: 1, function: { arguments: '{"value":"```2"}' } }, { index: 0, function: { arguments: 'ue":"1"}' } }] }, 'tool_calls')
      + DONE,
    final('All done.'),
    final('Still here.'),
  ]);
  assert.equal(await agent.run('Probe twice'), 'All done.');
  assert.deepEqual(ran, [['probe_one', { value: '1' }], ['probe_two', { value: '```2' }]]);
  assert.ok(bodies[0].tools.some(tool => tool.function.name === 'probe_one'));
  assert.equal(bodies[0].tool_choice, undefined);
  const [, assistant, first, second, ...rest] = bodies[1].messages;
  assert.equal(assistant.reasoning_content, 'plan');
  assert.equal(assistant.content, 'Looking.');
  assert.deepEqual(assistant.tool_calls[0], { id: 'a', type: 'function', function: { name: 'probe_one', arguments: '{"value":"1"}' } });
  assert.deepEqual([first, second], [
    { role: 'tool', tool_call_id: 'a', content: 'probe_one got 1' },
    { role: 'tool', tool_call_id: 'b', content: 'probe_two got ```2' },
  ]);
  assert.deepEqual(rest, []);
  assert.match(agent.localSummary('Probe twice'), /probe_one\(1\) -> probe_one got 1[\s\S]*probe_two/);
  assert.equal(await agent.run('Follow up'), 'Still here.');
  assert.deepEqual(bodies[2].messages.slice(0, 4), bodies[1].messages);
  assert.deepEqual(bodies[2].messages[4], { role: 'assistant', content: 'All done.', reasoning_content: 'sure' });
  assertAnswered(bodies);
});

test('invalid tool arguments go back to the model as an error', async t => {
  const { agent, bodies, ran } = await deepseekAgent(t, [
    calls(toolCall(2, 'a', 'probe_one', '{"value":'), toolCall(3, 'b', 'probe_two', '')),
    final('Recovered.'),
  ]);
  assert.equal(await agent.run('Probe'), 'Recovered.');
  assert.deepEqual(ran, []);
  const [, assistant, first, second] = bodies[1].messages;
  assert.equal(assistant.content, '');
  assert.equal(assistant.tool_calls[1].function.arguments, '{}');
  assert.match(first.content, /^Error: "args" for probe_one must be a JSON object/);
  assert.match(second.content, /^Not run:/);
  assertAnswered(bodies);
});

test('a message typed while tools run follows their results', async t => {
  const { agent, bodies } = await deepseekAgent(t, [
    calls(toolCall(0, 'a', 'probe_one', '{}'), toolCall(1, 'b', 'probe_two', '{}')),
    final('Both done.'),
  ], { tools: { probe_one: agent => { agent.queue('also do B'); return ''; } } });
  assert.equal(await agent.run('Probe'), 'Both done.');
  assert.deepEqual(bodies[1].messages.map(m => m.role), ['user', 'assistant', 'tool', 'tool', 'user']);
  assert.equal(bodies[1].messages[2].content, '(no output)');
  assert.match(bodies[1].messages[4].content, /^MESSAGE FROM THE USER[^\n]*\nalso do B$/);
  assertAnswered(bodies);
});

test('calls left open by a stop are answered before the next task', async t => {
  const { agent, bodies, ran } = await deepseekAgent(t, [
    calls(toolCall(0, 'a', 'probe_one', '{}'), toolCall(1, 'b', 'probe_two', '{}')),
    final('New task done.'),
  ], { tools: { probe_one: agent => { agent.stop(); return 'stopping'; } } });
  assert.equal(await agent.run('Probe'), 'Stopped by user.');
  assert.equal(ran.length, 1);
  assert.equal(await agent.run('New task'), 'New task done.');
  const [, , first, second, user] = bodies[1].messages;
  assert.match(first.content, /not recorded/);
  assert.match(second.content, /not recorded/);
  assert.match(user.content, /New task/);
  assertAnswered(bodies);
});

test('context rollover answers open calls and carries the real results over', async t => {
  const { agent, bodies } = await deepseekAgent(t, [
    chunk({ tool_calls: [toolCall(0, 'a', 'probe_one', '{"value":"roll"}'), toolCall(1, 'b', 'probe_two', '{}')] }, 'tool_calls', { usage: { total_tokens: 95_000 } }) + DONE,
    final('Summary: the probe ran, the remaining step is to report the outcome to the user.'),
    final('Reported.'),
  ], { CONTEXT_LIMIT: 100_000, tools: { probe_two: () => { throw new Error('probe broke'); } } });
  assert.equal(await agent.run('Probe'), 'Reported.');
  const summary = bodies[1].messages;
  assert.deepEqual(summary.map(m => m.role), ['user', 'assistant', 'tool', 'tool', 'user']);
  assert.equal(summary[2].content, 'Finished. The result is delivered to the next chat.');
  assert.equal(summary[3].content, 'Failed. The error is delivered to the next chat.');
  assert.match(summary[4].content, /CONTEXT HANDOFF/);
  assert.equal(bodies[2].messages.length, 1);
  assert.match(bodies[2].messages[0].content, /probe_one got roll[^]*probe broke/);
  assertAnswered(bodies);
});

test('another host gets no tools, reasoning or tool messages', async t => {
  const bodies = [];
  const browser = await apiChat(t, async (req, res) => {
    let body = '';
    for await (const part of req) body += part;
    bodies.push(JSON.parse(body));
    sse(res, chunk({ reasoning_content: 'why' }), chunk({ tool_calls: [toolCall(0, 'a', 'probe', '{}')] }), chunk({ content: 'text' }, 'stop'), DONE);
    res.end();
  }, { PROVIDER: 'api' });
  assert.equal(await browser.waitForResponse(), 'text');
  assert.deepEqual(browser.toolCalls, []);
  await browser.sendMessage('next', { results: [{ result: 'x' }], note: 'n' });
  await browser.waitForResponse();
  assert.deepEqual(bodies[1], {
    model: 'model', stream: true,
    messages: [{ role: 'user', content: 'test' }, { role: 'assistant', content: 'text' }, { role: 'user', content: 'next' }],
  });
  await browser.close();
});

test('native calls from a plain JSON reply are exposed and rendered; errors are marked', async t => {
  const { browser, bodies } = await deepseekAgent(t, []);
  globalThis.fetch = async (_url, init) => {
    bodies.push(JSON.parse(init.body));
    return Response.json({ choices: [{ finish_reason: 'tool_calls', message: { content: null, tool_calls: [toolCall(0, 'a', 'probe_one', '{"value":"v"}')] } }] });
  };
  await browser.sendMessage('go');
  const text = await browser.waitForResponse();
  assert.equal(text, '```tool_call\n{"name":"probe_one","args":{"value":"v"}}\n```');
  assert.deepEqual(browser.toolCalls, [{ name: 'probe_one', args: { value: 'v' } }]);
  assert.equal(await browser.waitForResponse(false), text);
  assert.equal(browser.toolCalls.length, 1);
  await browser.sendMessage('ignored', { results: [{ result: 'boom', isError: true }], note: '' });
  assert.deepEqual(browser.toolCalls, []);
  assert.deepEqual(bodies[0].messages, [{ role: 'user', content: 'go' }]);
  assert.deepEqual(browser.messages.at(-1), { role: 'tool', tool_call_id: 'a', content: 'ERROR: boom' });
  await browser.waitForResponse();
  assertAnswered(bodies);
  await browser.newChat();
  assert.deepEqual(browser.toolCalls, []);
});

test('the official DeepSeek API is recognised by host and gets its 1M context', () => {
  const { DEFAULT_CONTEXT_LIMIT, isDeepSeekApi, contextLimit } = require('../src/deepseekApi');
  assert.equal(config.CONTEXT_LIMIT, DEFAULT_CONTEXT_LIMIT);
  assert.equal(isDeepSeekApi(native), true);
  assert.equal(isDeepSeekApi({ ...native, API_BASE_URL: DEEPSEEK + '/v1/' }), true);
  for (const other of [{ PROVIDER: 'browser' }, { API_BASE_URL: 'https://api.deepseek.com.evil.test' }, { API_BASE_URL: 'https://example.com/api.deepseek.com' }, { API_BASE_URL: 'nonsense' }]) {
    assert.equal(isDeepSeekApi({ ...native, ...other }), false);
  }
  assert.equal(contextLimit({ ...native, CONTEXT_LIMIT: 256_000 }), 1_048_576);
  assert.equal(contextLimit({ ...native, CONTEXT_LIMIT: 100_000 }), 100_000);
  assert.equal(contextLimit({ ...native, PROVIDER: 'browser', CONTEXT_LIMIT: 256_000 }), 256_000);
});

test('tool schemas are valid function definitions', t => {
  const { TOOLS, registerTool, getToolSchemas } = require('../src/tools');
  const logger = require('../src/logger');
  const warn = t.mock.method(logger, 'warn', () => {});
  const long = 'x'.repeat(129);
  registerTool('mcp__s__mixed', { description: 'm', parameters: { a: { type: 'any' }, b: { type: 'string|null' }, c: {}, d: { type: 'array|null' } } });
  registerTool(long, { description: 'l', parameters: {} });
  t.after(() => { delete TOOLS.mcp__s__mixed; delete TOOLS[long]; });
  const schemas = getToolSchemas();
  getToolSchemas();
  assert.equal(warn.mock.callCount(), 1);
  const names = schemas.map(s => s.function.name);
  assert.equal(new Set(names).size, names.length);
  assert.deepEqual(names, Object.keys(TOOLS).filter(name => name !== long));
  for (const { type, function: fn } of schemas) {
    assert.equal(type, 'function');
    assert.match(fn.name, /^[\w-]{1,128}$/);
    assert.equal(typeof fn.description, 'string');
    assert.equal(fn.parameters.type, 'object');
    const required = Object.entries(TOOLS[fn.name].parameters || {}).filter(([, p]) => p.required).map(([key]) => key);
    assert.deepEqual(fn.parameters.required, required.length ? required : undefined);
    for (const p of Object.values(fn.parameters.properties)) {
      if ([].concat(p.type).includes('array')) assert.deepEqual(p.items, {});
    }
  }
  const mixed = schemas.find(s => s.function.name === 'mcp__s__mixed').function.parameters;
  assert.deepEqual(mixed, { type: 'object', properties: { a: {}, b: { type: ['string', 'null'] }, c: {}, d: { type: ['array', 'null'], items: {} } } });
});

test('measured usage drives the context estimate', () => {
  const { ConversationManager } = require('../src/prompt');
  const c = new ConversationManager();
  c.buildFollowUpMessage('a'.repeat(300));
  const rough = c.estimatedTokens;
  for (const bad of [undefined, null, 0, -1, 1.5, '10']) c.noteUsage(bad);
  assert.equal(c.estimatedTokens, rough);
  c.noteUsage(5000);
  assert.equal(c.estimatedTokens, 5000);
  c.addAssistantMessage('b'.repeat(31));
  assert.equal(c.estimatedTokens, 5011);
  c.popLastMessage();
  c.popLastMessage();
  assert.equal(c.estimatedTokens, 5000);
});
