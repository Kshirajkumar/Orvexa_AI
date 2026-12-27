const crypto = require('node:crypto');
const logger = require('./logger');
const { API_ORIGINS } = require('./requestAttribution');

const DEFAULT_STATUS_URL = 'https://status.getorvexa.in/api/health';
const DEFAULT_STATUS_FALLBACK_URL = 'https://orvexa-ai-status-checker.onrender.com/api/health';
const DEFAULT_API_HEALTH_URL = 'https://api.getorvexa.in/api/v1/health';
const DEFAULT_API_FALLBACK_URL = 'https://orvexa-ai-8vbc.onrender.com/api/v1/health';
const DEFAULT_PING_INTERVAL_MS = 5 * 60_000;
const DEFAULT_INACTIVITY_TIMEOUT_MS = 15 * 60_000;
const DEFAULT_REQUEST_TIMEOUT_MS = 15_000;
const DEFAULT_WAKE_TIMEOUT_MS = 45_000;
const DEFAULT_RETRY_DELAY_MS = 1_500;
const DEFAULT_WAKE_COOLDOWN_MS = 15_000;

const MIN_PING_INTERVAL_MS = 10_000;
const MAX_PING_INTERVAL_MS = 14 * 60_000;
const MIN_INACTIVITY_TIMEOUT_MS = 60_000;
const MAX_INACTIVITY_TIMEOUT_MS = 60 * 60_000;

const PLACEHOLDER_HOST_PATTERN = /^(your[-_]|example\.com$|localhost$)/i;
const RETRYABLE_HTTP_STATUSES = new Set([429, 502, 503, 504]);

/**
 * Validate and normalize a server-configured HTTPS keep-alive target URL.
 * Rejects non-HTTPS schemes and embedded credentials.
 */
function normalizeHttpsTargetUrl(rawUrl, label = 'Keep-alive target URL') {
  if (typeof rawUrl !== 'string' || !rawUrl.trim()) {
    throw new Error(`${label} must be a non-empty HTTPS URL.`);
  }

  let parsed;
  try {
    parsed = new URL(rawUrl.trim());
  } catch {
    throw new Error(`${label} is invalid.`);
  }

  if (parsed.username || parsed.password) {
    throw new Error(`${label} must not contain embedded credentials.`);
  }
  if (parsed.protocol !== 'https:') {
    throw new Error(`${label} must use HTTPS.`);
  }
  return parsed.toString();
}

function parseBoundedInt(value, fallback, min, max) {
  if (value === undefined || value === null) return fallback;
  const trimmed = String(value).trim();
  if (!/^\d+$/.test(trimmed)) return fallback;
  const parsed = Number.parseInt(trimmed, 10);
  if (!Number.isSafeInteger(parsed) || parsed < min || parsed > max) return fallback;
  return parsed;
}

function tryNormalizePublicHttpsOrigin(rawUrl) {
  if (typeof rawUrl !== 'string' || !rawUrl.trim()) return null;
  try {
    const normalized = normalizeHttpsTargetUrl(rawUrl);
    const { origin, hostname } = new URL(normalized);
    if (!hostname.includes('.') || PLACEHOLDER_HOST_PATTERN.test(hostname)) {
      return null;
    }
    return origin;
  } catch {
    return null;
  }
}

function collectKnownSelfOrigins(env = process.env) {
  const origins = new Set(API_ORIGINS.values());
  for (const candidate of [
    env.PUBLIC_URL,
    env.RENDER_EXTERNAL_URL,
    env.KEEP_ALIVE_API_URL,
    env.KEEP_ALIVE_API_FALLBACK_URL
  ]) {
    const origin = tryNormalizePublicHttpsOrigin(candidate);
    if (origin) origins.add(origin);
  }
  return origins;
}

function resolveDefaultApiHealthUrl(env = process.env) {
  const explicitApiUrl = typeof env.KEEP_ALIVE_API_URL === 'string' ? env.KEEP_ALIVE_API_URL.trim() : '';
  if (explicitApiUrl) {
    return normalizeHttpsTargetUrl(explicitApiUrl, 'KEEP_ALIVE_API_URL');
  }
  for (const candidate of [env.PUBLIC_URL, env.RENDER_EXTERNAL_URL]) {
    const origin = tryNormalizePublicHttpsOrigin(candidate);
    if (origin) return `${origin}/api/v1/health`;
  }
  return DEFAULT_API_HEALTH_URL;
}

