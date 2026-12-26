'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const home = fs.mkdtempSync(path.join(os.tmpdir(), 'dsa-prof-'));
process.env.HOME = process.env.USERPROFILE = home;
const config = require('../src/config');
const profiles = require('../src/profiles');
const snapshot = { ...config };
test.after(() => { Object.assign(config, snapshot); fs.rmSync(home, { recursive: true, force: true }); });

test('profiles.json is created with a default profile on first use', () => {
  const list = profiles.list();
  assert.equal(list.active, 'default');
  assert.deepEqual(list.profiles.map(p => p.name), ['default']);
  assert.ok(fs.existsSync(path.join(home, '.deepseek-agent', 'profiles.json')));
});

test('profile CRUD: names, duplicates, session dirs, active/default are protected', () => {
  const created = profiles.create('work-1', { MAX_ITERATIONS: 5 });
  const work = created.profiles.find(p => p.name === 'work-1');
  assert.equal(work.sessionDir, path.join(home, '.deepseek-agent', 'profiles', 'work-1', 'session'));
  assert.deepEqual(work.settings, { MAX_ITERATIONS: 5 });
  for (const bad of ['', 'a b', '../x', 'x'.repeat(41), 'bad@example', null]) assert.throws(() => profiles.create(bad), /name must/);
  assert.throws(() => profiles.create('work-1'), /already exists/);
  assert.throws(() => profiles.create('bad-settings', { NOPE: 1 }), /unknown setting/);
  assert.deepEqual(profiles.update('work-1', { HEADLESS: true }).profiles[1].settings, { HEADLESS: true });
  assert.throws(() => profiles.remove('default'), /default/);
  profiles.activate('work-1');
  assert.throws(() => profiles.remove('work-1'), /active/);
  profiles.activate('default');
  assert.equal(profiles.remove('work-1').profiles.length, 1);
  assert.throws(() => profiles.update('ghost', {}), /no such profile/);
});

test('email profile names have separate sessions and proxy endpoints are unique', () => {
  const email = 'alex@example.com';
  const proxy = 'http://user:secret@proxy.example:3128';
  const created = profiles.create(email, { PROXY: proxy });
  assert.match(created.profiles.find(p => p.name === email).sessionDir, /alex@example\.com/);
  assert.throws(() => profiles.create('duplicate', { PROXY: 'http://other:pass@proxy.example:3128' }), /already used by profile/);
  profiles.create('direct');
  assert.throws(() => profiles.update('direct', { PROXY: 'http://proxy.example:3128' }), /already used by profile/);
  assert.deepEqual(profiles.list().profiles.find(p => p.name === 'direct').settings, {});
  assert.throws(() => profiles.saveActive({ PROXY: 'http://proxy.example:3128' }), /already used by profile/);
  assert.notEqual(config.PROXY, 'http://proxy.example:3128');
  profiles.remove('direct');
  profiles.remove(email);
});

test('activating a profile layers its settings over the base config and swaps the session dir', () => {
  const baseIterations = config.MAX_ITERATIONS;
  profiles.create('p2', { MAX_ITERATIONS: 7, PROXY: 'http://u:p@127.0.0.1:3128' });
  profiles.activate('p2');
  assert.equal(config.MAX_ITERATIONS, 7);
  assert.equal(config.PROXY, 'http://u:p@127.0.0.1:3128');
  assert.match(config.SESSION_DIR, /p2/);
  if (process.platform !== 'win32') {
    for (const dir of [path.join(home, '.deepseek-agent', 'profiles'), path.dirname(config.SESSION_DIR), config.SESSION_DIR]) {
      assert.equal(fs.statSync(dir).mode & 0o777, 0o700);
    }
  }
  profiles.activate('default');
  assert.equal(config.MAX_ITERATIONS, baseIterations);
  assert.equal(config.PROXY, '');
  assert.equal(profiles.activeName(), 'default');
});

test('saveActive applies live and stores only differences from the base in the active profile', () => {
  profiles.saveActive({ MAX_ITERATIONS: 12, DEBUG: false });
  assert.equal(config.MAX_ITERATIONS, 12);
  assert.deepEqual(profiles.list().profiles[0].settings, { MAX_ITERATIONS: 12 });
});

