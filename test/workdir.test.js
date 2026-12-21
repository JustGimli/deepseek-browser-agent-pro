'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const home = fs.mkdtempSync(path.join(os.tmpdir(), 'dsa-wd-'));
process.env.HOME = process.env.USERPROFILE = home;
const config = require('../src/config');
const workdir = require('../src/workdir');
const Agent = require('../src/agent');
const snapshot = { ...config };
test.after(() => { Object.assign(config, snapshot); fs.rmSync(home, { recursive: true, force: true }); });

const mk = (...p) => { const d = path.join(home, ...p); fs.mkdirSync(d, { recursive: true }); return d; };

test('listDirs returns sorted folders only, hidden ones apart, with parent and home', () => {
  const root = mk('tree');
  for (const d of ['beta', 'Alpha', '.git', 'gamma']) mk('tree', d);
  fs.writeFileSync(path.join(root, 'file.txt'), 'x');
  fs.symlinkSync(path.join(root, 'beta'), path.join(root, 'link'));
  const r = workdir.listDirs(root);
  assert.equal(r.path, root);
  assert.equal(r.parent, home);
  assert.equal(r.home, os.homedir());
  assert.deepEqual(r.dirs, ['Alpha', 'beta', 'gamma', 'link']);
  assert.deepEqual(r.hidden, ['.git']);
  assert.equal(workdir.listDirs('').path, os.homedir());
  assert.equal(workdir.listDirs('~/tree').path, root);
  assert.equal(workdir.listDirs('/').parent, null);
  assert.throws(() => workdir.listDirs(path.join(root, 'file.txt')), /Not a directory/);
  assert.throws(() => workdir.listDirs(path.join(root, 'missing')), /Not a directory/);
});

test('recent folders: newest first, deduped, capped, missing ones dropped', () => {
  const dirs = Array.from({ length: 10 }, (_, i) => mk('r', String(i)));
  for (const d of dirs) workdir.remember(d);
  workdir.remember(dirs[5]);
  const r = workdir.recent();
  assert.equal(r.length, workdir.MAX_RECENT);
  assert.equal(r[0], dirs[5]);
  assert.equal(new Set(r).size, r.length);
  assert.equal(workdir.lastDir(), dirs[5]);
  if (process.platform !== 'win32') assert.equal(fs.statSync(path.join(home, '.deepseek-agent', 'state.json')).mode & 0o777, 0o600);
  fs.rmSync(dirs[5], { recursive: true });
  assert.ok(!workdir.recent().includes(dirs[5]));
  assert.equal(workdir.lastDir(), null);
});

test('setWorkingDir: validates, refuses while running, opens a fresh chat only when the chat has started', async () => {
  const agent = new Agent();
  let chats = 0;
  agent.browser = { newChat: async () => { chats++; } };
  const a = mk('wd', 'a'), b = mk('wd', 'b'), c = mk('wd', 'c');
  await agent.setWorkingDir(a);
  assert.equal(config.WORKING_DIR, a);
  assert.equal(chats, 0, 'untouched chat keeps going');
  await assert.rejects(agent.setWorkingDir(path.join(home, 'nope')), /Not a directory/);
  agent.conversation.primed = true;
  await agent.setWorkingDir(b);
  assert.equal(chats, 1);
  assert.equal(config.WORKING_DIR, b);
  assert.equal(agent.conversation.primed, false);
  assert.equal(workdir.lastDir(), b);
  agent._running = true;
  await assert.rejects(agent.setWorkingDir(c), /busy/);
  assert.equal(config.WORKING_DIR, b);
});
