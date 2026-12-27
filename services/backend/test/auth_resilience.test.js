const test = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('node:crypto');

const { createAuthCircuitBreakerFetch } = require('../lib/authCircuitBreaker');
const { createBackgroundWorkerScheduler } = require('../lib/backgroundWorkerScheduler');
const { verifyJwtLocally, clearJwksCache } = require('../middleware/requireAuth');

function base64url(input) {
  return Buffer.from(input).toString('base64url');
}

function signRs256Jwt(header, payload, privateKey) {
  const head = base64url(JSON.stringify(header));
  const body = base64url(JSON.stringify(payload));
  const signingInput = `${head}.${body}`;
  const sig = crypto.sign('sha256', Buffer.from(signingInput), privateKey);
  return `${signingInput}.${sig.toString('base64url')}`;
}

function signEs256Jwt(header, payload, privateKey) {
  const head = base64url(JSON.stringify(header));
  const body = base64url(JSON.stringify(payload));
  const signingInput = `${head}.${body}`;
  const sig = crypto.sign('sha256', Buffer.from(signingInput), {
    key: privateKey,
    dsaEncoding: 'ieee-p1363',
  });
  return `${signingInput}.${sig.toString('base64url')}`;
}

function signHs256Jwt(header, payload, secret) {
  const head = base64url(JSON.stringify(header));
  const body = base64url(JSON.stringify(payload));
  const signingInput = `${head}.${body}`;
  const sig = crypto.createHmac('sha256', secret).update(signingInput).digest();
  return `${signingInput}.${sig.toString('base64url')}`;
}

test('authCircuitBreaker opens on repeated 521 responses and ignores non-auth URLs', async () => {
  let nowMs = 1_000_000;
  let calls = 0;
  const breaker = createAuthCircuitBreakerFetch({
    failureThreshold: 3,
    cooldownMs: 30_000,
    now: () => nowMs,
    random: () => 0.5,
    fetchImpl: async () => {
      calls += 1;
      return new Response('down', { status: 521 });
    },
  });

  // Non-auth URLs pass through without tripping the auth breaker.
  await breaker.fetch('https://example.supabase.co/rest/v1/clients');
  assert.equal(breaker.isOpen(), false);
  assert.equal(calls, 1);

  for (let i = 0; i < 3; i += 1) {
    const res = await breaker.fetch('https://example.supabase.co/auth/v1/user');
    assert.equal(res.status, 521);
  }
  assert.equal(breaker.isOpen(), true);
  assert.ok(breaker.getRetryAfterSeconds() >= 1);

  await assert.rejects(
    () => breaker.fetch('https://example.supabase.co/auth/v1/user'),
    (err) => err.code === 'AUTH_CIRCUIT_OPEN' && err.status === 503 && err.retryAfterSeconds >= 1
  );
  // Circuit blocked the 4th auth call from reaching the network.
  assert.equal(calls, 4);

  // Advance past cooldown and verify half-open recovery resets state.
  nowMs += 31_000;
  const recovering = createAuthCircuitBreakerFetch({
    failureThreshold: 3,
    cooldownMs: 30_000,
    now: () => nowMs,
    random: () => 0.5,
    fetchImpl: async () => new Response('{}', { status: 200 }),
  });
  const ok = await recovering.fetch('https://example.supabase.co/auth/v1/user');
  assert.equal(ok.status, 200);
  assert.equal(recovering.isOpen(), false);
});

