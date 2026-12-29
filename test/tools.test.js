'use strict';
const test   = require('node:test');
const assert = require('node:assert');
const fs     = require('node:fs');
const os     = require('node:os');
const path   = require('node:path');
const config = require('../src/config');
const { executeTool } = require('../src/tools');
const { stopProcesses } = require('../src/tools/shell');

const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'dsa-tools-'));
config.WORKING_DIR = dir;
const file = (p, c) => { fs.mkdirSync(path.dirname(path.join(dir, p)), { recursive: true }); fs.writeFileSync(path.join(dir, p), c); };
const read = p => fs.readFileSync(path.join(dir, p), 'utf8');
test.after(() => { stopProcesses(); fs.rmSync(dir, { recursive: true, force: true }); });

test('read_file numbers lines and pages long files by whole lines', async () => {
  file('long.txt', Array.from({ length: 20000 }, (_, i) => `line ${i + 1}`).join('\n'));
  const first = await executeTool('read_file', { path: 'long.txt' });
  assert.match(first, /^\[long\.txt \| lines 1–\d+ of 20000\]\n1: line 1\n/);
  const next = Number(first.match(/start_line=(\d+)/)[1]);
  assert.ok(first.includes(`${next - 1}: line ${next - 1}`) && !first.includes('TRUNCATED'));
  const second = await executeTool('read_file', { path: 'long.txt', start_line: next, end_line: next + 1 });
  assert.match(second, new RegExp(`^\\[long\\.txt \\| lines ${next}–${next + 1} of 20000\\]`));
});

test('read_file returns a ~50,000-char file whole in API mode, and half a message in browser mode', async t => {
  file('mid.txt', Array.from({ length: 1000 }, () => 'x'.repeat(49)).join('\n'));
  const chunk = await executeTool('read_file', { path: 'mid.txt' });
  assert.ok(chunk.length <= config.MAX_MESSAGE_CHARS * 0.5 + 100);
  assert.match(chunk, /more: call read_file with start_line=\d+/);
  const { PROVIDER } = config;
  t.after(() => { config.PROVIDER = PROVIDER; });
  config.PROVIDER = 'api';
  const out = await executeTool('read_file', { path: 'mid.txt' });
  assert.match(out, /^\[mid\.txt \| lines 1–1000 of 1000\]/);
  assert.ok(!out.includes('more: call read_file'));
});

test('write_file overwrites and appends', async () => {
  await executeTool('write_file', { path: 'a/b.txt', content: 'one\n' });
  await executeTool('write_file', { path: 'a/b.txt', content: 'two\n', append: true });
  assert.strictEqual(read('a/b.txt'), 'one\ntwo\n');
});

test('replace_in_file keeps "$&" literally and requires a unique match', async () => {
  file('r.js', 'const a = X;\nconst b = Y;\nconst c = Y;\n');
  await executeTool('replace_in_file', { path: 'r.js', find: 'X', replace: '"cost $& $1"' });
  assert.strictEqual(read('r.js').split('\n')[0], 'const a = "cost $& $1";');
  await assert.rejects(executeTool('replace_in_file', { path: 'r.js', find: 'Y', replace: 'Z' }), /matches 2 times/);
  await assert.rejects(executeTool('replace_in_file', { path: 'r.js', find: 'nope', replace: 'Z' }), /No match/);
  await executeTool('replace_in_file', { path: 'r.js', find: 'Y', replace: 'Z', all_occurrences: true });
  await executeTool('replace_in_file', { path: 'r.js', find: 'const (\\w) = Z', replace: 'let $1 = Z', use_regex: true, all_occurrences: true });
  assert.strictEqual(read('r.js'), 'const a = "cost $& $1";\nlet b = Z;\nlet c = Z;\n');
});

test('replace_in_file "No match" points at the first differing line', async () => {
  file('m.js', '  _isJunk(q) {\n    const s = q.trim();\n    if (s.length > 200) return true;\n  }\n');
  await assert.rejects(
    executeTool('replace_in_file', { path: 'm.js', find: '  _isJunk(q) {\n    const s = q.trim();\n    if (s.length > 300) return true;', replace: 'x' }),
    /line 3 of "find" differs from file line 3:\n  file: "    if \(s\.length > 200\)[^\n]*\n  find: "    if \(s\.length > 300\)/
  );
  file('crlf.js', 'a\r\nb\r\n'); // CRLF files match LF snippets (see the CRLF test below)
  await executeTool('replace_in_file', { path: 'crlf.js', find: 'a\nb', replace: 'x' });
  assert.strictEqual(read('crlf.js'), 'x\r\n');
});

