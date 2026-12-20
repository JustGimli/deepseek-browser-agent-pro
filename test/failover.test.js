'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const Agent = require('../src/agent');
const Browser = require('../src/browser');
const config = require('../src/config');
const { SubagentPool } = require('../src/subagents');
const { TOOLS, registerTool } = require('../src/tools');
const { bus } = require('../src/events');

const rateLimit = () => Object.assign(new Error('DeepSeek rate limit'), { code: 'RATE_LIMIT' });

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
  await assert.rejects(b.waitForResponse(), err => err.code === 'RATE_LIMIT' && /rate limit/.test(err.message));
});

test('proxyOption splits credentials from the server url', () => {
  assert.equal(Browser.proxyOption(''), undefined);
  assert.deepEqual(Browser.proxyOption('http://us%40er:p%3Aw@10.0.0.1:3128'), { server: 'http://10.0.0.1:3128', username: 'us@er', password: 'p:w' });
  assert.deepEqual(Browser.proxyOption('socks5://h:1080'), { server: 'socks5://h:1080' });
});

test('subagent that hits a rate limit is replaced by a new worker that gets the progress summary', async t => {
  const events = setup(t);
  registerTool('audit_progress', { parameters: {}, execute: async () => 'step output 42' });
  t.after(() => delete TOOLS.audit_progress);
  const { pool, sent } = fakePool([
    ['tool_call\n{"name":"audit_progress","args":{}}', rateLimit()],
    ['All finished, nothing else to do.'],
  ]);
  const result = await pool.spawn('build the thing', 0, 1, undefined);
  assert.equal(result, 'All finished, nothing else to do.');
  const second = sent.find(([tab]) => tab === 2)[1];
  assert.match(second, /ORIGINAL TASK:\nbuild the thing/);
  assert.match(second, /PROGRESS SO FAR \(previous attempt failed: DeepSeek rate limit\)/);
  assert.match(second, /audit_progress/);
  assert.match(second, /step output 42/);
  assert.match(second, /Continue from here, do not redo finished steps\./);
  assert.match(second, /SUBAGENT MODE/i, 'the new chat gets the full system prompt');
  const ids = events.filter(e => e.type === 'agent' && e.status === 'idle').map(e => e.id);
  assert.equal(ids.length, 2);
  assert.notEqual(ids[0], ids[1]);
  assert.ok(events.some(e => e.type === 'link' && e.kind === 'failover' && e.from === ids[0] && e.to === ids[1]));
  assert.ok(events.some(e => e.type === 'agent' && e.id === ids[0] && e.status === 'failover'));
  assert.ok(events.some(e => e.type === 'link' && e.kind === 'result' && e.from === ids[1]));
});

test('failover gives up after SUBAGENT_RETRIES and surfaces the error', async t => {
  setup(t, 2);
  const { pool, sent } = fakePool([[rateLimit()], [rateLimit()], [rateLimit()], ['never reached']]);
  await assert.rejects(pool.spawn('task', 0, 1), err => err.code === 'RATE_LIMIT');
  assert.equal(new Set(sent.map(([tab]) => tab)).size, 3);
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
  setup(t);
  registerTool('audit_main_progress', { parameters: {}, execute: async () => 'main step output' });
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
});

test('main agent surfaces the rate limit once retries are used up', async t => {
  setup(t, 1);
  const agent = new Agent();
  agent.browser = { sendMessage: async () => {}, waitForResponse: async () => { throw rateLimit(); }, newChat: async () => {}, page: { url: () => '' } };
  await assert.rejects(agent.run('x'), err => err.code === 'RATE_LIMIT');
  assert.equal(agent.busy, false);
});