test('validate rejects wrong types and bad values, accepts json given as a string', () => {
  const bad = [
    [{ HEADLESS: 'yes' }, /HEADLESS/], [{ MAX_ITERATIONS: '5' }, /MAX_ITERATIONS/], [{ MAX_ITERATIONS: 0 }, /MAX_ITERATIONS/],
    [{ CONTEXT_ROLLOVER: 1.5 }, /CONTEXT_ROLLOVER/], [{ PROXY: 'not a url' }, /PROXY/], [{ PROXY: 'ftp://h:1' }, /PROXY/],
    [{ SUBAGENT_RATE: { perSec: 0, perMin: 1 } }, /SUBAGENT_RATE/], [{ mcpServers: [] }, /mcpServers/],
    [{ mcpServers: '{oops' }, /invalid JSON/],
    [{ EXTRA_INSTRUCTIONS: 5 }, /EXTRA_INSTRUCTIONS/], [{ __proto__x: 1 }, /unknown setting/], ['x', /object/],
  ];
  for (const [v, re] of bad) assert.throws(() => profiles.validate(v), re, JSON.stringify(v));
  assert.deepEqual(profiles.validate({ SUBAGENT_RATE: '{"perSec":3,"perMin":30}', PROXY: ' socks5://h:1080 ' }),
    { SUBAGENT_RATE: { perSec: 3, perMin: 30 }, PROXY: 'socks5://h:1080' });
});

test('every schema entry has a supported type and the new keys are present', () => {
  for (const s of profiles.SCHEMA) assert.match(s.type, /^(boolean|number|string|json)$/);
  for (const k of ['PROXY', 'EXTRA_INSTRUCTIONS', 'SUBAGENT_RETRIES', 'SUBAGENT_RETRY_DELAY', 'mcpServers']) assert.ok(profiles.KEYS.includes(k), k);
});

test('updating the ACTIVE profile re-applies it to the live config', () => {
  profiles.activate('default');
  profiles.update('default', { MAX_ITERATIONS: 77 });
  assert.equal(config.MAX_ITERATIONS, 77);
  profiles.update('default', {});
  assert.equal(config.MAX_ITERATIONS, snapshot.MAX_ITERATIONS);
});

test('an unreadable profiles.json is kept as .bad, not silently overwritten', () => {
  const f = path.join(home, '.deepseek-agent', 'profiles.json');
  fs.writeFileSync(f, '{ broken');
  assert.equal(profiles.list().active, 'default');
  assert.equal(fs.readFileSync(f + '.bad', 'utf8'), '{ broken');
});

test('legacy WORKING_DIR in settings is ignored and never changes the live folder', () => {
  assert.deepEqual(profiles.validate({ WORKING_DIR: '/nope', MAX_ITERATIONS: 4 }), { MAX_ITERATIONS: 4 });
  assert.ok(!profiles.KEYS.includes('WORKING_DIR'));
  const before = config.WORKING_DIR;
  fs.writeFileSync(path.join(home, '.deepseek-agent', 'profiles.json'), JSON.stringify({
    active: 'default', profiles: { default: { sessionDir: config.SESSION_DIR, settings: { WORKING_DIR: '/legacy' } } },
  }));
  profiles.apply('default');
  assert.equal(config.WORKING_DIR, before);
});

test('runtime config is isolated per profile and does not mutate the active config', () => {
  profiles.create('worker', { MAX_ITERATIONS: 9, PROXY: 'http://user:secret@127.0.0.1:8080', EXTRA_INSTRUCTIONS: 'worker only' });
  profiles.activate('default');
  const before = { ...config };
  const runtime = profiles.runtime('worker');
  assert.equal(runtime.MAX_ITERATIONS, 9);
  assert.equal(runtime.PROXY, 'http://user:secret@127.0.0.1:8080');
  assert.equal(runtime.EXTRA_INSTRUCTIONS, 'worker only');
  assert.match(runtime.SESSION_DIR, /worker/);
  assert.deepEqual(config, before);
});

