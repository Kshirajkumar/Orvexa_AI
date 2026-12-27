const crypto = require('node:crypto');
const {
  supabase,
  isConnected,
  isAuthCircuitOpen,
  getAuthRetryAfterSeconds,
} = require('../db/supabase');
const { isClientAccount } = require('../lib/accountRoles');
const logger = require('../lib/logger');

const PORTAL_AUTH_CACHE_TTL_MS = 15_000;
const PORTAL_AUTH_CACHE_MAX_ENTRIES = 1_000;
const portalAuthCache = new Map();

function hashToken(token) {
  return crypto.createHash('sha256').update(token).digest('hex');
}

function isPortalCacheEnabled() {
  return process.env.DISABLE_PORTAL_AUTH_CACHE !== 'true'
    && process.env.NODE_ENV !== 'test'
    && !process.env.NODE_TEST_CONTEXT;
}

function getCachedPortalSession(tokenKey) {
  if (!isPortalCacheEnabled()) return null;
  const entry = portalAuthCache.get(tokenKey);
  if (!entry) return null;
  if (Date.now() >= entry.expiresAt) {
    portalAuthCache.delete(tokenKey);
    return null;
  }
  portalAuthCache.delete(tokenKey);
  portalAuthCache.set(tokenKey, entry);
  return entry;
}

function setCachedPortalSession(tokenKey, user, client) {
  if (!isPortalCacheEnabled()) return;
  if (portalAuthCache.size >= PORTAL_AUTH_CACHE_MAX_ENTRIES) {
    const oldestKey = portalAuthCache.keys().next().value;
    if (oldestKey) portalAuthCache.delete(oldestKey);
  }
  portalAuthCache.set(tokenKey, {
    user,
    client,
    expiresAt: Date.now() + PORTAL_AUTH_CACHE_TTL_MS,
  });
}

function invalidateClientPortalAuthForClient(clientId) {
  const id = String(clientId || '').trim();
  if (!id) return;
  for (const [key, entry] of portalAuthCache) {
    if (String(entry?.client?.id || '') === id) {
      portalAuthCache.delete(key);
    }
  }
}

function clearClientPortalAuthCache() {
  portalAuthCache.clear();
}

async function requireClientPortalAuth(req, res, next) {
  if (!isConnected || !supabase) {
    return res.status(503).json({
      success: false,
      message: 'The client portal is temporarily unavailable.'
    });
  }

  const authorization = req.headers.authorization || '';
  if (!authorization.startsWith('Bearer ')) {
    return res.status(401).json({ success: false, message: 'Sign in to access the client portal.' });
  }

  const token = authorization.slice('Bearer '.length).trim();
  if (!token) {
    return res.status(401).json({ success: false, message: 'Sign in to access the client portal.' });
  }

  const tokenKey = hashToken(token);
  const cached = getCachedPortalSession(tokenKey);
  if (cached) {
    req.portalUser = cached.user;
    req.portalClient = cached.client;
    req.accessToken = token;
    return next();
  }

  if (isAuthCircuitOpen()) {
    const retryAfter = getAuthRetryAfterSeconds() || 30;
    res.setHeader('Retry-After', String(retryAfter));
    return res.status(503).json({
      success: false,
      message: 'Portal authentication is temporarily unavailable. Please try again shortly.'
    });
  }

  try {
    const { data: authData, error: authError } = await supabase.auth.getUser(token);
    const user = authData?.user;
    if (authError?.status === 503 || authError?.code === 'AUTH_CIRCUIT_OPEN') {
      const retryAfter = getAuthRetryAfterSeconds() || 30;
      res.setHeader('Retry-After', String(retryAfter));
      return res.status(503).json({
        success: false,
        message: 'Portal authentication is temporarily unavailable. Please try again shortly.'
      });
    }
    if (authError || !user) {
      return res.status(401).json({ success: false, message: 'Your portal session is invalid or has expired.' });
    }
    if (!isClientAccount(user)) {
      return res.status(403).json({ success: false, message: 'This account is not a client portal account.' });
    }
    const { data: access, error: accessError } = await supabase
      .from('client_portal_access')
      .select('client_id, invited_email, user_id, active, access_status')
      .eq('user_id', user.id)
      .maybeSingle();
    if (accessError) throw accessError;

    if (!access) {
      return res.status(403).json({
        success: false,
        code: 'portal_access_revoked',
        message: 'Your client portal access is no longer active. Your practice may have revoked access. You have been signed out; contact your CA if you need access again.'
      });
    }

    const { data: clientRecord, error: clientError } = await supabase
      .from('clients')
      .select('id, name, email, user_id, status, deletion_requested_at')
      .eq('id', access.client_id)
      .maybeSingle();
    if (clientError) throw clientError;
    if (clientRecord?.deletion_requested_at) {
      return res.status(403).json({
        success: false,
        code: 'client_deleted',
        message: 'This client portal has been permanently closed. You have been signed out; contact your CA if you need assistance.'
      });
    }
    if (access.access_status === 'paused' || access.active !== true) {
      return res.status(403).json({
        success: false,
        code: access.access_status === 'paused' ? 'portal_access_paused' : 'portal_access_revoked',
        message: access.access_status === 'paused'
          ? 'Your client portal access is temporarily paused by your practice. You have been signed out; contact your CA when you need access restored.'
          : 'Your client portal access is no longer active. Your practice may have revoked access. You have been signed out; contact your CA if you need access again.'
      });
    }
    if (String(user.email || '').trim().toLowerCase() !== String(access.invited_email || '').trim().toLowerCase()) {
      return res.status(403).json({ success: false, code: 'portal_access_revoked', message: 'Your client portal email no longer matches the practice record. You have been signed out; contact your CA.' });
    }

    const client = clientRecord && clientRecord.status === 'Active' ? clientRecord : null;
    if (!client) {
      return res.status(403).json({
        success: false,
        code: 'portal_access_revoked',
        message: 'This client portal is no longer active. You have been signed out; contact your CA if you need access again.'
      });
    }
    if (String(client.email || '').trim().toLowerCase() !== String(access.invited_email || '').trim().toLowerCase()) {
      return res.status(403).json({ success: false, code: 'portal_access_revoked', message: 'The portal email on file has changed. You have been signed out; contact your CA for updated access.' });
    }

    setCachedPortalSession(tokenKey, user, client);
    req.portalUser = user;
    req.portalClient = client;
    req.accessToken = token;
    return next();
  } catch (error) {
    logger.error('PORTAL_AUTH', 'client portal authentication failed', { error: error?.message });
    return res.status(503).json({ success: false, message: 'Portal access could not be verified. Please try again shortly.' });
  }
}

module.exports = {
  requireClientPortalAuth,
  invalidateClientPortalAuthForClient,
  clearClientPortalAuthCache,
};
