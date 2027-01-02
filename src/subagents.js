// src/subagents.js — run independent tasks across named browser profiles.
'use strict';

const config               = require('./config');
const profiles             = require('./profiles');
const DeepSeekBrowser      = require('./browser');
const ApiBrowser           = require('./apiBrowser');
const logger                = require('./logger');
const { RateLimiter, sendRate } = require('./rateLimiter');
const { emit }             = require('./events');
const { ROLES }            = require('./projectStore');
const { abortable }        = require('./tools/util');
const { setTimeout: sleep } = require('node:timers/promises');

let counter = 0; // global subagent counter: ids are sub-1, sub-2, ...

function isRetryable(err) {
  // A web-chat limit or a busy server that outlasted its retries means stop, not try again.
  if (err?.webLimit || err?.code === 'SERVER_BUSY') return false;
  if (['RATE_LIMIT', 'LOGIN_EXPIRED', 'SERVICE_UNAVAILABLE', 'ECONNRESET', 'ETIMEDOUT'].includes(err?.code)) return true;
  if (err?.apiError) return false; // the text may quote the provider
  return /rate limit|too many requests|timed? out|timeout|server.*(?:busy|unavailable)|(?:page|browser|target).*(?:closed|crash)/i.test(err?.message || '');
}

class SubagentPool {
  constructor(mainBrowser, options = {}) {
    this.mainBrowser = mainBrowser;
    this.config = mainBrowser.config || config;
    this.profileStore = options.profileStore || profiles;
    this.Browser = options.Browser || DeepSeekBrowser;
    this._rotation = 0;
    this._profileLimiters = new Map();
    this._managedLimiters = new Set();
    this._reservedProfiles = new Set();
    // Tabs of the active account share one limiter; separate profiles get one limiter per context.
    this._ownsLimiter = !this.mainBrowser.rateLimiter;
    if (this._ownsLimiter) {
      this.mainBrowser.rateLimiter = new RateLimiter(sendRate(this.config));
      this._managedLimiters.add(this.mainBrowser.rateLimiter);
    }
    this._profileLimiters.set(this.profileStore.activeName(), this.mainBrowser.rateLimiter);
  }

  /** Select the active account's persistent limiter and apply its current caps. */
  _syncLimits() {
    const active = this.profileStore.activeName();
    let limiter = this._profileLimiters.get(active);
    if (!limiter) {
      limiter = new RateLimiter(sendRate(this.config));
      this._profileLimiters.set(active, limiter);
      this._managedLimiters.add(limiter);
    }
    if (this._managedLimiters.has(limiter)) limiter.setLimits(sendRate(this.config));
    this.mainBrowser.rateLimiter = limiter;
  }

  /** Normalize task specs and reserve each inactive persistent profile at most once per batch. */
  assignTasks(tasks, { reservedProfiles = [], allowUnavailable = false } = {}) {
    const active = this.profileStore.activeName();
    const available = this.profileStore.list().profiles;
    const names = available.map(p => p.name);
    const activePaused = available.find(p => p.name === active)?.pauseUntil || reservedProfiles.includes(active);
    const known = new Set(names);
    for (const [name, limiter] of this._profileLimiters) {
      if (known.has(name)) continue;
      this._profileLimiters.delete(name);
      this._managedLimiters.delete(limiter);
    }
    const specs = tasks.map(value => typeof value === 'string' ? { task: value } : value);
    if (specs.some(s => !s || typeof s.task !== 'string' || !s.task.trim())) {
      throw new Error('tasks must contain non-empty strings or { task, profile } objects.');
    }
    for (const s of specs) if (s.profile != null && !known.has(s.profile)) throw new Error(`unknown profile: ${s.profile}`);
    for (const s of specs) if (s.profile && available.find(p => p.name === s.profile)?.pauseUntil) throw new Error(`profile is paused: ${s.profile}`);
    for (const s of specs) if (s.role != null && !ROLES.has(s.role)) throw new Error(`unknown role: ${s.role}`);

    const reserved = new Set([...this._reservedProfiles, ...reservedProfiles]);
    for (const s of specs) {
      if (!s.profile || s.profile === active) continue;
      if (reserved.has(s.profile)) throw new Error(`profile is already assigned to another running task: ${s.profile}`);
      reserved.add(s.profile);
    }
    const inactive = available.filter(p => p.name !== active && !p.pauseUntil && !reserved.has(p.name)).map(p => p.name);
    if (inactive.length) {
      const shift = this._rotation % inactive.length;
      inactive.push(...inactive.splice(0, shift));
    }
    const assigned = specs.map(s => ({
      task: s.task.trim(), profile: s.profile || inactive.shift() || (activePaused ? null : active),
      role: s.role || 'implementer', projectTaskId: s.projectTaskId || null,
    }));
    if (!allowUnavailable && assigned.some(s => !s.profile)) throw new Error('no available profile: all profiles are paused or reserved');
    this._rotation += assigned.filter(s => s.profile && s.profile !== active).length;
    return assigned;
  }

