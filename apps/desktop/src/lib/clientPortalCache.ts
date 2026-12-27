import { fetchClientPortalAccessConditional, type ClientPortalAccess } from './api';

const CACHE_SCHEMA_VERSION = 1;
const CACHE_KEY_PREFIX = 'taxflow_portal_access_cache_v1:';
const MAX_ENTRIES_PER_USER = 100;

export interface CachedPortalAccessEntry {
  data: ClientPortalAccess;
  etag: string | null;
  cachedAt: number;
  lastCheckedAt: number;
  /** True when we know a local/server state change requires the next read to refetch. */
  dirty: boolean;
}

interface PersistedEnvelope {
  schemaVersion: number;
  entries: Record<string, CachedPortalAccessEntry>;
}

export interface PortalAccessLoadResult {
  data: ClientPortalAccess;
  source: 'cache' | 'network' | 'revalidated' | 'stale-fallback';
  revalidated: boolean;
  warning?: string;
}

const VALID_STATUSES = new Set<ClientPortalAccess['status']>([
  'account_created',
  'invitation_pending',
  'invitation_expired',
  'paused',
  'revoked',
  'pending',
  'not_started',
]);

type Listener = (entry: CachedPortalAccessEntry | null) => void;

/** Per-user in-memory cache: userId -> Map<clientId, CachedPortalAccessEntry> */
const memoryCache = new Map<string, Map<string, CachedPortalAccessEntry>>();
/** Tracks which userIds have already hydrated from localStorage. */
const hydratedUsers = new Set<string>();
/** In-flight network request deduplication keyed by `${userId}:${clientId}`. */
const inFlightRequests = new Map<string, Promise<PortalAccessLoadResult>>();
/** Monotonic generation counter per `${userId}:${clientId}` to drop stale in-flight responses. */
const mutationGenerations = new Map<string, number>();
/** Cross-component subscribers keyed by `${userId}:${clientId}`. */
const subscribers = new Map<string, Set<Listener>>();

function compositeKey(userId: string, clientId: string): string {
  return `${userId}:${clientId}`;
}

function storageKey(userId: string): string {
  return `${CACHE_KEY_PREFIX}${userId}`;
}

function bumpGeneration(userId: string, clientId: string): number {
  const key = compositeKey(userId, clientId);
  const next = (mutationGenerations.get(key) || 0) + 1;
  mutationGenerations.set(key, next);
  return next;
}

function getGeneration(userId: string, clientId: string): number {
  return mutationGenerations.get(compositeKey(userId, clientId)) || 0;
}

function isValidPortalAccess(value: unknown): value is ClientPortalAccess {
  if (!value || typeof value !== 'object') return false;
  const candidate = value as Record<string, unknown>;
  if (typeof candidate.enabled !== 'boolean') return false;
  if (typeof candidate.linked !== 'boolean') return false;
  if (typeof candidate.telegramLinked !== 'boolean') return false;
  if (candidate.email !== null && typeof candidate.email !== 'string') return false;
  if (candidate.createdAt !== null && typeof candidate.createdAt !== 'string') return false;
  if (candidate.portalLink !== null && typeof candidate.portalLink !== 'string') return false;
  if (typeof candidate.status !== 'string' || !VALID_STATUSES.has(candidate.status as ClientPortalAccess['status'])) {
    return false;
  }
  return true;
}

function isValidEntry(value: unknown): value is CachedPortalAccessEntry {
  if (!value || typeof value !== 'object') return false;
  const candidate = value as Record<string, unknown>;
  return (
    isValidPortalAccess(candidate.data)
    && (candidate.etag === null || typeof candidate.etag === 'string')
    && typeof candidate.cachedAt === 'number'
    && Number.isFinite(candidate.cachedAt)
    && typeof candidate.lastCheckedAt === 'number'
    && Number.isFinite(candidate.lastCheckedAt)
    && typeof candidate.dirty === 'boolean'
  );
}

