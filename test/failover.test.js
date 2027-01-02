'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const Agent = require('../src/agent');
const Browser = require('../src/browser');
const config = require('../src/config');
const { SubagentPool } = require('../src/subagents');
const subagentsTool = require('../src/tools/subagents');
const { TOOLS, registerTool } = require('../src/tools');
const { bus } = require('../src/events');

const rateLimit = () => Object.assign(new Error('DeepSeek rate limit'), { code: 'RATE_LIMIT' });
const responseTimeout = () => Object.assign(new Error('DeepSeek response timed out after 180000 ms (no new response).'), { code: 'RESPONSE_TIMEOUT' });

function setup(t, retries = 2) {
  const old = { SUBAGENT_RETRIES: config.SUBAGENT_RETRIES, SUBAGENT_RETRY_DELAY: config.SUBAGENT_RETRY_DELAY };
  Object.assign(config, { SUBAGENT_RETRIES: retries, SUBAGENT_RETRY_DELAY: 1 });
  const events = [];
  const on = e => events.push(e);
  bus.on('event', on);
  t.after(() => { bus.off('event', on); Object.assign(config, old); });
  return events;
}

/** Fake tab: each tab replays its own script of waitForResponse outcomes */
function fakePool(scripts) {
  const sent = [];
  let n = 0;
  const pool = new SubagentPool({
    rateLimiter: null,
    openTab: async () => {
      const script = scripts[n++];
      return {
        page: { url: () => '', close: async () => {} },
        sendMessage: async msg => { sent.push([n, msg]); },
        waitForResponse: async () => { const step = script.shift(); if (step instanceof Error) throw step; return step; },
        newChat: async () => {},
        _clickStop: async () => {},
      };
    },
  });
  return { pool, sent };
}

test('LIMIT_RE matches rate-limit banners in English and Chinese, not ordinary text', () => {
  for (const s of ['Too many requests', 'You have reached the daily limit', 'Rate limit exceeded', 'Usage limit reached', 'Please try again later', '请求过于频繁', '已达到上限']) {
    assert.match(s, Browser.LIMIT_RE, s);
  }
  for (const s of ['Hello world', 'the limit of a sequence', 'server is busy']) assert.doesNotMatch(s, Browser.LIMIT_RE, s);
});

test('waitForResponse throws RATE_LIMIT when the banner is up', async () => {
  const b = new Browser();
  b._sent = true;
  b._handleServerBusy = async () => false;
  b._hitLimit = async () => true;
  b._getMessageCount = async () => 0;
  b._clickStop = async () => {};
  b.page = { waitForTimeout: async () => {} };
  await assert.rejects(b.waitForResponse(), err => err.code === 'RATE_LIMIT' && err.webLimit === true && /rate limit — stopped/.test(err.message));
});

test('proxyOption splits credentials from the server url', () => {
  assert.equal(Browser.proxyOption(''), undefined);
  assert.deepEqual(Browser.proxyOption('http://us%40er:p%3Aw@10.0.0.1:3128'), { server: 'http://10.0.0.1:3128', username: 'us@er', password: 'p:w' });
  assert.deepEqual(Browser.proxyOption('socks5://h:1080'), { server: 'socks5://h:1080' });
});

test('subagent that hits a rate limit is replaced by a new worker that gets the progress summary', async t => {
  const events = setup(t);
  registerTool('audit_progress', { parameters: {}, retrySafe: true, execute: async () => 'step output 42' });
  t.after(() => delete TOOLS.audit_progress);
  const { pool, sent } = fakePool([
    ['tool_call\n{"name":"audit_progress","args":{}}', rateLimit()],
    ['All finished, nothing else to do.'],
  ]);
  const result = await pool.spawn('build the thing', 0, 1, undefined, undefined, 'task-main');
  assert.equal(result, 'All finished, nothing else to do.');
  const second = sent.find(([tab]) => tab === 2)[1];
  assert.match(second, /ORIGINAL TASK:\nbuild the thing/);
  assert.match(second, /PROGRESS SO FAR \(previous attempt failed: DeepSeek rate limit\)/);
  assert.match(second, /audit_progress/);
  assert.match(second, /step output 42/);
  assert.match(second, /Continue from here, do not redo finished steps\./);
  assert.match(second, /SUBAGENT MODE/i, 'the new chat gets the full system prompt');
  const ids = events.filter(e => e.type === 'agent' && e.status === 'idle').map(e => e.id);
  const taskIds = [...new Set(events.filter(e => e.type === 'task').map(e => e.id))];
  assert.equal(ids.length, 2);
  assert.equal(taskIds.length, 2);
  assert.ok(events.some(e => e.type === 'link' && e.kind === 'spawn' && e.from === 'task-main' && e.to === taskIds[0]));
  assert.ok(events.some(e => e.type === 'link' && e.kind === 'failover' && e.from === taskIds[0] && e.to === taskIds[1]));
  assert.ok(events.some(e => e.type === 'agent' && e.id === ids[0] && e.status === 'failover'));
  assert.ok(events.some(e => e.type === 'link' && e.kind === 'result' && e.from === taskIds[1] && e.to === 'task-main'));
});

