const crypto = require('node:crypto');
const express = require('express');
const {
  supabase: defaultSupabase,
  isConnected: defaultIsConnected,
  SUPABASE_SERVER_KEY
} = require('../db/supabase');
const { consume: defaultConsume, RateLimiterUnavailableError } = require('../lib/rateLimiter');
const logger = require('../lib/logger');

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
const HASH_SECRET = SUPABASE_SERVER_KEY || 'orvexa-website-submissions';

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
    if (Object.prototype.hasOwnProperty.call(body, field)) submission[field] = body[field];
  }
  return submission;
}

function hashValue(value) {
  return crypto.createHmac('sha256', HASH_SECRET).update(value).digest('hex');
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
  log = logger
} = {}) {
  const router = express.Router();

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

  router.post('/waitlist', async (req, res) => {
    if (!isConnected || !supabase) return unavailable(res);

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
      return res.status(inserted ? 201 : 200).json({ success: true, alreadyJoined: !inserted });
    } catch (error) {
      return handleUnexpectedError(res, error, 'Waitlist submission');
    }
  });

  router.post('/research', async (req, res) => {
    if (!isConnected || !supabase) return unavailable(res);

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

      const { error } = await supabase.from('validation_survey').insert(submission);
      if (error?.code === '23505') {
        return res.status(409).json({
          success: false,
          code: 'SURVEY_ALREADY_SUBMITTED',
          message: 'A response has already been saved for this email address.'
        });
      }
      if (error) {
        if (INPUT_ERROR_CODES.has(String(error.code))) {
          return res.status(400).json({ success: false, message: 'Check your responses and try again.' });
        }
        return handleUnexpectedError(res, error, 'Research survey submission');
      }
      return res.status(201).json({ success: true });
    } catch (error) {
      return handleUnexpectedError(res, error, 'Research survey submission');
    }
  });

  return router;
}

const router = createWebsiteSubmissionsRouter();
router.createWebsiteSubmissionsRouter = createWebsiteSubmissionsRouter;
router.normalizeWaitlistSubmission = normalizeWaitlistSubmission;
router.normalizeSurveySubmission = normalizeSurveySubmission;
module.exports = router;
