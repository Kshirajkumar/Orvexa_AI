const crypto = require('node:crypto');
const express = require('express');
const {
  supabase: defaultSupabase,
  isConnected: defaultIsConnected,
  SUPABASE_SERVER_KEY
} = require('../db/supabase');
const { consume: defaultConsume, RateLimiterUnavailableError } = require('../lib/rateLimiter');
const logger = require('../lib/logger');
const { encryptVerificationUrl } = require('../lib/websiteEmailVerification');

const EMAIL_PATTERN = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;
const ALLOWED_COUNTRIES = new Set([
  'India',
  'United States',
  'United Arab Emirates',
  'Singapore',
  'United Kingdom'
]);
const SURVEY_FIELDS = Object.freeze([
  'firm_size',
  'monthly_clients',
  'monthly_pages',
  'current_tools',
  'current_tools_other',
  'current_monthly_spend',
  'pain_points',
  'decision_authority',
  'pilot_interest',
  'peak_multiplier',
  'doc_type_mix',
  'whatsapp_usage',
  'whatsapp_messages_month',
  'team_roles',
  'filing_method',
  'max_monthly_budget',
  'preferred_billing',
  'module_interest',
  'data_residency',
  'migration_pain',
  'referral_source',
  'interview_email',
  'nps_score',
  'years_in_practice',
  'service_mix',
  'current_practice_tool',
  'biggest_time_sink',
  'num_partners',
  'staff_breakdown',
  'multi_location',
  'review_process',
  'onboarding_flow',
  'user_role',
  'daily_tasks',
  'hours_manual_entry_week',
  'daily_tools',
  'recommend_to_partner'
]);
const INPUT_ERROR_CODES = new Set(['22001', '22003', '22023', '22P02', '23502', '23514']);
const HASH_SECRET = process.env.WEBSITE_RATE_LIMIT_SECRET || SUPABASE_SERVER_KEY || crypto.randomBytes(32).toString('hex');
const VERIFICATION_TOKEN_TTL_MS = 24 * 60 * 60 * 1000;

