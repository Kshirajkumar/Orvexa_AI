import { useSyncExternalStore } from 'react';
import { fetchTelegramUnread } from './api';

export interface TelegramUnreadSnapshot {
  counts: Record<string, number>;
  total: number;
  available: boolean;
  degraded: boolean;
}

const emptySnapshot: TelegramUnreadSnapshot = { counts: {}, total: 0, available: false, degraded: true };
const POLL_INTERVAL_MS = 60_000;
const MIN_EVENT_REFRESH_MS = 2_000;

let snapshot = emptySnapshot;
let activeUserId = '';
let listeners = new Set<() => void>();
let timer: number | null = null;
let inFlight: Promise<void> | null = null;
let lastRefreshAt = 0;
let requestVersion = 0;
let failures = 0;

function publish(next: TelegramUnreadSnapshot) {
  snapshot = next;
  listeners.forEach((listener) => listener());
}

async function refresh(userId: string, force = false) {
  if (!userId || userId !== activeUserId || document.visibilityState !== 'visible') return;
  if (inFlight) return inFlight;
  if (!force && Date.now() - lastRefreshAt < MIN_EVENT_REFRESH_MS) return;
  const version = ++requestVersion;
  lastRefreshAt = Date.now();
  const request = fetchTelegramUnread().then((result) => {
    if (version !== requestVersion || userId !== activeUserId) return;
    failures = 0;
    publish({ counts: result.counts || {}, total: result.total ?? snapshot.total, available: result.available !== false, degraded: Boolean(result.degraded) });
  }).catch(() => {
    if (version !== requestVersion || userId !== activeUserId) return;
    failures = Math.min(failures + 1, 6);
    publish({ ...snapshot, degraded: true });
  }).finally(() => { if (inFlight === request) inFlight = null; });
  inFlight = request;
  return request;
}

function schedule(userId: string) {
  if (timer !== null) window.clearTimeout(timer);
  if (!listeners.size || document.visibilityState !== 'visible') return;
  const delay = failures ? Math.min(POLL_INTERVAL_MS, 2_000 * (2 ** failures)) : POLL_INTERVAL_MS;
  timer = window.setTimeout(() => {
    timer = null;
    void refresh(userId, true).finally(() => schedule(userId));
  }, delay);
}

function handleVisibility() {
  if (document.visibilityState !== 'visible') {
    if (timer !== null) window.clearTimeout(timer);
    timer = null;
  } else if (activeUserId && listeners.size) {
    void refresh(activeUserId, false).finally(() => schedule(activeUserId));
  }
}

function handleUnreadUpdated() {
  if (!activeUserId) return;
  void refresh(activeUserId, false).finally(() => schedule(activeUserId));
}

export function useTelegramUnread(userId: string | undefined): TelegramUnreadSnapshot {
  if (activeUserId !== (userId || '')) {
    activeUserId = userId || '';
    requestVersion += 1;
    inFlight = null;
    failures = 0;
    lastRefreshAt = 0;
    snapshot = emptySnapshot;
  }

  const value = useSyncExternalStore((listener) => {
    listeners.add(listener);
    if (listeners.size === 1) {
      document.addEventListener('visibilitychange', handleVisibility);
      window.addEventListener('taxflow:unread-updated', handleUnreadUpdated);
      if (activeUserId) void refresh(activeUserId).finally(() => schedule(activeUserId));
    }
    return () => {
      listeners.delete(listener);
      if (!listeners.size) {
        document.removeEventListener('visibilitychange', handleVisibility);
        window.removeEventListener('taxflow:unread-updated', handleUnreadUpdated);
        if (timer !== null) window.clearTimeout(timer);
        timer = null;
      }
    };
  }, () => snapshot, () => emptySnapshot);
  return value;
}

export function refreshTelegramUnread() {
  return refresh(activeUserId, true);
}
