'use strict';
const test   = require('node:test');
const assert = require('node:assert');
const fs     = require('node:fs');
const os     = require('node:os');
const path   = require('node:path');
const http   = require('node:http');
const { execFileSync } = require('node:child_process');
const config = require('../src/config');
const { executeTool } = require('../src/tools');

const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'dsa-extra-'));
config.WORKING_DIR = dir;
const w = (p, c) => { fs.mkdirSync(path.dirname(path.join(dir, p)), { recursive: true }); fs.writeFileSync(path.join(dir, p), c); };
const r = p => fs.readFileSync(path.join(dir, p), 'utf8');
test.after(() => fs.rmSync(dir, { recursive: true, force: true }));

test('move_file / copy_file / make_directory', async () => {
  w('m/a.txt', 'A');
  await executeTool('make_directory', { path: 'x/y/z' });
  assert.ok(fs.statSync(path.join(dir, 'x/y/z')).isDirectory());
  await executeTool('copy_file', { from: 'm', to: 'm2' });
  assert.strictEqual(r('m2/a.txt'), 'A');
  await assert.rejects(executeTool('copy_file', { from: 'm', to: 'm2' }), /already exists/);
  w('m/a.txt', 'B');
  await executeTool('copy_file', { from: 'm', to: 'm2', overwrite: true });
  assert.strictEqual(r('m2/a.txt'), 'B');
  await executeTool('move_file', { from: 'm2/a.txt', to: 'n/deep/b.txt' });
  assert.strictEqual(r('n/deep/b.txt'), 'B');
  assert.ok(!fs.existsSync(path.join(dir, 'm2/a.txt')));
  await assert.rejects(executeTool('move_file', { from: 'nope', to: 'q' }), /Not found/);
});

test('multi_edit applies in order and is atomic', async () => {
  w('e.js', 'one\ntwo\nthree\n');
  await executeTool('multi_edit', { path: 'e.js', edits: [{ old_text: 'one', new_text: 'uno' }, { old_text: 'uno\ntwo', new_text: 'UNO\nDOS' }] });
  assert.strictEqual(r('e.js'), 'UNO\nDOS\nthree\n');
  const before = r('e.js');
  await assert.rejects(executeTool('multi_edit', { path: 'e.js', edits: [{ old_text: 'three', new_text: '3' }, { old_text: 'missing', new_text: 'x' }] }), /edit 2\/2.*Nothing was written/s);
  assert.strictEqual(r('e.js'), before);
  w('d.js', 'a a');
  await assert.rejects(executeTool('multi_edit', { path: 'd.js', edits: [{ old_text: 'a', new_text: 'b' }] }), /matches 2 times/);
  assert.strictEqual(r('d.js'), 'a a');
});

let hasGit = true;
try { execFileSync('git', ['--version'], { stdio: 'ignore' }); } catch { hasGit = false; }

test('git tools in a temp repo', { skip: !hasGit }, async () => {
  const repo = fs.mkdtempSync(path.join(os.tmpdir(), 'dsa-git-'));
  const old = config.WORKING_DIR;
  config.WORKING_DIR = repo;
  try {
    const g = (...a) => execFileSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@t', ...a], { cwd: repo, stdio: 'ignore' });
    g('init', '-q');
    fs.writeFileSync(path.join(repo, 'f.txt'), 'v1\n');
    g('add', '.'); g('commit', '-q', '-m', 'first commit');
    fs.writeFileSync(path.join(repo, 'f.txt'), 'v2\n');
    fs.writeFileSync(path.join(repo, 'new.txt'), 'n\n');
    assert.match(await executeTool('git_status', {}), /f\.txt[\s\S]*new\.txt/);
    assert.match(await executeTool('git_diff', {}), /-v1\n\+v2/);
    assert.match(await executeTool('git_diff', { path: 'f.txt' }), /\+v2/);
    assert.strictEqual(await executeTool('git_diff', { staged: true }), '(no output)');
    g('add', 'f.txt');
    assert.match(await executeTool('git_diff', { staged: true }), /\+v2/);
    assert.match(await executeTool('git_log', { limit: 5 }), /first commit/);
    const ac = new AbortController(); ac.abort();
    await assert.rejects(executeTool('git_log', {}, { signal: ac.signal }), /abort/i);
  } finally { config.WORKING_DIR = old; fs.rmSync(repo, { recursive: true, force: true }); }
});

