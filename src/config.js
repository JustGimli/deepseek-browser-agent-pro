// src/config.js — Central configuration for DeepSeek Browser Agent
'use strict';

const path = require('path');
const fs   = require('fs');
const os   = require('os');

// ─────────────────────────────────────────────
//  Default configuration
// ─────────────────────────────────────────────
const defaults = {
  // Browser
  DEEPSEEK_URL   : 'https://chat.deepseek.com',
  SESSION_DIR    : path.join(os.homedir(), '.deepseek-agent', 'session'),
  HEADLESS       : false,

  // Timing
  RESPONSE_TIMEOUT : 180_000,
  STABLE_DELAY     : 2_500,
  SEND_DELAY       : 400,
  BUSY_MAX_RETRIES : 20,
  BUSY_RETRY_DELAY : 3_000,

  // Agent
  MAX_ITERATIONS   : 300,
  CONTEXT_LIMIT    : 128_000, // tokens (estimate)
  CONTEXT_ROLLOVER : 0.9,     // summarize + move to a new chat at this fraction
  WORKING_DIR      : process.cwd(),

  // Agent browser tab (browser_* tools)
  WEB_TIMEOUT      : 30_000,

  // Subagents — parallel tabs under the SAME DeepSeek account (no multi-account pooling)
  SUBAGENTS_ENABLED : false,       // DeepSeek may call spawn_subagents only when true — toggle in the web panel
  MAX_SUBAGENTS     : 4,
  SUBAGENT_RATE     : { perSec: 2, perMin: 120 }, // shared by every tab of the one account

  // MCP servers — same format as Claude Desktop / Cursor: { "name": { command, args, env, cwd } }
  mcpServers        : {},
  MCP_START_TIMEOUT : 60_000,  // first `npx -y …` run downloads the package
  MCP_CALL_TIMEOUT  : 120_000,

  // Output
  MAX_OUTPUT_LENGTH : 8_000,
  DEBUG             : false,

  // Web panel / reliability
  PANEL_PORT          : 7788,
  PROXY               : '',      // http://user:pass@host:port — empty = direct connection
  SUBAGENT_RETRIES    : 2,       // failover attempts per subagent (and for the main agent) after a limit/timeout
  SUBAGENT_RETRY_DELAY: 30_000,  // first wait before a failover attempt; doubles each time
  EXTRA_INSTRUCTIONS  : '',      // appended to the system prompt
};

// ─────────────────────────────────────────────
//  Config loading priority (highest wins):
//
//  1. ./deepseek-agent.config.json   — per-project config
//  2. ~/.deepseek-agent/config.json  — global user config
//  3. built-in defaults
// ─────────────────────────────────────────────

function loadJson(filePath) {
  try {
    if (fs.existsSync(filePath)) {
      const value = JSON.parse(fs.readFileSync(filePath, 'utf8'));
      if (!value || typeof value !== 'object' || Array.isArray(value)) throw new Error('Expected an object');
      return value;
    }
  } catch {
    console.warn('[deepseek-agent] Could not parse config file: ' + filePath);
  }
  return {};
}

const globalConfigPath  = path.join(os.homedir(), '.deepseek-agent', 'config.json');
const projectConfigPath = path.join(process.cwd(), 'deepseek-agent.config.json');

const globalConfig  = loadJson(globalConfigPath);
const projectConfig = loadJson(projectConfigPath);

const config = {
  ...defaults,
  ...globalConfig,   // global overrides defaults
  ...projectConfig,  // project overrides global
  // MCP servers merge per server name instead of the project list replacing the global one
  mcpServers: { ...globalConfig.mcpServers, ...projectConfig.mcpServers },
  SUBAGENT_RATE: { ...defaults.SUBAGENT_RATE, ...globalConfig.SUBAGENT_RATE, ...projectConfig.SUBAGENT_RATE },
};

for (const key of ['perSec', 'perMin']) {
  if (!Number.isSafeInteger(config.SUBAGENT_RATE[key]) || config.SUBAGENT_RATE[key] <= 0) {
    throw new Error(`SUBAGENT_RATE.${key} must be a positive integer`);
  }
}

// Remove comment keys from JSON files
delete config._comment;

// Resolve session dir to absolute path
if (!path.isAbsolute(config.SESSION_DIR)) {
  config.SESSION_DIR = path.resolve(process.cwd(), config.SESSION_DIR);
}

// Ensure required directories exist
fs.mkdirSync(config.SESSION_DIR, { recursive: true });
fs.mkdirSync(path.join(os.homedir(), '.deepseek-agent', 'logs'), { recursive: true });

module.exports = config;
