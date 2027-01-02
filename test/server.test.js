'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const home = fs.mkdtempSync(path.join(os.tmpdir(), 'dsa-srv-'));
process.env.HOME = process.env.USERPROFILE = home;
const config = require('../src/config');
const server = require('../src/desktop');
const { emit } = require('../src/events');
const snapshot = { ...config };

function fakeAgent() {
  const calls = [];
  return {
    calls, busy: false,
    run: async text => { calls.push(['run', text]); },
    queue: text => calls.push(['queue', text]),
    stop: () => calls.push(['stop']),
    continue: async () => { calls.push(['continue']); },
    newChat: async () => { calls.push(['newChat']); },
    resume: async i => { calls.push(['resume', i]); return false; },
    getHistory: () => [{ title: 't' }],
    restartBrowser: async () => { calls.push(['restart']); },
    startProfile: name => { calls.push(['startProfile', name]); return Promise.resolve(); },
    closeProfile: async name => { calls.push(['closeProfile', name]); },
    publishStatus: () => {},
    setWorkingDir: async d => { calls.push(['setWorkingDir', d]); config.WORKING_DIR = d; return d; },
  };
}

let panel, agent;
test.before(async () => { agent = fakeAgent(); panel = await server.start(agent); });
test.after(() => { panel.close(); Object.assign(config, snapshot); fs.rmSync(home, { recursive: true, force: true }); });

async function call(method, url, { body } = {}) {
  try {
    const value = await panel.call(method, url, body);
    return { ok: true, value, text: JSON.stringify(value) };
  } catch (error) {
    return { ok: false, status: error.status, text: error.message };
  }
}

test('settings validation: unknown keys, bad types and good values', async () => {
  const put = values => call('PUT', '/api/settings', { body: { values } });
  await assert.rejects(panel.call('PUT', '/api/settings', { values: { NOPE: 1 } }), /unknown setting/);
  await assert.rejects(panel.call('PUT', '/api/settings', { values: { MAX_ITERATIONS: 'many' } }), /MAX_ITERATIONS/);
  await assert.rejects(panel.call('PUT', '/api/settings', { values: { PROXY: 'garbage' } }), /PROXY/);
  const ok = await put({ MAX_ITERATIONS: 33, EXTRA_INSTRUCTIONS: 'be brief' });
  assert.equal(ok.ok, true);
  assert.equal(config.MAX_ITERATIONS, 33);
  assert.equal(ok.value.values.EXTRA_INSTRUCTIONS, 'be brief');
  const stale = await call('PUT', '/api/settings', { body: { profile: 'another-profile', values: { MAX_ITERATIONS: 49 } } });
  assert.equal(stale.status, 409);
  assert.equal(config.MAX_ITERATIONS, 33);
  const stored = (await call('GET', '/api/profiles')).value.profiles[0].settings;
  assert.deepEqual(stored, { MAX_ITERATIONS: 33, EXTRA_INSTRUCTIONS: 'be brief' });
});

test('HEADLESS / PROXY change relaunches the browser, but only when idle', async () => {
  agent.busy = true;
  assert.equal((await call('PUT', '/api/settings', { body: { values: { HEADLESS: !config.HEADLESS } } })).status, 409);
  agent.busy = false;
  const r = await call('PUT', '/api/settings', { body: { values: { PROXY: 'http://127.0.0.1:3128' } } });
  assert.equal(r.ok, true);
  assert.equal(r.value.relaunching, true);
  await new Promise(r => setTimeout(r, 20));
  assert.ok(agent.calls.some(c => c[0] === 'restart'));
});

test('switching to an API provider masks its key and relaunches the agent', async () => {
  const changed = await call('PUT', '/api/settings', { body: { values: {
    PROVIDER: 'api', API_BASE_URL: 'https://api.example.test/v1', API_MODEL: 'test-model', API_KEY: 'test-secret',
  } } });
  assert.equal(changed.value.relaunching, true);
  assert.equal(changed.value.values.API_KEY, '__DSA_SECRET__');
  assert.equal((await call('GET', '/api/profiles')).value.profiles.find(p => p.name === 'default').settings.API_KEY, '__DSA_SECRET__');
  assert.equal((await call('PUT', '/api/settings', { body: { values: { API_KEY: '__DSA_SECRET__' } } })).value.relaunching, false);
  await call('PUT', '/api/settings', { body: { values: { PROVIDER: 'browser', API_KEY: '' } } });
});