test('failover gives up after SUBAGENT_RETRIES and surfaces the error', async t => {
  setup(t, 2);
  const { pool, sent } = fakePool([[rateLimit()], [rateLimit()], [rateLimit()], ['never reached']]);
  await assert.rejects(pool.spawn('task', 0, 1), err => err.code === 'RATE_LIMIT');
  assert.equal(new Set(sent.map(([tab]) => tab)).size, 3);
});

test('subagent retries a temporary API outage in a new chat', async t => {
  setup(t, 1);
  const unavailable = Object.assign(new Error('API provider unavailable (HTTP 503).'), { code: 'SERVICE_UNAVAILABLE' });
  const { pool, sent } = fakePool([[unavailable], ['Recovered.']]);
  assert.equal(await pool.spawn('task'), 'Recovered.');
  assert.equal(new Set(sent.map(([tab]) => tab)).size, 2);
});

test('a transferred subagent reports an account rate limit for another profile', async t => {
  setup(t);
  const { pool, sent } = fakePool([[rateLimit()], ['must not run']]);
  await assert.rejects(pool.spawn('task', 0, 1, null, undefined, null, 'implementer', null, true, false), err =>
    err.code === 'RATE_LIMIT' && err.safeToRetryProfile === true && !!err.failedChatId);
  assert.equal(new Set(sent.map(([tab]) => tab)).size, 1);
});

test('closing a failed worker tab does not cancel its rate-limit failover', async t => {
  setup(t, 1);
  let opened = 0;
  const pool = new SubagentPool({ rateLimiter: null, openTab: async () => {
    const index = ++opened;
    const tab = {
      page: { url: () => '', close: async () => tab.onMainPageClosed?.() },
      sendMessage: async () => {}, waitForResponse: async () => index === 1 ? Promise.reject(rateLimit()) : 'Done.',
      newChat: async () => {}, _clickStop: async () => {},
    };
    return tab;
  } });
  assert.equal(await pool.spawn('task', 0, 1), 'Done.');
  assert.equal(opened, 2);
});

test('subagent does not repeat a non-transient failure that may follow side effects', async t => {
  setup(t, 2);
  const { pool, sent } = fakePool([[new Error('invalid task state')], ['must not run']]);
  await assert.rejects(pool.spawn('task', 0, 1), /invalid task state/);
  assert.equal(new Set(sent.map(([tab]) => tab)).size, 1);
});

test('subagent does not retry a transient failure after a successful unsafe tool', async t => {
  setup(t, 2);
  registerTool('unsafe_action', { parameters: {}, execute: async () => 'changed external state' });
  t.after(() => delete TOOLS.unsafe_action);
  const { pool, sent } = fakePool([
    ['tool_call\n{"name":"unsafe_action","args":{}}', rateLimit()],
    ['must not run'],
  ]);
  await assert.rejects(pool.spawn('task', 0, 1), err => err.code === 'RATE_LIMIT');
  assert.equal(new Set(sent.map(([tab]) => tab)).size, 1);
});

test('retry delay doubles and a stop during the wait aborts the failover', async t => {
  setup(t, 2);
  config.SUBAGENT_RETRY_DELAY = 60_000;
  const ctrl = new AbortController();
  const { pool } = fakePool([[rateLimit()], ['unused']]);
  const run = pool.spawn('task', 0, 1, ctrl.signal);
  setTimeout(() => ctrl.abort(), 30);
  const started = Date.now();
  await assert.rejects(run);
  assert.ok(Date.now() - started < 5_000, 'must not sit out the whole delay');
});

