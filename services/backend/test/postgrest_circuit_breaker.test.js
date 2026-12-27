const test = require('node:test');
const assert = require('node:assert/strict');
const { createPostgrestCircuitBreakerFetch } = require('../lib/postgrestCircuitBreaker');

test('PostgREST breaker opens after transient failures and allows one recovery probe', async () => {
  let now = 1_000;
  let calls = 0;
  let status = 503;
  const circuit = createPostgrestCircuitBreakerFetch({
    now: () => now,
    random: () => 0.5,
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

test('PostgREST 521 responses open the circuit and permit one recovery probe', async () => {
  let now = 1_000;
  let calls = 0;
  let status = 521;
  const circuit = createPostgrestCircuitBreakerFetch({
    now: () => now,
    random: () => 0.5,
    failureThreshold: 2,
    cooldownMs: 100,
    fetchImpl: async () => { calls += 1; return { status }; },
  });
  const url = 'https://example.supabase.co/rest/v1/extraction_jobs';

  await circuit.fetch(url);
  await circuit.fetch(url);
  await assert.rejects(circuit.fetch(url), (error) => error.code === 'POSTGREST_CIRCUIT_OPEN');
  assert.equal(calls, 2);
  assert.equal(circuit.getState().consecutiveFailures, 2);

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

test('PostgREST requests carry controlled source attribution and permanent missing RPC errors are not retried', async () => {
  const { runWithSupabaseSource } = require('../lib/supabaseSourceAttribution');
  let calls = 0;
  const recorded = [];
  const circuit = createPostgrestCircuitBreakerFetch({
    fetchImpl: async (_url, init) => {
      calls += 1;
      assert.equal(new Headers(init.headers).get('x-orvexa-source'), 'route:telegram-unread');
      return new Response(JSON.stringify({ code: 'PGRST202' }), { status: 400, headers: { 'content-type': 'application/json' } });
    },
    sourceMetrics: { record: (event) => recorded.push(event) },
  });
  const response = await runWithSupabaseSource('route:telegram-unread', () => circuit.fetch('https://example.supabase.co/rest/v1/rpc/get_telegram_unread_counts'));
  assert.equal(response.status, 400);
  assert.equal(calls, 1);
  assert.equal(recorded.at(-1).missingRpc, true);
  assert.deepEqual(circuit.getState().missingRpcPaths, ['/rest/v1/rpc/get_telegram_unread_counts']);
});

test('a successful non-transient PostgREST response resets the failure count', async () => {
  let status = 503;
  const circuit = createPostgrestCircuitBreakerFetch({ fetchImpl: async () => ({ status }) });
  await circuit.fetch('https://example.supabase.co/rest/v1/clients');
  status = 400;
  await circuit.fetch('https://example.supabase.co/rest/v1/clients');
  assert.equal(circuit.getState().consecutiveFailures, 0);
});
