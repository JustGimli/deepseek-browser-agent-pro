#!/usr/bin/env node
// src/index.js — CLI entry point for DeepSeek Browser Agent
'use strict';

const path         = require('path');
const fs           = require('fs');
const logger       = require('./logger');

// ─────────────────────────────────────────────
//  Parse CLI arguments
// ─────────────────────────────────────────────

function parseArgs(argv) {
  const args = argv.slice(2);
  const opts = {
    task        : null,
    interactive : false,
    debug       : false,
    headless    : false,
    saveLog     : false,
    workingDir  : null,
    calibrate   : false,
    subagents   : false,
    help        : false,
    version     : false,
  };

  let i = 0;
  while (i < args.length) {
    const a = args[i];
    switch (a) {
      case '-i':
      case '--interactive': opts.interactive = true;    break;
      case '--debug':       opts.debug       = true;    break;
      case '--headless':    opts.headless    = true;    break;
      case '--save-log':    opts.saveLog     = true;    break;
      case '--calibrate':   opts.calibrate   = true;    break;
      case '-s':
      case '--subagents':    opts.subagents   = true;    break;
      case '-v':
      case '--version':     opts.version     = true;    break;
      case '-h':
      case '--help':        opts.help        = true;    break;

      case '-d':
      case '--dir':
        opts.workingDir = args[++i];
        if (!opts.workingDir || opts.workingDir.startsWith('-')) throw new Error('--dir requires a directory path');
        break;

      case '-t':
      case '--task':
        opts.task = args[++i];
        break;

      default:
        // If it doesn't start with '-', treat it as an inline task
        if (!a.startsWith('-')) {
          opts.task = args.slice(i).join(' ');
          i = args.length; // consume the rest
        }
    }
    i++;
  }

  return opts;
}

// ─────────────────────────────────────────────
//  Help text
// ─────────────────────────────────────────────

function printHelp() {
  console.log(`
\x1b[1mDEEPSEEK AGENT\x1b[0m — AI Coding Agent via Browser Automation

\x1b[33mUSAGE\x1b[0m
  deepseek-agent [OPTIONS] [TASK]      (alias: dsa)

\x1b[33mOPTIONS\x1b[0m
  -t, --task <task>    Task to run (can also be the last argument without a flag)
  -i, --interactive    Interactive REPL mode — keep browser open, run multiple tasks
  -d, --dir <path>     Set working directory (default: current directory)
  --debug              Verbose debug output
  --headless           Run browser in headless mode (must be logged in already)
  --save-log           Save conversation log to ~/.deepseek-agent/logs/
  --calibrate          Open browser and print DOM info to help fix selectors
  -s, --subagents       Let DeepSeek spawn parallel subagents when it decides it needs to
  -v, --version        Print version
  -h, --help           Show this help

\x1b[33mEXAMPLES\x1b[0m
  # Run a single task
  dsa "Create a REST API in Express with CRUD for users"

  # Interactive mode (recommended)
  dsa --interactive

  # Run on a specific project directory
  dsa --dir ~/projects/myapp "Add TypeScript to this project"

  # Debug mode (shows raw responses)
  dsa --debug "Write a binary search in Python"

  # Headless (faster, requires prior login)
  dsa --headless "Refactor index.js to use async/await"

\x1b[33mFIRST-TIME SETUP\x1b[0m
  1. npm install -g deepseek-browser-agent-pro   (also downloads Chromium)
  2. dsa -i   (opens browser, log in to DeepSeek, then use normally)
     Session is saved — you only log in once.

\x1b[33mCONFIG FILE\x1b[0m
  Create \x1b[36mdeepseek-agent.config.json\x1b[0m in your working directory (or ~/.deepseek-agent/config.json) to override settings:
  {
    "HEADLESS": true,
    "MAX_ITERATIONS": 50,
    "STABLE_DELAY": 3000,
    "mcpServers": {
      "adspower-local-api": {
        "command": "npx",
        "args": ["-y", "local-api-mcp-typescript"],
        "env": { "PORT": "50325", "API_KEY": "your_api_key" }
      }
    }
  }
`);
}