test('git_status outside a repo reports git error', { skip: !hasGit }, async () => {
  const plain = fs.mkdtempSync(path.join(os.tmpdir(), 'dsa-nogit-'));
  const old = config.WORKING_DIR; config.WORKING_DIR = plain;
  try { await assert.rejects(executeTool('git_status', {}), /not a git repository/i); }
  finally { config.WORKING_DIR = old; fs.rmSync(plain, { recursive: true, force: true }); }
});

test('http_request: methods, JSON body, headers, errors', async t => {
  const server = http.createServer((req, res) => {
    if (req.url === '/slow') return; // never answers
    let b = '';
    req.on('data', c => b += c);
    req.on('end', () => {
      res.writeHead(201, { 'Content-Type': 'application/json', 'X-Seen': req.headers['x-test'] || '' });
      res.end(JSON.stringify({ method: req.method, ct: req.headers['content-type'], body: b }));
    });
  });
  await new Promise(ok => server.listen(0, '127.0.0.1', ok));
  t.after(() => { server.closeAllConnections?.(); server.close(); });
  const base = `http://127.0.0.1:${server.address().port}`;

  const out = await executeTool('http_request', { url: base + '/x', method: 'post', headers: { 'X-Test': 'yes' }, body: { a: 1 } });
  assert.match(out, /^\[HTTP 201 /);
  assert.match(out, /x-seen: yes/);
  assert.match(out, /"method":"POST"/);
  assert.match(out, /application\/json/);
  assert.match(out, /\{\\"a\\":1\}/);

  await assert.rejects(executeTool('http_request', { url: 'file:///etc/passwd' }), /Invalid URL/);
  await assert.rejects(executeTool('http_request', { url: base + '/slow', timeout: 0.0001 }), /timed out|failed/);
  const ac = new AbortController();
  setTimeout(() => ac.abort(), 50);
  await assert.rejects(executeTool('http_request', { url: base + '/slow' }, { signal: ac.signal }), /aborted/);
});

test('todo_write validates, renders and attributes the plan to the current chat task', async t => {
  const { bus } = require('../src/events');
  const events = [];
  const onEvent = event => events.push(event);
  bus.on('event', onEvent); t.after(() => bus.off('event', onEvent));
  const out = await executeTool('todo_write', { items: [{ content: 'a', status: 'completed' }, { content: 'b', status: 'in_progress' }, { content: 'c' }] }, { agentId: 'main', chatId: 'chat-plan', taskId: 'task-plan' });
  assert.match(out, /1\/3 done/);
  assert.match(out, /\[x\] a\n\[~\] b\n\[ \] c/);
  assert.deepEqual(events.find(event => event.type === 'todo'), { type: 'todo', ts: events.find(event => event.type === 'todo').ts, agentId: 'main', chatId: 'chat-plan', taskId: 'task-plan', items: [
    { content: 'a', status: 'completed' }, { content: 'b', status: 'in_progress' }, { content: 'c', status: 'pending' },
  ] });
  await assert.rejects(executeTool('todo_write', { items: [{ content: 'a', status: 'bogus' }] }), /status must be/);
  await assert.rejects(executeTool('todo_write', { items: [{ content: '' }] }), /content/);
  await assert.rejects(executeTool('todo_write', { items: 'x' }), /array/);
});

test('ask_user needs ctx.askUser', async () => {
  await assert.rejects(executeTool('ask_user', { question: 'q?' }, {}), /not available/);
  let seen;
  const out = await executeTool('ask_user', { question: 'q?', options: ['a', 'b'] }, { askUser: async (q, o) => { seen = [q, o]; return 'b'; } });
  assert.deepStrictEqual(seen, ['q?', ['a', 'b']]);
  assert.match(out, /User answered: b/);
});
