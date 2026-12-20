'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const { RateLimiter } = require('../src/rateLimiter');

test('invalid limits fail instead of waiting forever', () => {
  for (const value of [undefined, 0, -1, 1.5, NaN, Infinity, '2']) {
    assert.throws(() => new RateLimiter({ perSec: value, perMin: 120 }), /positive integers/);
    assert.throws(() => new RateLimiter({ perSec: 2, perMin: value }), /positive integers/);
  }
});

test('a queued rate-limit wait is cancellable and does not consume a slot', async () => {
  const limiter = new RateLimiter({ perSec: 1, perMin: 1 });
  await limiter.take();
  const controller = new AbortController();
  const waiting = limiter.take(controller.signal);
  controller.abort();
  await assert.rejects(waiting, { name: 'AbortError' });
  assert.equal(limiter.hits.length, 1);
  await assert.rejects(limiter.take(controller.signal), { name: 'AbortError' });
});

test('concurrent callers share the per-second and per-minute budget', async () => {
  const limiter = new RateLimiter({ perSec: 2, perMin: 2 });
  const controller = new AbortController();
  let granted = 0;
  const requests = Array.from({ length: 4 }, () => limiter.take(controller.signal).then(() => granted++));
  const settled = Promise.allSettled(requests);
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(granted, 2);
  controller.abort();
  assert.equal((await settled).filter(r => r.status === 'rejected').length, 2);
});

test('setLimits changes the live limiter and keeps its history; bad values throw', async () => {
  const limiter = new RateLimiter({ perSec: 1, perMin: 1 });
  await limiter.take();
  limiter.setLimits({ perSec: 5, perMin: 5 });
  await limiter.take(); // would have blocked for a minute under the old cap
  assert.equal(limiter.hits.length, 2);
  assert.throws(() => limiter.setLimits({ perSec: 0, perMin: 1 }), /positive integers/);
  assert.equal(limiter.perSec, 5);
});

test('SubagentPool re-reads SUBAGENT_RATE for the existing limiter', () => {
  const config = require('../src/config');
  const { SubagentPool } = require('../src/subagents');
  const old = config.SUBAGENT_RATE;
  try {
    const main = {};
    const pool = new SubagentPool(main);
    config.SUBAGENT_RATE = { perSec: 7, perMin: 77 };
    pool._syncLimits();
    assert.deepEqual([main.rateLimiter.perSec, main.rateLimiter.perMin], [7, 77]);
    const injected = new RateLimiter({ perSec: 1, perMin: 1 }); // injected limiters keep their own caps
    new SubagentPool({ rateLimiter: injected })._syncLimits();
    assert.equal(injected.perSec, 1);
  } finally { config.SUBAGENT_RATE = old; }
});

test('SubagentPool restores each account limiter when the active profile changes', () => {
  const { SubagentPool } = require('../src/subagents');
  let active = 'profile-a';
  const runtime = { SUBAGENT_RATE: { perSec: 2, perMin: 120 } };
  const profileStore = {
    activeName: () => active,
    list: () => ({ profiles: [{ name: 'profile-a' }, { name: 'profile-b' }] }),
  };
  const main = { config: runtime };
  const pool = new SubagentPool(main, { profileStore });
  const limiterA = main.rateLimiter;
  const limiterB = pool._limiterFor('profile-b', runtime);
  active = 'profile-b';
  pool._syncLimits();
  assert.equal(main.rateLimiter, limiterB);
  active = 'profile-a';
  pool._syncLimits();
  assert.equal(main.rateLimiter, limiterA);
});
