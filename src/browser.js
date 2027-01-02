// src/browser.js — Playwright controller for chat.deepseek.com
'use strict';

const { chromium } = require('playwright');
const fs           = require('fs');
const { spawn, execFileSync } = require('child_process');
const os           = require('os');
const { setTimeout: sleep } = require('node:timers/promises');
const crypto       = require('crypto');
const path         = require('path');
const config       = require('./config');
const profiles     = require('./profiles');
const logger       = require('./logger');
const { emit, setStatus } = require('./events');
const { stripThinkingBlocks, looksIncompleteToolCall } = require('./parser');

// ─────────────────────────────────────────────────────────────────────────────
//  Selector banks — ordered by likelihood, with fallbacks
//  We never depend on a single selector; DeepSeek's UI can change.
// ─────────────────────────────────────────────────────────────────────────────

const SEL = {
  // Text input where the user types
  chatInput: [
    '#chat-input',
    'textarea[placeholder]',
    'textarea',
    '[contenteditable="true"][role="textbox"]',
    '[contenteditable="true"]',
  ],

  // Button that submits the message
  sendButton: [
    'button[aria-label*="Send" i]',
    '[data-testid="send-button"]',
    'button[type="submit"]',
    '[class*="send-btn"]',
    '[class*="sendBtn"]',
    '[class*="send-button"]',
  ],

  // "Stop generating" button — visible while streaming
  stopButton: [
    'button[aria-label*="Stop" i]',
    '[aria-label*="stop generating" i]',
    '[data-testid="stop-button"]',
    '[class*="stop-btn"]',
    '[class*="stopBtn"]',
  ],

  // "New chat" / "New conversation" button in sidebar
  newChat: [
    'button[aria-label*="New chat" i]',
    'button[aria-label*="New conversation" i]',
    'a[href="/"][aria-label]',
    '[data-testid="new-chat"]',
    '[class*="new-chat"]',
    '[class*="newChat"]',
  ],

  // One block per assistant reply — counted to notice that a new reply started
  assistantMessage: [
    '.ds-assistant-message-main-content',
    '[class*="assistant"][class*="message"]',
    '[data-role="assistant"]',
    '[class*="markdown-content"]',
    '.ds-markdown',
  ],

  // Content element of an assistant reply — the last match is the reply being read
  assistantContent: [
    '.ds-assistant-message-main-content',
    '.ds-markdown',
    '[class*="assistant"] [class*="markdown"]',
    '[class*="assistant"] [class*="content"]',
    '[data-role="assistant"] [class*="content"]',
    '[class*="ai-message"] [class*="content"]',
    '[class*="bot-message"] [class*="content"]',
    '[class*="response-content"]',
    '[class*="message-content"]:last-child',
  ],

  // Anything visible from this list means DeepSeek is still generating
  generating: [
    'button[aria-label*="Stop" i]',
    '[class*="stop-gen"]',
    '[class*="stopGen"]',
    '[class*="generating"]',
    '[class*="typing"]',
    '[class*="loading"]',
    '[class*="spinner"]',
    '[class*="blink"]',
    '[class*="cursor"]',
    '[class*="pulsing"]',
  ],
};

// Banner DeepSeek shows when its backend is overloaded
const BUSY_RE = /server is (temporarily )?(busy|unavailable)|temporarily unavailable/i;
// Banner DeepSeek shows when this account hit a rate / usage limit
const LIMIT_RE = /too many requests|rate limit|reached the (daily|usage) limit|limit reached|try again later|请求过于频繁|达到上限/i;

// Toast DeepSeek shows when it rejects an oversized message (it never gets posted)
const TOO_LONG_RE = /content is too long|message is too long|内容过长|内容太长/i;

const isHighSurrogate = code => code >= 0xD800 && code <= 0xDBFF;
/** `at`, moved back by one when a cut there would split a surrogate pair */
const safeCut = (text, at) => at > 0 && isHighSurrogate(text.charCodeAt(at - 1)) ? at - 1 : at;

/** Save the full text of an oversized message where read_file can page through it → absolute path */
function saveOutbox(text) {
  const dir = path.join(os.homedir(), '.deepseek-agent', 'outbox');
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  fs.chmodSync(dir, 0o700);
  const lines = [];
  for (let line of text.split('\n')) {
    while (line.length > 4000) {
      const at = safeCut(line, 4000);
      lines.push(line.slice(0, at));
      line = line.slice(at);
    }
    lines.push(line);
  }
  const file = path.join(dir, crypto.createHash('sha256').update(text).digest('hex').slice(0, 16) + '.txt');
  fs.writeFileSync(file, lines.join('\n'), { mode: 0o600 });
  fs.chmodSync(file, 0o600);
  for (const name of fs.readdirSync(dir)) {
    const old = path.join(dir, name);
    try { if (Date.now() - fs.statSync(old).mtimeMs > 7 * 86_400_000) fs.unlinkSync(old); } catch {}
  }
  return file;
}

/** Keep the start (system prompt) and the end of `text` within `limit`; the whole text goes to a file */
function fitMessage(text, limit) {
  if (!(text.length > limit)) return text;
  let file;
  try { file = saveOutbox(text); }
  catch (err) { throw new Error(`Message of ${text.length} characters exceeds the limit of ${limit} and could not be saved to a file: ${err.message}`); }
  const notice = omitted => `\n\n[… ${omitted} characters were left out here because of the message size limit. ` +
    `The full text is in ${file} — read it with read_file (use start_line for further chunks) before relying on the missing part. …]\n\n`;
  const tail = Math.floor(limit * 0.15);
  const head = safeCut(text, Math.max(0, limit - tail - notice(text.length).length));
  let start = text.length - tail;
  if (safeCut(text, start) !== start) start++;
  return text.slice(0, head) + notice(start - head) + text.slice(start);
}

