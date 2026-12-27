const test = require('node:test');
const assert = require('node:assert/strict');
const express = require('express');

const {
  DEFAULT_API_FALLBACK_URL,
  DEFAULT_API_HEALTH_URL,
  DEFAULT_INACTIVITY_TIMEOUT_MS,
  DEFAULT_PING_INTERVAL_MS,
  DEFAULT_STATUS_FALLBACK_URL,
  DEFAULT_STATUS_URL,
  createKeepAliveService,
  normalizeHttpsTargetUrl,
  resolveKeepAliveConfig
} = require('../lib/keepAliveWorker');

function makeMockClock(getNow, state = { intervals: [], timeouts: [] }) {
  return {
    now: getNow,
    setInterval: (fn, ms) => {
      const handle = { fn, ms, unreffed: false, cleared: false, unref() { this.unreffed = true; } };
      state.intervals.push(handle);
      return handle;
    },
    clearInterval: (handle) => { handle.cleared = true; },
    setTimeout: (fn, ms) => {
      const handle = { fn, ms, unreffed: false, cleared: false, unref() { this.unreffed = true; } };
      state.timeouts.push(handle);
      return handle;
    },
    clearTimeout: (handle) => { handle.cleared = true; }
  };
}

test('normalizeHttpsTargetUrl enforces HTTPS and rejects embedded credentials', () => {
  assert.equal(normalizeHttpsTargetUrl('https://status.getorvexa.in'), 'https://status.getorvexa.in/');
  assert.equal(
    normalizeHttpsTargetUrl('https://api.getorvexa.in/api/v1/health'),
    'https://api.getorvexa.in/api/v1/health'
  );
  assert.throws(() => normalizeHttpsTargetUrl('http://status.getorvexa.in/'), /HTTPS/i);
  assert.throws(() => normalizeHttpsTargetUrl('https://user:pass@status.getorvexa.in/'), /credentials/i);
  assert.throws(() => normalizeHttpsTargetUrl('not-a-url'), /invalid/i);
  assert.throws(() => normalizeHttpsTargetUrl('   '), /non-empty/i);
});

test('resolveKeepAliveConfig handles defaults, fallbacks, placeholders, strict integers, and activation rules', () => {
  const devConfig = resolveKeepAliveConfig({ NODE_ENV: 'development' });
  assert.equal(devConfig.enabled, false);
  assert.equal(devConfig.pingIntervalMs, DEFAULT_PING_INTERVAL_MS);
  assert.equal(devConfig.inactivityTimeoutMs, DEFAULT_INACTIVITY_TIMEOUT_MS);
  assert.deepEqual(devConfig.targets, [
    { url: DEFAULT_STATUS_URL, fallbackUrls: [DEFAULT_STATUS_FALLBACK_URL], kind: 'status' },
    { url: DEFAULT_API_HEALTH_URL, fallbackUrls: [DEFAULT_API_FALLBACK_URL], kind: 'self' }
  ]);

  const prodConfig = resolveKeepAliveConfig({
    NODE_ENV: 'production',
    PUBLIC_URL: 'https://orvexa-custom.onrender.com/',
    KEEP_ALIVE_STATUS_FALLBACK_URL: 'https://orvexa-ai-status-checker.onrender.com/api/health'
  });
  assert.equal(prodConfig.enabled, true);
  assert.deepEqual(prodConfig.targets, [
    {
      url: DEFAULT_STATUS_URL,
      fallbackUrls: [DEFAULT_STATUS_FALLBACK_URL],
      kind: 'status'
    },
    {
      url: 'https://orvexa-custom.onrender.com/api/v1/health',
      fallbackUrls: [DEFAULT_API_HEALTH_URL, DEFAULT_API_FALLBACK_URL],
      kind: 'self'
    }
  ]);

  const placeholderAndWhitespace = resolveKeepAliveConfig({
    NODE_ENV: 'production',
    PUBLIC_URL: 'https://your-public-backend-host',
    RENDER_EXTERNAL_URL: 'https://orvexa-ai-8vbc.onrender.com',
    KEEP_ALIVE_STATUS_URL: '   ',
    KEEP_ALIVE_API_URL: '   ',
    KEEP_ALIVE_INTERVAL_MS: '60000ms',
    KEEP_ALIVE_INACTIVITY_TIMEOUT_MS: '500'
  });
  assert.equal(placeholderAndWhitespace.pingIntervalMs, DEFAULT_PING_INTERVAL_MS);
  assert.equal(placeholderAndWhitespace.inactivityTimeoutMs, DEFAULT_INACTIVITY_TIMEOUT_MS);
  assert.deepEqual(placeholderAndWhitespace.targets, [
    { url: DEFAULT_STATUS_URL, fallbackUrls: [DEFAULT_STATUS_FALLBACK_URL], kind: 'status' },
    { url: 'https://orvexa-ai-8vbc.onrender.com/api/v1/health', fallbackUrls: [DEFAULT_API_HEALTH_URL], kind: 'self' }
  ]);

  assert.equal(resolveKeepAliveConfig({ NODE_ENV: 'production', RUN_WORKERS: 'false' }).enabled, false);
  assert.equal(resolveKeepAliveConfig({ NODE_ENV: 'production', KEEP_ALIVE_ENABLED: 'false' }).enabled, false);
  assert.equal(resolveKeepAliveConfig({ NODE_ENV: 'development', KEEP_ALIVE_ENABLED: 'true' }).enabled, true);
});

