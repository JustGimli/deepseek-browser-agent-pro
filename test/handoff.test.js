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

const browsers = new Map();
class FakeBrowser {
  constructor(settings, { profileName }) {
    Object.assign(this, { config: settings, sent: [], replies: [], chats: 0 });
    this.page = { url: () => `https://chat.deepseek.com/a/chat/s/${profileName}-${this.chats}` };
    browsers.set(profileName, this);
  }
  async launch() { this.context = {}; }
  async relaunch() {}
  async newChat() { this.chats++; }
  async sendMessage(text) { this.sent.push(text); }
  async waitForResponse() { return this.replies.shift() || 'Done.'; }
  async close() { this.context = null; }
}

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
    fs.rmSync(home, { recursive: true, force: true });
  });

  const read = file => '```tool_call\n' + JSON.stringify({ name: 'read_file', args: { path: file } }) + '\n```';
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
