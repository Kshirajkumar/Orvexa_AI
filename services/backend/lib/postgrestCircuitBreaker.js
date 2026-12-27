const DEFAULT_FAILURE_THRESHOLD = 3;
const DEFAULT_COOLDOWN_MS = 30_000;
const DEFAULT_MAX_COOLDOWN_MS = 300_000;
const DEFAULT_RETRY_BUDGET_WINDOW_MS = 60_000;
const DEFAULT_RETRY_BUDGET_MAX = 20;
const logger = require('./logger');
const {
  SOURCE_HEADER,
  getCurrentSupabaseSource,
  defaultSourceMetrics,
} = require('./supabaseSourceAttribution');

function isPostgrestRequest(input) {
  try {
    const url = new URL(typeof input === 'string' ? input : input.url);
    return url.pathname.includes('/rest/v1/');
  } catch {
    return false;
  }
}

function getRequestPath(input) {
  try {
    return new URL(typeof input === 'string' ? input : input.url).pathname;
  } catch {
    return '/';
  }
}

function isTransientResponse(response) {
  // Cloudflare 521 means the proxy could not connect to its origin. Treat it
  // as an availability failure so the shared breaker can stop hammering the
  // Data API while the upstream service is unreachable.
  return response.status === 429 || response.status === 500 || response.status === 502 || response.status === 503 || response.status === 504 || response.status === 521;
}

function attachSourceHeader(input, init, source) {
  const requestHeaders = typeof Request !== 'undefined' && input instanceof Request ? input.headers : undefined;
  const headers = new Headers(requestHeaders);
  new Headers(init?.headers || undefined).forEach((value, key) => headers.set(key, value));
  if (!headers.has(SOURCE_HEADER)) {
    headers.set(SOURCE_HEADER, source);
  }
  return { ...(init || {}), headers };
}