  /** Keep rate history across sequential browser contexts of the same account. */
  _limiterFor(profileName, runtimeConfig) {
    let limiter = this._profileLimiters.get(profileName);
    if (!limiter) {
      limiter = new RateLimiter(sendRate(runtimeConfig));
      this._profileLimiters.set(profileName, limiter);
      this._managedLimiters.add(limiter);
    } else if (this._managedLimiters.has(limiter)) {
      limiter.setLimits(sendRate(runtimeConfig));
    }
    return limiter;
  }

  /**
   * Run `task` to completion in its assigned profile context. The active profile
   * uses a fresh tab (same login/cookies); an inactive profile gets its own browser.
   * Returns the subagent's final plain-text answer.
   * `signal` (the main task's) aborting stops this subagent too — the panel's Stop button.
   *
   * A worker that fails for a transient reason (API rate limit, timeout, page crash) is
   * replaced by a new worker in a fresh tab and chat, which gets the original task plus a
   * local progress summary — up to SUBAGENT_RETRIES times, with doubling backoff.
   * A web-chat rate limit is never retried.
   */
  async spawn(task, index, total, signal, profileName = this.profileStore.activeName(), parentTaskId = null, role = 'implementer', projectTaskId = null, details = false, retryRateLimit = true) {
    if (this.profileStore.list().profiles.find(p => p.name === profileName)?.pauseUntil) throw new Error(`profile is paused: ${profileName}`);
    const reserved = profileName !== this.profileStore.activeName();
    if (reserved && this._reservedProfiles.has(profileName)) throw new Error(`profile is already assigned to another running task: ${profileName}`);
    if (reserved) this._reservedProfiles.add(profileName);
    try { return await this._spawn(task, index, total, signal, profileName, parentTaskId, role, projectTaskId, details, retryRateLimit); }
    finally { if (reserved) this._reservedProfiles.delete(profileName); }
  }

  async _spawn(task, index, total, signal, profileName, parentTaskId, role, projectTaskId, details, retryRateLimit) {
    this._syncLimits();
    if (signal?.aborted) throw new Error('Stopped before start.');
    let current = task, previousTaskId = null, progress = '';
    for (let attempt = 0; ; attempt++) {
      const id = `sub-${++counter}`;
      const label = `${role[0].toUpperCase() + role.slice(1)} ${index + 1}/${total}` + (attempt ? ` (retry ${attempt})` : '');
      emit('agent', { id, parentId: 'main', label, role, projectTaskId, status: 'idle', task: task.slice(0, 200), profile: profileName });
      const run = {};
      try {
        const result = await this._attempt(run, {
          id, label, task: current, index, total, signal, profileName, role, projectTaskId,
          parentTaskId: previousTaskId || parentTaskId,
          taskLinkKind: previousTaskId ? 'failover' : 'spawn',
        });
        if (run.worker?._hitIterationLimit) throw Object.assign(new Error('Subagent reached its iteration limit.'), { code: 'MAX_ITERATIONS' });
        if (parentTaskId && run.worker?._taskId) emit('link', { from: run.worker._taskId, to: parentTaskId, kind: 'result' });
        return details ? { result, chatId: run.worker?.chatId || null, taskId: run.worker?._taskId || null, status: run.worker?._abort ? 'stopped' : 'done' } : result;
      } catch (err) {
        if (err.code === 'RATE_LIMIT' && !retryRateLimit) {
          err.safeToRetryProfile = !signal?.aborted && !run.worker?._abort && !run.worker?._unsafeToolAttempted;
          err.failedChatId = run.worker?.chatId || null;
          throw err;
        }
        // Never repeat arbitrary tool/logic failures: the previous attempt may already
        // have changed files or external state. Fail over only for transient transport/UI failures.
        if (signal?.aborted || run.worker?._abort || run.worker?._unsafeToolAttempted || !isRetryable(err) || attempt >= this.config.SUBAGENT_RETRIES) throw err;
        const wait = this.config.SUBAGENT_RETRY_DELAY * 2 ** attempt;
        logger.withContext({ agentId: id, index: index + 1, total }, () =>
          logger.warn(`${err.message} — failing over to a new chat in ${Math.round(wait / 1000)}s (attempt ${attempt + 1}/${this.config.SUBAGENT_RETRIES})`));
        emit('agent', { id, parentId: 'main', label, role, projectTaskId, status: 'failover', task: task.slice(0, 200), profile: profileName });
        await sleep(wait, undefined, { signal });
        const later = run.worker ? run.worker.localSummary(task) : '';
        progress = ((progress ? progress + '\n\n(later attempt)\n' : '') + later).slice(-8000);
        current = [
          'ORIGINAL TASK:', task, '',
          `PROGRESS SO FAR (previous attempt failed: ${err.message}):`, progress || '(nothing recorded)', '',
          'Continue from here, do not redo finished steps.',
        ].join('\n');
        previousTaskId = run.worker?._taskId || previousTaskId;
      }
    }
  }