function buildDeduplicatedFallbacks(primaryUrl, candidates, label) {
  const seen = new Set([primaryUrl]);
  const fallbacks = [];
  for (const candidate of candidates) {
    if (typeof candidate !== 'string' || !candidate.trim()) continue;
    const normalized = normalizeHttpsTargetUrl(candidate, label);
    if (!seen.has(normalized)) {
      seen.add(normalized);
      fallbacks.push(normalized);
    }
  }
  return fallbacks;
}

function resolveKeepAliveTargets(env = process.env) {
  const selfOrigins = collectKnownSelfOrigins(env);
  const targets = [];
  const seenUrls = new Set();

  const statusFallbackEnv = typeof env.KEEP_ALIVE_STATUS_FALLBACK_URL === 'string'
    ? env.KEEP_ALIVE_STATUS_FALLBACK_URL.trim()
    : '';
  const apiFallbackEnv = typeof env.KEEP_ALIVE_API_FALLBACK_URL === 'string'
    ? env.KEEP_ALIVE_API_FALLBACK_URL.trim()
    : '';

  const addTarget = (url, preferredKind, fallbackCandidates) => {
    if (seenUrls.has(url)) return;
    seenUrls.add(url);
    const origin = new URL(url).origin;
    const kind = preferredKind === 'self' || selfOrigins.has(origin) ? 'self' : preferredKind;
    const label = kind === 'self' ? 'KEEP_ALIVE_API_FALLBACK_URL' : 'KEEP_ALIVE_STATUS_FALLBACK_URL';
    const fallbackUrls = buildDeduplicatedFallbacks(url, fallbackCandidates, label);
    targets.push({ url, fallbackUrls, kind });
  };

  const customUrls = typeof env.KEEP_ALIVE_URLS === 'string' ? env.KEEP_ALIVE_URLS.trim() : '';
  if (customUrls) {
    for (const entry of customUrls.split(',').map((item) => item.trim()).filter(Boolean)) {
      const normalized = normalizeHttpsTargetUrl(entry, 'KEEP_ALIVE_URLS entry');
      const isSelf = selfOrigins.has(new URL(normalized).origin);
      const fallbackCandidates = isSelf ? [apiFallbackEnv, DEFAULT_API_FALLBACK_URL] : [];
      addTarget(normalized, isSelf ? 'self' : 'external', fallbackCandidates);
    }
    return targets;
  }

  const rawStatusUrl = typeof env.KEEP_ALIVE_STATUS_URL === 'string' ? env.KEEP_ALIVE_STATUS_URL.trim() : '';
  const statusUrl = normalizeHttpsTargetUrl(rawStatusUrl || DEFAULT_STATUS_URL, 'KEEP_ALIVE_STATUS_URL');
  addTarget(statusUrl, 'status', [DEFAULT_STATUS_FALLBACK_URL, statusFallbackEnv]);

  const apiUrl = resolveDefaultApiHealthUrl(env);
  addTarget(apiUrl, 'self', [apiFallbackEnv, DEFAULT_API_HEALTH_URL, DEFAULT_API_FALLBACK_URL]);
  return targets;
}

function shouldStartKeepAlive(env = process.env) {
  if (env.KEEP_ALIVE_ENABLED === 'false') return false;
  if (env.KEEP_ALIVE_ENABLED === 'true') return true;
  return env.NODE_ENV === 'production' && env.RUN_WORKERS !== 'false';
}

/**
 * Resolve keep-alive configuration from environment variables with safe defaults.
 */
function resolveKeepAliveConfig(env = process.env) {
  return {
    enabled: shouldStartKeepAlive(env),
    pingIntervalMs: parseBoundedInt(
      env.KEEP_ALIVE_INTERVAL_MS,
      DEFAULT_PING_INTERVAL_MS,
      MIN_PING_INTERVAL_MS,
      MAX_PING_INTERVAL_MS
    ),
    inactivityTimeoutMs: parseBoundedInt(
      env.KEEP_ALIVE_INACTIVITY_TIMEOUT_MS,
      DEFAULT_INACTIVITY_TIMEOUT_MS,
      MIN_INACTIVITY_TIMEOUT_MS,
      MAX_INACTIVITY_TIMEOUT_MS
    ),
    requestTimeoutMs: DEFAULT_REQUEST_TIMEOUT_MS,
    wakeTimeoutMs: DEFAULT_WAKE_TIMEOUT_MS,
    targets: resolveKeepAliveTargets(env)
  };
}

