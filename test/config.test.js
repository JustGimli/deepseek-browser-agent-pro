'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const vm = require('node:vm');
const { spawnSync } = require('node:child_process');
const root = path.resolve(__dirname, '..');

function loadConfig(globalConfig, projectConfig) {
  const module = { exports: {} };
  vm.runInNewContext(fs.readFileSync(path.join(root, 'src/config.js'), 'utf8'), {
    module, console, process: { cwd: () => '/project' },
    require: name => name === 'fs' ? {
      existsSync: () => true,
      readFileSync: file => JSON.stringify(file.includes('.deepseek-agent') ? globalConfig : projectConfig),
      mkdirSync: () => {},
      chmodSync: () => {},
      lstatSync: () => ({ isSymbolicLink: () => false }),
    } : name === 'os' ? { homedir: () => '/user' } : require(name.startsWith('.') ? path.join(root, 'src', name) : name),
  });
  return module.exports;
}

test('partial nested rate limits merge defaults, global and project values', () => {
  const config = loadConfig({ SUBAGENT_RATE: { perMin: 15 }, MAX_ITERATIONS: 10 }, { SUBAGENT_RATE: { perSec: 1 }, MAX_ITERATIONS: 20 });
  assert.equal(config.SUBAGENT_RATE.perMin, 15);
  assert.equal(config.SUBAGENT_RATE.perSec, 1);
  assert.equal(config.MAX_ITERATIONS, 20);
  assert.equal(loadConfig({}, { SUBAGENT_RATE: { perSec: 3 } }).SUBAGENT_RATE.perMin, 120);
});

test('invalid rate configuration fails with the field name', () => {
  for (const value of [0, -1, 1.5, null, '2']) {
    assert.throws(() => loadConfig({}, { SUBAGENT_RATE: { perSec: value } }), /SUBAGENT_RATE.perSec must be a positive integer/);
  }
});

test('CLI --dir selects the project before configuration loads; bad arguments fail', t => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'dsa-config-'));
  t.after(() => fs.rmSync(tmp, { recursive: true, force: true }));
  const launch = path.join(tmp, 'launch'), target = path.join(tmp, 'target'), home = path.join(tmp, 'user');
  for (const dir of [launch, target, path.join(home, '.deepseek-agent')]) fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(launch, 'deepseek-agent.config.json'), JSON.stringify({ MAX_ITERATIONS: 11 }));
  fs.writeFileSync(path.join(target, 'deepseek-agent.config.json'), JSON.stringify({ MAX_ITERATIONS: 99, WORKING_DIR: launch }));
  fs.writeFileSync(path.join(home, '.deepseek-agent/config.json'), JSON.stringify({ MAX_OUTPUT_LENGTH: 777 }));
  const preload = path.join(tmp, 'preload.cjs');
  fs.writeFileSync(preload, `
    const Module = require('module'), original = Module._load;
    require('os').homedir = () => ${JSON.stringify(home)};
    Module._load = function(name, parent, ...rest) {
      const fromIndex = parent && parent.filename === ${JSON.stringify(path.join(root, 'src/index.js'))};
      if (fromIndex && name === './instance') return { secureRoot() {}, legacyPanelRunning: () => false, handoff: async () => false, listen: async () => ({ close: async () => {} }) };
      if (fromIndex && name === './desktop') return { start: async () => ({ close() {} }) };
      if (fromIndex && name === './window') return { createWindow: () => ({ open: async () => {}, close: async () => {} }) };
      if (fromIndex && name === './agent') return class {
        publishStatus() {}
        async init() { console.log('CONFIG=' + JSON.stringify(require(${JSON.stringify(path.join(root, 'src/config.js'))}))); }
        async shutdown() {}
      };
      return original.call(this, name, parent, ...rest);
    };
  `);
  const run = args => spawnSync(process.execPath, ['--require', preload, path.join(root, 'src/index.js'), ...args], { cwd: launch, encoding: 'utf8' });
  const ok = run(['--dir', target]);
  assert.equal(ok.status, 0, ok.stderr + ok.stdout);
  const loaded = JSON.parse(ok.stdout.match(/^CONFIG=(.*)$/m)[1]);
  assert.equal(loaded.MAX_ITERATIONS, 99);
  assert.equal(loaded.MAX_OUTPUT_LENGTH, 777);
  assert.equal(loaded.WORKING_DIR, target);
  assert.match(run(['--dir', preload]).stderr, /not a directory/);
  assert.match(run(['--dir']).stderr, /requires a directory/);
  assert.match(run(['--port', '7801']).stderr, /Unknown argument/);
  assert.match(run(['--headless']).stderr, /Unknown argument/);
});

test('new reliability defaults exist', () => {
  const c = loadConfig({}, {});
  assert.deepEqual([c.PROXY, c.SUBAGENT_RETRIES, c.SUBAGENT_RETRY_DELAY, c.EXTRA_INSTRUCTIONS], ['', 2, 30000, '']);
});

test('managed directories are private without changing an existing custom session directory', t => {
  if (process.platform === 'win32') return t.skip('POSIX permissions required');
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'dsa-permissions-'));
  t.after(() => fs.rmSync(tmp, { recursive: true, force: true }));
  const managed = path.join(tmp, '.deepseek-agent'), custom = path.join(tmp, 'custom');
  fs.mkdirSync(path.join(managed, 'logs'), { recursive: true });
  fs.mkdirSync(custom);
  fs.chmodSync(managed, 0o755); fs.chmodSync(path.join(managed, 'logs'), 0o755); fs.chmodSync(custom, 0o755);
  fs.writeFileSync(path.join(managed, 'config.json'), JSON.stringify({ SESSION_DIR: custom }));
  const result = spawnSync(process.execPath, ['-e', `require(${JSON.stringify(path.join(root, 'src/config.js'))})`], {
    cwd: tmp, env: { ...process.env, HOME: tmp, USERPROFILE: tmp }, encoding: 'utf8',
  });
  assert.equal(result.status, 0, result.stderr);
  for (const dir of [managed, path.join(managed, 'logs')]) assert.equal(fs.statSync(dir).mode & 0o777, 0o700);
  assert.equal(fs.statSync(custom).mode & 0o777, 0o755);
});
