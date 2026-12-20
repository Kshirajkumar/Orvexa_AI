const crypto = require('node:crypto');
const logger = require('./logger');
const DEFAULT_CLAIM_CONCURRENCY = 2;
const MAX_CLAIM_CONCURRENCY = 8;

function readClaimConcurrency(raw = process.env.WORKER_DB_CLAIM_CONCURRENCY) {
  if (raw === undefined || raw === '') return DEFAULT_CLAIM_CONCURRENCY;
  const parsed = Number(raw);
  if (!Number.isInteger(parsed) || parsed < 1 || parsed > MAX_CLAIM_CONCURRENCY) {
    throw new Error(`WORKER_DB_CLAIM_CONCURRENCY must be an integer from 1 to ${MAX_CLAIM_CONCURRENCY}.`);
  }
  return parsed;
}

function createWorkerLoadControl({ concurrency = readClaimConcurrency(), random = Math.random } = {}) {
  let activeClaims = 0;
  const waiters = [];

  async function withClaimSlot(operation, operationName = 'worker-db-claim') {
    if (typeof operation !== 'function') throw new TypeError('A claim operation is required.');
    if (activeClaims >= concurrency) await new Promise((resolve) => waiters.push(resolve));
    activeClaims += 1;
    const startedAt = Date.now();
    const logFailure = (error) => logger.warn('WORKER', 'database claim failed', {
      operation: operationName,
      attempt: 1,
      durationMs: Date.now() - startedAt,
      requestId: crypto.randomUUID(),
      errorCode: error?.code,
      status: error?.status || error?.statusCode,
    });
    try {
      const result = await operation();
      if (result?.error) logFailure(result.error);
      return result;
    } catch (error) {
      logFailure(error);
      throw error;
    } finally {
      activeClaims -= 1;
      waiters.shift()?.();
    }
  }

  function startupDelay(baseMs) {
    return Math.floor(Math.max(0, baseMs) * Math.min(1, Math.max(0, random())));
  }

  function nextPollDelay({ processed, failed, currentDelayMs, baseDelayMs, maxDelayMs }) {
    const boundedBase = Math.max(1, baseDelayMs);
    const boundedMax = Math.max(boundedBase, maxDelayMs);
    const next = !failed && processed > 0
      ? boundedBase
      : Math.min(Math.max(boundedBase, currentDelayMs) * 2, boundedMax);
    const jitter = 0.8 + Math.min(1, Math.max(0, random())) * 0.4;
    return Math.min(boundedMax, Math.max(1, Math.round(next * jitter)));
  }

  function isRetryableWorkerError(error) {
    const status = Number(error?.status || error?.statusCode);
    const code = String(error?.code || '').toUpperCase();
    if ([400, 401, 403, 404, 409, 422].includes(status)) return false;
    if (/^PGRST(?:0(?:00|01)|002|003|X00)$/.test(code)) return true;
    if (/^PGRST\d{3}$/.test(code)) return false;
    if (/^(?:22|23|28|42)\w{3}$/.test(code) || code === '42501') return false;
    return true;
  }

  return { withClaimSlot, startupDelay, nextPollDelay, isRetryableWorkerError };
}

const defaultControl = createWorkerLoadControl();

module.exports = {
  createWorkerLoadControl,
  readClaimConcurrency,
  withWorkerClaimSlot: defaultControl.withClaimSlot,
  getWorkerStartupDelay: defaultControl.startupDelay,
  getNextWorkerPollDelay: defaultControl.nextPollDelay,
  isRetryableWorkerError: defaultControl.isRetryableWorkerError,
};
