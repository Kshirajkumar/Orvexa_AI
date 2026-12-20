const DEFAULT_FAILURE_THRESHOLD = 3;
const DEFAULT_COOLDOWN_MS = 30_000;
const logger = require('./logger');

function isPostgrestRequest(input) {
  try {
    const url = new URL(typeof input === 'string' ? input : input.url);
    return url.pathname.includes('/rest/v1/');
  } catch {
    return false;
  }
}

function isTransientResponse(response) {
  return response.status === 503 || response.status === 504;
}

function createPostgrestCircuitBreakerFetch({
  fetchImpl,
  failureThreshold = DEFAULT_FAILURE_THRESHOLD,
  cooldownMs = DEFAULT_COOLDOWN_MS,
  now = Date.now,
} = {}) {
  const send = fetchImpl || ((...args) => globalThis.fetch(...args));
  if (typeof send !== 'function') throw new TypeError('A fetch implementation is required.');
  let consecutiveFailures = 0;
  let openUntil = 0;
  let probeInFlight = false;

  async function guardedFetch(input, init) {
    if (!isPostgrestRequest(input)) return send(input, init);

    const currentTime = now();
    if (openUntil > currentTime) {
      const error = new Error('PostgREST circuit is open; the database is temporarily unavailable.');
      error.code = 'POSTGREST_CIRCUIT_OPEN';
      error.status = 503;
      throw error;
    }

    const isHalfOpenProbe = openUntil !== 0;
    if (isHalfOpenProbe) {
      if (probeInFlight) {
        const error = new Error('PostgREST recovery probe is already in progress.');
        error.code = 'POSTGREST_CIRCUIT_OPEN';
        error.status = 503;
        throw error;
      }
      probeInFlight = true;
    }

    try {
      const response = await send(input, init);
      if (isTransientResponse(response)) {
        const requestPath = (() => { try { return new URL(typeof input === 'string' ? input : input.url).pathname; } catch { return '/'; } })();
        if (typeof response.clone === 'function') {
          void response.clone().text().then((body) => {
            const pgrstCode = body.match(/PGRST00[23]/)?.[0];
            logger.warn('POSTGREST', 'transient Data API response', { status: response.status, path: requestPath, code: pgrstCode });
          }).catch(() => {});
        }
        consecutiveFailures += 1;
        if (isHalfOpenProbe || consecutiveFailures >= failureThreshold) openUntil = now() + cooldownMs;
      } else {
        consecutiveFailures = 0;
        openUntil = 0;
      }
      return response;
    } catch (error) {
      consecutiveFailures += 1;
      if (isHalfOpenProbe || consecutiveFailures >= failureThreshold) openUntil = now() + cooldownMs;
      throw error;
    } finally {
      if (isHalfOpenProbe) probeInFlight = false;
    }
  }

  return {
    fetch: guardedFetch,
    getState: () => ({ consecutiveFailures, openUntil, probeInFlight }),
  };
}

module.exports = { createPostgrestCircuitBreakerFetch, isPostgrestRequest };