function createPostgrestCircuitBreakerFetch({
  fetchImpl,
  failureThreshold = DEFAULT_FAILURE_THRESHOLD,
  cooldownMs = DEFAULT_COOLDOWN_MS,
  maxCooldownMs = DEFAULT_MAX_COOLDOWN_MS,
  now = Date.now,
  random = Math.random,
  sourceMetrics = defaultSourceMetrics,
  retryBudgetWindowMs = DEFAULT_RETRY_BUDGET_WINDOW_MS,
  retryBudgetMax = DEFAULT_RETRY_BUDGET_MAX,
} = {}) {
  const send = fetchImpl || ((...args) => globalThis.fetch(...args));
  if (typeof send !== 'function') throw new TypeError('A fetch implementation is required.');

  let consecutiveFailures = 0;
  let openUntil = 0;
  let backoffStep = 0;
  let probeInFlight = false;
  let budgetWindowStartedAt = now();
  let transientFailuresInWindow = 0;
  const alertedMissingRpcs = new Set();

  function computeCooldownMs() {
    const exponential = Math.min(maxCooldownMs, cooldownMs * (2 ** backoffStep));
    const jitterFactor = 0.8 + Math.min(1, Math.max(0, random())) * 0.4;
    return Math.min(maxCooldownMs, Math.max(cooldownMs, Math.round(exponential * jitterFactor)));
  }

  function recordTransientFailure(source, path, reason) {
    const currentTime = now();
    if (currentTime - budgetWindowStartedAt >= retryBudgetWindowMs) {
      budgetWindowStartedAt = currentTime;
      transientFailuresInWindow = 0;
    }
    transientFailuresInWindow += 1;
    if (transientFailuresInWindow === retryBudgetMax) {
      logger.error('POSTGREST', 'retry budget threshold reached', {
        source,
        path,
        failuresInWindow: transientFailuresInWindow,
        windowMs: retryBudgetWindowMs,
        reason,
      });
    }
  }

  function openCircuit(isHalfOpenProbe) {
    if (isHalfOpenProbe) {
      backoffStep = Math.min(backoffStep + 1, 6);
    }
    const nextCooldown = computeCooldownMs();
    openUntil = now() + nextCooldown;
    logger.warn('POSTGREST', 'circuit opened', {
      consecutiveFailures,
      cooldownMs: nextCooldown,
      backoffStep,
      isHalfOpenProbe,
    });
  }

  async function inspectForMissingRpc(response, requestPath, source) {
    if (response.status !== 404 && response.status !== 400) return false;
    if (typeof response.clone !== 'function') return false;
    try {
      const body = await response.clone().text();
      if (!body.includes('PGRST202')) return false;
      const key = requestPath;
      if (!alertedMissingRpcs.has(key)) {
        alertedMissingRpcs.add(key);
        logger.error('POSTGREST', 'permanent missing RPC detected (PGRST202); alert deduplicated', {
          path: requestPath,
          source,
          code: 'PGRST202',
          status: response.status,
        });
      }
      sourceMetrics.record({ source, error: true, missingRpc: true });
      return true;
    } catch {
      return false;
    }
  }

  async function guardedFetch(input, init) {
    if (!isPostgrestRequest(input)) return send(input, init);

    const source = getCurrentSupabaseSource();
    const requestPath = getRequestPath(input);
    const currentTime = now();

    if (openUntil > currentTime) {
      sourceMetrics.record({ source, circuitRejected: true });
      const error = new Error('PostgREST circuit is open; the database is temporarily unavailable.');
      error.code = 'POSTGREST_CIRCUIT_OPEN';
      error.status = 503;
      error.retryAfterMs = Math.max(0, openUntil - currentTime);
      throw error;
    }

    const isHalfOpenProbe = openUntil !== 0;
    if (isHalfOpenProbe) {
      if (probeInFlight) {
        sourceMetrics.record({ source, circuitRejected: true });
        const error = new Error('PostgREST recovery probe is already in progress.');
        error.code = 'POSTGREST_CIRCUIT_OPEN';
        error.status = 503;
        throw error;
      }
      probeInFlight = true;
    }

    const attributedInit = attachSourceHeader(input, init, source);

    try {
      const response = await send(input, attributedInit);
      if (isTransientResponse(response)) {
        if (typeof response.clone === 'function') {
          void response.clone().text().then((body) => {
            const pgrstCode = body.match(/PGRST00[23]/)?.[0];
            logger.warn('POSTGREST', 'transient Data API response', {
              status: response.status,
              path: requestPath,
              source,
              code: pgrstCode,
            });
          }).catch(() => {});
        }
        sourceMetrics.record({ source, error: true, retry: true });
        recordTransientFailure(source, requestPath, `http_${response.status}`);
        consecutiveFailures += 1;
        if (isHalfOpenProbe || consecutiveFailures >= failureThreshold) {
          openCircuit(isHalfOpenProbe);
        }
      } else {
        consecutiveFailures = 0;
        openUntil = 0;
        backoffStep = 0;
        const isMissingRpc = await inspectForMissingRpc(response, requestPath, source);
        if (!isMissingRpc) {
          if (alertedMissingRpcs.has(requestPath) && response.status >= 200 && response.status < 300) {
            alertedMissingRpcs.delete(requestPath);
            logger.info('POSTGREST', 'previously missing RPC recovered', { path: requestPath, source });
          }
          sourceMetrics.record({ source, error: response.status >= 400 });
        }
      }
      return response;
    } catch (error) {
      sourceMetrics.record({ source, error: true, retry: true });
      recordTransientFailure(source, requestPath, error?.code || 'network_error');
      consecutiveFailures += 1;
      if (isHalfOpenProbe || consecutiveFailures >= failureThreshold) {
        openCircuit(isHalfOpenProbe);
      }
      throw error;
    } finally {
      if (isHalfOpenProbe) probeInFlight = false;
    }
  }

  return {
    fetch: guardedFetch,
    getState: () => ({
      consecutiveFailures,
      openUntil,
      backoffStep,
      probeInFlight,
      transientFailuresInWindow,
      missingRpcCount: alertedMissingRpcs.size,
      missingRpcPaths: [...alertedMissingRpcs],
    }),
  };
}

module.exports = {
  createPostgrestCircuitBreakerFetch,
  isPostgrestRequest,
  DEFAULT_COOLDOWN_MS,
  DEFAULT_MAX_COOLDOWN_MS,
};