test('a user stop is not a failover case', async t => {
  setup(t);
  const ctrl = new AbortController();
  const { pool, sent } = fakePool([[new Error('x')], ['unused']]);
  const tabs = pool.mainBrowser.openTab;
  pool.mainBrowser.openTab = async () => { const tab = await tabs(); ctrl.abort(); return tab; };
  assert.equal(await pool.spawn('task', 0, 1, ctrl.signal).catch(e => e.message), 'Stopped.');
  assert.equal(sent.length, 0);
});

test('main agent moves to a new chat with a local summary after a rate limit', async t => {
  const events = setup(t);
  registerTool('audit_main_progress', { parameters: {}, retrySafe: true, execute: async () => 'main step output' });
  t.after(() => delete TOOLS.audit_main_progress);
  const agent = new Agent();
  const sent = [];
  let chats = 0, reads = 0;
  agent.browser = {
    sendMessage: async msg => sent.push(msg),
    waitForResponse: async () => {
      reads++;
      if (reads === 1) return 'tool_call\n{"name":"audit_main_progress","args":{}}';
      if (reads === 2) throw rateLimit();
      return 'Everything is done.';
    },
    newChat: async () => { chats++; },
    page: { url: () => '' },
  };
  assert.equal(await agent.run('main task'), 'Everything is done.');
  assert.equal(chats, 1);
  const restart = sent.at(-1);
  assert.match(restart, /ORIGINAL TASK: main task/);
  assert.match(restart, /PROGRESS SO FAR \(previous attempt failed: DeepSeek rate limit\)/);
  assert.match(restart, /main step output/);
  assert.ok(new Set(events.filter(e => e.type === 'chat').map(e => e.id)).size >= 2);
  assert.ok(new Set(events.filter(e => e.type === 'task').map(e => e.id)).size >= 2);
  assert.ok(events.some(e => e.type === 'link' && e.kind === 'failover'));
});

