const test = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('node:crypto');
process.env.SUPABASE_SECRET_KEY = 'sb_secret_website_submission_test_key';
const express = require('express');
const { decryptVerificationUrl } = require('../lib/websiteEmailVerification');
const { RateLimiterUnavailableError } = require('../lib/rateLimiter');
const {
  createWebsiteSubmissionsRouter,
  normalizeSurveySubmission,
  normalizeWaitlistSubmission
} = require('../routes/websiteSubmissions');

async function startTestServer(t, dependencies) {
  const app = express();
  app.use(express.json({ limit: '64kb' }));
  app.use('/website', createWebsiteSubmissionsRouter({
    websitePublicUrl: 'https://example.test',
    ...dependencies
  }));
  const server = await new Promise((resolve) => {
    const listeningServer = app.listen(0, () => resolve(listeningServer));
  });
  t.after(() => new Promise((resolve) => server.close(resolve)));
  return `http://127.0.0.1:${server.address().port}/website`;
}

function tableQuery(data = null, error = null) {
  const query = {
    select() { return this; },
    eq() { return this; },
    is() { return this; },
    update() { return this; },
    async maybeSingle() { return { data, error }; },
    then(resolve, reject) { return Promise.resolve({ data, error }).then(resolve, reject); }
  };
  return query;
}

function allowAllRequests(calls = []) {
  return async (...args) => {
    calls.push(args);
    return { allowed: true, retryAfterSeconds: 60 };
  };
}

test('waitlist accepts only valid consented fields and reports duplicate status', async (t) => {
  const rateCalls = [];
  const rpcCalls = [];
  const supabase = {
    from(table) {
      assert.equal(table, 'website_verified_emails');
      return tableQuery();
    },
    async rpc(name, args) {
      rpcCalls.push({ name, args });
      return {
        data: name === 'join_website_waitlist' ? false : 'verification_sent',
        error: null
      };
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

  assert.equal(response.status, 202);
  assert.deepEqual(await response.json(), {
    success: true,
    verificationRequired: true
  });
  assert.equal(rpcCalls[0].name, 'join_website_waitlist');
  assert.deepEqual(rpcCalls[0].args, {
    p_email: 'alex@example.com',
    p_consent: true,
    p_name: 'Alex Example',
    p_country: 'India'
  });
  const verification = rpcCalls.find((call) => call.name === 'request_website_email_verification');
  assert.equal(verification.args.p_email, 'alex@example.com');
  assert.equal(verification.args.p_purpose, 'waitlist');
  assert.match(verification.args.p_token_hash, /^[a-f0-9]{64}$/);
  assert.match(verification.args.p_verification_url_ciphertext, /^v1\.[A-Za-z0-9_-]{16}\.[A-Za-z0-9_-]{22}\.[A-Za-z0-9_-]+$/);
  assert.equal(verification.args.p_verification_url, undefined);
  assert.match(decryptVerificationUrl(verification.args.p_verification_url_ciphertext), /^https:\/\/example\.test\/verify-email#token=[A-Za-z0-9_-]{43}$/);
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

test('already-verified waitlist addresses skip verification email and activate confirmation delivery', async (t) => {
  const updatedTables = [];
  const rpcCalls = [];
  const supabase = {
    from(table) {
      updatedTables.push(table);
      return table === 'website_verified_emails'
        ? tableQuery({ email: 'alex@example.com' })
        : tableQuery();
    },
    async rpc(name) {
      rpcCalls.push(name);
      return { data: true, error: null };
    }
  };
  const url = await startTestServer(t, {
    supabase,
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
      consent: true
    })
  });

  assert.equal(response.status, 202);
  assert.deepEqual(await response.json(), {
    success: true,
    verificationRequired: true
  });
  assert.deepEqual(rpcCalls, ['join_website_waitlist']);
  assert.deepEqual(updatedTables, ['website_verified_emails', 'website_waitlist']);
});

test('research submission queues a sanitized response until email ownership is confirmed', async (t) => {
  let inserted;
  let verificationRequest;
  const supabase = {
    from(table) {
      if (table === 'website_verified_emails') return tableQuery();
      assert.equal(table, 'validation_survey');
      return {
        async insert(payload) {
          inserted = payload;
          return { error: null };
        }
      };
    },
    async rpc(name, args) {
      assert.equal(name, 'request_website_email_verification');
      verificationRequest = args;
      return { data: 'verification_sent', error: null };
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

  assert.equal(response.status, 202);
  assert.deepEqual(await response.json(), { success: true, verificationRequired: true });
  assert.equal(inserted, undefined);
  assert.equal(verificationRequest.p_email, 'alex@example.com');
  assert.equal(verificationRequest.p_purpose, 'research');
  assert.equal(verificationRequest.p_survey_payload.email, 'alex@example.com');
  assert.equal(verificationRequest.p_survey_payload.research_consent, true);
  assert.equal(verificationRequest.p_survey_payload.source, 'website');
  assert.notEqual(verificationRequest.p_survey_payload.completed_at, '2000-01-01T00:00:00.000Z');
  assert.equal(verificationRequest.p_survey_payload.id, undefined);
  assert.equal(verificationRequest.p_survey_payload.extra_column, undefined);
});

test('research duplicate is non-disclosing and rate-limit failures fail closed', async (t) => {
  const duplicateUrl = await startTestServer(t, {
    supabase: {
      from(table) {
        if (table === 'website_verified_emails') return tableQuery({ email: 'alex@example.com' });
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
  assert.equal(duplicate.status, 202);
  assert.deepEqual(await duplicate.json(), { success: true, verificationRequired: true });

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

test('verified survey submissions are saved directly and email verification consumes only a token hash', async (t) => {
  let inserted;
  let confirmationHash;
  const supabase = {
    from(table) {
      if (table === 'website_verified_emails') return tableQuery({ email: 'alex@example.com' });
      return {
        async insert(payload) {
          inserted = payload;
          return { error: null };
        }
      };
    },
    async rpc(name, args) {
      assert.equal(name, 'confirm_website_email');
      confirmationHash = args.p_token_hash;
      return { data: true, error: null };
    }
  };
  const url = await startTestServer(t, {
    supabase,
    isConnected: true,
    consume: allowAllRequests(),
    log: { error() {} }
  });

  const research = await fetch(`${url}/research`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ email: 'alex@example.com', research_consent: true })
  });
  assert.equal(research.status, 202);
  assert.equal(inserted.email, 'alex@example.com');
  assert.equal(inserted.source, 'website');

  const token = crypto.randomBytes(32).toString('base64url');
  const invalid = await fetch(`${url}/verify-email`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ token: 'not-a-token' })
  });
  assert.equal(invalid.status, 400);
  assert.equal(confirmationHash, undefined);

  const verification = await fetch(`${url}/verify-email`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ token })
  });
  assert.equal(verification.status, 200);
  assert.equal(confirmationHash, crypto.createHash('sha256').update(token).digest('hex'));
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
  assert.equal(normalizeSurveySubmission({
    email: 'alex@example.com',
    research_consent: true,
    firm_size: 'x'.repeat(2001)
  }), null);
  assert.equal(normalizeSurveySubmission({
    email: 'alex@example.com',
    research_consent: true,
    pain_points: { unsafe: true }
  }), null);
});