test('API model changes apply live; a restart happens only for an agent that is not ready', async t => {
  const api = require('node:http').createServer((_req, res) => res.end(JSON.stringify({ data: [{ id: 'm2' }, { id: 'm1' }] })));
  await new Promise(resolve => api.listen(0, '127.0.0.1', resolve));
  const put = values => call('PUT', '/api/settings', { body: { values } });
  const restarts = () => agent.calls.filter(c => c[0] === 'restart').length;
  t.after(async () => {
    delete agent.ready;
    await put({ PROVIDER: 'browser', API_KEY: '', API_MODEL: '', API_BASE_URL: snapshot.API_BASE_URL });
    api.closeAllConnections(); api.close();
  });
  const keyless = await put({ PROVIDER: 'api' });
  assert.equal(keyless.ok, false);
  assert.match(keyless.text, /API_KEY/);
  assert.equal(config.PROVIDER, 'browser');
  const activeProfile = await call('PUT', '/api/profiles/default', { body: { settings: { PROVIDER: 'api' } } });
  assert.match(activeProfile.text, /API_KEY/);
  assert.equal(config.PROVIDER, 'browser');

  await put({ PROVIDER: 'api', API_KEY: 'models-secret', API_BASE_URL: `http://127.0.0.1:${api.address().port}/v1` });
  await new Promise(r => setTimeout(r, 20));
  const list = await call('GET', '/api/models');
  assert.deepEqual(list.value, { models: ['m1', 'm2'] });
  assert.doesNotMatch(list.text, /models-secret/);

  const before = restarts();
  agent.busy = true;
  const live = await put({ API_MODEL: 'm1' });
  agent.busy = false;
  assert.equal(live.value.relaunching, false);
  const profileEdit = await call('PUT', '/api/profiles/default', { body: { settings: {
    ...(await call('GET', '/api/profiles')).value.profiles.find(p => p.name === 'default').settings, API_MODEL: 'm2' } } });
  assert.equal(profileEdit.ok, true);
  assert.equal(restarts(), before);

  agent.ready = false;
  assert.equal((await put({ API_MODEL: 'm1' })).value.relaunching, true);
  await new Promise(r => setTimeout(r, 20));
  assert.equal(restarts(), before + 1);
});

test('a new API address starts a new chat only in API mode', async t => {
  const put = values => call('PUT', '/api/settings', { body: { values } });
  t.after(() => put({ PROVIDER: 'browser', API_KEY: '', API_MODEL: '', API_BASE_URL: snapshot.API_BASE_URL }));
  assert.equal((await put({ API_BASE_URL: 'https://one.example.test/v1' })).value.relaunching, false);
  await put({ PROVIDER: 'api', API_KEY: 'k' });
  await new Promise(r => setTimeout(r, 20));
  assert.equal((await put({ API_MODEL: 'm', API_KEY: 'k2' })).value.relaunching, false);
  agent.busy = true;
  assert.equal((await put({ API_BASE_URL: 'https://two.example.test/v1' })).status, 409);
  agent.busy = false;
  assert.equal((await put({ API_BASE_URL: 'https://two.example.test/v1' })).value.relaunching, true);
  await new Promise(r => setTimeout(r, 20));
});

test('task is started when idle and queued when busy', async () => {
  agent.calls.length = 0;
  assert.deepEqual((await call('POST', '/api/task', { body: { text: 'do it' } })).value, { queued: false });
  agent.busy = true;
  assert.deepEqual((await call('POST', '/api/task', { body: { text: 'also this' } })).value, { queued: true });
  assert.equal((await call('POST', '/api/new-chat')).status, 409);
  assert.equal((await call('POST', '/api/task', { body: { text: '  ' } })).status, 400);
  agent.busy = false;
  assert.deepEqual(agent.calls.slice(0, 2), [['run', 'do it'], ['queue', 'also this']]);
  assert.equal((await call('POST', '/api/resume', { body: { index: -1 } })).status, 400);
  assert.equal((await call('POST', '/api/resume', { body: { index: 0 } })).ok, true);
  assert.deepEqual((await call('GET', '/api/history')).value, [{ title: 't' }]);
});