test('main agent resumes in a new chat when a response still times out', async t => {
  setup(t, 1);
  const agent = new Agent({ runtimeConfig: { ...config, MAX_ITERATIONS: 1 } });
  const sent = [];
  let chats = 0, reads = 0;
  agent.browser = {
    sendMessage: async msg => sent.push(msg),
    waitForResponse: async () => ++reads === 1 ? Promise.reject(responseTimeout()) : 'Completed after recovery.',
    newChat: async () => { chats++; },
    page: { url: () => '' },
  };
  assert.equal(await agent.run('main task'), 'Completed after recovery.');
  assert.equal(chats, 1);
  assert.match(sent.at(-1), /PROGRESS SO FAR \(previous attempt failed: DeepSeek response timed out/);
});

test('main agent does not replay a task after an unsafe tool and timeout', async t => {
  setup(t, 1);
  registerTool('unsafe_main_action', { parameters: {}, execute: async () => 'changed state' });
  t.after(() => delete TOOLS.unsafe_main_action);
  const agent = new Agent();
  let chats = 0, reads = 0;
  agent.browser = {
    sendMessage: async () => {},
    waitForResponse: async () => ++reads === 1 ? 'tool_call\n{"name":"unsafe_main_action","args":{}}' : Promise.reject(responseTimeout()),
    newChat: async () => { chats++; },
    page: { url: () => '' },
  };
  await assert.rejects(agent.run('mutating task'), { code: 'RESPONSE_TIMEOUT' });
  assert.equal(chats, 0);
});

test('main agent surfaces the rate limit once retries are used up', async t => {
  setup(t, 1);
  const agent = new Agent();
  agent.browser = { sendMessage: async () => {}, waitForResponse: async () => { throw rateLimit(); }, newChat: async () => {}, page: { url: () => '' } };
  await assert.rejects(agent.run('x'), err => err.code === 'RATE_LIMIT');
  assert.equal(agent.busy, false);
});

test('a new run clears the previous agent plan and iteration exhaustion is stopped, not done', async t => {
  const events = setup(t, 0);
  registerTool('safe_step', { parameters: {}, retrySafe: true, execute: async () => 'ok' });
  t.after(() => delete TOOLS.safe_step);
  const runtime = { ...config, MAX_ITERATIONS: 1 };
  const agent = new Agent({ runtimeConfig: runtime });
  agent.browser = {
    sendMessage: async () => {},
    waitForResponse: async () => 'tool_call\n{"name":"safe_step","args":{}}',
    newChat: async () => {}, page: { url: () => '' },
  };
  assert.match(await agent.run('bounded task'), /maximum iterations/i);
  const taskId = events.find(event => event.type === 'task' && event.status === 'running').id;
  assert.ok(events.some(event => event.type === 'todo' && event.taskId === taskId && event.items.length === 0));
  assert.equal(events.filter(event => event.type === 'task' && event.id === taskId).at(-1).status, 'stopped');
});

test('profile assignments rotate across inactive accounts and preserve roles and project task IDs', () => {
  const profileStore = {
    activeName: () => 'main-profile',
    list: () => ({ profiles: ['main-profile', 'worker-a', 'worker-b'].map(name => ({ name })) }),
  };
  const pool = new SubagentPool({ rateLimiter: null }, { profileStore });
  assert.deepEqual(pool.assignTasks(['one', { task: 'two', profile: 'worker-b', role: 'reviewer', projectTaskId: 'pt-2' }, 'three']), [
    { task: 'one', profile: 'worker-a', role: 'implementer', projectTaskId: null },
    { task: 'two', profile: 'worker-b', role: 'reviewer', projectTaskId: 'pt-2' },
    { task: 'three', profile: 'main-profile', role: 'implementer', projectTaskId: null },
  ]);
  assert.throws(() => pool.assignTasks([{ task: 'x', role: 'manager' }]), /unknown role/);
  assert.throws(() => pool.assignTasks([{ task: 'x', profile: 'missing' }]), /unknown profile/);
  assert.throws(() => pool.assignTasks([{ task: 'x', profile: 'worker-a' }, { task: 'y', profile: 'worker-a' }]), /already assigned/);
  assert.deepEqual(pool.assignTasks([{ task: 'reserved rotation' }], { reservedProfiles: ['worker-a'] })[0].profile, 'worker-b');
  assert.throws(() => pool.assignTasks([{ task: 'x', profile: 'worker-a' }], { reservedProfiles: ['worker-a'] }), /another running task/);
});

test('paused profiles are skipped by rotation and rejected when selected explicitly', async () => {
  const until = new Date(Date.now() + 60_000).toISOString();
  const profileStore = {
    activeName: () => 'main-profile',
    list: () => ({ profiles: [{ name: 'main-profile' }, { name: 'paused', pauseUntil: until }, { name: 'free' }] }),
  };
  const pool = new SubagentPool({ rateLimiter: null }, { profileStore });
  assert.equal(pool.assignTasks(['task'])[0].profile, 'free');
  assert.throws(() => pool.assignTasks([{ task: 'task', profile: 'paused' }]), /paused/);
  await assert.rejects(pool.spawn('task', 0, 1, null, 'paused'), /paused/);
});

test('a profile rejected for rate limiting cannot be selected again as the active fallback', () => {
  const profileStore = { activeName: () => 'active', list: () => ({ profiles: [{ name: 'active' }, { name: 'other' }] }) };
  const pool = new SubagentPool({ rateLimiter: null }, { profileStore });
  assert.equal(pool.assignTasks(['task'], { reservedProfiles: ['other'] })[0].profile, 'active');
  assert.throws(() => pool.assignTasks(['task'], { reservedProfiles: ['other', 'active'] }), /no available profile/);
});

test('a free default profile is assigned even when another batch task has no profile', () => {
  const until = new Date(Date.now() + 60_000).toISOString();
  const profileStore = {
    activeName: () => 'paused',
    list: () => ({ profiles: [{ name: 'default' }, { name: 'paused', pauseUntil: until }] }),
  };
  const pool = new SubagentPool({ rateLimiter: null }, { profileStore });
  assert.throws(() => pool.assignTasks(['first', 'second']), /no available profile/);
  assert.deepEqual(pool.assignTasks(['first', 'second'], { allowUnavailable: true }).map(x => x.profile), ['default', null]);
});

test('subagent tool starts assigned work while reporting unavailable tasks', async t => {
  const old = config.SUBAGENTS_ENABLED;
  config.SUBAGENTS_ENABLED = true;
  t.after(() => { config.SUBAGENTS_ENABLED = old; subagentsTool.bind(null); });
  const until = new Date(Date.now() + 60_000).toISOString();
  const pool = new SubagentPool({ rateLimiter: null }, { profileStore: {
    activeName: () => 'paused',
    list: () => ({ profiles: [{ name: 'default' }, { name: 'paused', pauseUntil: until }] }),
  } });
  const started = [];
  pool.spawn = async (_task, _index, _total, _signal, profile) => { started.push(profile); return 'done'; };
  subagentsTool.bind(pool);
  const result = await subagentsTool.tools.spawn_subagents.execute({ tasks: ['first', 'second'] });
  assert.deepEqual(started, ['default']);
  assert.match(result, /default\] done/);
  assert.match(result, /без профиля\] ERROR: no available profile/);
});