test('keepAliveService pings targets in parallel, defers self-ping on external traffic, and prevents token spoofing', async () => {
  let currentNow = 1_000_000;
  const requested = [];
  const state = { intervals: [], timeouts: [] };

  const service = createKeepAliveService({
    env: { NODE_ENV: 'production' },
    clock: makeMockClock(() => currentNow, state),
    fetchImpl: async (url, options) => {
      requested.push({ url, headers: options.headers, method: options.method, redirect: options.redirect });
      return new Response(JSON.stringify({ status: 'ok' }), { status: 200 });
    },
    log: { info: () => {}, warn: () => {}, error: () => {} },
    pingOnStart: false
  });

  const startResult = service.start();
  assert.equal(startResult.started, true);
  assert.deepEqual(service.start(), { started: false, reason: 'already_running' });
  assert.equal(state.intervals.length, 1);
  assert.equal(state.intervals[0].ms, DEFAULT_PING_INTERVAL_MS);
  assert.equal(state.intervals[0].unreffed, true);
  assert.equal(state.timeouts.length, 1);
  assert.equal(state.timeouts[0].ms, DEFAULT_INACTIVITY_TIMEOUT_MS);
  assert.equal(state.timeouts[0].unreffed, true);

  // Advance 1 minute with no incoming traffic -> both status and self targets are pinged.
  currentNow += 60_000;
  const firstTick = await service.pingOnce();
  assert.equal(firstTick.pinged, 2);
  assert.equal(firstTick.deferred, 0);
  const selfToken = requested.find((r) => r.url === DEFAULT_API_HEALTH_URL).headers['X-Orvexa-Keepalive'];
  assert.match(selfToken, /^[0-9a-f]{32}$/);
  assert.equal(requested.every((r) => r.redirect === 'manual'), true);

  // Incoming external traffic updates deadline in O(1) without clearing/reallocating timers,
  // and defers redundant self-ping on the next tick.
  currentNow += 40_000;
  service.recordIncomingRequest({ isKeepAlivePing: false });
  assert.equal(state.timeouts.length, 1);
  assert.equal(state.timeouts[0].cleared, false);
  assert.equal(
    service.getStatus().inactivityExpiresAt,
    new Date(currentNow + DEFAULT_INACTIVITY_TIMEOUT_MS).toISOString()
  );

  currentNow += 20_000;
  requested.length = 0;
  const secondTick = await service.pingOnce();
  assert.equal(secondTick.pinged, 1);
  assert.equal(secondTick.deferred, 1);
  assert.deepEqual(requested.map((r) => r.url), [DEFAULT_STATUS_URL]);

  // Self-ping requests do NOT reset lastExternalRequestAt or defer the next self-ping.
  service.recordIncomingRequest({ isKeepAlivePing: true });
  currentNow += 300_000;
  requested.length = 0;
  const thirdTick = await service.pingOnce();
  assert.equal(thirdTick.pinged, 2);
  assert.equal(thirdTick.deferred, 0);

  // Spoofed X-Orvexa-Keepalive header from an external request does NOT bypass external tracking.
  const app = express();
  app.use(service.middleware);
  app.get('/spoof-test', (_req, res) => res.json({ ok: true }));
  const server = app.listen(0);
  try {
    currentNow += 10_000;
    const spoofRes = await fetch(`http://127.0.0.1:${server.address().port}/spoof-test`, {
      headers: { 'X-Orvexa-Keepalive': 'forged-value' }
    });
    assert.equal(spoofRes.status, 200);
    assert.equal(service.getStatus().lastExternalRequestAt, new Date(currentNow).toISOString());

    // Real per-process self-ping token is recognized and does not overwrite lastExternalRequestAt.
    const expectedExternalAt = currentNow;
    currentNow += 5_000;
    const selfRes = await fetch(`http://127.0.0.1:${server.address().port}/spoof-test`, {
      headers: { 'X-Orvexa-Keepalive': selfToken }
    });
    assert.equal(selfRes.status, 200);
    assert.equal(service.getStatus().lastExternalRequestAt, new Date(expectedExternalAt).toISOString());
    assert.equal(service.getStatus().lastIncomingRequestAt, new Date(currentNow).toISOString());
  } finally {
    await new Promise((resolve) => server.close(resolve));
  }

  service.stop();
  assert.equal(state.intervals[0].cleared, true);
  assert.equal(state.timeouts[0].cleared, true);
});