  /** One worker in one tab. The worker is stored in `run` so a failed attempt can still be summarized. */
  async _attempt(run, { id, label, task, index, total, signal, profileName, role, projectTaskId, parentTaskId, taskLinkKind }) {
    const sharedAccount = profileName === this.profileStore.activeName();
    const openBrowser = !sharedAccount && await abortable(Promise.resolve(this.openBrowser?.(profileName)), signal);
    let tab;
    let ownBrowser = null;
    if (sharedAccount || openBrowser) {
      if (signal?.aborted) throw new Error('Stopped.');
      if (openBrowser) {
        openBrowser.config.WORKING_DIR = this.config.WORKING_DIR;
        openBrowser.rateLimiter = this._limiterFor(profileName, openBrowser.config);
      }
      tab = await (openBrowser || this.mainBrowser).openTab({ signal });
      if (signal?.aborted) {
        try { await tab.page.close(); } catch {}
        throw new Error('Stopped.');
      }
    } else {
      const runtimeConfig = this.profileStore.runtime(profileName);
      ownBrowser = new (runtimeConfig.PROVIDER === 'api' ? ApiBrowser : this.Browser)(runtimeConfig, { profileName, publishStatus: false });
      ownBrowser.rateLimiter = this._limiterFor(profileName, runtimeConfig);
      const abortOpening = () => { ownBrowser.close().catch(() => {}); };
      signal?.addEventListener('abort', abortOpening, { once: true });
      try {
        if (signal?.aborted) throw new Error('Stopped.');
        await ownBrowser.launch({ signal });
        if (signal?.aborted) throw new Error('Stopped.');
        await ownBrowser.newChat();
        if (signal?.aborted) throw new Error('Stopped.');
        tab = ownBrowser;
      } catch (err) {
        await ownBrowser.close().catch(() => {});
        throw err;
      } finally {
        signal?.removeEventListener('abort', abortOpening);
      }
    }

    // Required late (not at top) to dodge the agent.js <-> subagents.js circular require.
    const DeepSeekAgent = require('./agent');
    const worker = run.worker = new DeepSeekAgent({
      id, label, role, projectTaskId, parentId: 'main', profileName, parentTaskId, taskLinkKind,
      runtimeConfig: tab.config || this.config,
      browser: tab,
      subagentInfo: { index: index + 1, total, profile: profileName, role, projectTaskId, sharedAccount },
    });
    // ponytail: browser_* web-research tools stay bound to the main tab (the `web`
    // module is a process-wide singleton) — a subagent calling them acts on the main
    // tab, not its own. Fine for coding tasks; give subagents their own web binding
    // if that gap ever actually bites.

    const onAbort = () => worker.stop();
    signal?.addEventListener('abort', onAbort, { once: true });
    try {
      if (signal?.aborted) throw new Error('Stopped.'); // aborted while the tab was opening
      return await logger.withContext({ agentId: id, index: index + 1, total, role, projectTaskId }, () => worker.run(task));
    } finally {
      signal?.removeEventListener('abort', onAbort);
      worker._closingAfterMainExit = true;
      if (ownBrowser) await ownBrowser.close().catch(() => {});
      else try { await tab.page.close(); } catch {}
    }
  }
}

module.exports = { SubagentPool, isRetryable };
