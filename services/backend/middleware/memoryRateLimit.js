const DEFAULT_MAX_KEYS = 10_000;

function createMemoryRateLimit({
  windowMs = 60_000,
  max = 20,
  maxKeys = DEFAULT_MAX_KEYS,
  keyPrefix = 'rl',
  message = 'Too many requests. Please try again shortly.',
  now = Date.now,
} = {}) {
  const buckets = new Map();

  function prune(currentTime) {
    for (const [key, entry] of buckets) {
      if (currentTime >= entry.resetAt) buckets.delete(key);
    }
    if (buckets.size >= maxKeys) {
      const oldestKey = buckets.keys().next().value;
      if (oldestKey) buckets.delete(oldestKey);
    }
  }

  return function memoryRateLimit(req, res, next) {
    const currentTime = now();
    const clientIp = req.ip || req.socket?.remoteAddress || 'unknown';
    const key = `${keyPrefix}:${clientIp}`;

    let entry = buckets.get(key);
    if (!entry || currentTime >= entry.resetAt) {
      if (buckets.size >= maxKeys) prune(currentTime);
      entry = { count: 0, resetAt: currentTime + windowMs };
      buckets.set(key, entry);
    }

    entry.count += 1;
    if (entry.count > max) {
      const retryAfterSeconds = Math.max(1, Math.ceil((entry.resetAt - currentTime) / 1000));
      res.setHeader('Retry-After', String(retryAfterSeconds));
      return res.status(429).json({
        success: false,
        message,
        retryAfterSeconds,
      });
    }

    return next();
  };
}

module.exports = { createMemoryRateLimit };
