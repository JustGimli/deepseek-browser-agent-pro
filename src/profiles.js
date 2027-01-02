// src/profiles.js — named profiles: each has its own browser session (login) and settings overrides.
// Effective config = defaults <- global config.json <- project config <- active profile settings.
// Exactly one profile is active at a time.
'use strict';

const fs     = require('fs');
const os     = require('os');
const path   = require('path');
const crypto = require('crypto');
const config = require('./config');

const SCHEMA = [
  ['PROVIDER',            'string',  'Agent provider',         'browser or api (OpenAI-compatible Chat Completions).'],
  ['API_BASE_URL',        'string',  'API base URL',           'OpenAI-compatible API root, e.g. https://api.quotum.org/v1.'],
  ['API_MODEL',           'string',  'API model',              'Model identifier supplied by the API provider.'],
  ['API_KEY',             'string',  'API key',                'Bearer key for the API provider.'],
  ['HEADLESS',            'boolean', 'Headless browser',       'Run Chromium without a window (needs a prior login). Relaunches the browser.'],
  ['MAX_ITERATIONS',      'number',  'Max steps per task',     'Tool-call steps before the agent stops and waits for "continue".'],
  ['RESPONSE_TIMEOUT',    'number',  'Response timeout (ms)',  'How long to wait without new DeepSeek reply text.'],
  ['STABLE_DELAY',        'number',  'Stable delay (ms)',      'Reply text must stay unchanged this long before it counts as finished.'],
  ['SEND_DELAY',          'number',  'Send delay (ms)',        'Pause between typing a message and sending it.'],
  ['BUSY_MAX_RETRIES',    'number',  'Busy retries',           'Clicks on "Continue" or resends when DeepSeek reports the server is busy.'],
  ['BUSY_RETRY_DELAY',    'number',  'Busy retry delay (ms)',  'Pause before the first busy retry; doubles each retry, at most 60 s.'],
  ['CONTEXT_LIMIT',       'number',  'Context limit (tokens)', 'Estimated context window of the chat.'],
  ['CONTEXT_ROLLOVER',    'number',  'Context rollover',       'Fraction (0-1] of the limit at which the chat is summarized and moved to a new one.'],
  ['MAX_MESSAGE_CHARS',   'number',  'Max message length',     'Longest message typed into the DeepSeek web chat; the middle of a longer one is saved to a file for read_file.'],
  ['SUBAGENTS_ENABLED',   'boolean', 'Subagents enabled',      'Let the main profile assign parallel work to other profiles.'],
  ['MAX_SUBAGENTS',       'number',  'Max subagents',          'Most subagents running at once.'],
  ['SUBAGENT_RATE',       'json',    'Промптов в минуту',      'Максимум отправок в DeepSeek для активного профиля и всех его вкладок. В режиме API значение по умолчанию (1/с и 6/мин) означает 2/с и 120/мин.'],
  ['SUBAGENT_RETRIES',    'number',  'Failover retries',       'How many times a failed subagent (or the main agent after an API rate limit or response timeout) is restarted in a fresh chat. A web-chat rate limit stops the task.'],
  ['SUBAGENT_RETRY_DELAY','number',  'Failover delay (ms)',    'Wait before the first failover attempt; doubles each attempt.'],
  ['MAX_OUTPUT_LENGTH',   'number',  'Max tool output',        'Characters of a tool result shown to the model.'],
  ['WEB_TIMEOUT',         'number',  'Web tool timeout (ms)',  'Timeout of browser_* tools.'],
  ['MCP_START_TIMEOUT',   'number',  'MCP start timeout (ms)', 'Time allowed for an MCP server to start.'],
  ['MCP_CALL_TIMEOUT',    'number',  'MCP call timeout (ms)',  'Time allowed for one MCP tool call.'],
  ['mcpServers',          'json',    'MCP servers',            '{"name": {"command": "npx", "args": [], "env": {}}} — applied on next start.'],
  ['PROXY',               'string',  'Proxy',                  'http://user:pass@host:port (also socks5://). Empty = direct. Relaunches the browser.'],
  ['EXTRA_INSTRUCTIONS',  'string',  'Extra instructions',     'Appended to the system prompt of every new chat.'],
  ['DEBUG',               'boolean', 'Debug',                  'Verbose log lines.'],
].map(([key, type, label, description]) => ({ key, type, label, description }));

const KEYS = SCHEMA.map(s => s.key);

// Defaults of every settings key as loaded from files, before any profile touched config.
const base = JSON.parse(JSON.stringify(Object.fromEntries(KEYS.map(k => [k, config[k]]))));
const baseSessionDir = config.SESSION_DIR;

