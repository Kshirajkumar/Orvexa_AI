const test = require('node:test');
const assert = require('node:assert/strict');
const express = require('express');

// Test that auth router handles login existence check gracefully in demo/unconfigured mode
// and doesn't crash or falsely block when service role key is absent or admin lookup returns no errors.
test('login falls through safely when admin lookup is unavailable without crashing', async (t) => {
  const authRouter = require('../routes/auth');
  const app = express();
  app.use(express.json());
  app.use('/api/v1/auth', authRouter);

  const server = app.listen(0, '127.0.0.1');
  await new Promise((resolve, reject) => {
    server.once('listening', resolve);
    server.once('error', reject);
  });
  t.after(() => new Promise((resolve, reject) => {
    server.close(error => error ? reject(error) : resolve());
  }));

  const endpoint = `http://127.0.0.1:${server.address().port}/api/v1/auth/login`;

  // When Supabase is not configured in tests, requireSupabase returns 503
  const emptyRes = await fetch(endpoint, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ email: '', password: '' }),
  });
  assert.equal(emptyRes.status, 503);
  const json = await emptyRes.json();
  assert.equal(json.success, false);
  assert.match(json.message, /database is not connected/i);
});

test('login and refresh use ephemeral auth clients and never taint the shared service_role singleton', async (t) => {
  const prevUrl = process.env.SUPABASE_URL;
  const prevKey = process.env.SUPABASE_SECRET_KEY;
  const prevFetch = global.fetch;

  const testSecretKey = 'sb_secret_isolated_service_role_test_key_123456';
  process.env.SUPABASE_URL = 'https://auth-isolation-test.supabase.co';
  process.env.SUPABASE_SECRET_KEY = testSecretKey;

  // Clear cached modules so db/supabase initializes with the test env vars.
  const supabaseModPath = require.resolve('../db/supabase');
  const authModPath = require.resolve('../routes/auth');
  delete require.cache[supabaseModPath];
  delete require.cache[authModPath];

  const database = require('../db/supabase');
  const authRouter = require('../routes/auth');

  // Build a minimal valid JWT structure for supabase-js session parsing.
  const fakeHeader = Buffer.from(JSON.stringify({ alg: 'HS256', typ: 'JWT' })).toString('base64url');
  const fakePayload = Buffer.from(JSON.stringify({
    sub: 'user-1',
    role: 'authenticated',
    exp: Math.floor(Date.now() / 1000) + 3600,
  })).toString('base64url');
  const userJwt = `${fakeHeader}.${fakePayload}.sig`;

  const observedRestAuthHeaders = [];
  let authResponseMode = 'success';
  global.fetch = async (url, init = {}) => {
    const target = String(url);
    if (!target.startsWith('https://auth-isolation-test.supabase.co')) {
      return prevFetch(url, init);
    }
    const headers = new Headers(init.headers || {});
    if (target.includes('/auth/v1/token')) {
      if (authResponseMode === 'provider-outage') {
        return new Response('upstream unavailable', { status: 521 });
      }
      if (authResponseMode === 'invalid-credentials') {
        return new Response(JSON.stringify({ msg: 'Invalid login credentials', code: 'invalid_credentials' }), {
          status: 400,
          headers: { 'Content-Type': 'application/json' },
        });
      }
      return new Response(JSON.stringify({
        access_token: userJwt,
        token_type: 'bearer',
        expires_in: 3600,
        refresh_token: 'refresh-token-1',
        user: { id: 'user-1', email: 'ca@example.com', app_metadata: { role: 'ca' }, user_metadata: {} },
      }), { status: 200, headers: { 'Content-Type': 'application/json' } });
    }
    if (target.includes('/rest/v1/')) {
      observedRestAuthHeaders.push(headers.get('Authorization'));
      return new Response(JSON.stringify([]), {
        status: 200,
        headers: { 'Content-Type': 'application/json' },
      });
    }
    return new Response(JSON.stringify({}), { status: 200, headers: { 'Content-Type': 'application/json' } });
  };

  const app = express();
  app.use(express.json());
  app.use('/api/v1/auth', authRouter);
  const server = app.listen(0, '127.0.0.1');
  await new Promise((resolve) => server.once('listening', resolve));

  t.after(async () => {
    await new Promise((resolve) => server.close(resolve));
    global.fetch = prevFetch;
    if (prevUrl === undefined) delete process.env.SUPABASE_URL; else process.env.SUPABASE_URL = prevUrl;
    if (prevKey === undefined) delete process.env.SUPABASE_SECRET_KEY; else process.env.SUPABASE_SECRET_KEY = prevKey;
    delete require.cache[supabaseModPath];
    delete require.cache[authModPath];
  });

  const origin = `http://127.0.0.1:${server.address().port}`;
  const loginRes = await fetch(`${origin}/api/v1/auth/login`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ email: 'ca@example.com', password: 'correct-password' }),
  });
  assert.equal(loginRes.status, 200);

  const refreshRes = await fetch(`${origin}/api/v1/auth/refresh`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ refreshToken: 'refresh-token-1' }),
  });
  assert.equal(refreshRes.status, 200);

  authResponseMode = 'provider-outage';
  const outageRes = await fetch(`${origin}/api/v1/auth/login`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ email: 'ca@example.com', password: 'correct-password' }),
  });
  assert.equal(outageRes.status, 503);
  assert.deepEqual(await outageRes.json(), {
    success: false,
    retryable: true,
    message: 'Sign-in is temporarily unavailable. Please try again shortly.',
  });

  authResponseMode = 'invalid-credentials';
  const invalidCredentialsRes = await fetch(`${origin}/api/v1/auth/login`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ email: 'ca@example.com', password: 'wrong-password' }),
  });
  assert.equal(invalidCredentialsRes.status, 401);
  assert.equal((await invalidCredentialsRes.json()).remainingAttempts, 4);

  await database.supabase.from('extraction_review_sessions').select('id').limit(1);
  assert.ok(observedRestAuthHeaders.length >= 1);
  for (const authHeader of observedRestAuthHeaders) {
    assert.equal(authHeader, `Bearer ${testSecretKey}`);
    assert.notEqual(authHeader, `Bearer ${userJwt}`);
  }
});
