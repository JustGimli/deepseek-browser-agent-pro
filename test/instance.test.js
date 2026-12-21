'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { handoff, listen } = require('../src/instance');

test('second launch hands off a project through a private local socket', async t => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'dsa-instance-'));
  const socket = path.join(root, 'panel.sock');
  const received = [];
  const instance = await listen(async dir => received.push(dir), socket);
  t.after(async () => { await instance.close(); fs.rmSync(root, { recursive: true, force: true }); });
  assert.equal(fs.statSync(socket).mode & 0o777, 0o600);
  assert.equal(await handoff('/tmp/example', socket), true);
  assert.deepEqual(received, ['/tmp/example']);
  await assert.rejects(listen(() => {}, socket), /EADDRINUSE/);
  assert.equal(await handoff(null, socket), true);
});

test('instance startup does not remove a non-socket file', async t => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'dsa-instance-file-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const socket = path.join(root, 'panel.sock');
  fs.writeFileSync(socket, 'keep this file');
  await assert.rejects(listen(() => {}, socket), /EADDRINUSE/);
  assert.equal(fs.readFileSync(socket, 'utf8'), 'keep this file');
});
