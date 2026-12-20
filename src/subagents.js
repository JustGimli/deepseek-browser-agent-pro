// src/subagents.js — run several tasks in parallel tabs of ONE DeepSeek account
// (no multi-account pooling: that's rate-limit evasion, out of scope on purpose)
'use strict';

const config               = require('./config');
const logger                = require('./logger');
const { RateLimiter }      = require('./rateLimiter');
const { emit }             = require('./events');
const { setTimeout: sleep } = require('node:timers/promises');

let counter = 0; // global subagent counter: ids are sub-1, sub-2, ...

class SubagentPool {
  constructor(mainBrowser) {
    this.mainBrowser = mainBrowser;
    // Shared by the main tab too, once subagents are in play — same account either way.
    this._ownsLimiter = !this.mainBrowser.rateLimiter; // a limiter handed in from outside keeps its own caps
    if (this._ownsLimiter) this.mainBrowser.rateLimiter = new RateLimiter(config.SUBAGENT_RATE);
  }

  /** The limiter outlives Settings edits: re-read SUBAGENT_RATE into the one we built */
  _syncLimits() {
    if (this._ownsLimiter) this.mainBrowser.rateLimiter.setLimits(config.SUBAGENT_RATE);  }

  /**
   * Run `task` to completion in a fresh tab under the main tab's browser context
   * (same login/cookies). Returns the subagent's final plain-text answer.
   * `signal` (the main task's) aborting stops this subagent too — the panel's Stop button.
   *
   * A worker that fails for any other reason (rate limit, timeout, page crash) is
   * replaced by a new worker in a fresh tab and chat, which gets the original task plus a
   * local progress summary — up to SUBAGENT_RETRIES times, with doubling backoff.
   */
  async spawn(task, index, total, signal) {
    this._syncLimits();
    if (signal?.aborted) throw new Error('Stopped before start.');
    let current = task, prevId = null, progress = '';
    for (let attempt = 0; ; attempt++) {
      const id = `sub-${++counter}`;
      const label = `Subagent ${index + 1}/${total}` + (attempt ? ` (retry ${attempt})` : '');
      emit('agent', { id, parentId: 'main', label, status: 'idle', task: task.slice(0, 200) });
      emit('link', prevId ? { from: prevId, to: id, kind: 'failover' } : { from: 'main', to: id, kind: 'spawn' });
      const run = {};
      try {
        const result = await this._attempt(run, { id, label, task: current, index, total, signal });
        emit('link', { from: id, to: 'main', kind: 'result' });
        return result;
      } catch (err) {
        if (signal?.aborted || run.worker?._abort || attempt >= config.SUBAGENT_RETRIES) throw err;
        const wait = config.SUBAGENT_RETRY_DELAY * 2 ** attempt;
        logger.withContext({ agentId: id, index: index + 1, total }, () =>
          logger.warn(`${err.message} — failing over to a new chat in ${Math.round(wait / 1000)}s (attempt ${attempt + 1}/${config.SUBAGENT_RETRIES})`));
        emit('agent', { id, parentId: 'main', label, status: 'failover', task: task.slice(0, 200) });
        await sleep(wait, undefined, { signal });
        const later = run.worker ? run.worker.localSummary(task) : '';
        progress = ((progress ? progress + '\n\n(later attempt)\n' : '') + later).slice(-8000);
        current = [
          'ORIGINAL TASK:', task, '',
          `PROGRESS SO FAR (previous attempt failed: ${err.message}):`, progress || '(nothing recorded)', '',
          'Continue from here, do not redo finished steps.',
        ].join('\n');
        prevId = id;
      }
    }
  }

  /** One worker in one tab. The worker is stored in `run` so a failed attempt can still be summarized. */
  async _attempt(run, { id, label, task, index, total, signal }) {
    const tab = await this.mainBrowser.openTab();

    // Required late (not at top) to dodge the agent.js <-> subagents.js circular require.
    const DeepSeekAgent = require('./agent');
    const worker = run.worker = new DeepSeekAgent({ id, label, parentId: 'main', subagentInfo: { index: index + 1, total } });
    worker.browser = tab; // skip init(): no new persistent context, just this tab
    // ponytail: browser_* web-research tools stay bound to the main tab (the `web`
    // module is a process-wide singleton) — a subagent calling them acts on the main
    // tab, not its own. Fine for coding tasks; give subagents their own web binding
    // if that gap ever actually bites.

    const onAbort = () => worker.stop();
    signal?.addEventListener('abort', onAbort, { once: true });
    try {
      if (signal?.aborted) throw new Error('Stopped.'); // aborted while the tab was opening
      return await logger.withContext({ agentId: id, index: index + 1, total }, () => worker.run(task));
    } finally {
      signal?.removeEventListener('abort', onAbort);
      try { await tab.page.close(); } catch {}
    }
  }
}

module.exports = { SubagentPool };
