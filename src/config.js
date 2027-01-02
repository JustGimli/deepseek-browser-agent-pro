// src/config.js — Central configuration for DeepSeek Browser Agent
'use strict';

const path   = require('path');
const fs     = require('fs');
const os     = require('os');
const crypto = require('crypto');
const { DEFAULT_CONTEXT_LIMIT } = require('./deepseekApi');
const { DEFAULT_RATE } = require('./rateLimiter');

// ─────────────────────────────────────────────
//  Default configuration
// ─────────────────────────────────────────────
const defaults = {
  // Browser
  DEEPSEEK_URL   : 'https://chat.deepseek.com',
  SESSION_DIR    : path.join(os.homedir(), '.deepseek-agent', 'session'),
  HEADLESS       : false,
  PROVIDER       : 'browser', // 'browser' or OpenAI-compatible 'api'
  API_BASE_URL   : 'https://api.openai.com/v1',
  API_MODEL      : '',
  API_KEY        : '',

  // Timing
  RESPONSE_TIMEOUT : 180_000, // inactivity timeout; resets when response text grows
  STABLE_DELAY     : 2_500,
  SEND_DELAY       : 400,
  BUSY_MAX_RETRIES : 4,
  BUSY_RETRY_DELAY : 5_000,   // first pause, doubles each retry, capped at 60 s

  // Agent
  MAX_ITERATIONS   : 300,
  CONTEXT_LIMIT    : DEFAULT_CONTEXT_LIMIT, // tokens (estimate)
  CONTEXT_ROLLOVER : 0.9,     // summarize + move to a new chat at this fraction
  MAX_MESSAGE_CHARS : 40_000, // longest single message typed into the web chat (its real cap is unknown)
  WORKING_DIR      : process.cwd(),

  // Agent browser tab (browser_* tools)
  WEB_TIMEOUT      : 30_000,

  // Subagents — rotate over named profiles; overflow tasks use tabs of the active profile.
  SUBAGENTS_ENABLED : false,       // DeepSeek may call spawn_subagents only when true — toggle in the desktop panel
  MAX_SUBAGENTS     : 4,
  SUBAGENT_RATE     : DEFAULT_RATE, // one limiter per profile/context; see sendRate for API mode

  // MCP servers — same format as Claude Desktop / Cursor: { "name": { command, args, env, cwd } }
  mcpServers        : {},
  MCP_START_TIMEOUT : 60_000,  // first `npx -y …` run downloads the package
  MCP_CALL_TIMEOUT  : 120_000,

  // Output
  MAX_OUTPUT_LENGTH : 8_000,
  DEBUG             : false,

  // Browser / reliability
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

// Marker tokens wrapped around tool results in the chat text (src/prompt.js) are literal
// strings every install used to share, making them a single signature for spotting every
// user of this tool server-side. Each install gets its own random tag instead, generated
// once and persisted in the global config file.
if (!/^[A-Z0-9]{8}$/.test(config.RESULT_TAG || '')) {
  config.RESULT_TAG = crypto.randomBytes(4).toString('hex').toUpperCase();
  try {
    fs.mkdirSync(path.dirname(globalConfigPath), { recursive: true, mode: 0o700 });
    fs.writeFileSync(globalConfigPath, JSON.stringify({ ...globalConfig, RESULT_TAG: config.RESULT_TAG }, null, 2));
  } catch {
    // Couldn't persist (read-only home, race with another process) — keep using this one for the run.
  }
}

// Ensure managed directories are private without changing a custom session directory.
const managedRoot = path.join(os.homedir(), '.deepseek-agent');
function ensureSessionDir(dir) {
  fs.mkdirSync(managedRoot, { recursive: true, mode: 0o700 });
  if (fs.lstatSync(managedRoot).isSymbolicLink()) throw new Error(`Managed directory is a symbolic link: ${managedRoot}`);
  fs.chmodSync(managedRoot, 0o700);
  const relative = path.relative(managedRoot, path.resolve(dir));
  if (relative === '..' || relative.startsWith('..' + path.sep) || path.isAbsolute(relative)) {
    fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
    return;
  }
  let current = managedRoot;
  for (const part of relative.split(path.sep).filter(Boolean)) {
    current = path.join(current, part);
    fs.mkdirSync(current, { mode: 0o700, recursive: true });
    if (fs.lstatSync(current).isSymbolicLink()) throw new Error(`Managed directory is a symbolic link: ${current}`);
    fs.chmodSync(current, 0o700);
  }
}
ensureSessionDir(config.SESSION_DIR);
ensureSessionDir(path.join(managedRoot, 'logs'));
Object.defineProperty(config, 'ensureSessionDir', { value: ensureSessionDir });

module.exports = config;
