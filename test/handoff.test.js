'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const home = fs.mkdtempSync(path.join(os.tmpdir(), 'dsa-handoff-'));
process.env.HOME = process.env.USERPROFILE = home;
const config = require('../src/config');
const profiles = require('../src/profiles');
const server = require('../src/desktop');
const Agent = require('../src/agent');
const { setStatus } = require('../src/events');

const browsers = new Map();
const loggedOut = new Set(); // profiles whose launch waits for a login, like the real browser
const logins = []; // every time a login was asked for
class FakeBrowser {
  constructor(settings, { profileName }) {
    Object.assign(this, { config: settings, profileName, sent: [], replies: [], chats: 0 });
    this.page = { url: () => `https://chat.deepseek.com/a/chat/s/${profileName}-${this.chats}` };
    browsers.set(profileName, this);
  }
  async launch({ signal } = {}) {
    this.context = {};
    if (!loggedOut.has(this.profileName)) return;
    logins.push(this.profileName);
    signal?.addEventListener('abort', () => this.close(), { once: true });
    setStatus({ loginRequired: true, loginProfile: this.profileName });
    await new Promise((_, reject) => { this.rejectLogin = reject; });
  }
  async relaunch() {}
  async newChat() { this.chats++; }
  async sendMessage(text) { this.sent.push(text); }
  async waitForResponse() {
    const reply = this.replies.shift() || 'Done.';
    if (reply instanceof Error) throw reply;
    return reply;
  }
  async close() {
    this.context = null;
    if (!this.rejectLogin) return;
    setStatus({ loginRequired: false, loginProfile: null });
    this.rejectLogin(new Error('The browser was closed before login finished.'));
    this.rejectLogin = null;
  }
}

test.after(() => fs.rmSync(home, { recursive: true, force: true }));

const read = file => '```tool_call\n' + JSON.stringify({ name: 'read_file', args: { path: file } }) + '\n```';
const settle = async until => {
  for (let i = 0; i < 200 && !until(); i++) await new Promise(resolve => setTimeout(resolve, 10));
  assert.ok(until(), 'timed out');
};

test('a chat stopped in profile A continues in profile B with its successful actions', async t => {
  const dir = fs.mkdtempSync(path.join(home, 'work-'));
  fs.writeFileSync(path.join(dir, 'ok.txt'), 'CARRIED CONTENT');
  const previousDir = config.WORKING_DIR;
  config.WORKING_DIR = dir;
  profiles.create('second');
  const agent = new Agent({ Browser: FakeBrowser });
  await agent.init({ mcp: false });
  const panel = await server.start(agent);
  t.after(async () => {
    panel.close();
    await agent.shutdown();
    config.WORKING_DIR = previousDir;
  });

  browsers.get('default').replies.push(read('ok.txt') + '\n' + read('missing-file.txt'));
  await panel.call('POST', '/api/task', { text: 'Read both files' });
  await settle(() => !agent.busy);
  const chatId = agent.chatId;

  await panel.call('POST', '/api/profiles/second/activate');
  await settle(() => agent.profileName === 'second' && agent.chatId === chatId && !agent.starting);
  await panel.call('POST', '/api/task', { text: 'продолжи' });
  await settle(() => !agent.busy);

  const sent = browsers.get('second').sent[0];
  assert.match(sent, /LOCAL HISTORY OF THIS CHAT[\s\S]*Read both files[\s\S]*read_file \{"path":"ok\.txt"\}[\s\S]*CARRIED CONTENT[\s\S]*NEW USER MESSAGE:\nпродолжи/);
  assert.doesNotMatch(sent.slice(sent.indexOf('LOCAL HISTORY OF THIS CHAT')), /missing-file/);
  assert.equal(agent.chatId, chatId);
  const bundle = (await panel.call('GET', `/api/chats/${chatId}`));
  assert.equal(bundle.chat.profile, 'second');
  assert.match(bundle.chat.url, /second-/);
  assert.ok(bundle.messages.some(m => m.text === 'Read both files') && bundle.messages.some(m => m.text === 'продолжи'));
});