function hasInvitationExpired(entry: CachedPortalAccessEntry): boolean {
  if (entry.data.status !== 'invitation_pending') return false;
  const expiresAt = entry.data.invitation?.expiresAt;
  if (!expiresAt) return false;
  const parsed = Date.parse(expiresAt);
  return Number.isFinite(parsed) && parsed <= Date.now();
}

function getUserMap(userId: string): Map<string, CachedPortalAccessEntry> {
  let map = memoryCache.get(userId);
  if (!map) {
    map = new Map();
    memoryCache.set(userId, map);
  }
  if (!hydratedUsers.has(userId)) {
    hydratedUsers.add(userId);
    try {
      const raw = localStorage.getItem(storageKey(userId));
      if (raw) {
        const parsed: unknown = JSON.parse(raw);
        if (
          parsed
          && typeof parsed === 'object'
          && (parsed as PersistedEnvelope).schemaVersion === CACHE_SCHEMA_VERSION
          && (parsed as PersistedEnvelope).entries
          && typeof (parsed as PersistedEnvelope).entries === 'object'
        ) {
          const entries = (parsed as PersistedEnvelope).entries;
          for (const [clientId, entry] of Object.entries(entries)) {
            if (isValidEntry(entry) && !entry.data.warning) {
              map.set(clientId, entry);
            }
          }
        } else {
          // Schema mismatch or corrupt envelope — drop safely.
          localStorage.removeItem(storageKey(userId));
        }
      }
    } catch {
      try {
        localStorage.removeItem(storageKey(userId));
      } catch {
        // Ignore storage cleanup failure in restricted contexts.
      }
    }
  }
  return map;
}

function evictOverflow(map: Map<string, CachedPortalAccessEntry>): void {
  if (map.size <= MAX_ENTRIES_PER_USER) return;
  const sorted = [...map.entries()].sort((a, b) => a[1].lastCheckedAt - b[1].lastCheckedAt);
  const toRemove = map.size - MAX_ENTRIES_PER_USER;
  for (let i = 0; i < toRemove; i += 1) {
    map.delete(sorted[i][0]);
  }
}

function persistUserMap(userId: string, map: Map<string, CachedPortalAccessEntry>): void {
  evictOverflow(map);
  const entries: Record<string, CachedPortalAccessEntry> = {};
  for (const [clientId, entry] of map.entries()) {
    // Do not persist transient backend warning states across app restarts.
    if (!entry.data.warning) {
      entries[clientId] = entry;
    }
  }
  const envelope: PersistedEnvelope = {
    schemaVersion: CACHE_SCHEMA_VERSION,
    entries,
  };
  try {
    localStorage.setItem(storageKey(userId), JSON.stringify(envelope));
  } catch {
    // QuotaExceededError or private mode: prune oldest half and retry once.
    try {
      const sorted = Object.entries(entries).sort((a, b) => a[1].lastCheckedAt - b[1].lastCheckedAt);
      const keep = Object.fromEntries(sorted.slice(Math.ceil(sorted.length / 2)));
      localStorage.setItem(storageKey(userId), JSON.stringify({
        schemaVersion: CACHE_SCHEMA_VERSION,
        entries: keep,
      }));
    } catch {
      // Keep working cleanly in memory even if storage is unavailable.
    }
  }
}

function notifySubscribers(userId: string, clientId: string, entry: CachedPortalAccessEntry | null): void {
  const listeners = subscribers.get(compositeKey(userId, clientId));
  if (!listeners) return;
  for (const listener of listeners) {
    try {
      listener(entry);
    } catch (error) {
      console.warn('[PortalCache] Subscriber error:', error);
    }
  }
}

/** Read the cached entry synchronously (0ms) for instant rendering. */
export function getCachedClientPortalAccess(
  userId: string | undefined,
  clientId: string | undefined,
): CachedPortalAccessEntry | null {
  if (!userId || !clientId) return null;
  const entry = getUserMap(userId).get(clientId);
  return entry || null;
}

/**
 * Returns true when a cached entry should run a background conditional check
 * (If-None-Match) to detect external client-side portal account creation.
 */
