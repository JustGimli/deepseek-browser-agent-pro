// src/rateLimiter.js — shared send throttle for one DeepSeek account across its tabs
'use strict';

const { setTimeout: delay } = require('node:timers/promises');
const logger = require('./logger');

const DEFAULT_RATE = { perSec: 1, perMin: 6 };

// The default protects the web chat; the API keeps its own. A rate the user changed is respected.
function sendRate({ PROVIDER, SUBAGENT_RATE: rate }) {
  const untouched = rate?.perSec === DEFAULT_RATE.perSec && rate?.perMin === DEFAULT_RATE.perMin;
  return PROVIDER === 'api' && untouched ? { perSec: 2, perMin: 120 } : rate;
}

/**
 * Token-bucket over a sliding log of timestamps. One instance is shared by the
 * main tab and every subagent tab of the SAME account, so N parallel tabs never
 * push that one account's total send rate past perSec / perMin combined.
 */
class RateLimiter {
  constructor(limits) {
    this.hits = []; // timestamps (ms) of sends granted so far
    this.setLimits(limits);
  }

  /** Change the caps in place (Settings edits); waiting callers see them on their next check, history is kept. */
  setLimits({ perSec, perMin } = {}) {
    if (![perSec, perMin].every(n => Number.isSafeInteger(n) && n > 0)) {
      throw new Error('Rate limits must be positive integers');
    }
    this.perSec = perSec;
    this.perMin = perMin;
  }

  /** Resolves once a slot is free under both caps, then reserves it. */
  async take(signal) {
    let told = false;
    for (;;) {
      signal?.throwIfAborted();
      const now = Date.now();
      this.hits = this.hits.filter(t => now - t < 60_000);
      const inLastSec = this.hits.filter(t => now - t < 1_000);

      if (this.hits.length < this.perMin && inLastSec.length < this.perSec) {
        this.hits.push(now);
        return;
      }

      const blockedBySec = inLastSec.length >= this.perSec;
      const oldest       = blockedBySec ? inLastSec[0] : this.hits[0];
      const windowMs      = blockedBySec ? 1_000 : 60_000;
      const wait = Math.max(50, oldest + windowMs - now);
      if (wait > 5_000 && !told) {
        told = true;
        logger.dim(`Waiting ${Math.ceil(wait / 1000)}s because of the message limit...`);
      }
      await delay(wait, undefined, { signal });
    }
  }
}

module.exports = { RateLimiter, DEFAULT_RATE, sendRate };