test('keepAliveService retries sleeping targets on 502/503/timeout and falls back to secondary URL', async () => {
  let currentNow = 2_000_000;
  const calls = [];
  const state = { intervals: [], timeouts: [] };

  const service = createKeepAliveService({
    env: {
      NODE_ENV: 'production',
      KEEP_ALIVE_STATUS_FALLBACK_URL: 'https://orvexa-ai-status-checker.onrender.com/api/health'
    },
    clock: makeMockClock(() => currentNow, state),
    fetchImpl: async (url) => {
      calls.push(url);
      // Status primary fails twice (initial + wake retry), fallback root succeeds.
      if (url === DEFAULT_STATUS_URL) {
        return new Response('starting up', { status: 503 });
      }
      if (url === DEFAULT_STATUS_FALLBACK_URL) {
        return new Response('ok', { status: 200 });
      }
      // API primary returns 502 on initial cold start, then 200 on wake retry!
      if (url === DEFAULT_API_HEALTH_URL) {
        const apiCalls = calls.filter((entry) => entry === DEFAULT_API_HEALTH_URL).length;
        return apiCalls === 1
          ? new Response('bad gateway', { status: 502 })
          : new Response(JSON.stringify({ status: 'ok' }), { status: 200 });
      }
      throw new Error(`Unexpected URL ${url}`);
    },
    log: { info: () => {}, warn: () => {}, error: () => {} },
    retryDelayMs: 1,
    wakeTimeoutMs: 5_000,
    pingOnStart: false
  });

  const outcome = await service.pingOnce();
  assert.equal(outcome.pinged, 2);

  const statusResult = outcome.results.find((r) => r.kind === 'status');
  assert.equal(statusResult.ok, true);
  assert.equal(statusResult.fallbackUsed, true);
  assert.equal(statusResult.resolvedUrl, DEFAULT_STATUS_FALLBACK_URL);
  assert.equal(statusResult.attempts, 3);

  const apiResult = outcome.results.find((r) => r.kind === 'self');
  assert.equal(apiResult.ok, true);
  assert.equal(apiResult.fallbackUsed, false);
  assert.equal(apiResult.resolvedUrl, DEFAULT_API_HEALTH_URL);
  assert.equal(apiResult.attempts, 2);
});