/**
 * Download Playwright's Chromium without blocking the event loop (the desktop panel stays alive).
 * Progress is logged on every 10 % step. Rejects with the tail of the output when the installer fails.
 * `cmd` is injectable for tests: [executable, ...args].
 */
function installChromium(cmd) {
  if (!cmd) {
    const cli = path.join(path.dirname(require.resolve('playwright/package.json')), 'cli.js');
    cmd = [process.execPath, cli, 'install', 'chromium'];
  }
  return new Promise((resolve, reject) => {
    const child = spawn(cmd[0], cmd.slice(1), { stdio: ['ignore', 'pipe', 'pipe'] });
    let tail = '', step = -1, buf = '';
    const onData = chunk => {
      buf += chunk;
      const lines = buf.split(/[\r\n]+/);
      buf = lines.pop();
      for (const line of lines) {
        const pct = /(\d{1,3})%/.exec(line);
        if (pct) {
          const next = Math.floor(Math.min(100, Number(pct[1])) / 10);
          if (next > step) { step = next; logger.info(`Downloading Chromium: ${next * 10}%`); }
        } else if (line.trim()) tail = (tail + '\n' + line.trim()).slice(-500);
      }
    };
    child.stdout.on('data', onData);
    child.stderr.on('data', onData);
    child.on('error', reject);
    child.on('close', code => code === 0 ? resolve() : reject(new Error(`Chromium download failed (exit ${code})${tail ? ':' + tail : ''}`)));
  });
}

// Pending «Я вошёл» wait; resolved by the panel via resolveLogin()
const loginWaiters = new Map();
function syncLoginStatus() {
  const profileName = loginWaiters.keys().next().value || null;
  setStatus({ loginRequired: !!profileName, loginProfile: profileName });
}
function resolveLogin(profileName) {
  const waiters = profileName ? loginWaiters.get(profileName) : loginWaiters.values().next().value;
  if (!waiters?.size) return false;
  for (const resolve of waiters) resolve();
  return true;
}

/** Playwright proxy option from "http://user:pass@host:port" */
function proxyOption(value) {
  if (!value) return undefined;
  const u = new URL(value);
  return {
    server: `${u.protocol}//${u.host}`,
    ...(u.username && { username: decodeURIComponent(u.username) }),
    ...(u.password && { password: decodeURIComponent(u.password) }),
  };
}
// DeepSeek marks only assistant turns: a user turn is a .ds-message with neither reply nor reasoning content.
const USER_MESSAGE = '.ds-message:not(:has(.ds-assistant-message-main-content)):not(:has(.ds-think-content)), ' +
  '[data-role="user"], [data-message-author-role="user"], [class*="user-message"], [class*="user"][class*="message"]';
const THINK_BLOCK = '.ds-think-content, [class*="think"]';
let pasteTurn = Promise.resolve(); // Chromium tabs share one clipboard
// Attribute used to mark replies already counted/read. Named with the per-install tag (see
// config.js) instead of a fixed string, so it isn't a DOM signature shared by every install.
const SEEN_ATTR = 'data-seen-' + config.RESULT_TAG.toLowerCase();

// The UA string must carry Chromium's REAL version: Client Hints (sec-ch-ua) and feature
// detection (e.g. `Temporal`) come straight from the running binary and cannot be spoofed
// the same way, so a hand-picked version here just drifts out of sync with every upgrade.
function realChromeVersion() {
  try {
    const out = execFileSync(chromium.executablePath(), ['--version'], { encoding: 'utf8', timeout: 5_000 });
    return out.match(/(\d+\.\d+\.\d+\.\d+)/)?.[1] || '124.0.0.0';
  } catch {
    return '124.0.0.0'; // binary not installed yet — launch() installs it and retries with a fresh lookup
  }
}

/**
 * Chromium keeps SESSION_DIR/SingletonLock → "host-PID" while a browser uses the profile.
 * A second launch on it is handed to that browser (extra window there, cryptic
 * "context closed" here), so refuse early. Stale lock (dead PID) → let Chromium handle it.
 */
function assertProfileFree(sessionDir) {
  let pid;
  try { pid = Number(fs.readlinkSync(path.join(sessionDir, 'SingletonLock')).split('-').pop()); }
  catch { return; }
  if (!Number.isInteger(pid) || pid <= 0) return;
  try { process.kill(pid, 0); }
  catch (err) { if (err.code !== 'EPERM') return; }
  throw new Error(
    `Another deepseek-agent / Chromium is already using ${sessionDir} (pid ${pid}).\n` +
    '  → Close it first, or set SESSION_DIR in deepseek-agent.config.json to run a second one.'
  );
}

// ─────────────────────────────────────────────────────────────────────────────
//  DeepSeekBrowser class
// ─────────────────────────────────────────────────────────────────────────────

class DeepSeekBrowser {
  constructor(runtimeConfig = config, options = {}) {
    this.config      = runtimeConfig;
    this.chromium    = options.chromium || chromium;
    this.profileName = options.profileName || 'default';
    this.publishStatus = options.publishStatus !== false;
    this.context     = null;
    this.page        = null;
    this.onStateChange = options.onStateChange || null;
    this.onMainPageClosed = options.onMainPageClosed || null;
    this._closed     = false;
    this.abort       = false; // set by the agent to cut waitForResponse short
    this.rateLimiter = null;  // shared RateLimiter; set when subagent tabs are in play
    this.chatPages   = new Set(); // subagent DeepSeek chat tabs — hidden from the browser_* tools
    this.chatUrl     = null;
  }

  /** Longest message to type in: the configured cap, or less once DeepSeek rejected one */
  get messageLimit() { return this._learnedLimit || this.config.MAX_MESSAGE_CHARS; }

  // ── Lifecycle ──────────────────────────────────────────────────────────────

