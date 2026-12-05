const { supabase } = require('../db/supabase');

const OWNERSHIP_CACHE_TTL_MS = 30_000;
const OWNERSHIP_CACHE_MAX_USERS = 2_000;
const ownedClientsCache = new Map();

function invalidateOwnedClientIds(userId) {
  if (userId) ownedClientsCache.delete(userId);
}

function clearOwnedClientIdsCache() {
  ownedClientsCache.clear();
}

function isOwnershipCacheEnabled() {
  return process.env.DISABLE_OWNERSHIP_CACHE !== 'true'
    && process.env.NODE_ENV !== 'test'
    && !process.env.NODE_TEST_CONTEXT;
}

async function getOwnedClientIds(userId) {
  if (isOwnershipCacheEnabled() && userId) {
    try {
      const cached = ownedClientsCache.get(userId);
      if (cached && Date.now() < cached.expiresAt) {
        return [...cached.ids];
      }
      if (cached) ownedClientsCache.delete(userId);
    } catch {
      // Fall back to direct Supabase query if cache read fails.
    }
  }

  const { data, error } = await supabase
    .from('clients')
    .select('id')
    .eq('user_id', userId)
    .is('deletion_requested_at', null);
  if (error) throw error;
  const ids = (data || []).map(client => client.id);

  if (isOwnershipCacheEnabled() && userId) {
    try {
      if (ownedClientsCache.size >= OWNERSHIP_CACHE_MAX_USERS) {
        const oldestKey = ownedClientsCache.keys().next().value;
        if (oldestKey) ownedClientsCache.delete(oldestKey);
      }
      ownedClientsCache.set(userId, { ids: [...ids], expiresAt: Date.now() + OWNERSHIP_CACHE_TTL_MS });
    } catch {
      // Cache write failure must never fail the query.
    }
  }

  return ids;
}

async function assertOwnedClient(userId, clientId) {
  if (!clientId) return false;
  if (isOwnershipCacheEnabled() && userId) {
    try {
      const cached = ownedClientsCache.get(userId);
      if (cached && Date.now() < cached.expiresAt) {
        return cached.ids.includes(clientId);
      }
    } catch {
      // Fall back to direct Supabase query.
    }
  }

  const { data, error } = await supabase
    .from('clients')
    .select('id')
    .eq('id', clientId)
    .eq('user_id', userId)
    .is('deletion_requested_at', null)
    .maybeSingle();
  if (error) throw error;
  return Boolean(data);
}

module.exports = { getOwnedClientIds, assertOwnedClient, invalidateOwnedClientIds, clearOwnedClientIdsCache };