test('ordinary and project subagent runs share inactive profile reservations', async () => {
  const profileStore = {
    activeName: () => 'main-profile',
    list: () => ({ profiles: ['main-profile', 'worker-a', 'worker-b'].map(name => ({ name })) }),
  };
  const pool = new SubagentPool({ rateLimiter: null }, { profileStore });
  let release;
  pool._spawn = () => new Promise(resolve => { release = () => resolve('done'); });
  const first = pool.spawn('first', 0, 1, null, 'worker-a');
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(pool.assignTasks(['second'])[0].profile, 'worker-b');
  release();
  assert.equal(await first, 'done');
  assert.equal(pool.assignTasks([{ task: 'third', profile: 'worker-a' }])[0].profile, 'worker-a');
});

test('an inactive profile runs in its own browser context and closes it afterwards', async t => {
  setup(t, 0);
  const seen = [];
  class ProfileBrowser {
    constructor(runtime, options) {
      this.runtime = runtime; this.options = options; this.rateLimiter = null;
      this.page = { url: () => '', close: async () => { seen.push('page-close'); } };
      seen.push(['construct', runtime.SESSION_DIR, runtime.PROXY, options.profileName]);
    }
    async launch() { seen.push('launch'); }
    async newChat() { seen.push('new-chat'); }
    async sendMessage() { seen.push('send'); }
    async waitForResponse() { return 'Profile task finished.'; }
    async close() { seen.push('browser-close'); }
  }
  const profileStore = {
    activeName: () => 'main-profile',
    list: () => ({ profiles: [{ name: 'main-profile' }, { name: 'worker-a' }] }),
    runtime: name => ({ ...config, SESSION_DIR: `/sessions/${name}`, PROXY: 'http://proxy-a:3128' }),
  };
  const mainBrowser = { rateLimiter: null, openTab: async () => { throw new Error('must not use main context'); } };
  const pool = new SubagentPool(mainBrowser, { profileStore, Browser: ProfileBrowser });
  assert.equal(await pool.spawn('task', 0, 1, undefined, 'worker-a'), 'Profile task finished.');
  assert.deepEqual(seen[0], ['construct', '/sessions/worker-a', 'http://proxy-a:3128', 'worker-a']);
  assert.ok(seen.includes('launch') && seen.includes('new-chat') && seen.includes('browser-close'));
});

test('sequential tasks on an inactive profile reuse its rate limiter history', async t => {
  setup(t, 0);
  const limiters = [];
  class ProfileBrowser {
    constructor() { this.page = { url: () => '' }; }
    async launch() { limiters.push(this.rateLimiter); }
    async newChat() {}
    async sendMessage() {}
    async waitForResponse() { return 'done'; }
    async close() {}
  }
  const profileStore = {
    activeName: () => 'main-profile',
    list: () => ({ profiles: [{ name: 'main-profile' }, { name: 'worker-a' }] }),
    runtime: () => ({ ...config, SESSION_DIR: '/sessions/worker-a', SUBAGENT_RATE: { perSec: 2, perMin: 120 } }),
  };
  const pool = new SubagentPool({ rateLimiter: null }, { profileStore, Browser: ProfileBrowser });
  await pool.spawn('one', 0, 1, undefined, 'worker-a');
  await pool.spawn('two', 0, 1, undefined, 'worker-a');
  assert.equal(limiters.length, 2);
  assert.equal(limiters[0], limiters[1]);
});

