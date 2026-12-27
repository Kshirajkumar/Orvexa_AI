const DEFAULT_FAILURE_THRESHOLD = 3;
const DEFAULT_COOLDOWN_MS = 30_000;
const DEFAULT_MAX_COOLDOWN_MS = 300_000;
const logger = require('./logger');

function isAuthRequest(input) {
  try {
    const url = new URL(typeof input === 'string' ? input : input.url);
    return url.pathname.includes('/auth/v1/');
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

function isTransientAuthResponse(response) {
  return (
    response.status === 429
    || response.status === 500
    || response.status === 502
    || response.status === 503
    || response.status === 504
    || response.status === 521
  );
}

/**
 * Circuit breaker dedicated to Supabase Auth (/auth/v1/) so GoTrue outages
 * return fast 503 responses with Retry-After instead of cascading retries.
 * Separate from the PostgREST breaker because Auth and Data API fail independently.
 */
function createAuthCircuitBreakerFetch({
  fetchImpl,
  failureThreshold = DEFAULT_FAILURE_THRESHOLD,
  cooldownMs = DEFAULT_COOLDOWN_MS,
  maxCooldownMs = DEFAULT_MAX_COOLDOWN_MS,
  now = Date.now,
  random = Math.random,
} = {}) {
  const send = fetchImpl || ((...args) => globalThis.fetch(...args));
  if (typeof send !== 'function') throw new TypeError('A fetch implementation is required.');

  let consecutiveFailures = 0;
  let openUntil = 0;
  let backoffStep = 0;
  let probeInFlight = false;

  function computeCooldownMs() {
    const exponential = Math.min(maxCooldownMs, cooldownMs * (2 ** backoffStep));
    const jitterFactor = 0.8 + Math.min(1, Math.max(0, random())) * 0.4;
    return Math.min(maxCooldownMs, Math.max(cooldownMs, Math.round(exponential * jitterFactor)));
  }

  function openCircuit(isHalfOpenProbe) {
    if (isHalfOpenProbe) {
      backoffStep = Math.min(backoffStep + 1, 6);
    }
    const nextCooldown = computeCooldownMs();
    openUntil = now() + nextCooldown;
    logger.warn('AUTH', 'auth circuit opened', {
      consecutiveFailures,
      cooldownMs: nextCooldown,
      backoffStep,
      isHalfOpenProbe,
    });
  }

  function isOpen() {
    return openUntil > now();
  }

  function getRetryAfterSeconds() {
    const remainingMs = Math.max(0, openUntil - now());
    return remainingMs > 0 ? Math.max(1, Math.ceil(remainingMs / 1000)) : 0;
  }

  function buildOpenError(retryAfterMs, message) {
    const error = new Error(message || 'Auth circuit is open; authentication provider is temporarily unavailable.');
    error.code = 'AUTH_CIRCUIT_OPEN';
    error.status = 503;
    error.retryAfterMs = Math.max(0, retryAfterMs);
    error.retryAfterSeconds = Math.max(1, Math.ceil(error.retryAfterMs / 1000));
    return error;
  }

  async function guardedFetch(input, init) {
    if (!isAuthRequest(input)) return send(input, init);

    const requestPath = getRequestPath(input);
    const currentTime = now();

    if (openUntil > currentTime) {
      throw buildOpenError(openUntil - currentTime);
    }

    const isHalfOpenProbe = openUntil !== 0;
    if (isHalfOpenProbe) {
      if (probeInFlight) {
        throw buildOpenError(1000, 'Auth recovery probe is already in progress.');
      }
      probeInFlight = true;
    }

    try {
      const response = await send(input, init);
      if (isTransientAuthResponse(response)) {
        logger.warn('AUTH', 'transient Supabase Auth response', {
          status: response.status,
          path: requestPath,
        });
        consecutiveFailures += 1;
        if (isHalfOpenProbe || consecutiveFailures >= failureThreshold) {
          openCircuit(isHalfOpenProbe);
        }
      } else {
        consecutiveFailures = 0;
        openUntil = 0;
        backoffStep = 0;
      }
      return response;
    } catch (error) {
      if (error?.code !== 'AUTH_CIRCUIT_OPEN') {
        consecutiveFailures += 1;
        if (isHalfOpenProbe || consecutiveFailures >= failureThreshold) {
          openCircuit(isHalfOpenProbe);
        }
      }
      throw error;
    } finally {
      if (isHalfOpenProbe) probeInFlight = false;
    }
  }

  return {
    fetch: guardedFetch,
    isOpen,
    getRetryAfterSeconds,
    getState: () => ({
      open: isOpen(),
      consecutiveFailures,
      openUntil,
      backoffStep,
      probeInFlight,
      retryAfterSeconds: getRetryAfterSeconds(),
    }),
    reset: () => {
      consecutiveFailures = 0;
      openUntil = 0;
      backoffStep = 0;
      probeInFlight = false;
    },
  };
}

module.exports = {
  createAuthCircuitBreakerFetch,
  isAuthRequest,
  DEFAULT_COOLDOWN_MS,
  DEFAULT_MAX_COOLDOWN_MS,
};
