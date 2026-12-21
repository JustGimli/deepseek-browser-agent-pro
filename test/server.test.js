'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const http = require('node:http');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const home = fs.mkdtempSync(path.join(os.tmpdir(), 'dsa-srv-'));
process.env.HOME = process.env.USERPROFILE = home;
const config = require('../src/config');
const server = require('../src/server');
const { emit } = require('../src/events');
const snapshot = { ...config };

test('stale Chromium panel locks are removed without touching a live instance', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'dsa-panel-lock-'));
  for (const name of ['SingletonLock', 'SingletonCookie', 'SingletonSocket']) fs.symlinkSync(name === 'SingletonLock' ? 'jg-99999999' : 'stale', path.join(dir, name));
  assert.equal(server.clearStaleChromiumLocks(dir), true);
  for (const name of ['SingletonLock', 'SingletonCookie', 'SingletonSocket']) assert.throws(() => fs.readlinkSync(path.join(dir, name)), /ENOENT/);

  fs.symlinkSync(`jg-${process.pid}`, path.join(dir, 'SingletonLock'));
  assert.equal(server.clearStaleChromiumLocks(dir), false);
  assert.equal(fs.readlinkSync(path.join(dir, 'SingletonLock')), `jg-${process.pid}`);
  fs.rmSync(dir, { recursive: true, force: true });
});