test('list_directory / find_files / search_in_files skip node_modules and work without a shell', async () => {
  file('src/app.test.js', 'it("x")\n// TODO: fix "quotes" $(here)\n');
  file('src/app.js', 'one\ntwo\nthree\nfour\n');
  file('node_modules/pkg/index.js', '// TODO: fix');
  assert.match(await executeTool('list_directory', { recursive: true }), /^src\/$/m);
  assert.doesNotMatch(await executeTool('list_directory', { recursive: true }), /node_modules/);
  assert.strictEqual(await executeTool('find_files', { pattern: '*.test.js' }), path.join('src', 'app.test.js'));
  assert.match(await executeTool('search_in_files', { pattern: 'TODO: fix "quotes" $(here)' }), /^src\/app\.test\.js:2: \/\/ TODO/m);
  assert.strictEqual(
    await executeTool('search_in_files', { pattern: '^three$', context_lines: 1 }),
    'src/app.js:2- two\nsrc/app.js:3: three\nsrc/app.js:4- four'
  );
});

test('run_command returns stdout+stderr and reports failures', async () => {
  assert.strictEqual(await executeTool('run_command', { command: 'echo out; echo err 1>&2' }), 'out\nerr');
  await assert.rejects(executeTool('run_command', { command: 'echo bad; exit 3' }), /exit code 3[\s\S]*bad/);
});

test('run_command timeout and abort kill the process without blocking the event loop', async () => {
  await assert.rejects(executeTool('run_command', { command: 'sleep 5', timeout: 300 }), /timed out after 300 ms/);

  const ctrl  = new AbortController();
  let ticks   = 0;
  const timer = setInterval(() => ticks++, 20);
  setTimeout(() => ctrl.abort(), 300);
  const t0 = Date.now();
  await assert.rejects(executeTool('run_command', { command: 'sleep 5' }, { signal: ctrl.signal }), /stopped by user/);
  clearInterval(timer);
  assert.ok(Date.now() - t0 < 2_000 && ticks > 5, 'event loop kept running and the command died fast');
});

test('run_command background returns pid + log and keeps running', async () => {
  const out = await executeTool('run_command', { command: 'echo started; sleep 30', background: true });
  assert.match(out, /running, pid (\d+)/);
  assert.match(out, /First output:\nstarted/);
  const pid = Number(out.match(/pid (\d+)/)[1]);
  assert.doesNotThrow(() => process.kill(pid, 0));
  stopProcesses();
  await new Promise(r => setTimeout(r, 200));
  assert.throws(() => process.kill(pid, 0));
});

test('replace_in_file / multi_edit keep CRLF files CRLF and accept LF snippets', async () => {
  file('crlf.txt', 'a\r\nb\r\nc\r\n');
  await executeTool('replace_in_file', { path: 'crlf.txt', find: 'a\nb', replace: 'A\nB' });
  assert.strictEqual(read('crlf.txt'), 'A\r\nB\r\nc\r\n');
  await executeTool('multi_edit', { path: 'crlf.txt', edits: [{ old_text: 'B\nc', new_text: 'B\nC' }] });
  assert.strictEqual(read('crlf.txt'), 'A\r\nB\r\nC\r\n');
  file('lf.txt', 'x\ny\n');
  await executeTool('replace_in_file', { path: 'lf.txt', find: '^y$', replace: 'Y', use_regex: true });
  assert.strictEqual(read('lf.txt'), 'x\nY\n');
  await assert.rejects(executeTool('replace_in_file', { path: 'lf.txt', find: '(', replace: '', use_regex: true }), /Invalid regex/);
});

test('read_file: binary refused, trailing newline is not a line, CRLF not shown', async () => {
  fs.writeFileSync(path.join(dir, 'bin.dat'), Buffer.from([1, 2, 0, 3]));
  await assert.rejects(executeTool('read_file', { path: 'bin.dat' }), /binary/);
  file('two.txt', 'a\r\nb\r\n');
  const out = await executeTool('read_file', { path: 'two.txt' });
  assert.match(out, /lines 1–2 of 2\]\n1: a\n2: b$/);
});

test('move_file onto itself is refused and keeps the file; "~" expands', async () => {
  file('same.txt', 'keep');
  await assert.rejects(executeTool('move_file', { from: 'same.txt', to: './same.txt', overwrite: true }), /same path/);
  assert.strictEqual(read('same.txt'), 'keep');
  file('d1/f.txt', 'x');
  await assert.rejects(executeTool('move_file', { from: 'd1', to: 'd1/sub' }), /into itself/);
  assert.strictEqual(require('../src/tools/util').resolve('~/x'), path.join(os.homedir(), 'x'));
});