test('public profile views mask proxy credentials and preserve an unchanged secret marker', () => {
  profiles.update('worker', { PROXY: 'http://user:secret@proxy.local:3128', DEBUG: true });
  const visible = profiles.publicList();
  const worker = visible.profiles.find(p => p.name === 'worker');
  assert.equal(worker.settings.PROXY, profiles.SECRET_MASK);
  assert.equal(worker.proxy, 'http://proxy.local:3128');
  assert.doesNotMatch(JSON.stringify(visible), /user|secret/);
  assert.deepEqual(profiles.restoreSecrets({ PROXY: profiles.SECRET_MASK, DEBUG: false }, 'worker'), {
    PROXY: 'http://user:secret@proxy.local:3128', DEBUG: false,
  });
});

test('a suspended profile keeps its pause across reloads and expires automatically', () => {
  const until = new Date(Date.now() + 60_000).toISOString();
  profiles.pause('worker', until);
  assert.equal(profiles.list().profiles.find(p => p.name === 'worker').pauseUntil, until);
  assert.equal(profiles.publicList().profiles.find(p => p.name === 'worker').pauseUntil, until);
  assert.throws(() => profiles.activate('worker'), /paused/);
  profiles.pause('worker', new Date(Date.now() - 1_000).toISOString());
  assert.equal(profiles.list().profiles.find(p => p.name === 'worker').pauseUntil, null);
});

test('invalid profile structures fail without replacing their contents', () => {
  const file = path.join(home, '.deepseek-agent', 'profiles.json');
  const original = fs.readFileSync(file, 'utf8');
  try {
    for (const data of [{}, { active: 'default', profiles: { default: {} } }, { active: 'missing', profiles: {} }]) {
      const raw = JSON.stringify(data);
      fs.writeFileSync(file, raw);
      assert.throws(() => profiles.list(), /corrupt or unsupported/);
      assert.equal(fs.readFileSync(file, 'utf8'), raw);
    }
  } finally { fs.writeFileSync(file, original); }
});

test('MCP environment values are masked and preserved when panel settings are saved', () => {
  const servers = { one: { command: 'server', env: { TOKEN: 'private-token', OTHER: 'private-other' } } };
  profiles.update('worker', { mcpServers: servers });
  const visible = profiles.publicList().profiles.find(p => p.name === 'worker').settings;
  assert.doesNotMatch(JSON.stringify(visible), /private-token|private-other/);
  assert.equal(visible.mcpServers.one.env.TOKEN, profiles.SECRET_MASK);
  visible.mcpServers.one.env.OTHER = 'replacement';
  const restored = profiles.restoreSecrets({ mcpServers: JSON.stringify(visible.mcpServers) }, 'worker');
  profiles.update('worker', restored);
  assert.deepEqual(profiles.runtime('worker').mcpServers.one.env, { TOKEN: 'private-token', OTHER: 'replacement' });
  profiles.activate('worker');
  assert.doesNotMatch(JSON.stringify(profiles.publicValues()), /private-token|replacement/);
  profiles.activate('default');
  assert.throws(() => profiles.restoreSecrets({ mcpServers: { new: { env: { X: profiles.SECRET_MASK } } } }, 'worker'), /no saved/);
});

test('the API provider is rejected without a key and nothing is changed', () => {
  const before = JSON.stringify(profiles.list());
  assert.throws(() => profiles.create('keyless', { PROVIDER: 'api' }), /API_KEY/);
  assert.throws(() => profiles.update(profiles.activeName(), { PROVIDER: 'api', API_KEY: '' }), /API_KEY/);
  assert.throws(() => profiles.saveActive({ PROVIDER: 'api' }), /API_KEY/);
  assert.equal(JSON.stringify(profiles.list()), before);
  assert.equal(config.PROVIDER, 'browser');

  // A profile already stored in the bad state can still save unrelated settings.
  const file = path.join(home, '.deepseek-agent', 'profiles.json');
  const data = JSON.parse(fs.readFileSync(file, 'utf8'));
  data.profiles[data.active].settings.PROVIDER = 'api';
  fs.writeFileSync(file, JSON.stringify(data));
  profiles.saveActive({ MAX_ITERATIONS: 21 });
  assert.equal(profiles.runtime(data.active).MAX_ITERATIONS, 21);
  assert.throws(() => profiles.saveActive({ API_KEY: '' }), /API_KEY/);
  profiles.saveActive({ PROVIDER: 'browser' });
});