test('panel reopen falls back to the system browser when Chromium exits immediately', async () => {
  if (process.platform !== 'linux') return;
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'dsa-panel-reopen-'));
  const chromium = path.join(dir, 'chromium');
  const marker = path.join(dir, 'opened');
  fs.writeFileSync(chromium, '#!/bin/sh\nexit 1\n', { mode: 0o755 });
  fs.writeFileSync(path.join(dir, 'xdg-open'), '#!/bin/sh\n: > "$DSA_TEST_MARKER"\n', { mode: 0o755 });
  const playwright = require('playwright');
  const executablePath = playwright.chromium.executablePath;
  const env = { PATH: process.env.PATH, DSA_TEST_MARKER: process.env.DSA_TEST_MARKER };
  playwright.chromium.executablePath = () => chromium;
  process.env.PATH = `${dir}:${process.env.PATH}`;
  process.env.DSA_TEST_MARKER = marker;
  try {
    assert.equal(server.openAppWindow(() => 'http://127.0.0.1:1/', undefined, { reopen: true }), true);
    for (let i = 0; i < 50 && !fs.existsSync(marker); i++) await new Promise(resolve => setTimeout(resolve, 10));
    assert.equal(fs.existsSync(marker), true);
  } finally {
    playwright.chromium.executablePath = executablePath;
    process.env.PATH = env.PATH;
    if (env.DSA_TEST_MARKER === undefined) delete process.env.DSA_TEST_MARKER;
    else process.env.DSA_TEST_MARKER = env.DSA_TEST_MARKER;
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

function fakeAgent() {
  const calls = [];
  return {
    calls, busy: false,
    run: async text => { calls.push(['run', text]); },
    queue: text => calls.push(['queue', text]),
    stop: () => calls.push(['stop']),
    continue: async () => { calls.push(['continue']); },
    newChat: async () => { calls.push(['newChat']); },
    resume: async i => { calls.push(['resume', i]); },
    getHistory: () => [{ title: 't' }],
    restartBrowser: async () => { calls.push(['restart']); },
    publishStatus: () => {},
    setWorkingDir: async d => { calls.push(['setWorkingDir', d]); config.WORKING_DIR = d; return d; },
  };
}

const SECRET = 'ab'.repeat(24);
let panel, agent;
test.before(async () => { agent = fakeAgent(); panel = await server.start(agent, { port: 7790, open: false, instanceSecret: SECRET }); });
test.after(async () => { await panel.close(); Object.assign(config, snapshot); fs.rmSync(home, { recursive: true, force: true }); });

function call(method, url, { token = panel.token, host, body, headers = {} } = {}) {
  return new Promise((resolve, reject) => {
    const data = body === undefined ? undefined : (typeof body === 'string' ? body : JSON.stringify(body));
    const req = http.request({
      host: '127.0.0.1', port: panel.port, path: url, method,
      headers: { Host: host || `127.0.0.1:${panel.port}`, ...(token && { 'X-Panel-Token': token }), ...(data && { 'Content-Type': 'application/json' }), ...headers },
    }, res => {
      let text = '';
      res.on('data', c => { text += c; });
      res.on('end', () => resolve({ status: res.statusCode, headers: res.headers, text, json: () => JSON.parse(text) }));
    });
    req.on('error', reject);
    if (data) req.write(data);
    req.end();
  });
}

test('binds to loopback; url carries a bootstrap code, never the token', () => {
  assert.match(panel.url, new RegExp(`^http://127\\.0\\.0\\.1:${panel.port}/#code=[0-9a-f]{48}$`));
  assert.ok(!panel.url.includes(panel.token));
});

test('bootstrap code is single-use, expires after 120 s, needs a good Host/Origin', async () => {
  const code = panel.url.split('#code=')[1];
  const post = (c, extra) => call('POST', '/api/bootstrap', { token: null, body: { code: c }, ...extra });
  assert.equal((await post(code, { host: 'evil.example:80' })).status, 403);
  assert.equal((await post(code, { headers: { Origin: 'http://evil.example' } })).status, 403);
  const first = await post(code);
  assert.equal(first.status, 200);
  assert.equal(first.json().token, panel.token);
  assert.equal((await post(code)).status, 401, 'second use');
  assert.equal((await post('nope')).status, 401);
  assert.equal((await post(undefined)).status, 401);
  const late = panel.newUrl().split('#code=')[1];
  const realNow = Date.now;
  Date.now = () => realNow() + 121_000;
  try { assert.equal((await post(late)).status, 401, 'expired'); } finally { Date.now = realNow; }
  assert.equal((await post(panel.newUrl().split('#code=')[1])).status, 200, 'fresh code on demand');
});

test('api requires the token; wrong or missing token is 401', async () => {
  assert.equal((await call('GET', '/api/settings', { token: null })).status, 401);
  assert.equal((await call('GET', '/api/settings', { token: 'nope' })).status, 401);
  assert.equal((await call('GET', `/api/settings?token=${panel.token}`, { token: null })).status, 401, 'query token only works for /api/events');
  const ok = await call('GET', '/api/settings');
  assert.equal(ok.status, 200);
  const body = ok.json();
  assert.ok(body.schema.length && 'HEADLESS' in body.values);
});

test('foreign Host headers are rejected (DNS rebinding), localhost is accepted', async () => {
  assert.equal((await call('GET', '/api/settings', { host: 'evil.example:80' })).status, 403);
  assert.equal((await call('GET', '/api/settings', { host: `127.0.0.1` })).status, 403);
  assert.equal((await call('GET', '/', { host: 'evil.example' })).status, 403);
  assert.equal((await call('GET', '/api/settings', { host: `localhost:${panel.port}` })).status, 200);
});

test('settings validation: unknown keys, bad types and good values', async () => {
  const put = values => call('PUT', '/api/settings', { body: { values } });
  assert.equal((await put({ NOPE: 1 })).status, 400);
  assert.equal((await put({ MAX_ITERATIONS: 'many' })).status, 400);
  assert.equal((await put({ PROXY: 'garbage' })).status, 400);
  const ok = await put({ MAX_ITERATIONS: 33, EXTRA_INSTRUCTIONS: 'be brief' });
  assert.equal(ok.status, 200);
  assert.equal(config.MAX_ITERATIONS, 33);
  assert.equal(ok.json().values.EXTRA_INSTRUCTIONS, 'be brief');
  const stored = (await call('GET', '/api/profiles')).json().profiles[0].settings;
  assert.deepEqual(stored, { MAX_ITERATIONS: 33, EXTRA_INSTRUCTIONS: 'be brief' });
});

test('HEADLESS / PROXY change relaunches the browser, but only when idle', async () => {
  agent.busy = true;
  assert.equal((await call('PUT', '/api/settings', { body: { values: { HEADLESS: !config.HEADLESS } } })).status, 409);
  agent.busy = false;
  const r = await call('PUT', '/api/settings', { body: { values: { PROXY: 'http://127.0.0.1:3128' } } });
  assert.equal(r.status, 200);
  assert.equal(r.json().relaunching, true);
  await new Promise(r => setTimeout(r, 20));
  assert.ok(agent.calls.some(c => c[0] === 'restart'));
});

test('body limit and JSON-only', async () => {
  const big = await call('POST', '/api/task', { body: JSON.stringify({ text: 'x'.repeat(1024 * 1024 + 10) }) });
  assert.equal(big.status, 413);
  assert.equal((await call('POST', '/api/task', { body: 'not json' })).status, 400);
  assert.equal((await call('POST', '/api/task', { body: 'text=1', headers: { 'Content-Type': 'text/plain' } })).status, 415);
});

test('task is started when idle and queued when busy', async () => {
  agent.calls.length = 0;
  assert.deepEqual((await call('POST', '/api/task', { body: { text: 'do it' } })).json(), { queued: false });
  agent.busy = true;
  assert.deepEqual((await call('POST', '/api/task', { body: { text: 'also this' } })).json(), { queued: true });
  assert.equal((await call('POST', '/api/new-chat')).status, 409);
  assert.equal((await call('POST', '/api/task', { body: { text: '  ' } })).status, 400);
  agent.busy = false;
  assert.deepEqual(agent.calls.slice(0, 2), [['run', 'do it'], ['queue', 'also this']]);
  assert.equal((await call('POST', '/api/resume', { body: { index: -1 } })).status, 400);
  assert.equal((await call('POST', '/api/resume', { body: { index: 0 } })).status, 200);
  assert.deepEqual((await call('GET', '/api/history')).json(), [{ title: 't' }]);
});

test('static files: served, content-typed, no traversal', async () => {
  const idx = await call('GET', '/', { token: null });
  assert.match(idx.headers['content-type'], /text\/html/);
  for (const bad of ['/../package.json', '/..%2Fpackage.json', '/%2e%2e/package.json', '/..%5Cpackage.json', '/app.js%00.css', '/nope.js']) {
    assert.ok([400, 403, 404].includes((await call('GET', bad, { token: null })).status), bad);
  }
});

test('profiles REST: create, edit, activate, delete', async () => {
  assert.equal((await call('POST', '/api/profiles', { body: { name: 'two', settings: { MAX_ITERATIONS: 9 } } })).status, 201);
  assert.equal((await call('POST', '/api/profiles', { body: { name: 'two' } })).status, 400);
  assert.equal((await call('PUT', '/api/profiles/two', { body: { settings: { DEBUG: true } } })).status, 200);
  assert.equal((await call('PUT', '/api/profiles/ghost', { body: { settings: {} } })).status, 404);
  assert.equal((await call('POST', '/api/profiles/two/activate')).status, 200);
  await new Promise(r => setTimeout(r, 20));
  assert.equal((await call('GET', '/api/profiles')).json().active, 'two');
  assert.equal((await call('DELETE', '/api/profiles/two')).status, 400, 'active profile');
  assert.equal((await call('POST', '/api/profiles/default/activate')).status, 200);
  await new Promise(r => setTimeout(r, 20));
  assert.equal((await call('DELETE', '/api/profiles/two')).status, 200);
});

test('ask_user: pending ask is answered via POST /api/ask/:id and rejects on abort', async () => {
  const seen = [];
  const { bus } = require('../src/events');
  const on = e => seen.push(e);
  bus.on('event', on);
  const p = server.askUser('main', 'Which?', ['a', 'b'], new AbortController().signal);
  const ask = seen.find(e => e.type === 'ask');
  assert.deepEqual([ask.question, ask.options, ask.agentId], ['Which?', ['a', 'b'], 'main']);
  assert.equal((await call('POST', `/api/ask/${ask.id}`, { body: { answer: 5 } })).status, 400);
  assert.equal((await call('POST', `/api/ask/${ask.id}`, { body: { answer: 'a' } })).status, 200);
  assert.equal(await p, 'a');
  assert.ok(seen.some(e => e.type === 'ask_done' && e.id === ask.id));
  assert.equal((await call('POST', `/api/ask/${ask.id}`, { body: { answer: 'a' } })).status, 404);
  const ctrl = new AbortController();
  const q = server.askUser('main', 'again', undefined, ctrl.signal);
  ctrl.abort();
  await assert.rejects(q, /Stopped/);
  bus.off('event', on);
});

test('SSE: first event is a snapshot, then live bus events', async () => {
  const chunks = [];
  await new Promise((resolve, reject) => {
    const req = http.get({ host: '127.0.0.1', port: panel.port, path: `/api/events?token=${panel.token}`, headers: { Host: `127.0.0.1:${panel.port}` } }, res => {
      assert.match(res.headers['content-type'], /text\/event-stream/);
      res.on('data', c => {
        chunks.push(c.toString());
        const all = chunks.join('');
        if (/"type":"snapshot"/.test(all) && !/hello-sse/.test(all)) emit('log', { agentId: 'main', level: 'info', text: 'hello-sse' });
        if (/hello-sse/.test(all)) { req.destroy(); resolve(); }
      });
    });
    req.on('error', e => (e.code === 'ECONNRESET' ? resolve() : reject(e)));
  });
  const snap = JSON.parse(chunks.join('').split('\n\n')[0].replace(/^data: /, ''));
  assert.equal(snap.type, 'snapshot');
  for (const k of ['agents', 'chats', 'tasks', 'links', 'messages', 'todos', 'asks', 'status', 'settings', 'profiles']) assert.ok(k in snap, k);
  assert.equal(snap.agents[0].id, 'main');
  assert.equal((await call('GET', '/api/events', { token: null })).status, 401);
});

test('login-done reports whether a login was pending', async () => {
  assert.deepEqual((await call('POST', '/api/login-done')).json(), { ok: false });
});

test('cross-origin requests are rejected even with the token', async () => {
  assert.equal((await call('GET', '/api/settings', { headers: { Origin: 'http://evil.example' } })).status, 403);
  assert.equal((await call('GET', '/api/settings', { headers: { Origin: `http://127.0.0.1:${panel.port}` } })).status, 200);
});

test('a reloaded panel gets earlier log lines (capped) in the snapshot, in time order', async () => {
  emit('log', { agentId: 'main', level: 'info', text: 'before-reload' });
  await new Promise(r => setTimeout(r, 5));
  emit('message', { agentId: 'main', role: 'assistant', text: 'msg-after-log' });
  const text = await new Promise((resolve, reject) => {
    const req = http.get({ host: '127.0.0.1', port: panel.port, path: `/api/events?token=${panel.token}`, headers: { Host: `127.0.0.1:${panel.port}` } }, res => {
      let acc = '';
      res.on('data', c => { acc += c; if (acc.includes('\n\n')) { req.destroy(); resolve(acc); } });
    });
    req.on('error', e => (e.code === 'ECONNRESET' ? undefined : reject(e)));
  });
  const snap = JSON.parse(text.split('\n\n')[0].replace(/^data: /, ''));
  const texts = snap.messages.map(m => m.text);
  assert.ok(texts.indexOf('before-reload') >= 0 && texts.indexOf('before-reload') < texts.indexOf('msg-after-log'));
});

test('new-chat holds the browser exclusively: a task arriving meanwhile gets 409', async () => {
  const orig = agent.newChat;
  let release;
  agent.newChat = () => new Promise(r => { release = r; });
  const first = call('POST', '/api/new-chat');
  await new Promise(r => setTimeout(r, 30));
  assert.equal((await call('POST', '/api/task', { body: { text: 'too early' } })).status, 409);
  release();
  assert.equal((await first).status, 200);
  agent.newChat = orig;
  assert.equal((await call('POST', '/api/task', { body: { text: 'now fine' } })).status, 200);
});

test('editing the active profile relaunches on PROXY change and is refused while busy', async () => {
  agent.calls.length = 0;
  agent.busy = true;
  assert.equal((await call('PUT', '/api/profiles/default', { body: { settings: { DEBUG: true } } })).status, 409);
  agent.busy = false;
  assert.equal((await call('PUT', '/api/profiles/default', { body: { settings: { DEBUG: true, PROXY: 'http://127.0.0.1:3129' } } })).status, 200);
  await new Promise(r => setTimeout(r, 20));
  assert.equal(config.PROXY, 'http://127.0.0.1:3129');
  assert.ok(agent.calls.some(c => c[0] === 'restart'));
});

test('a browser that failed to start does not block the restart, but tasks get a clear 409', async () => {
  agent.ready = false;
  assert.equal((await call('POST', '/api/task', { body: { text: 'x' } })).status, 409);
  assert.equal((await call('POST', '/api/profiles/default/activate')).status, 200);
  agent.ready = true;
  await new Promise(r => setTimeout(r, 20));
});

const snapshotOf = () => new Promise((resolve, reject) => {
  let buf = '';
  const req = http.get({ host: '127.0.0.1', port: panel.port, path: `/api/events?token=${panel.token}`, headers: { Host: `127.0.0.1:${panel.port}` } }, res => {
    res.on('data', c => {
      buf += c;
      if (buf.includes('\n\n')) { req.destroy(); resolve(JSON.parse(buf.split('\n\n')[0].replace(/^data: /, ''))); }
    });
  });
  req.on('error', e => (e.code === 'ECONNRESET' ? undefined : reject(e)));
});

test('new-chat that fails keeps the old chat state', async () => {
  emit('log', { agentId: 'main', level: 'info', text: 'keep-me', ts: Date.now() });
  const orig = agent.newChat;
  agent.newChat = async () => { throw new Error('boom'); };
  try { assert.equal((await call('POST', '/api/new-chat')).status, 400); } finally { agent.newChat = orig; }
  assert.ok((await snapshotOf()).messages.some(m => m.text === 'keep-me'));
  assert.equal((await call('POST', '/api/new-chat')).status, 200);
  assert.ok(!(await snapshotOf()).messages.some(m => m.text === 'keep-me'));
});

test('agent eviction drops only finished agents', () => {
  const st = server.newState();
  for (let i = 0; i < 201; i++) {
    server.collect(st, { type: 'agent', id: `s${i}`, parentId: 'main', status: i === 0 ? 'running' : i === 1 ? 'failover' : 'done' });
    if (i === 3) server.collect(st, { type: 'link', from: 's2', to: 'main', kind: 'x' });
  }
  server.collect(st, { type: 'agent', id: 'extra', status: 'done' });
  assert.ok(st.agents.has('s0') && st.agents.has('s1') && st.agents.has('main'));
  assert.ok(!st.agents.has('s2'));
  assert.equal(st.links.length, 0);
  const live = server.newState();
  for (let i = 0; i < 205; i++) server.collect(live, { type: 'agent', id: `r${i}`, status: 'running' });
  assert.equal(live.agents.size, 206, 'running agents are never evicted');
});

test('chat and task events are retained with profile assignments in snapshots', () => {
  const st = server.newState();
  server.collect(st, { type: 'chat', id: 'chat-1', title: 'Build feature', profile: 'default', status: 'running' });
  server.collect(st, { type: 'task', id: 'task-1', chatId: 'chat-1', agentId: 'sub-1', profile: 'worker-a', title: 'Audit API', status: 'running' });
  server.collect(st, { type: 'task', id: 'task-1', status: 'done' });
  assert.equal(st.chats.get('chat-1').profile, 'default');
  assert.deepEqual(st.tasks.get('task-1'), {
    type: 'task', id: 'task-1', chatId: 'chat-1', agentId: 'sub-1', profile: 'worker-a', title: 'Audit API', status: 'done',
  });
});

test('finished chat and task replay history is bounded while active work is retained', () => {
  const st = server.newState();
  server.collect(st, { type: 'chat', id: 'chat-live', status: 'running' });
  for (let i = 0; i < 110; i++) server.collect(st, { type: 'chat', id: `chat-${i}`, status: 'done' });
  assert.equal(st.chats.size, 100);
  assert.ok(st.chats.has('chat-live'));
  server.collect(st, { type: 'task', id: 'task-live', status: 'running' });
  for (let i = 0; i < 1010; i++) server.collect(st, { type: 'task', id: `task-${i}`, status: 'done' });
  assert.equal(st.tasks.size, 1000);
  assert.ok(st.tasks.has('task-live'));

  const linked = server.newState();
  for (let i = 0; i < 101; i++) {
    server.collect(linked, { type: 'chat', id: `linked-chat-${i}`, status: 'done' });
    server.collect(linked, { type: 'task', id: `linked-task-${i}`, chatId: `linked-chat-${i}`, status: 'done' });
    if (i === 1) server.collect(linked, { type: 'link', from: 'linked-task-0', to: 'linked-task-1', kind: 'continuation' });
  }
  assert.equal(linked.chats.size, 100);
  assert.equal(linked.tasks.size, 100, 'tasks of an evicted chat are removed with it');
  assert.equal(linked.links.length, 0, 'links to evicted tasks are removed');
});

test('profile APIs never return proxy credentials', async () => {
  await call('PUT', '/api/profiles/default', { body: { settings: { PROXY: 'http://user:secret@127.0.0.1:3130' } } });
  const list = await call('GET', '/api/profiles');
  const settings = await call('GET', '/api/settings');
  assert.doesNotMatch(list.text + settings.text, /user:secret|secret@/);
  assert.match(list.text + settings.text, new RegExp(require('../src/profiles').SECRET_MASK));
});

test('/api/dirs lists folders and /api/workdir switches the folder (token required)', async () => {
  const sub = path.join(home, 'proj'); fs.mkdirSync(path.join(sub, 'a'), { recursive: true });
  assert.equal((await call('GET', '/api/dirs', { token: null })).status, 401);
  const r = await call('GET', `/api/dirs?path=${encodeURIComponent(sub)}`);
  assert.equal(r.status, 200);
  assert.deepEqual(r.json().dirs, ['a']);
  assert.equal(r.json().parent, home);
  assert.ok(Array.isArray(r.json().recent) && r.json().current === config.WORKING_DIR);
  assert.equal((await call('GET', `/api/dirs?path=${encodeURIComponent(path.join(sub, 'zzz'))}`)).status, 400);

  assert.equal((await call('POST', '/api/workdir', { token: null, body: { path: sub } })).status, 401);
  assert.equal((await call('POST', '/api/workdir', { body: {} })).status, 400);
  assert.equal((await call('POST', '/api/workdir', { body: { path: path.join(sub, 'zzz') } })).status, 400);
  const ok = await call('POST', '/api/workdir', { body: { path: sub } });
  assert.equal(ok.status, 200);
  assert.deepEqual(ok.json(), { ok: true, dir: sub });
  assert.deepEqual(agent.calls.at(-1), ['setWorkingDir', sub]);
  agent.busy = true;
  assert.equal((await call('POST', '/api/workdir', { body: { path: path.join(sub, 'a') } })).status, 409);
  agent.busy = false;
});

test('/api/instance/open: only the lock secret works, never with an Origin header', async () => {
  const open = (headers, body = {}) => call('POST', '/api/instance/open', { token: null, headers, body });
  assert.equal((await open({})).status, 401, 'no secret');
  assert.equal((await open({ 'X-Instance-Secret': 'cd'.repeat(24) })).status, 401, 'wrong secret');
  assert.equal((await open({ 'X-Instance-Secret': 'x' })).status, 401, 'wrong length');
  assert.equal((await open({ 'X-Instance-Secret': SECRET, Origin: `http://127.0.0.1:${panel.port}` })).status, 403, 'origin present');
  assert.equal((await call('POST', '/api/instance/open', { token: panel.token, body: {} })).status, 401, 'panel token is not enough');
  const n = agent.calls.length;
  const dir = path.join(home, 'proj');
  const ok = await open({ 'X-Instance-Secret': SECRET }, { dir });
  assert.equal(ok.status, 200);
  assert.deepEqual(ok.json(), { ok: true });
  assert.deepEqual(agent.calls[n], ['setWorkingDir', dir]);
});
