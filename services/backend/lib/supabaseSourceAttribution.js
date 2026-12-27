const { AsyncLocalStorage } = require('node:async_hooks');
const logger = require('./logger');

const SOURCE_HEADER = 'x-orvexa-source';
const REPORT_INTERVAL_MS = 5 * 60_000;
const MAX_SOURCES = 64;

const ALLOWED_SOURCES = new Set([
  'worker:extraction',
  'worker:storage-cleanup',
  'worker:telegram-schedule',
  'worker:email-outbox',
  'worker:verification-cleanup',
  'worker:status-probe',
  'route:telegram-unread',
  'route:telegram',
  'route:clients',
  'route:documents',
  'route:deadlines',
  'route:extraction',
  'health:detailed',
  'health:readiness',
  'backend:default',
]);

const storage = new AsyncLocalStorage();

function normalizeSource(source) {
  const value = String(source || '').trim().toLowerCase();
  if (ALLOWED_SOURCES.has(value)) return value;
  return 'backend:default';
}

function runWithSupabaseSource(source, fn) {
  return storage.run(normalizeSource(source), fn);
}

function getCurrentSupabaseSource() {
  return storage.getStore() || 'backend:default';
}

function createSourceMetrics({
  now = Date.now,
  reportIntervalMs = REPORT_INTERVAL_MS,
  report = (fields) => logger.info('SUPABASE_SOURCE', '5m request attribution summary', fields),
} = {}) {
  let windowStartedAt = now();
  let totalRequests = 0;
  let totalErrors = 0;
  let totalRetries = 0;
  let totalCircuitRejected = 0;
  let totalMissingRpc = 0;
  let bySource = new Map();

  function getOrCreate(source) {
    const key = normalizeSource(source);
    let entry = bySource.get(key);
    if (!entry) {
      if (bySource.size >= MAX_SOURCES) {
        entry = bySource.get('backend:default') || { requests: 0, errors: 0, retries: 0, circuitRejected: 0, missingRpc: 0 };
        bySource.set('backend:default', entry);
        return entry;
      }
      entry = { requests: 0, errors: 0, retries: 0, circuitRejected: 0, missingRpc: 0 };
      bySource.set(key, entry);
    }
    return entry;
  }

  function snapshot() {
    return {
      windowStartedAt: new Date(windowStartedAt).toISOString(),
      windowSeconds: Math.round(Math.max(0, now() - windowStartedAt) / 1000),
      totalRequests,
      totalErrors,
      totalRetries,
      totalCircuitRejected,
      totalMissingRpc,
      bySource: Object.fromEntries(bySource.entries()),
    };
  }

  function flush(force = false) {
    const currentTime = now();
    if (!force && (currentTime - windowStartedAt < reportIntervalMs || totalRequests === 0)) return false;
    if (totalRequests === 0 && !force) return false;
    report(snapshot());
    windowStartedAt = currentTime;
    totalRequests = 0;
    totalErrors = 0;
    totalRetries = 0;
    totalCircuitRejected = 0;
    totalMissingRpc = 0;
    bySource = new Map();
    return true;
  }

  function record({ source, error = false, retry = false, circuitRejected = false, missingRpc = false } = {}) {
    flush(false);
    const entry = getOrCreate(source);
    if (circuitRejected) {
      entry.circuitRejected += 1;
      totalCircuitRejected += 1;
      return;
    }
    entry.requests += 1;
    totalRequests += 1;
    if (error) {
      entry.errors += 1;
      totalErrors += 1;
    }
    if (retry) {
      entry.retries += 1;
      totalRetries += 1;
    }
    if (missingRpc) {
      entry.missingRpc += 1;
      totalMissingRpc += 1;
    }
  }

  return { record, flush, snapshot };
}

const defaultSourceMetrics = createSourceMetrics();

let reportTimer = null;
function startSourceMetricsReporter(intervalMs = REPORT_INTERVAL_MS) {
  if (reportTimer) return;
  reportTimer = setInterval(() => {
    defaultSourceMetrics.flush(false);
  }, intervalMs);
  reportTimer.unref?.();
}

function stopSourceMetricsReporter() {
  if (!reportTimer) return;
  clearInterval(reportTimer);
  reportTimer = null;
}

module.exports = {
  SOURCE_HEADER,
  ALLOWED_SOURCES,
  normalizeSource,
  runWithSupabaseSource,
  getCurrentSupabaseSource,
  createSourceMetrics,
  defaultSourceMetrics,
  startSourceMetricsReporter,
  stopSourceMetricsReporter,
};
