const crypto = require('node:crypto');
const {
  supabase,
  isConnected,
  isAuthCircuitOpen,
  getAuthRetryAfterSeconds,
} = require('../db/supabase');
const { isClientAccount } = require('../lib/accountRoles');
const logger = require('../lib/logger');

const AUTH_CACHE_TTL_MS = 30_000;
const AUTH_CACHE_MAX_ENTRIES = 2_000;
const REVOCATION_MAX_ENTRIES = 5_000;
const JWKS_CACHE_TTL_MS = 10 * 60_000;
const JWKS_REFRESH_COOLDOWN_MS = 30_000;
const JWKS_FETCH_TIMEOUT_MS = 5_000;

const authTokenCache = new Map();
const revokedTokenHashes = new Map(); // tokenHash -> expiresAtMs

let jwksCache = null; // { keysByKid: Map<string, KeyObject>, fetchedAt: number, issuer: string }
let jwksInFlight = null;
let jwksLastAttemptAt = 0;

function hashToken(token) {
  return crypto.createHash('sha256').update(token).digest('hex');
}

function decodeJwtParts(token) {
  if (typeof token !== 'string') return null;
  const parts = token.split('.');
  if (parts.length !== 3) return null;
  try {
    const header = JSON.parse(Buffer.from(parts[0], 'base64url').toString('utf8'));
    const payload = JSON.parse(Buffer.from(parts[1], 'base64url').toString('utf8'));
    const signature = Buffer.from(parts[2], 'base64url');
    const signingInput = Buffer.from(`${parts[0]}.${parts[1]}`, 'utf8');
    if (!header || typeof header !== 'object' || !payload || typeof payload !== 'object') {
      return null;
    }
    return { header, payload, signature, signingInput };
  } catch {
    return null;
  }
}

function getJwtExpiryMs(token) {
  const decoded = decodeJwtParts(token);
  return typeof decoded?.payload?.exp === 'number' ? decoded.payload.exp * 1000 : null;
}

function isAuthCacheEnabled() {
  return process.env.DISABLE_AUTH_CACHE !== 'true'
    && process.env.NODE_ENV !== 'test'
    && !process.env.NODE_TEST_CONTEXT;
}

function isLocalJwtVerificationEnabled() {
  if (process.env.DISABLE_LOCAL_JWT_VERIFY === 'true') return false;
  if (process.env.NODE_ENV === 'test' || process.env.NODE_TEST_CONTEXT) {
    return process.env.ENABLE_LOCAL_JWT_VERIFY_IN_TEST === 'true';
  }
  return true;
}

function pruneRevokedTokens(now = Date.now()) {
  for (const [key, expiresAt] of revokedTokenHashes) {
    if (now >= expiresAt) revokedTokenHashes.delete(key);
  }
}

function isTokenRevoked(tokenKey, now = Date.now()) {
  const expiresAt = revokedTokenHashes.get(tokenKey);
  if (!expiresAt) return false;
  if (now >= expiresAt) {
    revokedTokenHashes.delete(tokenKey);
    return false;
  }
  return true;
}

function revokeToken(token) {
  if (!token) return;
  const tokenKey = hashToken(token);
  authTokenCache.delete(tokenKey);
  const jwtExpiryMs = getJwtExpiryMs(token);
  const expiresAt = jwtExpiryMs && jwtExpiryMs > Date.now()
    ? jwtExpiryMs
    : Date.now() + 60 * 60_000;
  if (revokedTokenHashes.size >= REVOCATION_MAX_ENTRIES) {
    pruneRevokedTokens();
    if (revokedTokenHashes.size >= REVOCATION_MAX_ENTRIES) {
      const oldestKey = revokedTokenHashes.keys().next().value;
      if (oldestKey) revokedTokenHashes.delete(oldestKey);
    }
  }
  revokedTokenHashes.set(tokenKey, expiresAt);
}

function getCachedUser(tokenKey) {
  if (!isAuthCacheEnabled()) return null;
  const entry = authTokenCache.get(tokenKey);
  if (!entry) return null;
  if (Date.now() >= entry.expiresAt) {
    authTokenCache.delete(tokenKey);
    return null;
  }
  authTokenCache.delete(tokenKey);
  authTokenCache.set(tokenKey, entry);
  return entry.user;
}

function setCachedUser(tokenKey, token, user) {
  if (!isAuthCacheEnabled()) return;
  const jwtExpiryMs = getJwtExpiryMs(token);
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
  revokeToken(token);
}

function clearAuthTokenCache() {
  authTokenCache.clear();
  revokedTokenHashes.clear();
}

function clearJwksCache() {
  jwksCache = null;
  jwksInFlight = null;
  jwksLastAttemptAt = 0;
}

