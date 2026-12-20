const test = require('node:test');
const assert = require('node:assert/strict');
const {
  PORTAL_ACCESS_CACHE_LIMIT,
  computePortalAccessVersion,
  getPortalAccessVersion,
  getCachedPortalAccess,
  storeCachedPortalAccess,
  invalidateClientPortalAccessCache,
  clearClientPortalAccessCache,
} = require('../lib/clientPortalAccessCache');
const { corsOptions } = require('../lib/corsPolicy');

test('portal access cache stores, retrieves, and computes deterministic ETags', () => {
  clearClientPortalAccessCache();
  const payload = {
    enabled: false,
    linked: false,
    status: 'invitation_pending',
    email: 'client@example.com',
    createdAt: '2026-12-19T10:00:00.000Z',
    updatedAt: '2026-12-19T10:00:00.000Z',
    portalLink: 'https://getorvexa.in/portal#invite=token123',
    invitation: {
      status: 'pending',
      link: 'https://getorvexa.in/portal#invite=token123',
      expiresAt: new Date(Date.now() + 86400_000).toISOString(),
    },
    telegramLinked: true,
  };

  assert.equal(getCachedPortalAccess('client-1'), null);
  const stored = storeCachedPortalAccess('client-1', payload, getPortalAccessVersion('client-1'));
  assert.ok(stored);
  assert.equal(stored.version, computePortalAccessVersion(payload));
  assert.equal(stored.data.version, stored.version);

  const hit = getCachedPortalAccess('client-1');
  assert.ok(hit);
  assert.equal(hit.version, stored.version);
  assert.equal(hit.data.status, 'invitation_pending');
});

test('invalidation clears cache and blocks stale in-flight writes', () => {
  clearClientPortalAccessCache();
  const initialVersion = getPortalAccessVersion('client-race');

  // Simulate mutation occurring while an older GET is still in flight
  invalidateClientPortalAccessCache('client-race');
  const staleWrite = storeCachedPortalAccess(
    'client-race',
    { enabled: false, linked: false, status: 'invitation_pending', email: 'a@b.com', createdAt: null, updatedAt: null, portalLink: null, invitation: null, telegramLinked: false },
    initialVersion,
  );
  assert.equal(staleWrite, null);
  assert.equal(getCachedPortalAccess('client-race'), null);

  // Fresh read with current version succeeds
  const freshVersion = getPortalAccessVersion('client-race');
  const freshWrite = storeCachedPortalAccess(
    'client-race',
    { enabled: true, linked: true, status: 'account_created', email: 'a@b.com', createdAt: '2026-12-19T10:00:00.000Z', updatedAt: '2026-12-19T10:05:00.000Z', portalLink: 'https://getorvexa.in/portal', invitation: null, telegramLinked: true },
    freshVersion,
  );
  assert.ok(freshWrite);
  assert.equal(getCachedPortalAccess('client-race').data.status, 'account_created');
});

test('expired pending invitations are treated as cache misses', () => {
  clearClientPortalAccessCache();
  storeCachedPortalAccess(
    'client-expired',
    {
      enabled: false,
      linked: false,
      status: 'invitation_pending',
      email: 'expired@example.com',
      createdAt: null,
      updatedAt: null,
      portalLink: 'https://getorvexa.in/portal#invite=old',
      invitation: {
        status: 'pending',
        link: 'https://getorvexa.in/portal#invite=old',
        expiresAt: new Date(Date.now() - 60_000).toISOString(),
      },
      telegramLinked: false,
    },
    getPortalAccessVersion('client-expired'),
  );
  assert.equal(getCachedPortalAccess('client-expired'), null);
});

test('LRU cache enforces PORTAL_ACCESS_CACHE_LIMIT', () => {
  clearClientPortalAccessCache();
  for (let i = 0; i < PORTAL_ACCESS_CACHE_LIMIT + 5; i += 1) {
    storeCachedPortalAccess(
      `client-${i}`,
      { enabled: true, linked: true, status: 'account_created', email: null, createdAt: null, updatedAt: null, portalLink: null, invitation: null, telegramLinked: false },
      getPortalAccessVersion(`client-${i}`),
    );
  }
  assert.equal(getCachedPortalAccess('client-0'), null);
  assert.ok(getCachedPortalAccess(`client-${PORTAL_ACCESS_CACHE_LIMIT + 4}`));
});

test('CORS policy allows conditional requests and exposes ETag and request correlation IDs', () => {
  assert.ok(corsOptions.allowedHeaders.includes('If-None-Match'));
  assert.ok(corsOptions.exposedHeaders.includes('ETag'));
  assert.ok(corsOptions.exposedHeaders.includes('X-Request-Id'));
});
