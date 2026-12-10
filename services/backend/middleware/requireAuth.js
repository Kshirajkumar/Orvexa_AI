const crypto = require('node:crypto');
const { supabase, isConnected } = require('../db/supabase');
const { isClientAccount } = require('../lib/accountRoles');

const AUTH_CACHE_TTL_MS = 5_000;
const AUTH_CACHE_MAX_ENTRIES = 2_000;
const authTokenCache = new Map();

function hashToken(token) {
  return crypto.createHash('sha256').update(token).digest('hex');
}

function getJwtExpiryMs(token) {
  try {
    const parts = token.split('.');
    if (parts.length !== 3) return null;
    const payload = JSON.parse(Buffer.from(parts[1], 'base64url').toString('utf8'));
    return typeof payload?.exp === 'number' ? payload.exp * 1000 : null;
  } catch {
    return null;
  }
}

function isAuthCacheEnabled() {
  return process.env.DISABLE_AUTH_CACHE !== 'true'
    && process.env.NODE_ENV !== 'test'
    && !process.env.NODE_TEST_CONTEXT;
}

function getCachedUser(tokenKey) {
  if (!isAuthCacheEnabled()) return null;
  const entry = authTokenCache.get(tokenKey);
  if (!entry) return null;
  if (Date.now() >= entry.expiresAt) {
    authTokenCache.delete(tokenKey);
    return null;
  }
  // Refresh LRU order
  authTokenCache.delete(tokenKey);
  authTokenCache.set(tokenKey, entry);
  return entry.user;
}

function setCachedUser(tokenKey, token, user) {
  if (!isAuthCacheEnabled()) return;
  const jwtExpiryMs = getJwtExpiryMs(token);
  // Only cache genuine JWTs with an exp claim; non-JWT tokens fall through to Supabase Auth.
  if (!jwtExpiryMs) return;
  const now = Date.now();
  const maxAllowedExpiry = Math.min(now + AUTH_CACHE_TTL_MS, jwtExpiryMs - 1_000);
  if (maxAllowedExpiry <= now) return;

  if (authTokenCache.size >= AUTH_CACHE_MAX_ENTRIES) {
    const oldestKey = authTokenCache.keys().next().value;
    if (oldestKey) authTokenCache.delete(oldestKey);
  }
  authTokenCache.set(tokenKey, { user, expiresAt: maxAllowedExpiry });
}

function invalidateAuthTokenCache(token) {
  if (!token) return;
  authTokenCache.delete(hashToken(token));
}

function clearAuthTokenCache() {
  authTokenCache.clear();
}

/** Validate the Supabase access token before any private API route runs. */
async function requireAuth(req, res, next) {
  if (!isConnected) {
    return res.status(503).json({
      success: false,
      message: 'Authentication is unavailable because Supabase is not configured.'
    });
  }

  const header = req.headers.authorization || '';
  if (!header.startsWith('Bearer ')) {
    return res.status(401).json({ success: false, message: 'Authentication is required.' });
  }

  const token = header.slice('Bearer '.length).trim();
  if (!token) {
    return res.status(401).json({ success: false, message: 'Authentication is required.' });
  }

  const tokenKey = hashToken(token);
  let user = null;
  try {
    user = getCachedUser(tokenKey);
  } catch {
    user = null;
  }

  // Fallback to authoritative Supabase Auth verification on cache miss or cache error.
  if (!user) {
    let authResult;
    try {
      authResult = await supabase.auth.getUser(token);
    } catch {
      return res.status(503).json({ success: false, message: 'Authentication verification failed. Please retry.' });
    }
    const { data, error } = authResult || {};
    if (error || !data?.user) {
      return res.status(401).json({ success: false, message: 'Session is invalid or has expired.' });
    }
    user = data.user;
    try {
      setCachedUser(tokenKey, token, user);
    } catch {
      // Cache write failure must never fail authentication.
    }
  }

  if (isClientAccount(user)) {
    return res.status(403).json({ success: false, message: 'Client portal accounts cannot access staff services.' });
  }

  req.user = user;
  req.accessToken = token;
  next();
}

module.exports = { requireAuth, invalidateAuthTokenCache, clearAuthTokenCache };