function getExpectedIssuer() {
  const baseUrl = String(process.env.SUPABASE_URL || '').trim().replace(/\/+$/, '');
  return baseUrl ? `${baseUrl}/auth/v1` : '';
}

function buildUserFromClaims(payload) {
  return {
    id: payload.sub,
    email: payload.email || null,
    phone: payload.phone || null,
    role: payload.role || 'authenticated',
    aud: payload.aud || 'authenticated',
    app_metadata: payload.app_metadata && typeof payload.app_metadata === 'object' ? payload.app_metadata : {},
    user_metadata: payload.user_metadata && typeof payload.user_metadata === 'object' ? payload.user_metadata : {},
    session_id: payload.session_id || null,
    verified_locally: true,
  };
}

function validateJwtClaims(payload, expectedIssuer, nowSec = Math.floor(Date.now() / 1000)) {
  if (!payload.sub || typeof payload.sub !== 'string') return { ok: false, reason: 'missing_sub' };
  if (typeof payload.exp !== 'number' || nowSec >= payload.exp) return { ok: false, reason: 'expired' };
  if (typeof payload.nbf === 'number' && nowSec < payload.nbf - 5) return { ok: false, reason: 'not_yet_valid' };
  if (typeof payload.iat === 'number' && payload.iat > nowSec + 300) return { ok: false, reason: 'issued_in_future' };
  if (expectedIssuer && payload.iss !== expectedIssuer) return { ok: false, reason: 'bad_issuer' };
  const aud = payload.aud;
  const audValid = aud === 'authenticated' || (Array.isArray(aud) && aud.includes('authenticated'));
  if (!audValid) return { ok: false, reason: 'bad_audience' };
  return { ok: true };
}

async function fetchJwksKeys({ forceRefresh = false, fetchImpl = globalThis.fetch, issuer = getExpectedIssuer() } = {}) {
  if (!issuer) return null;

  const now = Date.now();
  if (!forceRefresh && jwksCache && jwksCache.issuer === issuer && now - jwksCache.fetchedAt < JWKS_CACHE_TTL_MS) {
    return jwksCache.keysByKid;
  }
  if (forceRefresh && now - jwksLastAttemptAt < JWKS_REFRESH_COOLDOWN_MS && jwksCache?.issuer === issuer) {
    return jwksCache.keysByKid;
  }
  if (jwksInFlight) return jwksInFlight;
  if (isAuthCircuitOpen()) return jwksCache?.issuer === issuer ? jwksCache.keysByKid : null;

  jwksLastAttemptAt = now;
  const jwksUrl = `${issuer}/.well-known/jwks.json`;

  jwksInFlight = (async () => {
    try {
      const response = await fetchImpl(jwksUrl, {
        method: 'GET',
        headers: { Accept: 'application/json' },
        signal: AbortSignal.timeout(JWKS_FETCH_TIMEOUT_MS),
      });
      if (!response.ok) {
        logger.warn('AUTH', 'JWKS fetch returned non-2xx status', { status: response.status });
        return jwksCache?.issuer === issuer ? jwksCache.keysByKid : null;
      }
      const body = await response.json();
      const keys = Array.isArray(body?.keys) ? body.keys : [];
      const keysByKid = new Map();
      for (const jwk of keys) {
        if (!jwk || typeof jwk !== 'object' || !jwk.kid) continue;
        try {
          const publicKey = crypto.createPublicKey({ key: jwk, format: 'jwk' });
          keysByKid.set(jwk.kid, publicKey);
        } catch {
          // Skip unsupported JWK entries without failing the whole keyset.
        }
      }
      if (keysByKid.size > 0) {
        jwksCache = { keysByKid, fetchedAt: Date.now(), issuer };
        return keysByKid;
      }
      return jwksCache?.issuer === issuer ? jwksCache.keysByKid : null;
    } catch (error) {
      logger.warn('AUTH', 'JWKS fetch failed; falling back if available', { error: error?.message });
      return jwksCache?.issuer === issuer ? jwksCache.keysByKid : null;
    } finally {
      jwksInFlight = null;
    }
  })();

  return jwksInFlight;
}

function verifySignatureWithKey(alg, signingInput, signature, publicKey) {
  if (alg === 'RS256') {
    return crypto.verify('sha256', signingInput, publicKey, signature);
  }
  if (alg === 'ES256') {
    return crypto.verify('sha256', signingInput, { key: publicKey, dsaEncoding: 'ieee-p1363' }, signature);
  }
  return false;
}

/**
 * Verify a Supabase access token locally via JWKS (RS256/ES256) or an explicitly
 * configured HS256 secret (SUPABASE_JWT_SECRET). Never accepts alg: 'none'.
 * Returns { status: 'verified', user } | { status: 'invalid', reason } | { status: 'unavailable' }.
 */