export function shouldRevalidateClientPortalAccess(entry: CachedPortalAccessEntry | null): boolean {
  if (!entry) return true;
  if (entry.dirty) return true;
  if (entry.data.warning) return true;
  if (hasInvitationExpired(entry)) return true;
  // While waiting for the client to open the link and create their portal account
  // on the website, perform a lightweight ETag check (304 Not Modified if unchanged).
  if (entry.data.status === 'invitation_pending' || entry.data.status === 'pending') {
    return true;
  }
  return false;
}

/** Store an authoritative API snapshot in the cache and notify all subscribers. */
export function setCachedClientPortalAccess(
  userId: string,
  clientId: string,
  data: ClientPortalAccess,
  etag?: string | null,
): CachedPortalAccessEntry {
  const now = Date.now();
  const entry: CachedPortalAccessEntry = {
    data,
    etag: etag ?? data.version ?? null,
    cachedAt: now,
    lastCheckedAt: now,
    dirty: false,
  };
  const map = getUserMap(userId);
  map.delete(clientId);
  map.set(clientId, entry);
  persistUserMap(userId, map);
  notifySubscribers(userId, clientId, entry);
  return entry;
}

/**
 * Mark a cached entry as dirty (invalidated) without wiping valid UI immediately,
 * and bump the mutation generation so any older in-flight GET is discarded.
 */
export function invalidateClientPortalAccessCache(
  userId: string | undefined,
  clientId: string,
  options: { remove?: boolean } = {},
): void {
  if (!userId || !clientId) return;
  bumpGeneration(userId, clientId);
  inFlightRequests.delete(compositeKey(userId, clientId));
  const map = getUserMap(userId);
  if (options.remove) {
    map.delete(clientId);
    persistUserMap(userId, map);
    notifySubscribers(userId, clientId, null);
    return;
  }
  const existing = map.get(clientId);
  if (existing) {
    const dirtyEntry: CachedPortalAccessEntry = { ...existing, dirty: true };
    map.set(clientId, dirtyEntry);
    persistUserMap(userId, map);
    notifySubscribers(userId, clientId, dirtyEntry);
  }
}

/** Clear cached portal access for one user (on logout) or all users. */
export function clearClientPortalAccessCache(userId?: string): void {
  if (userId) {
    const prefix = `${userId}:`;
    for (const key of inFlightRequests.keys()) {
      if (key.startsWith(prefix)) inFlightRequests.delete(key);
    }
    for (const key of mutationGenerations.keys()) {
      if (key.startsWith(prefix)) mutationGenerations.delete(key);
    }
    const map = memoryCache.get(userId);
    if (map) {
      for (const clientId of map.keys()) {
        notifySubscribers(userId, clientId, null);
      }
    }
    memoryCache.delete(userId);
    hydratedUsers.delete(userId);
    try {
      localStorage.removeItem(storageKey(userId));
    } catch {
      // Ignore storage failure.
    }
    return;
  }
  for (const existingUserId of [...memoryCache.keys()]) {
    clearClientPortalAccessCache(existingUserId);
  }
}

/** Subscribe to cache updates for a specific client (keeps ClientsPage & WhatsAppPage in sync). */
export function subscribeClientPortalAccess(
  userId: string | undefined,
  clientId: string | undefined,
  listener: Listener,
): () => void {
  if (!userId || !clientId) return () => {};
  const key = compositeKey(userId, clientId);
  let set = subscribers.get(key);
  if (!set) {
    set = new Set();
    subscribers.set(key, set);
  }
  set.add(listener);
  return () => {
    const current = subscribers.get(key);
    if (!current) return;
    current.delete(listener);
    if (current.size === 0) subscribers.delete(key);
  };
}

/**
 * Load client portal access through the cache:
 * - On clean cache hit (status is not `invitation_pending`/`pending` and not dirty/expired),
 *   returns cached data immediately with zero network request.
 * - On conditional revalidation (`invitation_pending`, dirty, or background check),
 *   sends `If-None-Match` so unchanged state returns a lightweight `304 Not Modified`.
 * - On explicit `forceRefresh`, bypasses both desktop and backend caches (`?fresh=1`).
 * - Deduplicates concurrent in-flight requests for the same client.
 * - Drops stale in-flight responses if a mutation/invalidation occurred mid-request.
 * - Falls back to valid cached data if a background revalidation fails (`stale-fallback`).
 */