function isRecord(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function normalizeEmail(value) {
  if (typeof value !== 'string') return null;
  const email = value.trim().toLowerCase();
  return email.length <= 254 && EMAIL_PATTERN.test(email) ? email : null;
}

function normalizeWaitlistSubmission(body) {
  if (!isRecord(body)) return null;

  const email = normalizeEmail(body.email);
  const name = typeof body.name === 'string' ? body.name.trim() : '';
  const country = typeof body.country === 'string' ? body.country.trim() : '';
  if (!email || name.length < 1 || name.length > 120 || !ALLOWED_COUNTRIES.has(country) || body.consent !== true) {
    return null;
  }

  return { email, name, country };
}

const OBJECT_SURVEY_FIELDS = new Set([
  'doc_type_mix',
  'team_roles',
  'staff_breakdown'
]);

function isValidJsonLeaf(value) {
  return (typeof value === 'string' && value.length <= 2000)
    || (typeof value === 'number' && Number.isFinite(value) && value >= -1e12 && value <= 1e12)
    || typeof value === 'boolean';
}

function isValidStructuredRecord(obj) {
  if (!isRecord(obj)) return false;
  const entries = Object.entries(obj);
  if (entries.length > 30) return false;
  return entries.every(([k, v]) => typeof k === 'string' && k.length > 0 && k.length <= 80 && isValidJsonLeaf(v));
}

function normalizeSurveySubmission(body) {
  if (!isRecord(body) || body.research_consent !== true) return null;
  const email = normalizeEmail(body.email);
  if (!email) return null;

  const submission = {
    email,
    research_consent: true,
    source: 'website',
    completed_at: new Date().toISOString()
  };
  for (const field of SURVEY_FIELDS) {
    if (!Object.prototype.hasOwnProperty.call(body, field)) continue;
    const value = body[field];
    if (
      isValidJsonLeaf(value)
      || (
        Array.isArray(value)
        && value.length <= 100
        && value.every(item => isValidJsonLeaf(item) || (field === 'pain_points' && isValidStructuredRecord(item)))
      )
      || (OBJECT_SURVEY_FIELDS.has(field) && isValidStructuredRecord(value))
    ) {
      submission[field] = value;
    } else {
      return null;
    }
  }
  return submission;
}

function hashValue(value) {
  return crypto.createHmac('sha256', HASH_SECRET).update(value).digest('hex');
}

function getWebsiteOrigin(value) {
  try {
    const url = new URL(value);
    if (url.protocol === 'https:' || (url.protocol === 'http:' && ['localhost', '127.0.0.1'].includes(url.hostname))) {
      return url.origin;
    }
  } catch {
    return null;
  }
  return null;
}

async function applyIpRateLimits(req, consume) {
  const ip = req.ip || req.socket?.remoteAddress || 'unknown';
  const ipHash = hashValue(ip);
  const limits = [
    [`website:submission:ip:${ipHash}:minute`, 5, 60],
    [`website:submission:ip:${ipHash}:day`, 30, 86400]
  ];

  for (const [key, limit, windowSeconds] of limits) {
    const result = await consume(key, limit, windowSeconds);
    if (!result.allowed) return result;
  }
  return { allowed: true };
}

async function applyEmailRateLimit(email, consume) {
  return consume(`website:submission:email:${hashValue(email)}:day`, 2, 86400);
}

function sendRateLimitResponse(res, result) {
  res.setHeader('Retry-After', String(result.retryAfterSeconds));
  return res.status(429).json({
    success: false,
    code: 'SUBMISSION_RATE_LIMITED',
    message: 'Too many submissions. Please wait before trying again.'
  });
}

function createWebsiteSubmissionsRouter({
  supabase = defaultSupabase,
  isConnected = defaultIsConnected,
  consume = defaultConsume,
  log = logger,
  websitePublicUrl = process.env.WEBSITE_PUBLIC_URL || process.env.CLIENT_PORTAL_URL
} = {}) {
  const router = express.Router();
  const websiteOrigin = getWebsiteOrigin(websitePublicUrl);

  async function checkIpLimit(req, res) {
    const result = await applyIpRateLimits(req, consume);
    if (!result.allowed) {
      sendRateLimitResponse(res, result);
      return false;
    }
    return true;
  }

  async function checkEmailLimit(email, res) {
    const result = await applyEmailRateLimit(email, consume);
    if (!result.allowed) {
      sendRateLimitResponse(res, result);
      return false;
    }
    return true;
  }

  function unavailable(res) {
    return res.status(503).json({
      success: false,
      message: 'The submission service is temporarily unavailable. Please try again shortly.'
    });
  }

  function handleUnexpectedError(res, error, action) {
    if (error instanceof RateLimiterUnavailableError || error?.code === 'RATE_LIMITER_UNAVAILABLE') {
      return unavailable(res);
    }
    log.error('WEBSITE', `${action} failed`, { code: error?.code || 'UNKNOWN' });
    return unavailable(res);
  }

  async function isEmailVerified(email) {
    const { data, error } = await supabase.from('website_verified_emails')
      .select('email')
      .eq('email', email)
      .maybeSingle();
    if (error) throw error;
    return Boolean(data);
  }

  async function updateWaitlistVerification(email) {
    const { error } = await supabase.from('website_waitlist')
      .update({ email_verified_at: new Date().toISOString() })
      .eq('email', email)
      .is('email_verified_at', null);
    if (error) throw error;
  }

  async function requestEmailVerification(email, purpose, surveyPayload) {
    const token = crypto.randomBytes(32).toString('base64url');
    const tokenHash = crypto.createHash('sha256').update(token).digest('hex');
    const { data, error } = await supabase.rpc('request_website_email_verification', {
      p_email: email,
      p_purpose: purpose,
      p_token_hash: tokenHash,
      p_expires_at: new Date(Date.now() + VERIFICATION_TOKEN_TTL_MS).toISOString(),
      p_verification_url_ciphertext: encryptVerificationUrl(`${websiteOrigin}/verify-email#token=${token}`),
      p_survey_payload: surveyPayload || null
    });
    if (error) throw error;
    return data;
  }

  router.post('/waitlist', async (req, res) => {
    if (!isConnected || !supabase || !websiteOrigin) return unavailable(res);

    try {
      if (!await checkIpLimit(req, res)) return;
      const submission = normalizeWaitlistSubmission(req.body);
      if (!submission) {
        return res.status(400).json({
          success: false,
          message: 'Check your name, email, country, and consent, then try again.'
        });
      }
      if (!await checkEmailLimit(submission.email, res)) return;

      const { data: inserted, error } = await supabase.rpc('join_website_waitlist', {
        p_email: submission.email,
        p_consent: true,
        p_name: submission.name,
        p_country: submission.country
      });
      if (error) {
        if (INPUT_ERROR_CODES.has(String(error.code))) {
          return res.status(400).json({ success: false, message: 'Check your submission details and try again.' });
        }
        return handleUnexpectedError(res, error, 'Waitlist submission');
      }
      if (typeof inserted !== 'boolean') return unavailable(res);

      if (await isEmailVerified(submission.email)) {
        await updateWaitlistVerification(submission.email);
        return res.status(202).json({
          success: true,
          verificationRequired: true
        });
      }

      const verification = await requestEmailVerification(submission.email, 'waitlist');
      if (verification === 'already_verified') {
        await updateWaitlistVerification(submission.email);
        return res.status(202).json({
          success: true,
          verificationRequired: true
        });
      }
      if (verification !== 'verification_sent') return unavailable(res);
      return res.status(202).json({
        success: true,
        verificationRequired: true
      });
    } catch (error) {
      return handleUnexpectedError(res, error, 'Waitlist submission');
    }
  });

  router.post('/research', async (req, res) => {
    if (!isConnected || !supabase || !websiteOrigin) return unavailable(res);

    try {
      if (!await checkIpLimit(req, res)) return;
      const submission = normalizeSurveySubmission(req.body);
      if (!submission) {
        return res.status(400).json({
          success: false,
          message: 'Enter a valid email address and consent to product research before submitting.'
        });
      }
      if (!await checkEmailLimit(submission.email, res)) return;

      if (!await isEmailVerified(submission.email)) {
        const verification = await requestEmailVerification(submission.email, 'research', submission);
        if (verification === 'verification_sent') {
          return res.status(202).json({ success: true, verificationRequired: true });
        }
        if (verification !== 'already_verified') return unavailable(res);
      }

      const { error } = await supabase.from('validation_survey').insert(submission);
      if (error?.code === '23505') {
        return res.status(202).json({ success: true, verificationRequired: true });
      }
      if (error) {
        if (INPUT_ERROR_CODES.has(String(error.code))) {
          return res.status(400).json({ success: false, message: 'Check your responses and try again.' });
        }
        return handleUnexpectedError(res, error, 'Research survey submission');
      }
      return res.status(202).json({ success: true, verificationRequired: true });
    } catch (error) {
      return handleUnexpectedError(res, error, 'Research survey submission');
    }
  });

  router.post('/verify-email', async (req, res) => {
    if (!isConnected || !supabase) return unavailable(res);

    try {
      if (!await checkIpLimit(req, res)) return;
      const token = isRecord(req.body) && typeof req.body.token === 'string' ? req.body.token : '';
      if (!/^[A-Za-z0-9_-]{43}$/.test(token)) {
        return res.status(400).json({ success: false, message: 'This verification link is invalid or has expired.' });
      }

      const tokenHash = crypto.createHash('sha256').update(token).digest('hex');
      const { data: verified, error } = await supabase.rpc('confirm_website_email', {
        p_token_hash: tokenHash
      });
      if (error) return handleUnexpectedError(res, error, 'Email verification');
      if (verified !== true) {
        return res.status(400).json({ success: false, message: 'This verification link is invalid or has expired.' });
      }
      return res.status(200).json({ success: true });
    } catch (error) {
      return handleUnexpectedError(res, error, 'Email verification');
    }
  });

  return router;
}

const router = createWebsiteSubmissionsRouter();
router.createWebsiteSubmissionsRouter = createWebsiteSubmissionsRouter;
router.normalizeWaitlistSubmission = normalizeWaitlistSubmission;
router.normalizeSurveySubmission = normalizeSurveySubmission;
module.exports = router;