// ─────────────────────────────────────────────
//  Main
// ─────────────────────────────────────────────

async function main() {
  const opts = parseArgs(process.argv);

  // ── Help ───────────────────────────────────────────────────────────────────
  if (opts.help) {
    printHelp();
    process.exit(0);
  }

  if (opts.version) {
    console.log(require('../package.json').version);
    process.exit(0);
  }

  // Select the project before any module loads its configuration.
  if (opts.workingDir) {
    const resolved = path.resolve(opts.workingDir);
    if (!fs.existsSync(resolved) || !fs.statSync(resolved).isDirectory()) {
      throw new Error(`Working directory is not a directory: ${resolved}`);
    }
    process.chdir(resolved);
  }
  const config = require('./config');
  const DeepSeekAgent = require('./agent');

  // ── Apply options to config ────────────────────────────────────────────────
  if (opts.debug)      config.DEBUG    = true;
  if (opts.headless)   config.HEADLESS = true;
  if (opts.subagents) config.SUBAGENTS_ENABLED = true;
  if (opts.workingDir) config.WORKING_DIR = process.cwd();

  // ── Banner ─────────────────────────────────────────────────────────────────
  logger.banner();
  logger.info(`Working directory : \x1b[36m${config.WORKING_DIR}\x1b[0m`);
  logger.info(`Session directory : \x1b[36m${config.SESSION_DIR}\x1b[0m`);
  logger.info(`Headless mode     : \x1b[36m${config.HEADLESS}\x1b[0m`);
  logger.info(`Debug mode        : \x1b[36m${config.DEBUG}\x1b[0m`);
  logger.info(`Subagents mode    : \x1b[36m${config.SUBAGENTS_ENABLED}\x1b[0m`);
  console.log('');

  // ── Create agent ───────────────────────────────────────────────────────────
  const agent = new DeepSeekAgent({ saveLog: opts.saveLog });

  // ── Graceful shutdown handler ──────────────────────────────────────────────
  const shutdown = async (code = 0) => {
    logger.info('\nShutting down...');
    try { await agent.shutdown(); } catch {}
    process.exit(code);
  };

  process.on('SIGINT',  () => shutdown(0));
  process.on('SIGTERM', () => shutdown(0));
  process.on('uncaughtException', async err => {
    logger.error(`Uncaught error: ${err.message}`);
    if (config.DEBUG) logger.error(err.stack);
    await shutdown(1);
  });
  process.on('unhandledRejection', async reason => {
    logger.error(`Unhandled rejection: ${reason}`);
    if (config.DEBUG) logger.error(reason?.stack || reason);
    await shutdown(1);
  });

  // ── Calibrate mode ─────────────────────────────────────────────────────────
  if (opts.calibrate) {
    logger.header('Calibration Mode — Reading DOM selectors');
    await agent.init({ mcp: false });
    await agent.browser.dumpDebugInfo();
    await agent.browser.screenshot();
    logger.info('Done. Check the output above to update selectors in src/browser.js if needed.');
    await shutdown(0);
  }

  // ── Validate we have a task or interactive mode ────────────────────────────
  if (!opts.interactive && !opts.task) {
    logger.warn('No task provided. Switching to interactive mode...\n');
    opts.interactive = true;
  }

  // ── Launch browser ─────────────────────────────────────────────────────────
  try {
    await agent.init();
  } catch (err) {
    logger.error(`Failed to launch browser: ${err.message}`);
    if (config.DEBUG) logger.error(err.stack);
    process.exit(1);
  }

  // ── Run ────────────────────────────────────────────────────────────────────
  try {
    if (opts.interactive) {
      await agent.runInteractive();
    } else {
      await agent.run(opts.task);
    }
  } catch (err) {
    logger.error(`Agent error: ${err.message}`);
    if (config.DEBUG) logger.error(err.stack);
    await shutdown(1);
  }

  await shutdown(0);
}

main().catch(err => {
  logger.error(err.message);
  process.exitCode = 1;
});