test('profiles: create, edit, activate, delete', async () => {
  assert.equal((await call('POST', '/api/profiles', { body: { name: 'two', settings: { MAX_ITERATIONS: 9 } } })).ok, true);
  await assert.rejects(panel.call('POST', '/api/profiles', { name: 'two' }), /already exists/);
  assert.equal((await call('PUT', '/api/profiles/two', { body: { settings: { DEBUG: true } } })).ok, true);
  await assert.rejects(panel.call('PUT', '/api/profiles/ghost', { settings: {} }), /no such profile/);
  assert.equal((await call('POST', '/api/profiles/two/activate')).ok, true);
  await new Promise(r => setTimeout(r, 20));
  assert.equal((await call('GET', '/api/profiles')).value.active, 'two');
  await assert.rejects(panel.call('DELETE', '/api/profiles/two'), /active profile/);
  assert.equal((await call('POST', '/api/profiles/default/activate')).ok, true);
  await new Promise(r => setTimeout(r, 20));
  assert.equal((await call('DELETE', '/api/profiles/two')).ok, true);
});

test('another profile browser can start and stop while the main agent is busy', async () => {
  await call('POST', '/api/profiles', { body: { name: 'parallel' } });
  agent.busy = true;
  try {
    assert.equal((await call('POST', '/api/profiles/parallel/start')).ok, true);
    assert.equal((await call('POST', '/api/profiles/parallel/stop')).ok, true);
    assert.deepEqual(agent.calls.slice(-2), [['startProfile', 'parallel'], ['closeProfile', 'parallel']]);
  } finally { agent.busy = false; }
  await call('DELETE', '/api/profiles/parallel');
});

test('email profile can be edited and removed through its encoded route', async () => {
  const name = 'name@example.com';
  const route = `/api/profiles/${encodeURIComponent(name)}`;
  assert.equal((await call('POST', '/api/profiles', { body: { name } })).ok, true);
  assert.equal((await call('PUT', route, { body: { settings: { DEBUG: true } } })).ok, true);
  assert.equal((await call('GET', '/api/profiles')).value.profiles.find(p => p.name === name).settings.DEBUG, true);
  assert.equal((await call('DELETE', route)).ok, true);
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
  assert.equal((await call('POST', `/api/ask/${ask.id}`, { body: { answer: 'a' } })).ok, true);
  assert.equal(await p, 'a');
  assert.ok(seen.some(e => e.type === 'ask_done' && e.id === ask.id));
  assert.equal((await call('POST', `/api/ask/${ask.id}`, { body: { answer: 'a' } })).status, 404);
  const ctrl = new AbortController();
  const q = server.askUser('main', 'again', undefined, ctrl.signal);
  ctrl.abort();
  await assert.rejects(q, /Stopped/);
  bus.off('event', on);
});

test('subscription returns a snapshot and delivers live events', () => {
  const events = [];
  const snap = panel.subscribe(event => events.push(event));
  assert.equal(snap.type, 'snapshot');
  for (const k of ['agents', 'chats', 'tasks', 'links', 'messages', 'todos', 'asks', 'status', 'settings', 'profiles']) assert.ok(k in snap, k);
  assert.equal(snap.agents[0].id, 'main');
  emit('log', { agentId: 'main', level: 'info', text: 'hello-desktop' });
  assert.equal(events.at(-1).text, 'hello-desktop');
});

test('login-done reports a stale confirmation', async () => {
  assert.equal((await call('POST', '/api/login-done')).status, 409);
});

test('a reloaded panel gets earlier log lines (capped) in the snapshot, in time order', async () => {
  emit('log', { agentId: 'main', level: 'info', text: 'before-reload' });
  await new Promise(r => setTimeout(r, 5));
  emit('message', { agentId: 'main', role: 'assistant', text: 'msg-after-log' });
  const snap = panel.subscribe(() => {});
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
  assert.equal((await first).ok, true);
  agent.newChat = orig;
  assert.equal((await call('POST', '/api/task', { body: { text: 'now fine' } })).ok, true);
});