function redactTargetForLog(rawUrl) {
  const parsed = new URL(rawUrl);
  return `${parsed.origin}${parsed.pathname}`;
}

function requirePositiveMs(value, fallback) {
  if (value === undefined) return fallback;
  if (typeof value !== 'number' || !Number.isFinite(value) || value <= 0) {
    throw new Error('Keep-alive timing overrides must be positive finite numbers.');
  }
  return value;
}

function evaluateRedirectLocation(targetUrl, locationHeader) {
  if (!locationHeader) return { safeHttps: true };
  try {
    const resolved = new URL(locationHeader, targetUrl);
    return { safeHttps: resolved.protocol === 'https:' };
  } catch {
    return { safeHttps: false };
  }
}

/**
 * Create a self-contained keep-alive service that sends periodic HTTPS pings
 * (with wake-up retries and fallback URLs) and tracks an in-memory 15-minute inactivity window.
 */
function createKeepAliveService({
  env = process.env,
  fetchImpl = globalThis.fetch,
  clock = {},
  log = logger,
  pingIntervalMs: overridePingIntervalMs,
  inactivityTimeoutMs: overrideInactivityTimeoutMs,
  requestTimeoutMs: overrideRequestTimeoutMs,
  wakeTimeoutMs: overrideWakeTimeoutMs,
  retryDelayMs: overrideRetryDelayMs,
  wakeCooldownMs: overrideWakeCooldownMs,
  pingOnStart = true
} = {}) {
  const now = clock.now || (() => Date.now());
  const setTimeoutFn = clock.setTimeout || setTimeout;
  const clearTimeoutFn = clock.clearTimeout || clearTimeout;
  const setIntervalFn = clock.setInterval || setInterval;
  const clearIntervalFn = clock.clearInterval || clearInterval;
  const sleepFn = clock.sleep || ((ms) => new Promise((resolve) => {
    const handle = setTimeout(resolve, ms);
    handle?.unref?.();
  }));

  let config;
  let configError = null;
  try {
    config = resolveKeepAliveConfig(env);
  } catch (error) {
    configError = error;
    config = {
      enabled: false,
      pingIntervalMs: DEFAULT_PING_INTERVAL_MS,
      inactivityTimeoutMs: DEFAULT_INACTIVITY_TIMEOUT_MS,
      requestTimeoutMs: DEFAULT_REQUEST_TIMEOUT_MS,
      wakeTimeoutMs: DEFAULT_WAKE_TIMEOUT_MS,
      targets: []
    };
  }

  const pingIntervalMs = requirePositiveMs(overridePingIntervalMs, config.pingIntervalMs);
  const inactivityTimeoutMs = requirePositiveMs(overrideInactivityTimeoutMs, config.inactivityTimeoutMs);
  const requestTimeoutMs = requirePositiveMs(overrideRequestTimeoutMs, config.requestTimeoutMs);
  const wakeTimeoutMs = requirePositiveMs(overrideWakeTimeoutMs, config.wakeTimeoutMs);
  const retryDelayMs = requirePositiveMs(overrideRetryDelayMs, DEFAULT_RETRY_DELAY_MS);
  const wakeCooldownMs = requirePositiveMs(overrideWakeCooldownMs, DEFAULT_WAKE_COOLDOWN_MS);
  const selfPingToken = crypto.randomBytes(16).toString('hex');

  let running = false;
  let pinging = false;
  let pingIntervalHandle = null;
  let inactivityTimerHandle = null;
  let startupPingHandle = null;

  let lastIncomingRequestAt = null;
  let lastExternalRequestAt = null;
  let inactivityDeadlineAt = null;
  let inactivityExpiredCount = 0;
  let lastPingAt = null;
  let lastWakeTriggerAt = null;
  const targetResults = new Map();

  function waitDelay(ms) {
    return sleepFn(ms);
  }

  function scheduleInactivityCheck(delayMs) {
    if (inactivityTimerHandle) {
      clearTimeoutFn(inactivityTimerHandle);
      inactivityTimerHandle = null;
    }
    if (!running) return;

    inactivityTimerHandle = setTimeoutFn(async () => {
      inactivityTimerHandle = null;
      if (!running) return;
      try {
        const remainingMs = inactivityDeadlineAt !== null ? inactivityDeadlineAt - now() : 0;
        if (remainingMs > 0) {
          scheduleInactivityCheck(remainingMs);
          return;
        }
        inactivityExpiredCount += 1;
        log.warn('KEEPALIVE', 'inactivity window elapsed without external traffic', {
          inactivityTimeoutMs,
          inactivityExpiredCount
        });
        inactivityDeadlineAt = now() + inactivityTimeoutMs;
        scheduleInactivityCheck(inactivityTimeoutMs);
        await pingOnce();
      } catch (error) {
        log.error('KEEPALIVE', 'inactivity check callback failed', { error: error.message });
      }
    }, Math.max(1, delayMs));
    inactivityTimerHandle?.unref?.();
  }

  function triggerPeerWakeIfStale(timestamp) {
    const isStale = lastPingAt === null || timestamp - lastPingAt >= pingIntervalMs;
    const cooldownElapsed = lastWakeTriggerAt === null || timestamp - lastWakeTriggerAt >= wakeCooldownMs;
    if (!isStale || !cooldownElapsed || pinging) return;

    lastWakeTriggerAt = timestamp;
    const handle = setTimeoutFn(() => {
      void pingOnce({ peersOnly: true }).catch((error) => {
        log.error('KEEPALIVE', 'peer wake-up ping failed', { error: error.message });
      });
    }, 0);
    handle?.unref?.();
  }

  function recordIncomingRequest({ isKeepAlivePing = false } = {}) {
    const timestamp = now();
    lastIncomingRequestAt = timestamp;
    if (!isKeepAlivePing) {
      lastExternalRequestAt = timestamp;
      if (running) {
        inactivityDeadlineAt = timestamp + inactivityTimeoutMs;
        if (!inactivityTimerHandle) {
          scheduleInactivityCheck(inactivityTimeoutMs);
        }
        triggerPeerWakeIfStale(timestamp);
      }
    }
  }

  function middleware(req, _res, next) {
    if (running) {
      const providedToken = req.get?.('x-orvexa-keepalive');
      const isKeepAlivePing = typeof providedToken === 'string' && providedToken === selfPingToken;
      recordIncomingRequest({ isKeepAlivePing });
    }
    next();
  }

  function shouldDeferSelfPing(target, currentTime, peersOnly) {
    if (target.kind !== 'self') return false;
    if (peersOnly) return true;
    if (lastExternalRequestAt === null) return false;
    return currentTime - lastExternalRequestAt < pingIntervalMs;
  }

  async function sendSingleAttempt(url, kind, timeoutMs) {
    const headers = {
      'User-Agent': 'orvexa-keep-alive/1.0',
      Accept: 'application/json, text/plain, */*',
      'Cache-Control': 'no-cache'
    };
    if (kind === 'self') {
      headers['X-Orvexa-Keepalive'] = selfPingToken;
    }

    const response = await fetchImpl(url, {
      method: 'GET',
      headers,
      redirect: 'manual',
      signal: AbortSignal.timeout(timeoutMs)
    });
    await response.body?.cancel?.().catch(() => {});

    const isRedirect = response.status >= 300 && response.status < 400;
    const redirectCheck = isRedirect
      ? evaluateRedirectLocation(url, response.headers?.get?.('location'))
      : { safeHttps: true };

    return {
      status: response.status,
      ok: (response.ok || isRedirect) && redirectCheck.safeHttps,
      nonHttpsRedirect: !redirectCheck.safeHttps,
      retryable: !redirectCheck.safeHttps ? false : RETRYABLE_HTTP_STATUSES.has(response.status),
      error: null
    };
  }

  async function pingTarget(target) {
    const startedAt = now();
    const safePrimaryUrl = redactTargetForLog(target.url);
    const attemptSchedule = [
      { url: target.url, timeoutMs: requestTimeoutMs, isFallback: false, retryPrimary: true },
      ...target.fallbackUrls.map((url) => ({ url, timeoutMs: wakeTimeoutMs, isFallback: true, retryPrimary: false }))
    ];

    let attempts = 0;
    let lastAttempt = null;
    let lastSafeUrl = safePrimaryUrl;
    let fallbackUsed = false;

    const runAttempt = async (url, timeoutMs, isFallback) => {
      attempts += 1;
      lastSafeUrl = redactTargetForLog(url);
      if (isFallback) fallbackUsed = true;
      try {
        return await sendSingleAttempt(url, target.kind, timeoutMs);
      } catch (error) {
        return {
          status: null,
          ok: false,
          nonHttpsRedirect: false,
          retryable: true,
          error: String(error?.message || 'Unknown error').slice(0, 200)
        };
      }
    };

    for (const step of attemptSchedule) {
      lastAttempt = await runAttempt(step.url, step.timeoutMs, step.isFallback);
      if (lastAttempt.ok) break;

      if (step.retryPrimary && lastAttempt.retryable) {
        await waitDelay(retryDelayMs);
        lastAttempt = await runAttempt(step.url, wakeTimeoutMs, false);
        if (lastAttempt.ok) break;
      }
    }

    if (lastAttempt.nonHttpsRedirect) {
      log.warn('KEEPALIVE', 'keep-alive target attempted non-HTTPS redirect', {
        target: lastSafeUrl,
        status: lastAttempt.status
      });
    } else if (!lastAttempt.ok) {
      log.warn('KEEPALIVE', lastAttempt.error ? 'keep-alive HTTPS ping failed' : 'keep-alive target returned non-2xx status', {
        target: lastSafeUrl,
        status: lastAttempt.status,
        fallbackUsed,
        ...(lastAttempt.error ? { error: lastAttempt.error } : {})
      });
    }

    const result = {
      url: safePrimaryUrl,
      resolvedUrl: lastSafeUrl,
      kind: target.kind,
      status: lastAttempt.status,
      ok: lastAttempt.ok,
      deferred: false,
      fallbackUsed,
      attempts,
      durationMs: Math.max(0, now() - startedAt),
      checkedAt: new Date(now()).toISOString(),
      error: lastAttempt.error
    };
    targetResults.set(safePrimaryUrl, result);
    return result;
  }

  async function pingOnce({ peersOnly = false } = {}) {
    if (pinging) {
      return { skipped: 'already_running', pinged: 0, deferred: 0, results: [] };
    }
    if (typeof fetchImpl !== 'function') {
      log.error('KEEPALIVE', 'fetch implementation is unavailable; cannot send keep-alive pings');
      return { skipped: 'fetch_unavailable', pinged: 0, deferred: 0, results: [] };
    }

    pinging = true;
    try {
      const currentTime = now();
      lastPingAt = currentTime;
      const pendingTargets = [];
      const results = [];
      let deferred = 0;

      for (const target of config.targets) {
        if (shouldDeferSelfPing(target, currentTime, peersOnly)) {
          deferred += 1;
          const safeUrl = redactTargetForLog(target.url);
          const deferredResult = {
            url: safeUrl,
            resolvedUrl: safeUrl,
            kind: target.kind,
            status: null,
            ok: true,
            deferred: true,
            fallbackUsed: false,
            attempts: 0,
            durationMs: 0,
            checkedAt: new Date(currentTime).toISOString(),
            error: null
          };
          targetResults.set(safeUrl, deferredResult);
          results.push(deferredResult);
        } else {
          pendingTargets.push(target);
        }
      }

      const settled = await Promise.allSettled(pendingTargets.map((target) => pingTarget(target)));
      for (const outcome of settled) {
        if (outcome.status === 'fulfilled') {
          results.push(outcome.value);
        }
      }

      return { pinged: pendingTargets.length, deferred, results };
    } finally {
      pinging = false;
    }
  }

  function start({ force = false } = {}) {
    if (configError) {
      log.error('KEEPALIVE', 'keep-alive configuration is invalid; worker disabled', {
        error: configError.message
      });
      return { started: false, reason: 'invalid_config' };
    }
    if (running || pingIntervalHandle) {
      return { started: false, reason: 'already_running' };
    }
    if (!force && !config.enabled) {
      return { started: false, reason: 'disabled' };
    }
    if (config.targets.length === 0) {
      return { started: false, reason: 'no_targets' };
    }

    running = true;
    const initialTime = now();
    if (lastIncomingRequestAt === null) {
      lastIncomingRequestAt = initialTime;
    }
    inactivityDeadlineAt = initialTime + inactivityTimeoutMs;
    scheduleInactivityCheck(inactivityTimeoutMs);

    pingIntervalHandle = setIntervalFn(() => {
      void pingOnce().catch((error) => {
        log.error('KEEPALIVE', 'keep-alive interval tick failed', { error: error.message });
      });
    }, pingIntervalMs);
    pingIntervalHandle?.unref?.();

    if (pingOnStart) {
      startupPingHandle = setTimeoutFn(() => {
        startupPingHandle = null;
        if (!running) return;
        void pingOnce().catch((error) => {
          log.error('KEEPALIVE', 'startup keep-alive ping failed', { error: error.message });
        });
      }, 0);
      startupPingHandle?.unref?.();
    }

    const safeTargets = config.targets.map((target) => redactTargetForLog(target.url));
    log.info('KEEPALIVE', 'HTTPS keep-alive worker started', {
      intervalMs: pingIntervalMs,
      inactivityTimeoutMs,
      targets: safeTargets.join(',')
    });

    return { started: true, targets: safeTargets };
  }

  function stop() {
    running = false;
    inactivityDeadlineAt = null;
    if (startupPingHandle) {
      clearTimeoutFn(startupPingHandle);
      startupPingHandle = null;
    }
    if (pingIntervalHandle) {
      clearIntervalFn(pingIntervalHandle);
      pingIntervalHandle = null;
    }
    if (inactivityTimerHandle) {
      clearTimeoutFn(inactivityTimerHandle);
      inactivityTimerHandle = null;
    }
  }

  function getStatus() {
    return {
      enabled: config.enabled,
      running,
      pingIntervalMs,
      inactivityTimeoutMs,
      targets: config.targets.map((target) => ({
        url: redactTargetForLog(target.url),
        fallbackUrls: target.fallbackUrls.map((fallback) => redactTargetForLog(fallback)),
        kind: target.kind
      })),
      lastIncomingRequestAt: lastIncomingRequestAt !== null ? new Date(lastIncomingRequestAt).toISOString() : null,
      lastExternalRequestAt: lastExternalRequestAt !== null ? new Date(lastExternalRequestAt).toISOString() : null,
      inactivityExpiresAt: inactivityDeadlineAt !== null ? new Date(inactivityDeadlineAt).toISOString() : null,
      inactivityExpiredCount,
      lastPingAt: lastPingAt !== null ? new Date(lastPingAt).toISOString() : null,
      targetResults: Array.from(targetResults.values())
    };
  }

  return {
    middleware,
    recordIncomingRequest,
    pingOnce,
    start,
    stop,
    getStatus
  };
}

const defaultService = createKeepAliveService();

module.exports = {
  DEFAULT_API_FALLBACK_URL,
  DEFAULT_API_HEALTH_URL,
  DEFAULT_INACTIVITY_TIMEOUT_MS,
  DEFAULT_PING_INTERVAL_MS,
  DEFAULT_REQUEST_TIMEOUT_MS,
  DEFAULT_STATUS_FALLBACK_URL,
  DEFAULT_STATUS_URL,
  DEFAULT_WAKE_TIMEOUT_MS,
  createKeepAliveService,
  getKeepAliveStatus: () => defaultService.getStatus(),
  keepAliveActivityMiddleware: (req, res, next) => defaultService.middleware(req, res, next),
  normalizeHttpsTargetUrl,
  pingKeepAliveTargets: (options) => defaultService.pingOnce(options),
  recordIncomingRequest: (options) => defaultService.recordIncomingRequest(options),
  resolveKeepAliveConfig,
  shouldStartKeepAlive,
  startKeepAliveWorker: (options) => defaultService.start(options),
  stopKeepAliveWorker: () => defaultService.stop()
};
