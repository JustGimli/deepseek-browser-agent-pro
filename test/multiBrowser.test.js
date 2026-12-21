'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const home = fs.mkdtempSync(path.join(os.tmpdir(), 'dsa-multi-browser-'));
process.env.HOME = process.env.USERPROFILE = home;
const profiles = require('../src/profiles');
const Agent = require('../src/agent');

const launches = [];
const tabs = [];
class Browser {
  constructor(runtime, { profileName } = {}) {
    this.config = runtime;
    this.profileName = profileName || 'default';
    this.context = null;
    this.page = { bringToFront: async () => {} };
  }
  async launch({ signal } = {}) {
    signal?.throwIfAborted();
    launches.push(this.profileName);
    this.context = {};
    this.onStateChange?.(true);
  }
  async close() { this.context = null; this.onStateChange?.(false); }
  async relaunch() { await this.close(); await this.launch(); }
  async newChat() {}
  async openTab() {
    const tab = {
      config: this.config,
      page: { url: () => '', close: async () => { tab.closed = true; } },
      sendMessage: async () => {},
      waitForResponse: async () => 'worker result',
      newChat: async () => {},
    };
    tabs.push(tab);
    return tab;
  }
}

test('multiple profile browsers stay open and a subagent reuses one without closing it', async t => {
  profiles.create('one');
  profiles.create('two');
  const agent = new Agent({ browser: new Browser(profiles.runtime('default')), Browser });
  t.after(async () => { await agent.shutdown(); fs.rmSync(home, { recursive: true, force: true }); });
  await agent.init({ mcp: false });
  const first = agent.startProfile('one');
  assert.equal(agent.startProfile('one'), first, 'a repeated start shares the launch');
  await Promise.all([first, agent.startProfile('two')]);
  assert.deepEqual(agent.browserStates(), { default: true, one: true, two: true });
  assert.deepEqual(launches, ['default', 'one', 'two']);
  assert.ok(agent._browsers.get('two').rateLimiter, 'an open worker profile has its own rate limiter');

  const defaultLimiter = agent.browser.rateLimiter;
  profiles.activate('one');
  await agent.restartBrowser();
  assert.deepEqual(agent.browserStates(), { default: true, one: true, two: true });
  assert.equal(agent.profileName, 'one');
  assert.equal(agent._browsers.get('default').rateLimiter, defaultLimiter, 'the old profile keeps its rate history');
  assert.notEqual(agent.browser.rateLimiter, defaultLimiter);
  assert.deepEqual(launches, ['default', 'one', 'two'], 'switching does not relaunch an open profile');

  agent.config.WORKING_DIR = home;
  assert.equal(await agent._subagentPool.spawn('work', 0, 1, undefined, 'two'), 'worker result');
  assert.equal(tabs.at(-1).config.WORKING_DIR, home, 'reused profile follows the current project');
  assert.equal(tabs.at(-1).closed, true);
  assert.equal(agent.browserStates().two, true, 'the worker only closes its tab');
  assert.deepEqual(launches, ['default', 'one', 'two']);

  await agent.closeProfile('two');
  assert.deepEqual(agent.browserStates(), { default: true, one: true });
  await agent.startProfile('two');
  assert.equal(launches.filter(name => name === 'two').length, 2);

  agent._subagentPool.openBrowser = () => new Promise(() => {});
  const stop = new AbortController();
  const waiting = agent._subagentPool.spawn('work', 0, 1, stop.signal, 'two');
  stop.abort();
  await assert.rejects(waiting, /Stopped/);

  agent.browser.onMainPageClosed();
  await new Promise(resolve => setImmediate(resolve));
  assert.deepEqual(agent.browserStates(), { default: false, one: false, two: false });
  assert.equal(agent.ready, false);
});
