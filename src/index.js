#!/usr/bin/env node
// src/index.js — desktop application entry point
'use strict';

const path = require('path');
const fs = require('fs');
const logger = require('./logger');
const instance = require('./instance');

function parseArgs(argv) {
  const args = argv.slice(2);
  let dir = null;
  for (let i = 0; i < args.length; i++) {
    if (args[i] !== '--dir' && args[i] !== '-d') throw new Error(`Unknown argument: ${args[i]}. Usage: deepseek-agent [--dir <path>]`);
    dir = args[++i];
    if (!dir || dir.startsWith('-')) throw new Error('--dir requires a directory path');
  }
  return { dir };
}

async function main() {
  const { dir } = parseArgs(process.argv);
  instance.secureRoot();
  if (await instance.handoff(dir && path.resolve(dir))) return;
  if (instance.legacyPanelRunning()) throw new Error('The previous web-panel version is still running. Close it before starting the desktop version so its browser session stays intact.');

  // Select the project before any module loads its configuration.
  if (dir) {
    const resolved = path.resolve(dir);
    if (!fs.existsSync(resolved) || !fs.statSync(resolved).isDirectory()) {
      throw new Error(`Working directory is not a directory: ${resolved}`);
    }
    process.chdir(resolved);
  }
  const config = require('./config');
  const workdir = require('./workdir');
  const startDir = dir ? process.cwd() : workdir.lastDir();
  if (startDir) config.WORKING_DIR = startDir;
  workdir.remember(config.WORKING_DIR);
  const profiles = require('./profiles');
  const DeepSeekAgent = require('./agent');
  const desktop = require('./desktop');
  const { createWindow } = require('./window');
  const browser = require('./browser');

  profiles.apply(profiles.activeName());
  const agent = new DeepSeekAgent();
  const panel = await desktop.start(agent);
  const window = createWindow(panel);
  let singleInstance;
  try {
    try { await window.open(); }
    catch (error) {
      if (!/Executable doesn't exist/.test(error.message)) throw error;
      await browser.installChromium();
      await window.open();
    }
    singleInstance = await instance.listen(async nextDir => {
      if (nextDir) {
        try { await agent.setWorkingDir(workdir.resolveDir(nextDir)); }
        catch (error) { logger.error(`Working folder: ${error.message}`); }
      }
      await window.open();
    });
  } catch (error) {
    await window.close();
    panel.close();
    throw error;
  }

  let closing = false;
  async function shutdown(code = 0) {
    if (closing) return;
    closing = true;
    await Promise.race([agent.shutdown().catch(() => {}), new Promise(resolve => setTimeout(resolve, 10_000).unref())]);
    await window.close();
    panel.close();
    await singleInstance.close();
    process.exit(code);
  }
  process.on('SIGINT', () => shutdown());
  process.on('SIGTERM', () => shutdown());
  process.on('uncaughtException', error => logger.error(`Uncaught error: ${error.stack || error.message}`));
  process.on('unhandledRejection', error => logger.error(`Unhandled rejection: ${error?.stack || error}`));

  agent.publishStatus();
  // Browser or MCP startup errors leave the desktop panel available for settings changes.
  await agent.init().catch(error => logger.error(`Failed to start the browser: ${error.message}`));
}

main().catch(error => {
  logger.fatal(error.message);
  process.exitCode = 1;
});