async function verifyJwtLocally(token, { fetchImpl, nowSec, expectedIssuer = getExpectedIssuer(), jwtSecret = process.env.SUPABASE_JWT_SECRET } = {}) {
  const decoded = decodeJwtParts(token);
  if (!decoded) return { status: 'unavailable' };

  const { header, payload, signature, signingInput } = decoded;
  const alg = String(header.alg || '');
  if (!alg || alg.toLowerCase() === 'none') {
    return { status: 'invalid', reason: 'unsupported_alg' };
  }

  // Legacy HS256 projects: only verify locally when SUPABASE_JWT_SECRET is explicitly provided.
  if (alg === 'HS256') {
    if (!jwtSecret || typeof jwtSecret !== 'string') {
      return { status: 'unavailable' };
    }
    const expectedSig = crypto.createHmac('sha256', jwtSecret).update(signingInput).digest();
    if (signature.length !== expectedSig.length || !crypto.timingSafeEqual(signature, expectedSig)) {
      return { status: 'invalid', reason: 'bad_signature' };
    }
    const claimsCheck = validateJwtClaims(payload, expectedIssuer, nowSec);
    if (!claimsCheck.ok) return { status: 'invalid', reason: claimsCheck.reason };
    return { status: 'verified', user: buildUserFromClaims(payload) };
  }

  if (alg !== 'RS256' && alg !== 'ES256') {
    return { status: 'unavailable' };
  }

  const kid = header.kid;
  if (!kid || typeof kid !== 'string') {
    return { status: 'invalid', reason: 'missing_kid' };
  }

  let keysByKid = await fetchJwksKeys({ forceRefresh: false, fetchImpl, issuer: expectedIssuer });
  let publicKey = keysByKid?.get(kid);
  if (!publicKey) {
    keysByKid = await fetchJwksKeys({ forceRefresh: true, fetchImpl, issuer: expectedIssuer });
    publicKey = keysByKid?.get(kid);
  }
  if (!publicKey) {
    return { status: 'unavailable' };
  }

  let sigValid = false;
  try {
    sigValid = verifySignatureWithKey(alg, signingInput, signature, publicKey);
  } catch {
    sigValid = false;
  }
  if (!sigValid) {
    return { status: 'invalid', reason: 'bad_signature' };
  }

  const claimsCheck = validateJwtClaims(payload, expectedIssuer, nowSec);
  if (!claimsCheck.ok) return { status: 'invalid', reason: claimsCheck.reason };

  return { status: 'verified', user: buildUserFromClaims(payload) };
}

function sendAuthUnavailable(res) {
  const retryAfter = getAuthRetryAfterSeconds() || 30;
  res.setHeader('Retry-After', String(retryAfter));
  return res.status(503).json({
    success: false,
    message: 'Authentication verification is temporarily unavailable. Please retry shortly.',
  });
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
  if (isTokenRevoked(tokenKey)) {
    return res.status(401).json({ success: false, message: 'Session is invalid or has expired.' });
  }

  let user = null;
  try {
    user = getCachedUser(tokenKey);
  } catch {
    user = null;
  }

  // Primary path: verify JWT locally against Supabase JWKS so Auth/GoTrue
  // outages do not take down every authenticated backend route.
  if (!user && isLocalJwtVerificationEnabled()) {
    const localResult = await verifyJwtLocally(token);
    if (localResult.status === 'verified') {
      user = localResult.user;
      try {
        setCachedUser(tokenKey, token, user);
      } catch {
        // Cache write failure must never fail authentication.
      }
    } else if (localResult.status === 'invalid') {
      return res.status(401).json({ success: false, message: 'Session is invalid or has expired.' });
    }
  }

  // Fallback to authoritative Supabase Auth verification when local JWT
  // verification is unavailable (e.g., non-JWT tokens, missing JWKS, test mode).
  if (!user) {
    if (isAuthCircuitOpen()) {
      return sendAuthUnavailable(res);
    }
    let authResult;
    try {
      authResult = await supabase.auth.getUser(token);
    } catch {
      return sendAuthUnavailable(res);
    }
    const { data, error } = authResult || {};
    if (error) {
      if (error.status === 503 || error.code === 'AUTH_CIRCUIT_OPEN') {
        return sendAuthUnavailable(res);
      }
      return res.status(401).json({ success: false, message: 'Session is invalid or has expired.' });
    }
    if (!data?.user) {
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

module.exports = {
  requireAuth,
  invalidateAuthTokenCache,
  revokeToken,
  clearAuthTokenCache,
  clearJwksCache,
  verifyJwtLocally,
};
