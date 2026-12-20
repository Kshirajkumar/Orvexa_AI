const logger = require('./logger');

const WORKER_TASKS = [
  { name: 'extraction-queue', baseDelayMs: 2_000, maxDelayMs: 30_000 },
  { name: 'storage-cleanup', baseDelayMs: 15_000, maxDelayMs: 60_000 },
  { name: 'telegram-schedules', baseDelayMs: 15_000, maxDelayMs: 60_000 },
  { name: 'website-email-outbox', baseDelayMs: 30_000, maxDelayMs: 120_000 },
];

function createBackgroundWorkerScheduler({
  tasks = [],
  setTimer = setTimeout,
  clearTimer = clearTimeout,
  now = Date.now,
  random = Math.random,
} = {}) {
  let timer = null;
  let running = false;
  let activeTask = false;
  const entries = tasks.map((task, index) => ({
    ...task,
    nextAt: 0,
    delayMs: task.baseDelayMs,
    stopped: false,
    order: index,
  }));

  async function tick() {
    if (!running || activeTask) return;
    const currentTime = now();
    const due = entries
      .filter((entry) => entry.run && !entry.stopped && entry.nextAt <= currentTime)
      .sort((a, b) => a.nextAt - b.nextAt || a.order - b.order)[0];

    if (due) {
      activeTask = true;
      let processed = 0;
      let failed = false;
      try {
        const result = await due.run();
        processed = typeof result === 'number' ? result : Number(result?.processed) || 0;
        failed = Boolean(due.hasFailed?.());
        if (failed && due.canRetry && !due.canRetry()) {
          due.stopped = true;
          logger.error('WORKER', 'scheduled worker stopped after a permanent failure', { task: due.name });
        }
      } catch (error) {
        failed = true;
        logger.warn('WORKER', 'scheduled worker task failed', { task: due.name, errorCode: error?.code });
      } finally {
        activeTask = false;
      }
      const next = (!failed && processed > 0)
        ? due.baseDelayMs
        : Math.min(Math.max(due.baseDelayMs, due.delayMs) * 2, due.maxDelayMs);
      due.delayMs = Math.min(due.maxDelayMs, Math.max(due.baseDelayMs, Math.round(next * (0.8 + random() * 0.4))));
      due.nextAt = now() + due.delayMs;
    }
    schedule();
  }

  function schedule() {
    if (!running) return;
    if (timer) clearTimer(timer);
    const currentTime = now();
    const activeEntries = entries.filter((entry) => entry.run && !entry.stopped);
    const nextDueAt = Math.min(...activeEntries.map((entry) => entry.nextAt));
    const delay = Number.isFinite(nextDueAt) ? Math.max(1, nextDueAt - currentTime) : 60_000;
    timer = setTimer(() => { timer = null; void tick(); }, delay);
    timer.unref?.();
  }

  function start() {
    if (running) return;
    running = true;
    entries.forEach((entry) => {
      entry.delayMs = entry.baseDelayMs;
      entry.nextAt = now() + Math.floor(Math.max(0, Math.min(1, random())) * entry.baseDelayMs);
    });
    logger.info('WORKER', 'shared background worker scheduler started', { taskCount: entries.length, concurrency: 1 });
    schedule();
  }

  function stop() {
    running = false;
    if (timer) clearTimer(timer);
    timer = null;
  }

  return { start, stop, tick, getState: () => ({ running, activeTask, tasks: entries.map(({ name, nextAt, delayMs, stopped }) => ({ name, nextAt, delayMs, stopped })) }) };
}

function createDefaultBackgroundWorkerScheduler() {
  const extraction = require('./extractionQueueWorker');
  const storage = require('./storageCleanupWorker');
  const telegram = require('./telegramScheduleWorker');
  const websiteEmail = require('./websiteEmailOutboxWorker');
  const tasks = [
    { ...WORKER_TASKS[1], run: storage.processStorageCleanupJobs, hasFailed: storage.didLastPollFail, canRetry: storage.canRetryLastPoll },
    { ...WORKER_TASKS[2], run: telegram.processDueTelegramSchedules, hasFailed: telegram.didLastPollFail, canRetry: telegram.canRetryLastPoll },
    { ...WORKER_TASKS[3], run: websiteEmail.pollWebsiteEmailOutbox, hasFailed: websiteEmail.didLastPollFail, canRetry: websiteEmail.canRetryLastPoll },
  ];
  if (process.env.EXTRACTION_ASYNC_ENABLED === 'true') {
    tasks.unshift({ ...WORKER_TASKS[0], run: extraction.processExtractionQueueJobs, hasFailed: extraction.didLastPollFail, canRetry: extraction.canRetryLastPoll });
  }
  return createBackgroundWorkerScheduler({ tasks });
}

module.exports = { createBackgroundWorkerScheduler, createDefaultBackgroundWorkerScheduler, WORKER_TASKS };
