const test = require('node:test');
const assert = require('node:assert/strict');
const { createBackgroundWorkerScheduler, WORKER_TASKS } = require('../lib/backgroundWorkerScheduler');

test('default tasks bound idle polling and schedule verification cleanup separately', () => {
  const tasks = Object.fromEntries(WORKER_TASKS.map(task => [task.name, task]));
  assert.equal(tasks['extraction-queue'].maxDelayMs, 60_000);
  assert.equal(tasks['storage-cleanup'].maxDelayMs, 300_000);
  assert.equal(tasks['website-email-outbox'].maxDelayMs, 300_000);
  assert.equal(tasks['website-verification-cleanup'].baseDelayMs, 900_000);
});

test('busy tasks return to their base delay after an idle period', async () => {
  let now = 0;
  let processed = 0;
  const scheduler = createBackgroundWorkerScheduler({
    now: () => now, random: () => 0.5,
    setTimer: () => ({ unref() {} }), clearTimer: () => {},
    tasks: [{ name: 'queue', baseDelayMs: 10, maxDelayMs: 40, run: async () => processed }],
  });
  scheduler.start();
  now = 5;
  await scheduler.tick();
  assert.equal(scheduler.getState().tasks[0].delayMs, 20);
  now = 25;
  processed = 1;
  await scheduler.tick();
  assert.equal(scheduler.getState().tasks[0].delayMs, 10);
  scheduler.stop();
});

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

test('retryable worker failures remain scheduled for recovery', async () => {
  const scheduler = createBackgroundWorkerScheduler({
    now: () => 0,
    random: () => 0,
    setTimer: () => ({ unref() {} }),
    clearTimer: () => {},
    tasks: [
      { name: 'retryable', baseDelayMs: 1, maxDelayMs: 4, run: async () => 0, hasFailed: () => true, canRetry: () => true },
    ],
  });
  scheduler.start();
  await scheduler.tick();
  const [task] = scheduler.getState().tasks;
  assert.equal(task.stopped, false);
  assert.ok(task.nextAt > 0);
  scheduler.stop();
});
