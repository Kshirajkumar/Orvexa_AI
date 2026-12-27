const test = require('node:test');
const assert = require('node:assert/strict');
const {
  createWorkerLoadControl,
  readClaimConcurrency,
} = require('../lib/workerLoadControl');

test('claim concurrency is bounded and queued claims proceed when a slot opens', async () => {
  const control = createWorkerLoadControl({ concurrency: 2 });
  let active = 0;
  let peak = 0;
  const results = await Promise.all(Array.from({ length: 6 }, (_, index) => control.withClaimSlot(async () => {
    active += 1;
    peak = Math.max(peak, active);
    await new Promise((resolve) => setTimeout(resolve, 2));
    active -= 1;
    return index;
  })));
  assert.deepEqual(results, [0, 1, 2, 3, 4, 5]);
  assert.equal(peak, 2);
});

test('claim concurrency configuration accepts only bounded positive integers', () => {
  assert.equal(readClaimConcurrency(undefined), 2);
  assert.equal(readClaimConcurrency('1'), 1);
  assert.throws(() => readClaimConcurrency('0'), /integer from 1 to 8/);
  assert.throws(() => readClaimConcurrency('9'), /integer from 1 to 8/);
  assert.throws(() => readClaimConcurrency('many'), /integer from 1 to 8/);
});

test('poll delays back off after errors and jitter stays within bounded limits', () => {
  const control = createWorkerLoadControl({ random: () => 0 });
  assert.equal(control.startupDelay(10_000), 0);
  assert.equal(control.nextPollDelay({ processed: 0, failed: true, currentDelayMs: 15_000, baseDelayMs: 15_000, maxDelayMs: 60_000 }), 24_000);
  assert.equal(control.nextPollDelay({ processed: 1, failed: false, currentDelayMs: 60_000, baseDelayMs: 15_000, maxDelayMs: 60_000 }), 12_000);
  const upper = createWorkerLoadControl({ random: () => 1 });
  assert.equal(upper.nextPollDelay({ processed: 0, failed: true, currentDelayMs: 60_000, baseDelayMs: 15_000, maxDelayMs: 60_000 }), 60_000);
});

test('permanent request, authorization, and schema errors are not retried', () => {
  const control = createWorkerLoadControl();
  assert.equal(control.isRetryableWorkerError({ status: 401 }), false);
  assert.equal(control.isRetryableWorkerError({ status: 403 }), false);
  assert.equal(control.isRetryableWorkerError({ code: 'PGRST202' }), false);
  assert.equal(control.isRetryableWorkerError({ code: '42501' }), false);
  assert.equal(control.isRetryableWorkerError({ code: 'PGRST003' }), true);
  assert.equal(control.isRetryableWorkerError({ status: 503 }), true);
  assert.equal(control.isRetryableWorkerError({ status: 521 }), true);
  assert.equal(control.isRetryableWorkerError(new TypeError('fetch failed')), true);
  assert.equal(control.isRetryableWorkerError(new Error('unclassified failure')), false);
  assert.equal(control.isRetryableWorkerError({ status: 502 }), false);
});
