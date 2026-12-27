const { supabase, isConnected } = require('../db/supabase');

const CHAT_LIMITS = Object.freeze({
  minute: { limit: 20, windowSeconds: 60 },
  day: { limit: 500, windowSeconds: 86400 },
});

class RateLimiterUnavailableError extends Error {
  constructor() {
    super('AI request protection is temporarily unavailable. Please try again shortly.');
    this.status = 503;
    this.code = 'RATE_LIMITER_UNAVAILABLE';
  }
}

async function consume(bucketKey, limit, windowSeconds) {
  if (!isConnected || !supabase) throw new RateLimiterUnavailableError();

  const { data: result, error } = await supabase.rpc('consume_api_rate_limit', {
    p_bucket_key: bucketKey,
    p_limit: limit,
    p_window_seconds: windowSeconds,
  });
  if (error) {
    console.error('[RateLimit] Counter unavailable; refusing the request without retry:', error.code || 'unknown error');
    throw new RateLimiterUnavailableError();
  }

  const counter = Array.isArray(result) ? result[0] : result;
  if (!counter || typeof counter.allowed !== 'boolean') {
    console.error('[RateLimit] Counter returned an invalid result.');
    throw new RateLimiterUnavailableError();
  }

  return {
    allowed: counter.allowed,
    retryAfterSeconds: Math.max(1, Number(counter.retry_after_seconds) || windowSeconds),
  };
}

/**
 * Enforce minute + day chat rate limits in a single database round-trip via
 * consume_api_rate_limits_batch, falling back to sequential consume_api_rate_limit
 * only if the batch RPC is not yet installed (PGRST202).
 */
async function enforceChatRateLimit(userId) {
  if (!isConnected || !supabase) throw new RateLimiterUnavailableError();

  const checks = [
    {
      bucket_key: `ai:chat:user:${userId}:minute`,
      limit: CHAT_LIMITS.minute.limit,
      window_seconds: CHAT_LIMITS.minute.windowSeconds,
    },
    {
      bucket_key: `ai:chat:user:${userId}:day`,
      limit: CHAT_LIMITS.day.limit,
      window_seconds: CHAT_LIMITS.day.windowSeconds,
    },
  ];

  const { data: batchRows, error } = await supabase.rpc('consume_api_rate_limits_batch', {
    p_checks: checks,
  });

  if (error) {
    if (error.code === 'PGRST202') {
      const minute = await consume(checks[0].bucket_key, checks[0].limit, checks[0].window_seconds);
      if (!minute.allowed) return minute;
      return consume(checks[1].bucket_key, checks[1].limit, checks[1].window_seconds);
    }
    console.error('[RateLimit] Batch counter unavailable; refusing request without retry:', error.code || 'unknown error');
    throw new RateLimiterUnavailableError();
  }

  if (!Array.isArray(batchRows) || batchRows.length === 0) {
    console.error('[RateLimit] Batch counter returned an invalid result.');
    throw new RateLimiterUnavailableError();
  }

  for (const row of batchRows) {
    if (typeof row?.allowed !== 'boolean') {
      console.error('[RateLimit] Batch counter row is invalid.');
      throw new RateLimiterUnavailableError();
    }
    if (!row.allowed) {
      return {
        allowed: false,
        retryAfterSeconds: Math.max(1, Number(row.retry_after_seconds) || 60),
      };
    }
  }

  const lastRow = batchRows[batchRows.length - 1];
  return {
    allowed: true,
    retryAfterSeconds: Math.max(1, Number(lastRow?.retry_after_seconds) || CHAT_LIMITS.day.windowSeconds),
  };
}

module.exports = { consume, enforceChatRateLimit, RateLimiterUnavailableError };
