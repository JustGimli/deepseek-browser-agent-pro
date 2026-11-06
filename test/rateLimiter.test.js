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