test('stop while an inactive profile is opening closes its browser and settles', async t => {
  setup(t, 0);
  const seen = [];
  class OpeningBrowser {
    constructor() { this.page = { url: () => '' }; }
    launch() { return new Promise(resolve => { this.finishLaunch = resolve; }); }
    async newChat() { assert.fail('must not start a chat after stop'); }
    async close() { seen.push('close'); this.finishLaunch?.(); }
  }
  const profileStore = {
    activeName: () => 'main-profile',
    list: () => ({ profiles: [{ name: 'main-profile' }, { name: 'worker-a' }] }),
    runtime: () => ({ ...config, SESSION_DIR: '/sessions/worker-a' }),
  };
  const ctrl = new AbortController();
  const pool = new SubagentPool({ rateLimiter: null }, { profileStore, Browser: OpeningBrowser });
  const run = pool.spawn('task', 0, 1, ctrl.signal, 'worker-a');
  await new Promise(resolve => setImmediate(resolve));
  ctrl.abort();
  await assert.rejects(run, /Stopped/);
  assert.ok(seen.length >= 1);
});

const webLimit = () => Object.assign(rateLimit(), { webLimit: true });

test('a web-chat limit and an exhausted busy server are not retried, an API limit is', () => {
  const { isRetryable } = require('../src/subagents');
  assert.equal(isRetryable(webLimit()), false);
  assert.equal(isRetryable(Object.assign(new Error('DeepSeek server still unavailable after 4 retries.'), { code: 'SERVER_BUSY' })), false);
  assert.equal(isRetryable(rateLimit()), true);
});

test('main agent stops on a web-chat limit without opening a new chat', async t => {
  setup(t);
  const agent = new Agent({ runtimeConfig: { ...config, SUBAGENT_RETRY_DELAY: 0 } });
  let newChats = 0;
  agent.browser = {
    sendMessage: async () => {},
    newChat: async () => { newChats++; },
    waitForResponse: async () => { throw webLimit(); },
    page: { url: () => '' },
  };
  await assert.rejects(agent.run('x'), err => err.webLimit === true);
  assert.equal(newChats, 0);
});

test('a web-chat limit during the context summary is rethrown, no fresh chat', async () => {
  const agent = new Agent();
  agent._ctrl = new AbortController();
  agent._chatTask = 'Inspect the project';
  let newChats = 0;
  agent.browser = {
    newChat: async () => { newChats++; },
    sendMessage: async () => {},
    waitForResponse: async () => { throw webLimit(); },
  };
  await assert.rejects(agent._rollover('Continue'), err => err.webLimit === true);
  assert.equal(newChats, 0);
});

/** A page whose busy banner and Continue button never go away */
function busyBrowser(settings) {
  const b = new Browser({ ...config, ...settings });
  const done = { clicks: 0, slots: 0 };
  b.page = {
    evaluate: async () => ({ any: true, afterUser: false }),
    getByRole: () => ({ last: () => ({ isVisible: async () => true, click: async () => { done.clicks++; } }) }),
    waitForTimeout: async () => {},
  };
  b.rateLimiter = { take: async () => { done.slots++; } };
  b._sent = true;
  b._clickStop = async () => {};
  b._hitLimit = async () => false;
  b._getMessageCount = async () => 0;
  return { b, done };
}

test('busy pauses double up to a minute, then SERVER_BUSY after exactly BUSY_MAX_RETRIES actions', async t => {
  const timers = require('node:timers/promises');
  const pauses = [];
  t.mock.method(timers, 'setTimeout', async ms => { pauses.push(ms); });
  // browser.js binds setTimeout when it loads, so load a copy that sees the mock
  const file = require.resolve('../src/browser');
  const cached = require.cache[file];
  delete require.cache[file];
  const Fresh = require(file);
  require.cache[file] = cached;
  const { b, done } = busyBrowser({ BUSY_MAX_RETRIES: 6, BUSY_RETRY_DELAY: 5_000 });
  Object.setPrototypeOf(b, Fresh.prototype);
  await assert.rejects(b.waitForResponse(), { code: 'SERVER_BUSY', message: 'DeepSeek server still unavailable after 6 retries.' });
  assert.deepEqual(pauses, [5_000, 10_000, 20_000, 40_000, 60_000, 60_000]);
  assert.deepEqual(done, { clicks: 6, slots: 6 });
});

test('abort interrupts a long busy pause at once', async () => {
  const { b, done } = busyBrowser({ BUSY_RETRY_DELAY: 60_000 });
  const ctrl = new AbortController();
  const started = Date.now();
  setTimeout(() => ctrl.abort(), 20);
  await assert.rejects(b.waitForResponse(true, { signal: ctrl.signal }));
  assert.ok(Date.now() - started < 5_000);
  assert.equal(done.clicks, 0);
});
