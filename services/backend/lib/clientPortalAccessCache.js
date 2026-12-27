const crypto = require('node:crypto');

const PORTAL_ACCESS_CACHE_LIMIT = 200;

/** @type {Map<string, { data: object, version: string, cachedAt: number }>} */
const portalAccessCache = new Map();
/** @type {Map<string, number>} */
const portalAccessVersions = new Map();

function normalizeCacheKey(clientId) {
  return String(clientId || '').trim();
}

function computePortalAccessVersion(payload) {
  const canonical = JSON.stringify({
    enabled: Boolean(payload.enabled),
    linked: Boolean(payload.linked),
    status: payload.status || 'not_started',
    email: payload.email || null,
    createdAt: payload.createdAt || null,
    updatedAt: payload.updatedAt || null,
    portalLink: payload.portalLink || null,
    invitation: payload.invitation
      ? {
          status: payload.invitation.status || null,
          link: payload.invitation.link || null,
          expiresAt: payload.invitation.expiresAt || null,
        }
      : null,
    telegramLinked: Boolean(payload.telegramLinked),
    warning: payload.warning || null,
  });
  return crypto.createHash('sha256').update(canonical).digest('hex').slice(0, 24);
}

function isInviteExpired(entry) {
  if (!entry?.data || entry.data.status !== 'invitation_pending') return false;
  const expiresAt = entry.data.invitation?.expiresAt;
  if (!expiresAt) return false;
  const timestamp = Date.parse(expiresAt);
  return Number.isFinite(timestamp) && timestamp <= Date.now();
}

function getPortalAccessVersion(clientId) {
  const key = normalizeCacheKey(clientId);
  if (!key) return 0;
  return portalAccessVersions.get(key) || 0;
}

function getCachedPortalAccess(clientId) {
  const key = normalizeCacheKey(clientId);
  if (!key) return null;
  const entry = portalAccessCache.get(key);
  if (!entry) return null;
  if (isInviteExpired(entry)) {
    portalAccessCache.delete(key);
    return null;
  }
  // Refresh LRU position
  portalAccessCache.delete(key);
  portalAccessCache.set(key, entry);
  return entry;
}

function storeCachedPortalAccess(clientId, payload, expectedVersion) {
  const key = normalizeCacheKey(clientId);
  if (!key) return null;
  const currentVersion = portalAccessVersions.get(key) || 0;
  if (typeof expectedVersion === 'number' && currentVersion !== expectedVersion) {
    // A mutation happened while this read was in flight — do not cache stale data.
    return null;
  }
  const version = computePortalAccessVersion(payload);
  const entry = {
    data: { ...payload, version },
    version,
    cachedAt: Date.now(),
  };
  if (!portalAccessCache.has(key) && portalAccessCache.size >= PORTAL_ACCESS_CACHE_LIMIT) {
    portalAccessCache.delete(portalAccessCache.keys().next().value);
  }
  portalAccessCache.delete(key);
  portalAccessCache.set(key, entry);
  return entry;
}

function invalidateClientPortalAccessCache(clientId) {
  const key = normalizeCacheKey(clientId);
  if (!key) return;
  portalAccessCache.delete(key);
  portalAccessVersions.set(key, (portalAccessVersions.get(key) || 0) + 1);
  if (portalAccessVersions.size > PORTAL_ACCESS_CACHE_LIMIT * 4) {
    portalAccessVersions.delete(portalAccessVersions.keys().next().value);
  }
}

function clearClientPortalAccessCache() {
  portalAccessCache.clear();
  portalAccessVersions.clear();
}

module.exports = {
  PORTAL_ACCESS_CACHE_LIMIT,
  computePortalAccessVersion,
  getPortalAccessVersion,
  getCachedPortalAccess,
  storeCachedPortalAccess,
  invalidateClientPortalAccessCache,
  clearClientPortalAccessCache,
};
