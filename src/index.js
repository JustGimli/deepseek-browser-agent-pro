#!/usr/bin/env node
// src/index.js — entry point: starts the local web panel and the agent behind it
'use strict';

const path   = require('path');
const fs     = require('fs');
const os     = require('os');
const http   = require('http');
const crypto = require('crypto');
const logger = require('./logger');

/** Options: --port <n>, --dir <path>, --browser (use the system browser instead of the app window) */
function parseArgs(argv) {
  const args = argv.slice(2);
  const opts = { port: null, dir: null, browser: false };
  for (let i = 0; i < args.length; i++) {
    if (args[i] === '--port') {
      opts.port = Number(args[++i]);
      if (!Number.isInteger(opts.port) || opts.port < 1 || opts.port > 65535) throw new Error('--port requires a port number (1-65535)');
    } else if (args[i] === '--browser') {
      opts.browser = true;
    } else if (args[i] === '--dir' || args[i] === '-d') {
      opts.dir = args[++i];
      if (!opts.dir || opts.dir.startsWith('-')) throw new Error('--dir requires a directory path');
    } else {
      throw new Error(`Unknown argument: ${args[i]}. Usage: deepseek-agent [--port <n>] [--dir <path>] [--browser]`);
    }
  }
  return opts;
}

const lockFile = () => path.join(os.homedir(), '.deepseek-agent', 'panel.lock');

/** Ask the instance named in the lock file to show its window; true if it answered 200. Any failure = stale lock. */
function openRunning(dir) {
  return new Promise(resolve => {
    let lock;
    try { lock = JSON.parse(fs.readFileSync(lockFile(), 'utf8')); } catch { return resolve(false); }
    if (!Number.isInteger(lock?.port) || typeof lock.secret !== 'string') return resolve(false);
    const body = JSON.stringify({ dir: dir ? path.resolve(dir) : null });
    const req = http.request({
      host: '127.0.0.1', port: lock.port, path: '/api/instance/open', method: 'POST', timeout: 2000,
      headers: { 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(body), 'X-Instance-Secret': lock.secret },
    }, res => { res.resume(); resolve(res.statusCode === 200); });
    req.on('timeout', () => req.destroy());
    req.on('error', () => resolve(false));
    req.end(body);
  });
}

async function main() {
  const opts = parseArgs(process.argv);

  if (await openRunning(opts.dir)) {
    console.log('DeepSeek Agent is already running — opened its window.');
    return process.exit(0);
  }

  // Select the project before any module loads its configuration.
  if (opts.dir) {
    const resolved = path.resolve(opts.dir);
    if (!fs.existsSync(resolved) || !fs.statSync(resolved).isDirectory()) {
      throw new Error(`Working directory is not a directory: ${resolved}`);
    }
    process.chdir(resolved);
  }
  const config        = require('./config');
  const workdir       = require('./workdir');
  const startDir      = opts.dir ? process.cwd() : workdir.lastDir(); // --dir wins, else the folder used last time
  if (startDir) config.WORKING_DIR = startDir;
  workdir.remember(config.WORKING_DIR);
  const profiles      = require('./profiles');
  const DeepSeekAgent = require('./agent');
  const server        = require('./server');

  profiles.apply(profiles.activeName()); // active profile's settings and session over the file config

  const agent = new DeepSeekAgent();
  const secret = crypto.randomBytes(24).toString('hex');
  let shutdown;
  const panel = await server.start(agent, {
    port: opts.port || config.PANEL_PORT,
    appWindow: !opts.browser,
    instanceSecret: secret,
    onWindowClose: () => shutdown(0),
  });

  // Written only once the server listens; a later launch finds it and reuses this instance
  try {
    fs.mkdirSync(path.dirname(lockFile()), { recursive: true });
    fs.writeFileSync(lockFile(), JSON.stringify({ pid: process.pid, port: panel.port, secret }), { mode: 0o600 });
    fs.chmodSync(lockFile(), 0o600); // the file may have existed with looser permissions
  } catch (err) { logger.warn(`Could not write ${lockFile()}: ${err.message}`); }
  process.on('exit', () => {
    try { if (JSON.parse(fs.readFileSync(lockFile(), 'utf8')).pid === process.pid) fs.unlinkSync(lockFile()); } catch {}
  });

  let closing = false;
  shutdown = async (code = 0) => {
    if (closing) return;
    closing = true;
    // A hung browser must not keep the process alive
    await Promise.race([agent.shutdown().catch(() => {}), new Promise(r => setTimeout(r, 10_000).unref())]);
    try { await panel.close(); } catch {}
    process.exit(code);
  };
  process.on('SIGINT',  () => shutdown(0));
  process.on('SIGTERM', () => shutdown(0));
  process.on('uncaughtException',  err    => { logger.error(`Uncaught error: ${err.stack || err.message}`); });
  process.on('unhandledRejection', reason => { logger.error(`Unhandled rejection: ${reason?.stack || reason}`); });

  agent.publishStatus();
  // Launches the browser (login happens in the panel) and connects MCP servers. A failure keeps the
  // panel up: the user fixes Settings/Profiles there, which restarts the browser.
  await agent.init().catch(err => logger.error(`Failed to start the browser: ${err.message}`));
}

main().catch(err => {
  logger.fatal(err.message);
  process.exitCode = 1;
});
