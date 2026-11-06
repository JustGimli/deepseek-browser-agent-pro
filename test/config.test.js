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
    } : name === 'os' ? { homedir: () => '/user' } : require(name),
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

test('CLI --dir selects the project before configuration loads and CLI flags win', t => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'dsa-config-'));
  t.after(() => fs.rmSync(tmp, { recursive: true, force: true }));
  const launch = path.join(tmp, 'launch'), target = path.join(tmp, 'target'), home = path.join(tmp, 'user');
  for (const dir of [launch, target, path.join(home, '.deepseek-agent')]) fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(launch, 'deepseek-agent.config.json'), JSON.stringify({ MAX_ITERATIONS: 11 }));
  fs.writeFileSync(path.join(target, 'deepseek-agent.config.json'), JSON.stringify({ MAX_ITERATIONS: 99, HEADLESS: false, WORKING_DIR: launch }));
  fs.writeFileSync(path.join(home, '.deepseek-agent/config.json'), JSON.stringify({ MAX_OUTPUT_LENGTH: 777 }));
  const preload = path.join(tmp, 'preload.cjs');
  fs.writeFileSync(preload, `
    const Module = require('module'), original = Module._load;
    require('os').homedir = () => ${JSON.stringify(home)};
    Module._load = function(name, parent, ...rest) {
      if (name === './agent' && parent.filename === ${JSON.stringify(path.join(root, 'src/index.js'))}) return class {
        async init() { console.log('CONFIG=' + JSON.stringify(require(${JSON.stringify(path.join(root, 'src/config.js'))}))); }
        async run() {}
        async shutdown() {}
      };
      return original.call(this, name, parent, ...rest);
    };
  `);
  const args = ['--require', preload, path.join(root, 'src/index.js')];
  const out = spawnSync(process.execPath, [...args, '--dir', target, '--headless', '--debug', '--subagents', 'test'], { cwd: launch, encoding: 'utf8' });
  assert.equal(out.status, 0, out.stderr + out.stdout);
  const loaded = JSON.parse(out.stdout.match(/^CONFIG=(.*)$/m)[1]);
  assert.equal(loaded.MAX_ITERATIONS, 99);
  assert.equal(loaded.MAX_OUTPUT_LENGTH, 777);
  assert.equal(loaded.WORKING_DIR, target);
  assert.equal(loaded.HEADLESS, true);
  assert.equal(loaded.DEBUG, true);
  assert.equal(loaded.SUBAGENTS_ENABLED, true);
  const bad = spawnSync(process.execPath, [...args, '--dir', preload, 'test'], { cwd: launch, encoding: 'utf8' });
  assert.equal(bad.status, 1);
  assert.match(bad.stdout, /not a directory/);
  const missing = spawnSync(process.execPath, [...args, '--dir'], { cwd: launch, encoding: 'utf8' });
  assert.equal(missing.status, 1);
  assert.match(missing.stdout, /requires a directory/);
});