  async launch({ signal } = {}) {
    logger.info('Launching browser with persistent session...');
    signal?.throwIfAborted();
    const onAbort = () => { this.close().catch(() => {}); };
    signal?.addEventListener('abort', onAbort, { once: true });

    try {
      const paused = profiles.list().profiles.find(p => p.name === this.profileName)?.pauseUntil;
      if (paused) throw new Error(`Profile "${this.profileName}" is paused until ${paused}.`);
      const sessionDir = path.resolve(this.config.SESSION_DIR);
      assertProfileFree(sessionDir);

      const buildLaunchOpts = () => ({
        headless      : this.config.HEADLESS,
        viewport      : { width: 1280, height: 900 },
        // A real monitor is bigger than the browser window; window.screen equal to the
        // viewport (Playwright's default) is a geometry no genuine desktop ever has.
        screen        : { width: 1920, height: 1080 },
        userAgent     : [
          'Mozilla/5.0 (X11; Linux x86_64)',
          'AppleWebKit/537.36 (KHTML, like Gecko)',
          `Chrome/${realChromeVersion()} Safari/537.36`,
        ].join(' '),
        args: [
          '--disable-blink-features=AutomationControlled',
          '--no-first-run',
          '--disable-default-apps',
        ],
        ignoreDefaultArgs: ['--enable-automation'],
        proxy: proxyOption(this.config.PROXY),
      });
      try {
        this.context = await this.chromium.launchPersistentContext(sessionDir, buildLaunchOpts());
      } catch (err) {
        // Playwright was updated but its browser build was never downloaded.
        if (!/Executable doesn't exist/.test(err.message)) throw err;
        logger.warn('Chromium for this Playwright version is missing — downloading it (one time)...');
        await installChromium();
        signal?.throwIfAborted();
        this.context = await this.chromium.launchPersistentContext(sessionDir, buildLaunchOpts());
      }
      const context = this.context;
      context.on?.('close', () => {
        if (this.context !== context) return;
        const unexpected = !this._closed;
        this.context = null;
        this._closed = true;
        this.onStateChange?.(false);
        if (unexpected) this.onMainPageClosed?.();
      });
      this.onStateChange?.(true);
      signal?.throwIfAborted();

      // Grab existing page or open a new one
      const pages = this.context.pages();
      this.page = pages.length > 0 ? pages[0] : await this.context.newPage();
      const mainPage = this.page;
      mainPage.once?.('close', () => {
        if (this.page === mainPage && !this._closed) this.onMainPageClosed?.();
      });

      // Mask automation signals. Real Chrome's `webdriver` getter lives on Navigator.prototype
      // (inherited); an own property on the instance is itself a tell, so redefine it there.
      await this.page.addInitScript(() => {
        Object.defineProperty(Object.getPrototypeOf(navigator), 'webdriver', {
          get: () => false,
          configurable: true,
          enumerable: true,
        });
      });
      signal?.throwIfAborted();

      await this._navigate(this.config.DEEPSEEK_URL);
      signal?.throwIfAborted();
      await this._checkSuspension();
      await this._ensureLoggedIn(signal);
      signal?.throwIfAborted();
      await this._checkSuspension();

      if (this.publishStatus) setStatus({ headless: this.config.HEADLESS });
      logger.success('Browser ready!');
    } catch (err) {
      // Don't leave a half-started Chromium holding the profile lock: a later relaunch must work.
      await this.close();
      throw err;
    } finally {
      signal?.removeEventListener('abort', onAbort);
    }
  }

  async close() {
    // An abort can arrive while launchPersistentContext is still resolving. If a
    // context appears afterwards, a second close() must still release that lock.
    if (this._closed && !this.context) return;
    this._closed = true;
    const context = this.context;
    this.context = null;
    if (context) this.onStateChange?.(false);
    try { await context?.close(); } catch {}
  }

  /** Restart the browser with the current config (headless, proxy, session dir) */
  async relaunch() {
    await this.close();
    this.chatPages.clear();
    this._closed = false;
    await this.launch();
  }

  /**
   * Open an extra tab in this SAME browser context — same cookies, same logged-in
   * account, just another chat. Returns a DeepSeekBrowser-shaped handle sharing
   * this.context (and this.rateLimiter, if set) so callers can drive it with the
   * usual sendMessage/waitForResponse/newChat methods. Close it with
   * `tab.page.close()`, not `tab.close()` — that would close the whole context.
   */
  async openTab({ signal } = {}) {
    const page = await this.context.newPage();
    const tab  = Object.create(DeepSeekBrowser.prototype);
    tab.config      = this.config;
    tab.chromium    = this.chromium;
    tab.profileName = this.profileName;
    tab.publishStatus = false;
    tab.context     = this.context;
    tab.page        = page;
    tab._closed     = false;
    tab.abort       = false;
    tab.rateLimiter = this.rateLimiter;
    tab.chatPages   = this.chatPages;
    tab.chatUrl     = null;
    this.chatPages.add(page);
    page.once('close', () => this.chatPages.delete(page));

    try {
      await page.addInitScript(() => {
        Object.defineProperty(navigator, 'webdriver', { get: () => false });
      });
      await tab._navigate(this.config.DEEPSEEK_URL);
      await tab._ensureLoggedIn(signal);
      return tab;
    } catch (err) {
      try { await page.close(); } catch {}
      throw err;
    }
  }

  // ── Navigation ─────────────────────────────────────────────────────────────

  async _navigate(url, { strict = false } = {}) {
    try {
      await this.page.goto(url, { waitUntil: 'domcontentloaded', timeout: 30_000 });
      await this.page.waitForTimeout(1_500);
      this._rememberChatUrl();
    } catch (err) {
      logger.warn(`Navigation warning: ${err.message}`);
      if (strict) throw err;
    }
  }

  async newChat() {
    const previousUrl = this.page.url();
    this.chatUrl = null;
    // Try clicking the "New Chat" button in the sidebar
    for (const sel of SEL.newChat) {
      try {
        const el = await this.page.$(sel);
        if (el && await el.isVisible()) {
          await el.click();
          await this.page.waitForTimeout(1_000);
          if (this.page.url() !== previousUrl || !/\/a\/chat\/s\//.test(previousUrl)) {
            logger.dim('Started new chat session');
            return;
          }
        }
      } catch {}
    }

    // Fallback: navigate to home which usually opens a fresh chat
    await this._navigate(this.config.DEEPSEEK_URL, { strict: true });
    if (/\/a\/chat\/s\//.test(previousUrl) && this.page.url() === previousUrl) throw new Error('DeepSeek did not open a new chat.');
    logger.dim('Navigated to DeepSeek home (new chat)');
  }

  // ── Login handling ─────────────────────────────────────────────────────────

  async _ensureLoggedIn(signal) {
    signal?.throwIfAborted();
    await this.page.waitForTimeout(2_000);
    signal?.throwIfAborted();

    const needsLogin = () => this.page.evaluate(() => {
      const url = window.location.href;
      const bodyText = document.body?.innerText || '';
      return (
        url.includes('/auth') ||
        url.includes('/login') ||
        url.includes('/sign') ||
        bodyText.includes('Sign in') ||
        bodyText.includes('Log in') ||
        !!document.querySelector('input[type="password"]')
      );
    });
    signal?.throwIfAborted();

    const loginRequired = await needsLogin();
    signal?.throwIfAborted();
    if (loginRequired) {
      if (this.config.HEADLESS) {
        throw new Error(`Login required for profile "${this.profileName}" — turn Headless off in Settings, log in once, then switch it back (the session is saved).`);
      }
      logger.warn(`Login required for profile "${this.profileName}": log in to DeepSeek in the browser window, then click «Я вошёл» in the panel.`);
      let onClose;
      const context = this.context;
      const page = this.page;
      const closed = new Promise((_, reject) => {
        onClose = () => reject(new Error('The browser was closed before login finished.'));
        context.once('close', onClose);
        page.once?.('close', onClose);
      });
      let onAbort;
      const aborted = signal && new Promise((_, reject) => {
        onAbort = () => reject(signal.reason || Object.assign(new Error('Stopped by user.'), { name: 'AbortError' }));
        signal.addEventListener('abort', onAbort, { once: true });
      });
      try {
        while (true) {
          let resolveLoginWait;
          const login = new Promise(resolve => { resolveLoginWait = resolve; });
          if (!loginWaiters.has(this.profileName)) loginWaiters.set(this.profileName, new Set());
          loginWaiters.get(this.profileName).add(resolveLoginWait);
          syncLoginStatus();
          try {
            await Promise.race([login, closed, ...(aborted ? [aborted] : [])]);
            signal?.throwIfAborted();
            await page.waitForTimeout(2_000);
            if (!await needsLogin()) break;
            logger.warn(`Login is still required for profile "${this.profileName}". Finish signing in, then click «Я вошёл» again.`);
          } finally {
            const waiters = loginWaiters.get(this.profileName);
            waiters?.delete(resolveLoginWait);
            if (waiters?.size === 0) loginWaiters.delete(this.profileName);
            syncLoginStatus();
          }
        }
      } finally {
        context.off?.('close', onClose);
        page.off?.('close', onClose);
        if (onAbort) signal.removeEventListener('abort', onAbort);
      }
    }
  }

  _rememberChatUrl() {
    const url = this.page?.url?.();
    if (!url) return;
    try {
      const current = new URL(url);
      if (current.origin === new URL(this.config.DEEPSEEK_URL).origin && /^\/a\/chat\/s\/[^/]+/.test(current.pathname)) this.chatUrl = url;
    } catch {}
  }

  async _restoreChat(signal) {
    if (!this.chatUrl || !this.page || this.page.isClosed?.()) return false;
    const expectedUrl = this.chatUrl;
    const current = this.page.url();
    if (current === expectedUrl) return true;
    for (let attempt = 0; attempt < 2; attempt++) {
      await this._ensureLoggedIn(signal);
      this._checkAbort(signal);
      await this._navigate(expectedUrl);
      this._checkAbort(signal);
      const restored = this.page.url() === expectedUrl;
      this.chatUrl = expectedUrl;
      if (restored) {
        logger.dim('Reopened previous DeepSeek chat');
        return true;
      }
    }
    throw new Error('Could not reopen the previous DeepSeek chat after login.');
  }

  async _checkSuspension() {
    const text = await this.page.evaluate(() => {
      const input = document.querySelector('#chat-input, textarea, [contenteditable="true"]');
      return input?.getClientRects().length ? '' : document.body?.innerText || '';
    });
    const match = /due to violation of user policies, your account has been suspended until\s+([A-Za-z]+\s+\d{1,2},\s+\d{4}\s+\d{1,2}:\d{2})/i.exec(text);
    if (!match) return;
    const until = new Date(match[1]);
    if (!Number.isFinite(until.getTime()) || until <= new Date()) return;
    profiles.pause(this.profileName, until.toISOString());
    emit('profiles', { profiles: profiles.publicList() });
    throw new Error(`Profile "${this.profileName}" is paused until ${match[1]}.`);
  }

  // ── Sending Messages ───────────────────────────────────────────────────────

  _checkAbort(signal) {
    signal?.throwIfAborted();
    if (this.abort) throw Object.assign(new Error('Stopped by user.'), { name: 'AbortError' });
  }

  async sendMessage(text, { signal } = {}) {
    this._lastSentText = text;
    this._checkAbort(signal);
    if (this.rateLimiter) await this.rateLimiter.take(signal);
    this._checkAbort(signal);

    // Find input element
    const { el } = await this._findInput(signal);
    this._checkAbort(signal);

    const outgoing = fitMessage(text.replace(/\r\n/g, '\n'), this.messageLimit);
    this._sentLength = outgoing.length;
    await this._contentTooLong(true); // notices already on screen are not about this message; pasting may raise one
    const hasClipboard = await this.page.evaluate(() => !!(navigator.clipboard?.writeText)).catch(() => false);
    if (hasClipboard) await this._pasteMessage(el, outgoing, signal);
    else await el.fill(outgoing);
    this._checkAbort(signal);

    await this.page.waitForTimeout(this.config.SEND_DELAY);
    this._checkAbort(signal);
    this._responseSelector = null;
    await this._markSeen();
    this._sent = true;
    this._checkAbort(signal);

    // Try send button, fall back to Enter
    const clicked = await this._clickSendButton(signal);
    if (!clicked) {
      this._checkAbort(signal);
      // DeepSeek uses plain Enter to submit (Shift+Enter for newlines)
      await this.page.keyboard.press('Enter');
    }
    logger.prompt(text);

    await this.page.waitForTimeout(500);
    this._rememberChatUrl();
    this._checkAbort(signal);
  }

  async _pasteMessage(el, outgoing, signal) {
    const previousPaste = pasteTurn;
    let finishPaste;
    pasteTurn = new Promise(resolve => { finishPaste = resolve; });
    await previousPaste;
    try {
      this._checkAbort(signal);
      await el.click();
      this._checkAbort(signal);
      await el.fill(''); // paste must replace a saved draft
      await this.page.context().grantPermissions(['clipboard-read', 'clipboard-write']);
      // shortcut: 800-character pastes avoid the observed attachment conversion; recalibrate if DeepSeek changes paste handling.
      for (let offset = 0; offset < outgoing.length;) {
        this._checkAbort(signal);
        const end = safeCut(outgoing, Math.min(offset + 800, outgoing.length));
        await this.page.evaluate(t => navigator.clipboard.writeText(t), outgoing.slice(offset, end));
        await this.page.keyboard.press('Control+V');
        offset = end;
      }
      const inserted = await el.evaluate(node => node.value ?? node.innerText);
      if (inserted.replace(/\r/g, '\n') !== outgoing.replace(/\r/g, '\n')) {
        throw new Error('DeepSeek did not keep the pasted message in its input; it may have become an attachment.');
      }
    } finally {
      finishPaste();
    }
  }

  async _tryFindInput(signal) {
    for (const sel of SEL.chatInput) {
      this._checkAbort(signal);
      try {
        const el = await this.page.waitForSelector(sel, { timeout: 4_000, state: 'visible' });
        if (!el) continue;
        return { el };
      } catch {}
    }
    return null;
  }

  async _findInput(signal) {
    if (!this.chatUrl && /\/(?:sign|login|auth)/i.test(this.page?.url?.() || '')) await this._ensureLoggedIn(signal);
    await this._restoreChat(signal);
    let found = await this._tryFindInput(signal);
    if (found) return found;
    if (this.page && !this.page.isClosed?.()) await this._checkSuspension();

    // Recover once: the tab may be stuck after a "server unavailable" stall, or gone.
    logger.warn('Chat input not found — reloading DeepSeek page and retrying...');
    try {
      if (!this.page || this.page.isClosed()) {
        const url = this.chatUrl || this.page?.url() || '';
        this.page = await this.context.newPage();
        await this._navigate(url.startsWith('http') ? url : this.config.DEEPSEEK_URL);
      } else {
        await this.page.reload({ waitUntil: 'domcontentloaded', timeout: 30_000 });
        await this.page.waitForTimeout(1_500);
      }
    } catch (err) {
      logger.warn(`Reload failed: ${err.message}`);
    }
    await this._restoreChat(signal);
    if (/\/(?:sign|login|auth)/i.test(this.page?.url?.() || '')) {
      await this._ensureLoggedIn(signal);
      await this._restoreChat(signal);
    }
    found = await this._tryFindInput(signal);
    if (found) return found;
    await this._checkSuspension();

    let where = '';
    try {
      const shot = path.join(os.homedir(), '.deepseek-agent', 'logs', `input-missing-${Date.now()}.png`);
      fs.mkdirSync(path.dirname(shot), { recursive: true });
      where = `\n  Page URL: ${this.page.url()}`;
      await this.screenshot(shot);
      where += `\n  Screenshot: ${shot}`;
    } catch {}
    throw new Error(
      'Cannot find the DeepSeek chat input box.' + where + '\n' +
      '  → Make sure the page is fully loaded and you are logged in.\n' +
      '  → Run: npm run calibrate to inspect the page.'
    );
  }

  async _clickSendButton(signal) {
    for (const sel of SEL.sendButton) {
      this._checkAbort(signal);
      try {
        const el = await this.page.$(sel);
        if (el && await el.isVisible() && await el.isEnabled()) {
          this._checkAbort(signal);
          // Land somewhere off dead-center with a human-length mousedown→mouseup gap —
          // a pixel-perfect center hit in ~0.1ms is itself a tell no pointing device produces.
          const box = await el.boundingBox();
          const opts = { delay: 60 + Math.floor(Math.random() * 90) };
          if (box) opts.position = { x: box.width * (0.3 + Math.random() * 0.4), y: box.height * (0.3 + Math.random() * 0.4) };
          await el.click(opts);
          return true;
        }
      } catch {}
    }
    return false;
  }

  // ── Waiting for Response ───────────────────────────────────────────────────

  /**
   * Wait until DeepSeek finishes generating and return the response text.
   *
   * Algorithm:
   *  1. Replies present before submission were marked with SEEN_ATTR.
   *  2. Wait until an unmarked reply appears.
   *  3. Poll the last message text every 500 ms.
   *  4. When the text has not changed for STABLE_DELAY ms AND
   *     no stop/loading indicator is visible → done.
   */
  async waitForResponse(expectNew = true, { signal } = {}) {
    const timeout = this.config.RESPONSE_TIMEOUT;
    if (!this._sent) throw new Error('No message has been sent in this chat.');
    let deadline = Date.now() + timeout;
    let lastText = '', stableStart = null, busyRetries = 0, continuations = 0, tooLongRetries = 0;
    // Replies present before submit already carry SEEN_ATTR; re-reads work because marks are only set on send.
    let appeared = !expectNew;
    try {
      while (true) {
        this._checkAbort(signal);
        this._rememberChatUrl();
        if (/\/(?:sign|login|auth)/i.test(this.page.url?.() || '')) {
          await this._ensureLoggedIn(signal);
          await this._restoreChat(signal);
          if (!this.chatUrl) throw Object.assign(new Error('DeepSeek login expired before the chat URL was saved.'), { code: 'LOGIN_EXPIRED' });
          deadline = Date.now() + timeout;
          continue;
        }
        if (Date.now() >= deadline) {
          // Text still in the input means the message was never posted: there is nothing to continue.
          if (continuations === 0 && !await this._isGenerating() && (appeared || !await this._inputHasText())) {
            continuations++;
            logger.warn('DeepSeek response stopped — asking it to continue in the same chat...');
            await this.sendMessage('Please continue from where you stopped. Do not repeat completed steps.', { signal });
            deadline = Date.now() + timeout;
            lastText = '';
            stableStart = null;
            appeared = false;
            continue;
          }
          throw Object.assign(new Error(`DeepSeek response timed out after ${timeout} ms (${appeared ? 'response unfinished' : 'no new response'}).`), { code: 'RESPONSE_TIMEOUT' });
        }
        if (expectNew && await this._contentTooLong() && await this._getMessageCount() === 0) {
          const sent = this._sentLength;
          if (sent <= 10_000 || tooLongRetries >= 2) {
            this._learnedLimit = null;
            throw Object.assign(new Error(`DeepSeek rejected a message of ${sent} characters as too long — lower MAX_MESSAGE_CHARS or start a new chat.`), { code: 'MESSAGE_TOO_LONG' });
          }
          tooLongRetries++;
          this._learnedLimit = sent > 40_000 ? 40_000 : Math.floor(sent * 0.75);
          logger.warn(`DeepSeek: ${sent} characters is too long — resending within ${this._learnedLimit}...`);
          await this.sendMessage(this._lastSentText, { signal });
          deadline = Date.now() + timeout;
          lastText = '';
          stableStart = null;
          continue;
        }
        if (await this._handleServerBusy(signal, busyRetries)) {
          busyRetries++;
          lastText = '';
          stableStart = null;
          deadline = Math.max(deadline, Date.now() + timeout / 2);
          continue;
        }

        // A banner left over from before, or one next to a reply that did finish, is not a failed turn: read the reply first.
        if (await this._hitLimit() && !(await this._getMessageCount() > 0 && !await this._isGenerating())) {
          throw Object.assign(new Error('DeepSeek rate limit — stopped. Wait before you continue.'), { code: 'RATE_LIMIT', webLimit: true });
        }

        if (await this._getMessageCount() === 0) {
          await this.page.waitForTimeout(400);
          continue;
        }
        appeared = true;
        const text = await this._extractLastMessage();
        this._checkAbort(signal);
        if (text !== lastText) {
          lastText = text;
          stableStart = Date.now();
          deadline = Date.now() + timeout;
        } else if (text.length > 0 && stableStart != null &&
                   Date.now() - stableStart >= this.config.STABLE_DELAY) {
          const generating = await this._isGenerating();
          this._checkAbort(signal);
          if (!generating && !looksIncompleteToolCall(text)) return this._cleanText(text);
        }
        await this.page.waitForTimeout(500);
      }
    } catch (err) {
      if (this.abort || signal?.aborted) await this._clickStop();
      throw err;
    }
  }

  // ── DOM Extraction ─────────────────────────────────────────────────────────

  _replyCandidates() {
    return this._responseSelector ? [this._responseSelector] : [...SEL.assistantContent, ...SEL.assistantMessage];
  }

  /** Mark every reply currently in the DOM so only later ones count as new. */
  async _markSeen() {
    await this.page.evaluate(({ candidates, userSelector, thinkSelector, attr }) => {
      for (const sel of candidates) {
        for (const el of document.querySelectorAll(sel)) {
          if (!el.closest(userSelector) && !el.closest(thinkSelector)) el.setAttribute(attr, '1');
        }
      }
    }, { candidates: [...SEL.assistantContent, ...SEL.assistantMessage], userSelector: USER_MESSAGE, thinkSelector: THINK_BLOCK, attr: SEEN_ATTR });
  }

  /** Count reply blocks that appeared after the last send (unmarked). Think blocks never count. */
  async _getMessageCount() {
    const result = await this.page.evaluate(({ candidates, userSelector, thinkSelector, attr }) => {
      for (const sel of candidates) {
        const els = [...document.querySelectorAll(sel)].filter(el => !el.closest(userSelector) && !el.closest(thinkSelector));
        if (els.length > 0) return { selector: sel, count: els.filter(el => !el.hasAttribute(attr)).length };
      }
      return { count: 0 };
    }, { candidates: this._replyCandidates(), userSelector: USER_MESSAGE, thinkSelector: THINK_BLOCK, attr: SEEN_ATTR });
    if (result.selector) this._responseSelector = result.selector;
    return result.count;
  }

  /** Extract the text of the last assistant message — including code blocks */
  async _extractLastMessage() {
    return await this.page.evaluate(({ directSelectors, userSelector, thinkSelector }) => {

      // ── Helper: get all text including code blocks ────────────────────────
      // Walks the DOM and reconstructs text, re-adding fence markers for code
      // blocks so the parser can recognise tool_call fences even after the
      // browser markdown renderer has converted them to <pre><code> elements.
      function getFullText(el) {
        if (!el) return '';
        let result = '';

        function walk(node) {
          if (node.nodeType === Node.TEXT_NODE) {
            result += node.textContent;
            return;
          }
          if (node.nodeType !== Node.ELEMENT_NODE) return;
          const tag = node.tagName.toLowerCase();

          // Buttons (Copy / Download / Run…) are UI chrome, not content
          if (tag === 'button') return;

          // Tables → markdown pipe rows so the panel can render them
          if (tag === 'table') {
            const cell = c => (c.innerText || '').replace(/\s*\n\s*/g, ' ').replace(/\|/g, '\\|').trim();
            const rows = Array.from(node.querySelectorAll('tr')).map(tr =>
              '| ' + Array.from(tr.children).map(cell).join(' | ') + ' |');
            if (rows.length) {
              const cols = (rows[0].match(/ \| /g) || []).length + 1;
              rows.splice(1, 0, '|' + ' --- |'.repeat(cols));
              result += '\n' + rows.join('\n') + '\n';
            }
            return;
          }

          // Headings / bold / list items keep their markdown markers
          if (/^h[1-6]$/.test(tag)) result += '\n' + '#'.repeat(Number(tag[1])) + ' ';
          if (tag === 'strong' || tag === 'b') result += '**';
          if (tag === 'li') {
            const p = node.parentElement;
            result += p && p.tagName.toLowerCase() === 'ol'
              ? (Array.prototype.indexOf.call(p.children, node) + 1) + '. ' : '- ';
          }

          // <pre> wraps a fenced code block — reconstruct the backtick fence
          // so the parser can match the ```tool_call regex.
          if (tag === 'pre') {
            const codeEl = node.querySelector('code');
            if (codeEl) {
              const cls  = codeEl.className || '';
              const lang = (cls.match(/language-(\S+)/) || [])[1] || '';
              const body = codeEl.textContent || '';
              result += '\n```' + lang + '\n' + body + '\n```\n';
            } else {
              result += '\n```\n' + node.textContent + '\n```\n';
            }
            return;
          }

          // Inline <code> — skip if inside a <pre> (already handled)
          if (tag === 'code') {
            const parentTag = node.parentElement && node.parentElement.tagName
              ? node.parentElement.tagName.toLowerCase() : '';
            if (parentTag !== 'pre') {
              result += '`' + node.textContent + '`';
            }
            return;
          }

          for (const child of node.childNodes) walk(child);

          if (tag === 'strong' || tag === 'b') result += '**';

          if (['p','div','li','br','h1','h2','h3','h4','h5','h6'].includes(tag)) {
            result += '\n';
          }
        }

        walk(el);
        return result.trim();
      }

      // ── Attempt 1: Specific assistant-message selectors ──────────────────
      for (const sel of directSelectors) {
        const els = [...document.querySelectorAll(sel)].filter(el => !el.closest(userSelector) && !el.closest(thinkSelector));
        if (els.length > 0) {
          // An empty new reply must not fall back to an older, nonempty message.
          return getFullText(els[els.length - 1]);
        }
      }

      // ── Attempt 2: Any markdown/prose container ───────────────────────────
      const markdownEls = document.querySelectorAll(
        '[class*="markdown"], [class*="prose"], [class*="rendered"]'
      );
      if (markdownEls.length > 0) {
        const t = getFullText(markdownEls[markdownEls.length - 1]);
        if (t.length > 10) return t;
      }

      // ── Attempt 3: Heuristic — large non-user text blocks ────────────────
      const allBlocks = Array.from(
        document.querySelectorAll('[class*="message"], [class*="chat-item"], [class*="turn"]')
      );
      const candidates = allBlocks.filter(el => {
        const cls = el.className || '';
        return (
          !cls.toLowerCase().includes('input') &&
          !cls.toLowerCase().includes('user') &&
          !el.querySelector('textarea, input[type="text"]') &&
          (el.innerText || '').length > 20
        );
      });

      if (candidates.length > 0) {
        return getFullText(candidates[candidates.length - 1]);
      }

      return '';
    }, { directSelectors: this._responseSelector ? [this._responseSelector] : SEL.assistantContent, userSelector: USER_MESSAGE, thinkSelector: THINK_BLOCK });
  }

  /** Click DeepSeek's "stop generating" button if it is showing */
  async _clickStop() {
    for (const sel of SEL.stopButton) {
      try {
        const el = await this.page.$(sel);
        if (el && await el.isVisible()) { await el.click(); return; }
      } catch {}
    }
  }

  /**
   * If the "server unavailable" banner is up, pause (doubling with each of the `retries`
   * already done), then click Continue or resend. Returns true if it did either;
   * throws SERVER_BUSY once BUSY_MAX_RETRIES are used up.
   */
  async _handleServerBusy(signal, retries = 0) {
    // Only short, visible elements outside chat markdown/code count — the model's own
    // reply (or files it read) can contain the phrase and must not trigger this.
    // `afterUser`: banner sits after the last user message in DOM order (and not inside it), so
    // it belongs to the current turn; an older banner from a previous turn precedes the last user message.
    const { any, afterUser } = await this.page.evaluate(({ re, userSelector }) => {
      const rx = new RegExp(re, 'i');
      const users = [...document.querySelectorAll(userSelector)];
      const lastUser = users[users.length - 1];
      let any = false, afterUser = false;
      for (const el of document.querySelectorAll('div, span, p')) {
        if (el.children.length > 3 || el.offsetParent === null) continue;
        if (el.closest('[class*="markdown"], pre, code, textarea, nav, [class*="sidebar"]')) continue;
        const t = (el.innerText || '').trim();
        if (!t.length || t.length >= 150 || !rx.test(t)) continue;
        any = true;
        if (lastUser && !lastUser.contains(el) &&
            (lastUser.compareDocumentPosition(el) & Node.DOCUMENT_POSITION_FOLLOWING)) afterUser = true;
      }
      return { any, afterUser };
    }, { re: BUSY_RE.source, userSelector: USER_MESSAGE });
    if (!any) return false;

    // The banner stays in the chat after Continue is clicked, so the real signal is the
    // "Continue" button itself: it exists only while the stream is actually stopped.
    const btn = this.page.getByRole('button', { name: /^continue$/i }).last();
    const visible = () => btn.isVisible().catch(() => false);
    const pause = async () => {
      if (retries >= this.config.BUSY_MAX_RETRIES) {
        throw Object.assign(new Error(`DeepSeek server still unavailable after ${this.config.BUSY_MAX_RETRIES} retries.`), { code: 'SERVER_BUSY' });
      }
      await sleep(Math.min(this.config.BUSY_RETRY_DELAY * 2 ** retries, 60_000), undefined, { signal });
      this._checkAbort(signal);
    };
    if (!await visible()) {
      // No Continue button: if the banner is under our just-sent message and no reply has
      // started, the send itself failed — re-send the same text.
      if (!afterUser || !this._lastSentText || await this._getMessageCount() > 0) return false;
      logger.warn('DeepSeek: server unavailable on send — resending...');
      await pause();
      if (await this._getMessageCount() > 0) return false; // the reply started during the pause
      await this.sendMessage(this._lastSentText, { signal });
      return true;
    }

    logger.warn('DeepSeek: server unavailable — clicking Continue...');
    await pause();
    // Continue makes DeepSeek work like a sent message does, so it takes a slot too.
    if (this.rateLimiter) await this.rateLimiter.take(signal);
    this._checkAbort(signal);
    if (!await visible()) return false;
    try { await btn.click({ timeout: 3_000 }); } catch {}
    return true;
  }

  /** True if a short, visible banner in the CURRENT turn (after the last user message) announces a rate / usage limit */
  async _hitLimit() {
    try { return await this.page.evaluate(({ re, userSelector }) => {
      const rx = new RegExp(re, 'i');
      const users = document.querySelectorAll(userSelector);
      const lastUser = users[users.length - 1]; // none found: scan the whole page (old behaviour)
      return Array.from(document.querySelectorAll('div, span, p')).some(el => {
        if (el.children.length > 3 || el.offsetParent === null) return false;
        if (el.closest('[class*="markdown"], pre, code, textarea, nav, [class*="sidebar"]') || el.closest(userSelector)) return false;
        if (lastUser && !(lastUser.compareDocumentPosition(el) & Node.DOCUMENT_POSITION_FOLLOWING)) return false;
        const t = (el.innerText || '').trim();
        return t.length > 0 && t.length < 150 && rx.test(t);
      });
    }, { re: LIMIT_RE.source, userSelector: USER_MESSAGE }); } catch { return false; }
  }

  /**
   * True if a short, visible "too long" notice is up anywhere (the rejected message may never be posted,
   * so there is no user bubble to anchor to). `mark` flags the current ones so that they are ignored later.
   */
  async _contentTooLong(mark = false) {
    try { return await this.page.evaluate(({ re, userSelector, mark }) => {
      const rx = new RegExp(re, 'i');
      let found = false;
      for (const el of document.querySelectorAll('div, span, p')) {
        // not offsetParent: it is null for position:fixed toasts
        if (el.dataset.dsaTooLong || el.children.length > 3 || !el.getClientRects().length) continue;
        if (el.closest('[class*="markdown"], pre, code, textarea, [contenteditable="true"], nav, [class*="sidebar"]') || el.closest(userSelector)) continue;
        const t = (el.innerText || '').trim();
        if (!t.length || t.length >= 150 || !rx.test(t)) continue;
        found = true;
        if (mark) el.dataset.dsaTooLong = '1';
      }
      return found;
    }, { re: TOO_LONG_RE.source, userSelector: USER_MESSAGE, mark }) === true; } catch { return false; }
  }

  /** True if the chat input still holds text, i.e. the last message was not posted */
  async _inputHasText() {
    try { return await this.page.evaluate(selectors => {
      for (const sel of selectors) {
        const el = document.querySelector(sel);
        if (el?.getClientRects().length) return !!(el.value ?? el.innerText).trim();
      }
      return false;
    }, SEL.chatInput) === true; } catch { return false; }
  }

  /** True if DeepSeek is still streaming / generating */
  async _isGenerating() {
    return await this.page.evaluate(selectors => selectors.some(sel => {
      const el = document.querySelector(sel);
      if (!el) return false;
      const s = window.getComputedStyle(el);
      return s.display !== 'none' && s.visibility !== 'hidden' && s.opacity !== '0';
    }), SEL.generating);
  }

  // ── Text Cleanup ───────────────────────────────────────────────────────────

  _cleanText(text) {
    if (!text) return '';

    // Chain-of-thought blocks / "Thinking..." headers first (same rules as the parser)
    return stripThinkingBlocks(text)
      // Strip "label / Copy / Download" code-block chrome, keep the label as the fence language
      .replace(/(?:^|\n)(?:([\w+#.-]{1,20})\s*\n+)?(?:(?:Copy|Download)\s*\n+)+```(\w*)\n/g,
        (_, label, lang) => '\n```' + (lang || label || '') + '\n')
      // Strip copy-code button artifacts like "1CopyRunInsert"
      .replace(/^\d+(?:Copy|Run|Insert|Edit)\b.*$/gm, '')
      // Collapse 3+ blank lines into 2
      .replace(/\n{3,}/g, '\n\n')
      .trim();
  }

  // ── Debug / Calibration Utilities ─────────────────────────────────────────

  /** Take a screenshot (for debugging) */
  async screenshot(filePath = path.join(os.tmpdir(), 'deepseek-agent-debug.png')) {
    await this.page.screenshot({ path: filePath, fullPage: false });
    logger.info(`Screenshot saved: ${filePath}`);
  }
}

module.exports = DeepSeekBrowser;
module.exports.assertProfileFree = assertProfileFree;
module.exports.resolveLogin = resolveLogin;
module.exports.proxyOption = proxyOption;
module.exports.installChromium = installChromium;
module.exports.LIMIT_RE = LIMIT_RE;
