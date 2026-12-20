const test = require('node:test');
const assert = require('node:assert/strict');
const { createPostgrestCircuitBreakerFetch } = require('../lib/postgrestCircuitBreaker');

test('PostgREST breaker opens after transient failures and allows one recovery probe', async () => {
  let now = 1_000;
  let calls = 0;
  let status = 503;
  const circuit = createPostgrestCircuitBreakerFetch({
    now: () => now,
    failureThreshold: 2,
    cooldownMs: 100,
    fetchImpl: async () => { calls += 1; return { status }; },
  });
  const url = 'https://example.supabase.co/rest/v1/clients';
  await circuit.fetch(url);
  await circuit.fetch(url);
  await assert.rejects(circuit.fetch(url), (error) => error.code === 'POSTGREST_CIRCUIT_OPEN');
  assert.equal(calls, 2);
  now += 100;
  status = 200;
  assert.equal((await circuit.fetch(url)).status, 200);
  assert.equal(circuit.getState().openUntil, 0);
  assert.equal(calls, 3);
});

test('PostgREST breaker does not intercept Storage/Auth or unrelated requests', async () => {
  const urls = [];
  const circuit = createPostgrestCircuitBreakerFetch({
    fetchImpl: async (url) => { urls.push(String(url)); return { status: 503 }; },
  });
  await circuit.fetch('https://example.supabase.co/storage/v1/object/private/file');
  await circuit.fetch('https://example.supabase.co/auth/v1/user');
  assert.equal(urls.length, 2);
  assert.equal(circuit.getState().consecutiveFailures, 0);
});

test('a successful non-transient PostgREST response resets the failure count', async () => {
  let status = 503;
  const circuit = createPostgrestCircuitBreakerFetch({ fetchImpl: async () => ({ status }) });
  await circuit.fetch('https://example.supabase.co/rest/v1/clients');
  status = 400;
  await circuit.fetch('https://example.supabase.co/rest/v1/clients');
  assert.equal(circuit.getState().consecutiveFailures, 0);
});
