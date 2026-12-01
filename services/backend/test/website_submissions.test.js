const test = require('node:test');
const assert = require('node:assert/strict');
const express = require('express');
const { RateLimiterUnavailableError } = require('../lib/rateLimiter');
const {
  createWebsiteSubmissionsRouter,
  normalizeSurveySubmission,
  normalizeWaitlistSubmission
} = require('../routes/websiteSubmissions');

async function startTestServer(t, dependencies) {
  const app = express();
  app.use(express.json({ limit: '64kb' }));
  app.use('/website', createWebsiteSubmissionsRouter(dependencies));
  const server = await new Promise((resolve) => {
    const listeningServer = app.listen(0, () => resolve(listeningServer));
  });
  t.after(() => new Promise((resolve) => server.close(resolve)));
  return `http://127.0.0.1:${server.address().port}/website`;
}

function allowAllRequests(calls = []) {
  return async (...args) => {
    calls.push(args);
    return { allowed: true, retryAfterSeconds: 60 };
  };
}

test('waitlist accepts only valid consented fields and reports duplicate status', async (t) => {
  const rateCalls = [];
  let rpcCall;
  const supabase = {
    async rpc(name, args) {
      rpcCall = { name, args };
      return { data: false, error: null };
    }
  };
  const url = await startTestServer(t, {
    supabase,
    isConnected: true,
    consume: allowAllRequests(rateCalls),
    log: { error() {} }
  });

  const response = await fetch(`${url}/waitlist`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({
      name: '  Alex Example  ',
      email: '  ALEX@example.com ',
      country: 'India',
      consent: true,
      role: 'attacker-controlled'
    })
  });

  assert.equal(response.status, 200);
  assert.deepEqual(await response.json(), { success: true, alreadyJoined: true });
  assert.equal(rpcCall.name, 'join_website_waitlist');
  assert.deepEqual(rpcCall.args, {
    p_email: 'alex@example.com',
    p_consent: true,
    p_name: 'Alex Example',
    p_country: 'India'
  });
  assert.equal(rateCalls.length, 3);
});

test('waitlist rejects invalid consent before reaching the database', async (t) => {
  let databaseCalls = 0;
  const url = await startTestServer(t, {
    supabase: { async rpc() { databaseCalls += 1; return { data: true, error: null }; } },
    isConnected: true,
    consume: allowAllRequests(),
    log: { error() {} }
  });

  const response = await fetch(`${url}/waitlist`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({
      name: 'Alex Example',
      email: 'alex@example.com',
      country: 'India',
      consent: false
    })
  });

  assert.equal(response.status, 400);
  assert.equal(databaseCalls, 0);
});

test('research submission ignores caller-controlled metadata and accepts one response', async (t) => {
  let inserted;
  const supabase = {
    from(table) {
      assert.equal(table, 'validation_survey');
      return {
        async insert(payload) {
          inserted = payload;
          return { error: null };
        }
      };
    }
  };
  const url = await startTestServer(t, {
    supabase,
    isConnected: true,
    consume: allowAllRequests(),
    log: { error() {} }
  });

  const response = await fetch(`${url}/research`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({
      email: 'ALEX@example.com',
      research_consent: true,
      firm_size: 'solo',
      source: 'attacker-controlled',
      completed_at: '2000-01-01T00:00:00.000Z',
      id: 'attacker-controlled',
      extra_column: 'attacker-controlled'
    })
  });

  assert.equal(response.status, 201);
  assert.equal(inserted.email, 'alex@example.com');
  assert.equal(inserted.research_consent, true);
  assert.equal(inserted.source, 'website');
  assert.notEqual(inserted.completed_at, '2000-01-01T00:00:00.000Z');
  assert.equal(inserted.id, undefined);
  assert.equal(inserted.extra_column, undefined);
});

test('research duplicate returns conflict and rate-limit failures fail closed', async (t) => {
  const duplicateUrl = await startTestServer(t, {
    supabase: {
      from() {
        return { async insert() { return { error: { code: '23505' } }; } };
      }
    },
    isConnected: true,
    consume: allowAllRequests(),
    log: { error() {} }
  });
  const duplicate = await fetch(`${duplicateUrl}/research`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ email: 'alex@example.com', research_consent: true })
  });
  assert.equal(duplicate.status, 409);

  let databaseCalls = 0;
  const limitedUrl = await startTestServer(t, {
    supabase: { async rpc() { databaseCalls += 1; return { data: true, error: null }; } },
    isConnected: true,
    consume: async () => ({ allowed: false, retryAfterSeconds: 45 }),
    log: { error() {} }
  });
  const limited = await fetch(`${limitedUrl}/waitlist`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({
      name: 'Alex Example',
      email: 'alex@example.com',
      country: 'India',
      consent: true
    })
  });
  assert.equal(limited.status, 429);
  assert.equal(limited.headers.get('retry-after'), '45');
  assert.equal(databaseCalls, 0);

  const unavailableUrl = await startTestServer(t, {
    supabase: { async rpc() { databaseCalls += 1; return { data: true, error: null }; } },
    isConnected: true,
    consume: async () => { throw new RateLimiterUnavailableError(); },
    log: { error() {} }
  });
  const unavailable = await fetch(`${unavailableUrl}/waitlist`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({
      name: 'Alex Example',
      email: 'alex@example.com',
      country: 'India',
      consent: true
    })
  });
  assert.equal(unavailable.status, 503);
  assert.equal(databaseCalls, 0);
});

test('submission normalizers reject invalid input and discard survey metadata', () => {
  assert.equal(normalizeWaitlistSubmission({
    name: 'Example',
    email: 'bad',
    country: 'India',
    consent: true
  }), null);
  assert.equal(normalizeSurveySubmission({ email: 'alex@example.com', research_consent: false }), null);
  const survey = normalizeSurveySubmission({
    email: 'alex@example.com',
    research_consent: true,
    source: 'spoofed',
    id: 'spoofed'
  });
  assert.equal(survey.source, 'website');
  assert.equal(survey.id, undefined);
});