test('start triggers immediate wake-up ping and incoming traffic wakes stale peer immediately', async () => {
  let currentNow = 3_000_000;
  const requested = [];

  const service = createKeepAliveService({
    env: { NODE_ENV: 'production' },
    clock: {
      now: () => currentNow,
      setInterval: () => ({ unref() {} }),
      clearInterval: () => {}
    },
    fetchImpl: async (url) => {
      requested.push(url);
      return new Response('ok', { status: 200 });
    },
    log: { info: () => {}, warn: () => {}, error: () => {} },
    retryDelayMs: 1
  });

  service.start();
  await new Promise((resolve) => setTimeout(resolve, 15));
  assert.deepEqual(requested, [DEFAULT_STATUS_URL, DEFAULT_API_HEALTH_URL]);

  // Simulate time advancing past pingIntervalMs without a tick, then external traffic arriving.
  requested.length = 0;
  currentNow += 330_000;
  service.recordIncomingRequest({ isKeepAlivePing: false });
  await new Promise((resolve) => setTimeout(resolve, 15));
  assert.deepEqual(requested, [DEFAULT_STATUS_URL]);
  service.stop();
});

test('inactivity timer reschedules on remaining time after traffic and fires when full window elapses', async () => {
  let currentNow = 10_000_000;
  const state = { intervals: [], timeouts: [] };
  const requested = [];

  const service = createKeepAliveService({
    env: { NODE_ENV: 'production' },
    clock: makeMockClock(() => currentNow, state),
    fetchImpl: async (url) => {
      requested.push(url);
      return new Response('ok', { status: 200 });
    },
    log: { info: () => {}, warn: () => {}, error: () => {} },
    pingOnStart: false
  });

  service.start();

  // Incoming traffic at +5 minutes extends deadline to +20 minutes.
  currentNow += 5 * 60_000;
  service.recordIncomingRequest({ isKeepAlivePing: false });

  // Original timer wakes at +15 minutes -> 5 minutes remain, so it reschedules without expiring.
  currentNow += 10 * 60_000;
  const inactivityTimers = () => state.timeouts.filter((handle) => handle.ms > 0);
  await inactivityTimers()[0].fn();
  assert.equal(service.getStatus().inactivityExpiredCount, 0);
  assert.equal(inactivityTimers().length, 2);
  assert.equal(inactivityTimers()[1].ms, 5 * 60_000);
  assert.equal(requested.length, 0);

  // Remaining 5 minutes elapse with no further traffic -> window expires and triggers pingOnce.
  currentNow += 5 * 60_000;
  await inactivityTimers()[1].fn();
  assert.equal(service.getStatus().inactivityExpiredCount, 1);
  assert.deepEqual(requested, [DEFAULT_STATUS_URL, DEFAULT_API_HEALTH_URL]);
  assert.equal(inactivityTimers().length, 3);
  service.stop();
});