test('verifyJwtLocally validates RS256 and ES256 tokens via JWKS and rejects invalid ones', async () => {
  clearJwksCache();
  const issuer = 'https://test-project.supabase.co/auth/v1';
  const nowSec = Math.floor(Date.now() / 1000);

  const rsa = crypto.generateKeyPairSync('rsa', { modulusLength: 2048 });
  const ec = crypto.generateKeyPairSync('ec', { namedCurve: 'prime256v1' });
  const rsaJwk = { ...rsa.publicKey.export({ format: 'jwk' }), kid: 'rsa-1', alg: 'RS256', use: 'sig' };
  const ecJwk = { ...ec.publicKey.export({ format: 'jwk' }), kid: 'ec-1', alg: 'ES256', use: 'sig' };

  const mockFetch = async () => new Response(JSON.stringify({ keys: [rsaJwk, ecJwk] }), {
    status: 200,
    headers: { 'content-type': 'application/json' },
  });

  const validClaims = {
    sub: 'user-123',
    email: 'ca@example.com',
    aud: 'authenticated',
    iss: issuer,
    iat: nowSec - 10,
    exp: nowSec + 3600,
    app_metadata: { account_role: 'staff' },
  };

  const rsToken = signRs256Jwt({ alg: 'RS256', kid: 'rsa-1', typ: 'JWT' }, validClaims, rsa.privateKey);
  const rsResult = await verifyJwtLocally(rsToken, { fetchImpl: mockFetch, expectedIssuer: issuer, nowSec });
  assert.equal(rsResult.status, 'verified');
  assert.equal(rsResult.user.id, 'user-123');
  assert.equal(rsResult.user.app_metadata.account_role, 'staff');

  const esToken = signEs256Jwt({ alg: 'ES256', kid: 'ec-1', typ: 'JWT' }, validClaims, ec.privateKey);
  const esResult = await verifyJwtLocally(esToken, { fetchImpl: mockFetch, expectedIssuer: issuer, nowSec });
  assert.equal(esResult.status, 'verified');
  assert.equal(esResult.user.email, 'ca@example.com');

  const expiredToken = signRs256Jwt({ alg: 'RS256', kid: 'rsa-1' }, { ...validClaims, exp: nowSec - 10 }, rsa.privateKey);
  assert.equal((await verifyJwtLocally(expiredToken, { fetchImpl: mockFetch, expectedIssuer: issuer, nowSec })).status, 'invalid');

  const badIssuerToken = signRs256Jwt({ alg: 'RS256', kid: 'rsa-1' }, { ...validClaims, iss: 'https://evil.example/auth/v1' }, rsa.privateKey);
  assert.equal((await verifyJwtLocally(badIssuerToken, { fetchImpl: mockFetch, expectedIssuer: issuer, nowSec })).status, 'invalid');

  const noneToken = `${base64url(JSON.stringify({ alg: 'none' }))}.${base64url(JSON.stringify(validClaims))}.`;
  assert.equal((await verifyJwtLocally(noneToken, { fetchImpl: mockFetch, expectedIssuer: issuer, nowSec })).status, 'invalid');

  const parts = rsToken.split('.');
  const tamperedToken = `${parts[0]}.${base64url(JSON.stringify({ ...validClaims, sub: 'admin' }))}.${parts[2]}`;
  assert.equal((await verifyJwtLocally(tamperedToken, { fetchImpl: mockFetch, expectedIssuer: issuer, nowSec })).status, 'invalid');

  // HS256 only verifies locally when jwtSecret is explicitly configured.
  const hsToken = signHs256Jwt({ alg: 'HS256', typ: 'JWT' }, validClaims, 'super-secret-value');
  assert.equal((await verifyJwtLocally(hsToken, { fetchImpl: mockFetch, expectedIssuer: issuer, nowSec, jwtSecret: '' })).status, 'unavailable');
  assert.equal((await verifyJwtLocally(hsToken, { fetchImpl: mockFetch, expectedIssuer: issuer, nowSec, jwtSecret: 'super-secret-value' })).status, 'verified');
  assert.equal((await verifyJwtLocally(hsToken, { fetchImpl: mockFetch, expectedIssuer: issuer, nowSec, jwtSecret: 'wrong-secret' })).status, 'invalid');
});

test('backgroundWorkerScheduler pauses polling while gateway circuit is open and resumes after close', async () => {
  let nowMs = 10_000;
  let openUntil = 40_000;
  let runs = 0;

  const scheduler = createBackgroundWorkerScheduler({
    tasks: [{
      name: 'extraction-queue',
      baseDelayMs: 2_000,
      maxDelayMs: 60_000,
      run: async () => {
        runs += 1;
        return 0;
      },
    }],
    now: () => nowMs,
    random: () => 0.5,
    setTimer: () => ({ unref() {} }),
    clearTimer: () => {},
    getCircuitState: () => ({ openUntil }),
  });

  scheduler.start();
  await scheduler.tick();
  assert.equal(runs, 0);
  assert.equal(scheduler.getState().pausedForGateway, true);

  // Circuit closes and time advances past rescheduled nextAt.
  openUntil = 0;
  nowMs = 45_000;
  await scheduler.tick();
  assert.equal(runs, 1);
  assert.equal(scheduler.getState().pausedForGateway, false);
  scheduler.stop();
});