const MIN = { MAX_ITERATIONS: 1, MAX_SUBAGENTS: 1, RESPONSE_TIMEOUT: 1, CONTEXT_LIMIT: 1, MAX_OUTPUT_LENGTH: 1, MAX_MESSAGE_CHARS: 25_000 };
const NAME_RE = /^(?:[\w-]{1,40}|[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,})$/;
const SECRET_MASK = '__DSA_SECRET__';
const isObj = v => v && typeof v === 'object' && !Array.isArray(v);
const clone = value => JSON.parse(JSON.stringify(value));

function parseJson(key, value) {
  if (typeof value !== 'string') return value;
  try { return JSON.parse(value); } catch { throw new Error(`${key}: invalid JSON`); }
}

/** Validate a partial { KEY: value } map against SCHEMA. Returns cleaned values or throws Error (message names the key). */
function validate(values) {
  if (!isObj(values)) throw new Error('values must be an object');
  const out = {};
  for (const [key, raw] of Object.entries(values)) {
    if (key === 'WORKING_DIR') continue; // legacy: the folder is chosen per chat now; old stored values are ignored
    const spec = SCHEMA.find(s => s.key === key);
    if (!spec) throw new Error(`${key}: unknown setting`);
    let v = spec.type === 'json' ? parseJson(key, raw) : raw;
    if (spec.type === 'boolean' && typeof v !== 'boolean') throw new Error(`${key}: must be true or false`);
    if (spec.type === 'number') {
      if (typeof v !== 'number' || !Number.isFinite(v) || v < (MIN[key] ?? 0)) throw new Error(`${key}: must be a number >= ${MIN[key] ?? 0}`);
      if (key === 'CONTEXT_ROLLOVER' && v > 1) throw new Error(`${key}: must be in (0, 1]`);
      if (key === 'CONTEXT_ROLLOVER' && v === 0) throw new Error(`${key}: must be in (0, 1]`);
    }
    if (spec.type === 'string') {
      if (typeof v !== 'string') throw new Error(`${key}: must be a string`);
      v = v.trim();
      if (key === 'PROVIDER' && !['browser', 'api'].includes(v)) throw new Error('PROVIDER: use browser or api');
      if (key === 'API_BASE_URL') {
        let u;
        try { u = new URL(v); } catch { throw new Error('API_BASE_URL: invalid URL'); }
        if (!['http:', 'https:'].includes(u.protocol) || !u.hostname || u.username || u.password || u.search || u.hash) {
          throw new Error('API_BASE_URL: use an HTTP(S) URL without credentials, query or fragment');
        }
      }
      if (key === 'API_KEY' && /[\r\n]/.test(v)) throw new Error('API_KEY: must be a single line');
      if (key === 'PROXY' && v) {
        let u;
        try { u = new URL(v); } catch { throw new Error('PROXY: not a valid URL'); }
        if (!/^(https?|socks5):$/.test(u.protocol) || !u.hostname) throw new Error('PROXY: use http://, https:// or socks5:// with a host');
      }
    }
    if (key === 'SUBAGENT_RATE') {
      if (!isObj(v) || !['perSec', 'perMin'].every(k => Number.isSafeInteger(v[k]) && v[k] > 0)) {
        throw new Error('SUBAGENT_RATE: need positive integers perSec and perMin');
      }
      v = { perSec: v.perSec, perMin: v.perMin };
    }
    if (key === 'mcpServers' && (!isObj(v) || !Object.values(v).every(isObj))) throw new Error('mcpServers: must be an object of server objects');
    out[key] = v;
  }
  return out;
}

// ── Storage ──────────────────────────────────────────────────────────────────

const file = () => path.join(os.homedir(), '.deepseek-agent', 'profiles.json');
const sessionDirFor = name => path.join(os.homedir(), '.deepseek-agent', 'profiles', name, 'session');

function load() {
  try {
    const data = JSON.parse(fs.readFileSync(file(), 'utf8'));
    if (!isObj(data) || typeof data.active !== 'string' || !isObj(data.profiles) ||
        !Object.hasOwn(data.profiles, data.active) || !Object.values(data.profiles).every(p =>
          isObj(p) && typeof p.sessionDir === 'string' && isObj(p.settings))) {
      throw new Error('Profiles file is corrupt or unsupported');
    }
    return data;
  } catch (err) {
    if (err instanceof SyntaxError) {
      fs.copyFileSync(file(), file() + '.bad', fs.constants.COPYFILE_EXCL);
      fs.unlinkSync(file());
    } else if (err.code !== 'ENOENT') throw err;
  }
  const data = { active: 'default', profiles: { default: { sessionDir: baseSessionDir, settings: {} } } };
  save(data);
  return data;
}

