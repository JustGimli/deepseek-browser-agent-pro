'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { pathToFileURL } = require('node:url');

const root = path.join(__dirname, '..', 'src', 'desktop-ui');
const load = file => import(pathToFileURL(path.join(root, file)).href);
const files = fs.readdirSync(root, { recursive: true }).map(f => f.split(path.sep).join('/')).filter(f => f.endsWith('.js'));
const graph = new Map(files.map(file => {
  const source = fs.readFileSync(path.join(root, file), 'utf8');
  const specs = [...source.matchAll(/^\s*(?:import|export)\s+(?:[^'";]*?\sfrom\s+)?['"]([^'"]+)['"]|\bimport\(\s*['"]([^'"]+)['"]/gm)];
  return [file, specs.map(m => path.posix.join(path.posix.dirname(file), m[1] || m[2]))];
}));

// Top-level views are one group each; views/chat and views/graph are one group per folder.
const viewGroup = file => file.split('/')[1];

test('panel modules respect the layer boundaries', () => {
  assert.ok(graph.size > 1);
  for (const [file, deps] of graph) for (const dep of deps) {
    const edge = `${file} -> ${dep}`;
    assert.ok(graph.has(dep), `missing import: ${edge}`);
    if (file.startsWith('core/')) assert.ok(dep.startsWith('core/'), edge);
    if (file.startsWith('ui/')) assert.ok(/^(core|ui)\//.test(dep) && dep !== 'core/store.js', edge);
    if (file.startsWith('views/') && dep.startsWith('views/')) assert.equal(viewGroup(dep), viewGroup(file), edge);
  }
});

test('panel modules have no circular imports', () => {
  const done = new Set();
  const visit = (file, stack) => {
    assert.ok(!stack.includes(file), `cycle: ${[...stack, file].join(' -> ')}`);
    if (done.has(file)) return;
    for (const dep of graph.get(file)) visit(dep, [...stack, file]);
    done.add(file);
  };
  for (const file of graph.keys()) visit(file, []);
});

test('panel format helpers', async () => {
  const { plural, fmtDur, shortPath, setHome } = await load('core/format.js');
  assert.deepEqual([1, 3, 5, 11, 21].map(n => plural(n, 'one', 'few', 'many')), ['one', 'few', 'many', 'many', 'one']);
  assert.deepEqual([fmtDur(-1), fmtDur(500), fmtDur(1500), fmtDur(61000)], ['', '500 мс', '1.5 с', '1 мин 1 с']);
  setHome('/home/u');
  assert.equal(shortPath('/home/u/project'), '~/project');
  assert.equal(shortPath('/home/user2'), '/home/user2');
  assert.equal(shortPath('/a/very/long/path/to/somewhere', 11).length, 11);
});

test('panel store keeps newer task revisions and caps messages', async () => {
  const { S, MAX_MSGS, upsertProjectTask, onEvent, subscribe } = await load('core/store.js');
  upsertProjectTask({ id: 't1', revision: 2, title: 'new' });
  upsertProjectTask({ id: 't1', revision: 1, title: 'stale' });
  assert.equal(S.projectTasks.get('t1').title, 'new');
  const seen = [];
  subscribe('event', ev => seen.push(ev));
  for (let i = 0; i <= MAX_MSGS; i++) onEvent({ type: 'message', n: i });
  assert.equal(S.messages.length, MAX_MSGS);
  assert.equal(S.messages[0].n, 1);
  assert.equal(seen.length, MAX_MSGS + 1);
});

test('panel ui modules never reach the store', () => {
  const reach = (file, seen = new Set()) => {
    for (const dep of graph.get(file)) if (!seen.has(dep)) reach(dep, seen.add(dep));
    return seen;
  };
  for (const file of graph.keys()) if (file.startsWith('ui/')) assert.ok(!reach(file).has('core/store.js'), file);
});

test('panel store batches notifications and isolates a throwing subscriber', async t => {
  const { notify, subscribe, flush } = await load('core/store.js');
  const error = t.mock.method(console, 'error', () => {});
  let calls = 0;
  subscribe('batch-a', () => { throw new Error('boom'); });
  const count = () => { calls++; };
  subscribe(['batch-b', 'batch-c'], count);
  notify('batch-a', 'batch-b');
  notify('batch-b', 'batch-c');
  assert.equal(calls, 0);
  flush();
  assert.equal(calls, 1);
  assert.equal(error.mock.callCount(), 1);
});
