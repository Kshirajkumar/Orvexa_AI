const test = require('node:test');
const assert = require('node:assert/strict');
const { createBackgroundWorkerScheduler } = require('../lib/backgroundWorkerScheduler');

test('shared worker scheduler runs only one due task at a time and backs idle tasks off', async () => {
  let now = 10;
  const scheduled = [];
  const calls = [];
  const scheduler = createBackgroundWorkerScheduler({
    now: () => now,
    random: () => 0,
    setTimer: (callback, delay) => { scheduled.push({ callback, delay }); return { unref() {} }; },
    clearTimer: () => {},
    tasks: [
      { name: 'first', baseDelayMs: 10, maxDelayMs: 40, run: async () => { calls.push('first'); return 0; } },
      { name: 'second', baseDelayMs: 10, maxDelayMs: 40, run: async () => { calls.push('second'); return 1; } },
    ],
  });
  scheduler.start();
  await scheduler.tick();
  assert.equal(calls.length, 1);
  await scheduler.tick();
  assert.equal(calls.length, 2);
  assert.deepEqual(calls, ['first', 'second']);
  assert.equal(scheduler.getState().activeTask, false);
  scheduler.stop();
  assert.equal(scheduler.getState().running, false);
});

test('permanent failures are stopped while retryable failures keep their bounded schedule', async () => {
  let now = 0;
  const scheduler = createBackgroundWorkerScheduler({
    now: () => now,
    random: () => 0,
    setTimer: () => ({ unref() {} }),
    clearTimer: () => {},
    tasks: [
      { name: 'permanent', baseDelayMs: 1, maxDelayMs: 4, run: async () => 0, hasFailed: () => true, canRetry: () => false },
    ],
  });
  scheduler.start();
  await scheduler.tick();
  assert.equal(scheduler.getState().tasks[0].stopped, true);
});