function save(data) {
  fs.mkdirSync(path.dirname(file()), { recursive: true });
  const tmp = `${file()}.${process.pid}.${crypto.randomBytes(6).toString('hex')}.tmp`;
  let fd;
  try {
    fd = fs.openSync(tmp, 'wx', 0o600);
    fs.writeFileSync(fd, JSON.stringify(data, null, 2));
    fs.closeSync(fd); fd = undefined;
    fs.renameSync(tmp, file());
  } catch (err) {
    if (fd !== undefined) try { fs.closeSync(fd); } catch {}
    if (err.code !== 'EEXIST') try { fs.unlinkSync(tmp); } catch {}
    throw err;
  }
}

function view(data) {
  return {
    active: data.active,
    profiles: Object.entries(data.profiles).map(([name, p]) => ({ name, sessionDir: p.sessionDir, settings: p.settings, pauseUntil: Date.parse(p.pauseUntil) > Date.now() ? p.pauseUntil : null })),
  };
}

const list = () => view(load());
const activeName = () => load().active;

/** Effective immutable settings for one profile without touching the process-wide active config. */
function runtime(name) {
  const p = load().profiles[name];
  if (!p) throw new Error(`no such profile: ${name}`);
  return clone({ ...config, ...base, ...p.settings, SESSION_DIR: p.sessionDir, WORKING_DIR: config.WORKING_DIR });
}

const hasProxyCredentials = value => {
  if (!value) return false;
  try { const u = new URL(value); return !!(u.username || u.password); } catch { return false; }
};

/** Panel-safe profile data: credentials never leave the server process. */
function publicList() {
  const data = list();
  for (const p of data.profiles) {
    const proxy = p.settings.PROXY ?? base.PROXY;
    try { const url = proxy ? new URL(proxy) : null; p.proxy = url ? `${url.protocol}//${url.host}` : null; }
    catch { p.proxy = 'неверный адрес'; }
    if (hasProxyCredentials(p.settings.PROXY)) p.settings.PROXY = SECRET_MASK;
    if (p.settings.API_KEY) p.settings.API_KEY = SECRET_MASK;
    maskMcpSecrets(p.settings);
  }
  return data;
}

function publicValues() {
  const out = values();
  if (hasProxyCredentials(out.PROXY)) out.PROXY = SECRET_MASK;
  if (out.API_KEY) out.API_KEY = SECRET_MASK;
  maskMcpSecrets(out);
  return out;
}

function maskMcpSecrets(values) {
  if (!isObj(values.mcpServers)) return;
  values.mcpServers = clone(values.mcpServers);
  for (const server of Object.values(values.mcpServers)) {
    if (!isObj(server) || !Object.hasOwn(server, 'env')) continue;
    server.env = isObj(server.env)
      ? Object.fromEntries(Object.keys(server.env).map(key => [key, SECRET_MASK])) : SECRET_MASK;
  }
}

/** Replace the panel's unchanged-secret marker with the stored value before validation. */
function restoreSecrets(input, name = activeName()) {
  if (!isObj(input)) return input;
  const p = load().profiles[name];
  if (!p) throw new Error(`no such profile: ${name}`);
  const out = { ...input };
  if (out.PROXY === SECRET_MASK) out.PROXY = p.settings.PROXY || base.PROXY || '';
  if (out.API_KEY === SECRET_MASK) out.API_KEY = p.settings.API_KEY ?? base.API_KEY ?? '';
  if (Object.hasOwn(out, 'mcpServers')) {
    const servers = parseJson('mcpServers', out.mcpServers);
    if (isObj(servers)) {
      out.mcpServers = clone(servers);
      const saved = p.settings.mcpServers ?? base.mcpServers;
      for (const [serverName, server] of Object.entries(out.mcpServers)) {
        if (!isObj(server) || !Object.hasOwn(server, 'env')) continue;
        const oldEnv = saved?.[serverName]?.env;
        if (server.env === SECRET_MASK) {
          if (oldEnv === undefined) throw new Error('mcpServers: no saved environment');
          server.env = clone(oldEnv);
        } else if (isObj(server.env)) {
          for (const [key, value] of Object.entries(server.env)) {
            if (value !== SECRET_MASK) continue;
            if (!isObj(oldEnv) || !Object.hasOwn(oldEnv, key)) throw new Error('mcpServers: no saved environment value');
            server.env[key] = oldEnv[key];
          }
        }
      }
    }
  }
  return out;
}