test('resolveKeepAliveConfig handles KEEP_ALIVE_URLS overrides, deduplication, and non-HTTPS PUBLIC_URL fallback', () => {
  const custom = resolveKeepAliveConfig({
    NODE_ENV: 'production',
    KEEP_ALIVE_URLS: 'https://status.getorvexa.in/?token=secret, https://api.getorvexa.in/api/v1/health, https://status.getorvexa.in/?token=secret'
  });
  assert.deepEqual(custom.targets, [
    { url: 'https://status.getorvexa.in/?token=secret', fallbackUrls: [], kind: 'external' },
    { url: 'https://api.getorvexa.in/api/v1/health', fallbackUrls: [DEFAULT_API_FALLBACK_URL], kind: 'self' }
  ]);

  const localPublicUrl = resolveKeepAliveConfig({
    NODE_ENV: 'development',
    PUBLIC_URL: 'http://localhost:5000'
  });
  assert.deepEqual(localPublicUrl.targets, [
    { url: DEFAULT_STATUS_URL, fallbackUrls: [DEFAULT_STATUS_FALLBACK_URL], kind: 'status' },
    { url: DEFAULT_API_HEALTH_URL, fallbackUrls: [DEFAULT_API_FALLBACK_URL], kind: 'self' }
  ]);
});

test('keepAliveService handles HTTP errors, non-HTTPS redirects, query redaction, concurrency, and disabled mode safely', async () => {
  const warnings = [];
  const errors = [];
  let releaseFirstFetch;
  const firstFetchBlocked = new Promise((resolve) => { releaseFirstFetch = resolve; });

  const service = createKeepAliveService({
    env: {
      NODE_ENV: 'development',
      KEEP_ALIVE_URLS: 'https://status.getorvexa.in/?secret=abc,https://api.getorvexa.in/api/v1/health'
    },
    clock: {
      setInterval: () => ({ unref() {} }),
      clearInterval: () => {},
      setTimeout: () => ({ unref() {} }),
      clearTimeout: () => {},
      sleep: (ms) => new Promise((resolve) => setTimeout(resolve, ms))
    },
    fetchImpl: async (url) => {
      if (url.startsWith('https://status.getorvexa.in/')) {
        await firstFetchBlocked;
        return new Response(null, { status: 302, headers: { location: 'http://insecure.example/downgrade' } });
      }
      throw new Error('network timeout');
    },
    log: {
      info: () => {},
      warn: (scope, msg, details) => warnings.push({ scope, msg, details }),
      error: (scope, msg, details) => errors.push({ scope, msg, details })
    },
    retryDelayMs: 1,
    pingOnStart: false
  });

  // Disabled by default in development unless forced.
  assert.deepEqual(service.start(), { started: false, reason: 'disabled' });
  const forcedStart = service.start({ force: true });
  assert.equal(forcedStart.started, true);
  assert.deepEqual(forcedStart.targets, [
    'https://status.getorvexa.in/',
    'https://api.getorvexa.in/api/v1/health'
  ]);

  const firstRunPromise = service.pingOnce();
  const concurrentRun = await service.pingOnce();
  assert.equal(concurrentRun.skipped, 'already_running');

  releaseFirstFetch();
  const firstRun = await firstRunPromise;
  assert.equal(firstRun.pinged, 2);
  const statusRes = firstRun.results.find((r) => r.url === 'https://status.getorvexa.in/');
  const apiRes = firstRun.results.find((r) => r.url === 'https://api.getorvexa.in/api/v1/health');
  assert.equal(statusRes.status, 302);
  assert.equal(statusRes.ok, false);
  assert.equal(apiRes.status, null);
  assert.equal(apiRes.ok, false);
  assert.equal(apiRes.error, 'network timeout');
  assert.equal(warnings.some((w) => /non-HTTPS redirect/i.test(w.msg)), true);
  assert.equal(JSON.stringify(service.getStatus()).includes('secret=abc'), false);
  service.stop();

  const invalidService = createKeepAliveService({
    env: { NODE_ENV: 'production', KEEP_ALIVE_STATUS_URL: 'http://insecure.example' },
    log: {
      info: () => {},
      warn: () => {},
      error: (scope, msg, details) => errors.push({ scope, msg, details })
    }
  });
  assert.deepEqual(invalidService.start(), { started: false, reason: 'invalid_config' });
  assert.equal(errors.some((entry) => entry.scope === 'KEEPALIVE'), true);
});