test('write_files validates everything before writing; delete_file refuses directories', async () => {
  await assert.rejects(executeTool('write_files', { files: [{ path: 'ok1.txt', content: 'a' }, { path: 'bad.txt' }] }), /nothing was written/);
  assert.ok(!fs.existsSync(path.join(dir, 'ok1.txt')));
  await assert.rejects(executeTool('delete_file', { path: 'd1' }), /is a directory/);
  await executeTool('write_file', { path: 'obj.json', content: { a: 1 } });
  assert.deepStrictEqual(JSON.parse(read('obj.json')), { a: 1 });
});

test('run_command: bad cwd is a clear error; stop signal kills it', async () => {
  await assert.rejects(executeTool('run_command', { command: 'echo hi', cwd: 'nope/nowhere' }), /does not exist/);
  const ac = new AbortController();
  setTimeout(() => ac.abort(), 200);
  const t0 = Date.now();
  await assert.rejects(executeTool('run_command', { command: 'node -e "setTimeout(()=>{},30000)"' }, { signal: ac.signal }), /stopped by user/);
  assert.ok(Date.now() - t0 < 5000);
});

test('search_in_files: empty pattern refused, CRLF files match cleanly', async () => {
  file('s.txt', 'foo\r\nbar\r\n');
  await assert.rejects(executeTool('search_in_files', { pattern: '' }), /non-empty/);
  const out = await executeTool('search_in_files', { pattern: 'foo', file_pattern: 's.txt' });
  assert.ok(!out.includes('\r'));
});

test('browser_* tools refuse subagents and executeTool rejects non-object args', async () => {
  await assert.rejects(executeTool('browser_snapshot', {}, { isSubagent: true }), /not available to subagents/);
  await assert.rejects(executeTool('read_file', ['x']), /must be a JSON object/);
});

test('move_file overwrite never destroys the source when target is an ancestor', async () => {
  file('mv/a/b/keep.txt', 'data');
  await assert.rejects(executeTool('move_file', { from: 'mv/a/b', to: 'mv/a', overwrite: true }), /contains|into itself/);
  await assert.rejects(executeTool('move_file', { from: 'mv/a', to: 'mv/a/b/c', overwrite: true }), /into itself/);
  assert.strictEqual(read('mv/a/b/keep.txt'), 'data');
});

test('move_file overwrite replaces target, restores it when the move fails', async () => {
  file('mv2/src.txt', 'new'); file('mv2/dst.txt', 'old');
  await executeTool('move_file', { from: 'mv2/src.txt', to: 'mv2/dst.txt', overwrite: true });
  assert.strictEqual(read('mv2/dst.txt'), 'new');
  assert.deepStrictEqual(fs.readdirSync(path.join(dir, 'mv2')), ['dst.txt']);
  // parent of the target is a file -> mkdir fails before anything is touched
  file('mv2/s2.txt', 'x'); file('mv2/blocker', 'b');
  await assert.rejects(executeTool('move_file', { from: 'mv2/s2.txt', to: 'mv2/blocker/t', overwrite: true }));
  assert.strictEqual(read('mv2/blocker'), 'b');
});

test('copy_file refuses same path and ancestor target', async () => {
  file('cp/a/b.txt', 'x');
  await assert.rejects(executeTool('copy_file', { from: 'cp/a', to: 'cp', overwrite: true }), /contains/);
  await assert.rejects(executeTool('copy_file', { from: 'cp/a/b.txt', to: 'cp/a/b.txt', overwrite: true }), /same/);
  assert.strictEqual(read('cp/a/b.txt'), 'x');
});

test('edits keep original line endings of untouched lines in mixed files', async () => {
  file('mixed.txt', 'a\r\nb\nc\r\nd\r\ne\n');
  await executeTool('replace_in_file', { path: 'mixed.txt', find: 'c', replace: 'C' });
  assert.strictEqual(read('mixed.txt'), 'a\r\nb\nC\r\nd\r\ne\n');
  await executeTool('multi_edit', { path: 'mixed.txt', edits: [{ old_text: 'e', new_text: 'e\nf' }] });
  assert.strictEqual(read('mixed.txt'), 'a\r\nb\nC\r\nd\r\ne\nf\r\n'); // new line takes the dominant ending
  file('mixed2.txt', 'a\nb\r\nc\n');
  await executeTool('replace_in_file', { path: 'mixed2.txt', find: 'a', replace: 'A' });
  assert.strictEqual(read('mixed2.txt'), 'A\nb\r\nc\n');
});