function assertUniqueProxy(data, name, settings) {
  const proxy = settings.PROXY ?? base.PROXY;
  if (!proxy) return;
  const endpoint = new URL(proxy).host.toLowerCase();
  for (const [otherName, other] of Object.entries(data.profiles)) {
    if (otherName === name) continue;
    const otherProxy = other.settings.PROXY ?? base.PROXY;
    if (otherProxy && new URL(otherProxy).host.toLowerCase() === endpoint) {
      throw new Error(`PROXY: already used by profile "${otherName}"`);
    }
  }
}

function assertApiKey(settings) {
  if ((settings.PROVIDER ?? base.PROVIDER) === 'api' && !(settings.API_KEY ?? base.API_KEY)) {
    throw new Error('API_KEY: set a key to use the API provider');
  }
}

function create(name, settings = {}) {
  if (typeof name !== 'string' || name.length > 254 || !NAME_RE.test(name)) throw new Error('name must be 1–40 letters, digits, _ or -, or an email address');
  const data = load();
  if (data.profiles[name]) throw new Error(`profile "${name}" already exists`);
  const clean = validate(settings);
  assertUniqueProxy(data, name, clean);
  assertApiKey(clean);
  data.profiles[name] = { sessionDir: sessionDirFor(name), settings: clean };
  save(data);
  return view(data);
}

function update(name, settings) {
  const data = load();
  if (!data.profiles[name]) throw new Error(`no such profile: ${name}`);
  const clean = validate(settings);
  assertUniqueProxy(data, name, clean);
  assertApiKey(clean);
  data.profiles[name].settings = clean;
  save(data);
  if (name === data.active) apply(name); // keep the live config in step with the stored overrides
  return view(data);
}

function pause(name, until) {
  const data = load();
  if (!data.profiles[name]) throw new Error(`no such profile: ${name}`);
  if (!Number.isFinite(Date.parse(until))) throw new Error('invalid pause date');
  if (Date.parse(until) > Date.now()) data.profiles[name].pauseUntil = until;
  else delete data.profiles[name].pauseUntil;
  save(data);
  return view(data);
}

function remove(name) {
  const data = load();
  if (!data.profiles[name]) throw new Error(`no such profile: ${name}`);
  if (name === 'default') throw new Error('the default profile cannot be deleted');
  if (name === data.active) throw new Error('the active profile cannot be deleted');
  delete data.profiles[name]; // the session folder stays on disk
  save(data);
  return view(data);
}

/** Layer a profile's settings over the base config (resets keys it does not override). Does not touch the stored active name. */
function apply(name) {
  const p = load().profiles[name];
  if (!p) throw new Error(`no such profile: ${name}`);
  for (const key of KEYS) {
    const v = key in p.settings ? p.settings[key] : base[key];
    config[key] = JSON.parse(JSON.stringify(v));
  }
  config.SESSION_DIR = p.sessionDir;
  config.ensureSessionDir(config.SESSION_DIR);
}

/** Mark a profile active and apply it */
function activate(name) {
  const data = load();
  if (!data.profiles[name]) throw new Error(`no such profile: ${name}`);
  if (Date.parse(data.profiles[name].pauseUntil) > Date.now()) throw new Error(`profile is paused until ${data.profiles[name].pauseUntil}`);
  apply(name);
  data.active = name;
  save(data);
  return view(data);
}

const values = () => Object.fromEntries(KEYS.map(k => [k, config[k]]));

/** Apply validated values to the live config and store the ones that differ from the base into the active profile */
function saveActive(vals) {
  const clean = validate(vals);
  const data = load();
  const settings = data.profiles[data.active].settings;
  const next = { ...settings };
  for (const [k, v] of Object.entries(clean)) {
    if (JSON.stringify(v) === JSON.stringify(base[k])) delete next[k]; else next[k] = v;
  }
  assertUniqueProxy(data, data.active, next);
  // Only when the change touches them, so an already broken profile can still save unrelated settings.
  if ('PROVIDER' in clean || 'API_KEY' in clean) assertApiKey(next);
  Object.assign(config, clean);
  for (const [k, v] of Object.entries(clean)) {
    if (JSON.stringify(v) === JSON.stringify(base[k])) delete settings[k]; else settings[k] = v;
  }
  save(data);
  return values();
}

module.exports = {
  SCHEMA, KEYS, SECRET_MASK, validate, list, publicList, publicValues, restoreSecrets, runtime,
  activeName, create, update, pause, remove, apply, activate, values, saveActive,
};