test('continuing a saved chat of another profile sends its history at once', async t => {
  const dir = fs.mkdtempSync(path.join(home, 'work-'));
  fs.writeFileSync(path.join(dir, 'ok.txt'), 'SAVED CONTENT');
  const previousDir = config.WORKING_DIR;
  config.WORKING_DIR = dir;
  profiles.create('third');
  profiles.create('fourth');
  profiles.activate('third');
  const agent = new Agent({ Browser: FakeBrowser });
  await agent.init({ mcp: false });
  const panel = await server.start(agent);
  t.after(async () => {
    panel.close();
    await agent.shutdown();
    config.WORKING_DIR = previousDir;
  });

  browsers.get('third').replies.push(read('ok.txt'), new Error('boom'));
  await panel.call('POST', '/api/task', { text: 'Read the file' });
  await settle(() => !agent.busy);
  const chatId = agent.chatId;
  const sentByOwner = browsers.get('third').sent.length;
  await panel.call('POST', '/api/new-chat');
  await panel.call('POST', '/api/profiles/fourth/activate');
  await settle(() => agent.profileName === 'fourth' && !agent.starting);

  const resumed = await panel.call('POST', `/api/chats/${chatId}/resume`);
  assert.equal(resumed.continued, true);
  await settle(() => !agent.busy && browsers.get('fourth').sent.length);
  assert.equal(browsers.get('fourth').sent.length, 1);
  assert.match(browsers.get('fourth').sent[0], /LOCAL HISTORY OF THIS CHAT[\s\S]*read_file \{"path":"ok\.txt"\}[\s\S]*SAVED CONTENT/);
  assert.equal(browsers.get('third').sent.length, sentByOwner);
  assert.equal(profiles.activeName(), 'fourth');
});

test('a logged-out active profile can be left, and a cancelled start activates nothing', async t => {
  const dir = fs.mkdtempSync(path.join(home, 'work-'));
  const previousDir = config.WORKING_DIR;
  config.WORKING_DIR = dir;
  profiles.create('dead');
  profiles.create('alive');
  profiles.create('unfinished-login');
  profiles.activate('dead');
  let agent = new Agent({ Browser: FakeBrowser });
  await agent.init({ mcp: false });
  let panel = await server.start(agent);
  t.after(async () => {
    loggedOut.clear();
    panel.close();
    await agent.shutdown();
    setStatus({ loginRequired: false, loginProfile: null });
    config.WORKING_DIR = previousDir;
  });
  browsers.get('dead').replies.push(new Error('boom'));
  await panel.call('POST', '/api/task', { text: 'Work of the dead account' });
  await settle(() => !agent.busy);
  const chatId = agent.chatId;
  panel.close();
  await agent.shutdown();

  // The next start of the app: the active account asks for a login nobody can do.
  loggedOut.add('dead');
  logins.length = 0;
  agent = new Agent({ Browser: FakeBrowser });
  const started = agent.init({ mcp: false }).catch(err => err);
  panel = await server.start(agent);
  await panel.call('POST', '/api/profiles/alive/activate');
  assert.match((await started).message, /closed before login finished/);
  await settle(() => agent.profileName === 'alive' && !agent.starting);
  assert.equal(profiles.activeName(), 'alive');
  assert.deepEqual(logins, ['dead']);

  assert.equal((await panel.call('POST', `/api/chats/${chatId}/resume`)).continued, true);
  await settle(() => !agent.busy && browsers.get('alive').sent.length);
  assert.match(browsers.get('alive').sent[0], /LOCAL HISTORY OF THIS CHAT[\s\S]*Work of the dead account/);

  loggedOut.add('unfinished-login');
  logins.length = 0;
  await panel.call('POST', '/api/profiles/unfinished-login/activate');
  await settle(() => logins.length);
  await panel.call('POST', '/api/profiles/unfinished-login/stop');
  await new Promise(resolve => setTimeout(resolve, 100));
  assert.equal(profiles.activeName(), 'alive');
  assert.equal(agent.profileName, 'alive');
  assert.deepEqual(logins, ['unfinished-login']);
});