export async function loadClientPortalAccess(
  userId: string,
  clientId: string,
  options: { forceRefresh?: boolean; conditionalRevalidate?: boolean } = {},
): Promise<PortalAccessLoadResult> {
  const existing = getCachedClientPortalAccess(userId, clientId);
  const forceRefresh = Boolean(options.forceRefresh);
  const needsNetwork = forceRefresh
    || !existing
    || existing.dirty
    || hasInvitationExpired(existing)
    || Boolean(existing.data.warning)
    || (Boolean(options.conditionalRevalidate) && shouldRevalidateClientPortalAccess(existing));

  if (!needsNetwork && existing) {
    return {
      data: existing.data,
      source: 'cache',
      revalidated: false,
    };
  }

  const key = compositeKey(userId, clientId);
  const existingInFlight = inFlightRequests.get(key);
  if (existingInFlight && !forceRefresh) {
    return existingInFlight;
  }

  const startGeneration = forceRefresh
    ? bumpGeneration(userId, clientId)
    : getGeneration(userId, clientId);
  const etagToSend = (!forceRefresh && existing && !existing.dirty && !hasInvitationExpired(existing))
    ? existing.etag
    : null;

  let requestPromise: Promise<PortalAccessLoadResult> | undefined;
  requestPromise = (async (): Promise<PortalAccessLoadResult> => {
    try {
      const response = await fetchClientPortalAccessConditional(clientId, {
        etag: etagToSend,
        fresh: forceRefresh,
      });

      // Discard stale responses if a mutation, email reset, delete, or logout happened while in flight.
      if (getGeneration(userId, clientId) !== startGeneration) {
        const latest = getCachedClientPortalAccess(userId, clientId);
        if (latest) {
          return { data: latest.data, source: 'cache', revalidated: false };
        }
        throw new Error('Client portal status changed during refresh. Please retry.');
      }

      if (response.notModified) {
        if (!existing) {
          // Defensive safeguard: server returned 304 without a local entry — force full fetch once.
          const full = await fetchClientPortalAccessConditional(clientId, { fresh: true });
          if (full.notModified) throw new Error('Could not load client portal access.');
          setCachedClientPortalAccess(userId, clientId, full.data, full.etag);
          return { data: full.data, source: 'network', revalidated: true };
        }
        const refreshedEntry: CachedPortalAccessEntry = {
          ...existing,
          lastCheckedAt: Date.now(),
          dirty: false,
        };
        const map = getUserMap(userId);
        map.set(clientId, refreshedEntry);
        persistUserMap(userId, map);
        return {
          data: refreshedEntry.data,
          source: 'revalidated',
          revalidated: true,
        };
      }

      setCachedClientPortalAccess(userId, clientId, response.data, response.etag);
      return {
        data: response.data,
        source: existing ? 'revalidated' : 'network',
        revalidated: true,
      };
    } catch (error) {
      // Stale-while-error: preserve valid cached data when a background refresh fails.
      const latest = getCachedClientPortalAccess(userId, clientId);
      if (latest && !forceRefresh) {
        const message = error instanceof Error ? error.message : 'Could not refresh portal access.';
        return {
          data: latest.data,
          source: 'stale-fallback',
          revalidated: false,
          warning: message,
        };
      }
      throw error;
    } finally {
      if (requestPromise && inFlightRequests.get(key) === requestPromise) {
        inFlightRequests.delete(key);
      }
    }
  })();

  inFlightRequests.set(key, requestPromise);
  return requestPromise;
}

/**
 * Invalidate a client's cached entry after a mutation and fetch authoritative
 * state from the backend so the cache mirrors the database exactly.
 */
export async function refreshClientPortalAccessAfterMutation(
  userId: string,
  clientId: string,
): Promise<ClientPortalAccess> {
  invalidateClientPortalAccessCache(userId, clientId);
  const result = await loadClientPortalAccess(userId, clientId, { forceRefresh: true });
  return result.data;
}