test('editing the active profile relaunches on PROXY change and is refused while busy', async () => {
  agent.calls.length = 0;
  agent.busy = true;
  assert.equal((await call('PUT', '/api/profiles/default', { body: { settings: { DEBUG: true } } })).status, 409);
  agent.busy = false;
  assert.equal((await call('PUT', '/api/profiles/default', { body: { settings: { DEBUG: true, PROXY: 'http://127.0.0.1:3129' } } })).ok, true);
  await new Promise(r => setTimeout(r, 20));
  assert.equal(config.PROXY, 'http://127.0.0.1:3129');
  assert.ok(agent.calls.some(c => c[0] === 'restart'));
});

test('a closed main browser restarts before accepting a new task', async () => {
  agent.ready = false;
  agent.calls.length = 0;
  assert.equal((await call('POST', '/api/task', { body: { text: 'x' } })).value.starting, true);
  await new Promise(r => setImmediate(r));
  assert.deepEqual(agent.calls.slice(0, 2), [['restart'], ['run', 'x']]);
  assert.equal((await call('POST', '/api/profiles/default/activate')).ok, true);
  agent.ready = true;
  await new Promise(r => setTimeout(r, 20));
});

const snapshotOf = () => panel.subscribe(() => {});

test('new-chat that fails keeps the old chat state', async () => {
  emit('log', { agentId: 'main', level: 'info', text: 'keep-me', ts: Date.now() });
  const orig = agent.newChat;
  agent.newChat = async () => { throw new Error('boom'); };
  try { await assert.rejects(panel.call('POST', '/api/new-chat'), /boom/); } finally { agent.newChat = orig; }
  assert.ok((await snapshotOf()).messages.some(m => m.text === 'keep-me'));
  assert.equal((await call('POST', '/api/new-chat')).ok, true);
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

test('desktop settings and snapshots mask stored credentials', async () => {
  await call('PUT', '/api/profiles/default', { body: { settings: {
    PROXY: 'http://user:secret@127.0.0.1:3130',
    mcpServers: { service: { command: 'server', env: { TOKEN: 'private-mcp-value' } } },
  } } });
  const list = await call('GET', '/api/profiles');
  const settings = await call('GET', '/api/settings');
  const snapshot = panel.subscribe(() => {});
  assert.doesNotMatch(list.text + settings.text + JSON.stringify(snapshot), /user:secret|secret@|private-mcp-value/);
  assert.match(list.text + settings.text, new RegExp(require('../src/profiles').SECRET_MASK));
});

test('/api/dirs lists folders and /api/workdir switches the folder', async () => {
  const sub = path.join(home, 'proj'); fs.mkdirSync(path.join(sub, 'a'), { recursive: true });
  const r = await call('GET', `/api/dirs?path=${encodeURIComponent(sub)}`);
  assert.equal(r.ok, true);
  assert.deepEqual(r.value.dirs, ['a']);
  assert.equal(r.value.parent, home);
  assert.ok(Array.isArray(r.value.recent) && r.value.current === config.WORKING_DIR);
  assert.equal((await call('GET', `/api/dirs?path=${encodeURIComponent(path.join(sub, 'zzz'))}`)).status, 400);

  assert.equal((await call('POST', '/api/workdir', { body: {} })).status, 400);
  assert.equal((await call('POST', '/api/workdir', { body: { path: path.join(sub, 'zzz') } })).status, 400);
  const ok = await call('POST', '/api/workdir', { body: { path: sub } });
  assert.equal(ok.ok, true);
  assert.deepEqual(ok.value, { ok: true, dir: sub });
  assert.deepEqual(agent.calls.at(-1), ['setWorkingDir', sub]);
  agent.busy = true;
  assert.equal((await call('POST', '/api/workdir', { body: { path: path.join(sub, 'a') } })).status, 409);
  agent.busy = false;
});

test('typing continue transfers a paused chat to an available profile', async () => {
  const profiles = require('../src/profiles');
  const until = new Date(Date.now() + 60_000).toISOString();
  profiles.create('source-paused');
  profiles.create('target-free');
  profiles.activate('source-paused');
  profiles.pause('source-paused', until);
  profiles.pause('default', until);
  const id = 'chat-paused-transfer';
  emit('chat', { id, agentId: 'main', profile: 'source-paused', title: 'Inspect the project', status: 'stopped' });
  emit('message', { chatId: id, agentId: 'main', role: 'user', text: 'Inspect file A' });
  emit('message', { chatId: id, agentId: 'main', role: 'tool', phase: 'result', text: 'Error: busy', isError: true });
  emit('message', { chatId: id, agentId: 'main', role: 'response', text: 'File A checked; file B is next' });
  agent.ready = false;
  const original = { resume: agent.resume, run: agent.run };
  let finish;
  const transferred = new Promise(resolve => { finish = resolve; });
  agent.resume = async (chat, bundle) => { agent.calls.push(['resume', chat.id, bundle.chat.id]); };
  agent.run = async text => { agent.calls.push(['run', text]); finish(); };
  try {
    const result = await call('POST', '/api/task', { body: { text: 'Продолжить' } });
    assert.equal(result.value.transferring, true);
    assert.equal(result.value.profile, 'target-free');
    await transferred;
    assert.equal(profiles.activeName(), 'target-free');
    assert.deepEqual(agent.calls.slice(-4), [['startProfile', 'target-free'], ['restart'], ['resume', id, id], ['run', 'Продолжить']]);
  } finally {
    Object.assign(agent, original);
    agent.ready = true;
    profiles.pause('default', new Date(0).toISOString());
    profiles.activate('default');
  }
});

test('a cancelled profile start stops the transfer of a paused chat', async t => {
  const profiles = require('../src/profiles');
  const start = agent.startProfile;
  const active = profiles.activeName();
  profiles.create('paused-owner');
  profiles.create('cancelled-target');
  profiles.activate('paused-owner');
  profiles.pause('paused-owner', new Date(Date.now() + 60_000).toISOString());
  agent.startProfile = async name => { agent.calls.push(['startProfile', name]); return null; };
  t.after(() => {
    agent.startProfile = start;
    profiles.activate(active);
    profiles.remove('paused-owner');
    profiles.remove('cancelled-target');
  });
  emit('chat', { id: 'chat-cancel', agentId: 'main', profile: 'paused-owner', title: 'Cancel', status: 'stopped' });
  emit('message', { chatId: 'chat-cancel', agentId: 'main', role: 'user', text: 'Do E' });
  agent.chatId = 'chat-cancel';
  emit('status', { chatId: 'chat-cancel' });
  agent.calls.length = 0;
  for (let i = 0; i < 2; i++) { // the second try is not refused: the first one was cleaned up
    assert.equal((await call('POST', '/api/continue')).value.transferring, true);
    await new Promise(resolve => setTimeout(resolve, 20));
  }
  assert.deepEqual(agent.calls.map(c => c[0]), ['startProfile', 'startProfile']);
  assert.equal(profiles.activeName(), 'paused-owner');
});

test('continuing the main chat transfers a paused subagent to a free profile', async () => {
  const profiles = require('../src/profiles');
  profiles.create('source-child');
  profiles.pause('source-child', new Date(Date.now() + 60_000).toISOString());
  const id = 'chat-paused-child';
  emit('chat', { id, agentId: 'sub-1', profile: 'source-child', title: 'Inspect file B', status: 'stopped' });
  emit('message', { chatId: id, agentId: 'sub-1', role: 'user', text: 'Inspect file B' });
  let finish;
  const transferred = new Promise(resolve => { finish = resolve; });
  let complete;
  const completion = new Promise(resolve => { complete = resolve; });
  agent.continueSubagentFromHistory = bundle => { finish({ bundle }); return { profile: 'target-free', completion }; };
  const result = await call('POST', '/api/task', { body: { text: 'Продолжить', agentId: 'sub-1' } });
  assert.equal(result.value.profile, 'target-free');
  const { bundle } = await transferred;
  assert.equal(bundle.chat.id, id);
  assert.equal((await call('POST', '/api/task', { body: { text: 'Продолжить' } })).status, 409);
  emit('chat', { id: 'chat-target-free', agentId: 'sub-2', profile: 'target-free', status: 'done' });
  emit('message', { chatId: 'chat-target-free', agentId: 'sub-2', role: 'response', text: 'Work continued' });
  complete({ chatId: 'chat-target-free', status: 'done' });
  await new Promise(resolve => setImmediate(resolve));
  assert.equal((await call('GET', `/api/chats/${id}`)).status, 404);
});

test('a transferred subagent retries on another profile when the first account is rate limited', async () => {
  const id = 'chat-rate-limited-source';
  emit('chat', { id, agentId: 'sub-rate-limited', profile: 'source-child', title: 'Inspect file C', status: 'stopped' });
  emit('message', { chatId: id, agentId: 'sub-rate-limited', role: 'user', text: 'Inspect file C' });
  const calls = [];
  let complete;
  const completion = new Promise(resolve => { complete = resolve; });
  agent.continueSubagentFromHistory = (bundle, reserved) => {
    calls.push({ bundle, reserved: reserved?.slice() });
    return calls.length === 1
      ? { profile: 'limited-profile', completion: Promise.reject(Object.assign(new Error('DeepSeek rate limit'), { code: 'RATE_LIMIT', safeToRetryProfile: true, failedChatId: 'failed-transfer-chat' })) }
      : { profile: 'free-profile', completion };
  };
  const result = await call('POST', '/api/continue', { body: { agentId: 'sub-rate-limited' } });
  assert.equal(result.value.profile, 'limited-profile');
  emit('chat', { id: 'failed-transfer-chat', agentId: 'sub-limited', profile: 'limited-profile', status: 'error' });
  emit('message', { chatId: 'failed-transfer-chat', agentId: 'sub-limited', role: 'prompt', text: 'Attempt that hit the limit' });
  emit('chat', { id: 'successful-transfer-chat', agentId: 'sub-free', profile: 'free-profile', status: 'done' });
  emit('message', { chatId: 'successful-transfer-chat', agentId: 'sub-free', role: 'response', text: 'Completed on another profile' });
  complete({ status: 'done', chatId: 'successful-transfer-chat' });
  await new Promise(resolve => setImmediate(resolve));
  assert.deepEqual(calls.map(call => call.reserved), [undefined, ['limited-profile']]);
  assert.equal(calls[1].bundle.chat.id, id);
  assert.equal((await call('GET', `/api/chats/${id}`)).status, 404);
  assert.equal((await call('GET', '/api/chats/failed-transfer-chat')).status, 404);
});

test('a transferred subagent stops on a web-chat limit instead of moving to another profile', async () => {
  const id = 'chat-web-limited-source';
  emit('chat', { id, agentId: 'sub-web-limited', profile: 'source-child', title: 'Inspect file D', status: 'stopped' });
  emit('message', { chatId: id, agentId: 'sub-web-limited', role: 'user', text: 'Inspect file D' });
  let calls = 0;
  agent.continueSubagentFromHistory = () => {
    calls++;
    return { profile: 'limited-profile', completion: Promise.reject(Object.assign(new Error('DeepSeek rate limit'), { code: 'RATE_LIMIT', webLimit: true, safeToRetryProfile: true })) };
  };
  assert.equal((await call('POST', '/api/continue', { body: { agentId: 'sub-web-limited' } })).ok, true);
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(calls, 1);
  assert.equal((await call('GET', `/api/chats/${id}`)).ok, true);
});

test('Continue for a missing selected subagent never starts the main agent', async () => {
  const before = agent.calls.length;
  assert.equal((await call('POST', '/api/continue', { body: { agentId: 'sub-missing' } })).status, 409);
  assert.equal(agent.calls.length, before);
});

test('Continue on the main chat ignores an unrelated paused subagent', async () => {
  const profiles = require('../src/profiles');
  profiles.create('unrelated-paused');
  profiles.pause('unrelated-paused', new Date(Date.now() + 60_000).toISOString());
  emit('chat', { id: 'unrelated-chat', agentId: 'sub-old', profile: 'unrelated-paused', status: 'stopped' });
  emit('message', { chatId: 'unrelated-chat', role: 'user', text: 'Old task' });
  const before = agent.calls.length;
  assert.equal((await call('POST', '/api/continue')).ok, true);
  assert.deepEqual(agent.calls.slice(before), [['continue']]);
});

const tick = () => new Promise(resolve => setTimeout(resolve, 20));

/** A fake agent whose restart behaves like the real one: the chat id changes. */
function handoffAgent(t) {
  const original = { resume: agent.resume, restartBrowser: agent.restartBrowser };
  t.after(() => { Object.assign(agent, original); delete agent.chatId; });
  agent.restartBrowser = async () => { agent.calls.push(['restart']); agent.chatId = 'chat-fresh'; };
  agent.resume = async (chat, bundle) => {
    agent.calls.push(['resume', chat.id, bundle.messages.map(m => m.text).join('|')]);
    agent.chatId = chat.id;
  };
  agent.calls.length = 0;
}

test('activating a profile takes the open chat along, but not an empty one', async t => {
  const profiles = require('../src/profiles');
  handoffAgent(t);
  profiles.create('keep-b');
  t.after(async () => { profiles.activate('default'); profiles.remove('keep-b'); });
  emit('chat', { id: 'chat-open', agentId: 'main', profile: 'default', title: 'Open', status: 'stopped' });
  emit('message', { chatId: 'chat-open', agentId: 'main', role: 'user', text: 'Do A' });
  agent.chatId = 'chat-open';
  assert.equal((await call('POST', '/api/profiles/keep-b/activate')).ok, true);
  await tick();
  assert.deepEqual(agent.calls, [['startProfile', 'keep-b'], ['restart'], ['resume', 'chat-open', 'Do A']]);
  agent.calls.length = 0;
  agent.chatId = 'chat-empty';
  await call('POST', '/api/profiles/default/activate');
  await tick();
  assert.deepEqual(agent.calls, [['startProfile', 'default'], ['restart']]);
});

test('any message on a paused active profile moves the open chat, even a done one', async t => {
  const profiles = require('../src/profiles');
  const { setStatus } = require('../src/events');
  handoffAgent(t);
  profiles.create('tired');
  profiles.activate('tired');
  profiles.pause('tired', new Date(Date.now() + 60_000).toISOString());
  t.after(() => { profiles.activate('default'); profiles.remove('tired'); });
  emit('chat', { id: 'chat-done', agentId: 'main', profile: 'tired', title: 'Done', status: 'done' });
  emit('message', { chatId: 'chat-done', agentId: 'main', role: 'user', text: 'Do B' });
  setStatus({ chatId: 'chat-done' });
  agent.chatId = 'chat-done';
  const result = await call('POST', '/api/task', { body: { text: 'and now the tests' } });
  assert.equal(result.value.transferring, true);
  await tick();
  assert.equal(profiles.activeName(), result.value.profile);
  assert.deepEqual(agent.calls.slice(-2), [['resume', 'chat-done', 'Do B'], ['run', 'and now the tests']]);
  assert.equal((await call('GET', '/api/chats/chat-done')).ok, true, 'the chat keeps its id and is not cleaned up');
});

test("opening another profile's chat stays in the active profile", async t => {
  const profiles = require('../src/profiles');
  handoffAgent(t);
  profiles.create('elsewhere');
  t.after(() => profiles.remove('elsewhere'));
  emit('chat', { id: 'chat-elsewhere', agentId: 'main', profile: 'elsewhere', title: 'Elsewhere', status: 'done', url: 'https://chat.deepseek.com/a/chat/s/e' });
  emit('message', { chatId: 'chat-elsewhere', agentId: 'main', role: 'user', text: 'Do C' });
  agent.resume = async (chat, bundle) => { agent.calls.push(['resume', chat.id, bundle.messages.map(m => m.text).join('|')]); return true; };
  assert.equal((await call('POST', '/api/chats/chat-elsewhere/resume')).value.continued, false);
  assert.equal(profiles.activeName(), 'default');
  assert.deepEqual(agent.calls, [['resume', 'chat-elsewhere', 'Do C']], 'a done chat only opens');

  agent.calls.length = 0;
  emit('chat', { id: 'chat-unfinished', agentId: 'main', profile: 'elsewhere', title: 'Unfinished', status: 'stopped' });
  emit('message', { chatId: 'chat-unfinished', agentId: 'main', role: 'user', text: 'Do D' });
  assert.equal((await call('POST', '/api/chats/chat-unfinished/resume')).value.continued, true);
  assert.equal(profiles.activeName(), 'default');
  assert.deepEqual(agent.calls, [['resume', 'chat-unfinished', 'Do D'], ['continue']]);
});
