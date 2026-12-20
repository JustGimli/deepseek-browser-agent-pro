#!/usr/bin/env node
// src/index.js — entry point: starts the local web panel and the agent behind it
'use strict';

const path   = require('path');
const fs     = require('fs');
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

async function main() {
  const opts = parseArgs(process.argv);

  // Select the project before any module loads its configuration.
  if (opts.dir) {
    const resolved = path.resolve(opts.dir);
    if (!fs.existsSync(resolved) || !fs.statSync(resolved).isDirectory()) {
      throw new Error(`Working directory is not a directory: ${resolved}`);
    }
    process.chdir(resolved);
  }
  const config        = require('./config');
  if (opts.dir) config.WORKING_DIR = process.cwd(); // before profiles snapshots the base config
  const profiles      = require('./profiles');
  const DeepSeekAgent = require('./agent');
  const server        = require('./server');

  profiles.apply(profiles.activeName()); // active profile's settings and session over the file config

  const agent = new DeepSeekAgent();
  let shutdown;
  const panel = await server.start(agent, {
    port: opts.port || config.PANEL_PORT,
    appWindow: !opts.browser,
    onWindowClose: () => shutdown(0),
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
