const test = require('node:test');
const assert = require('node:assert/strict');
const zlib = require('node:zlib');
const { createBrotliMiddleware, acceptsBrotli } = require('../middleware/brotliMiddleware');
const { createMemoryRateLimit } = require('../middleware/memoryRateLimit');
const { createHttpMetrics } = require('../lib/httpMetrics');
const logger = require('../lib/logger');
const { parseListPage, listPageInfo } = require('../lib/listPagination');

function makeMockRes() {
  const headers = new Map();
  let endedWith = null;
  let jsonFallback = null;
  let sendFallback = null;
  const res = {
    headersSent: false,
    statusCode: 200,
    setHeader(name, value) { headers.set(name.toLowerCase(), value); },
    getHeader(name) { return headers.get(name.toLowerCase()); },
    vary(field) {
      const prev = headers.get('vary');
      headers.set('vary', prev ? `${prev}, ${field}` : field);
    },
    status(code) { this.statusCode = code; return this; },
    end(buf) { endedWith = buf; this.headersSent = true; return this; },
    json(body) { jsonFallback = body; return this; },
    send(body) { sendFallback = body; return this; },
    _get: () => ({ headers, endedWith, jsonFallback, sendFallback }),
  };
  return res;
}

test('acceptsBrotli parses Accept-Encoding quality values accurately', () => {
  assert.equal(acceptsBrotli({ headers: { 'accept-encoding': 'gzip, deflate, br' } }), true);
  assert.equal(acceptsBrotli({ headers: { 'accept-encoding': 'gzip, br;q=0' } }), false);
  assert.equal(acceptsBrotli({ headers: { 'accept-encoding': 'gzip, deflate' } }), false);
  assert.equal(acceptsBrotli({ headers: {} }), false);
});

test('brotliMiddleware compresses JSON >= 1KB and skips small or non-br requests', () => {
  const middleware = createBrotliMiddleware({ threshold: 1024 });

  // Compressible >= 1KB with br
  const req1 = { method: 'GET', headers: { 'accept-encoding': 'gzip, br' } };
  const res1 = makeMockRes();
  const payload = { items: Array.from({ length: 80 }, (_, i) => ({ id: i, name: `Client Workspace ${i}` })) };
  let nextCalled = false;
  middleware(req1, res1, () => { nextCalled = true; });
  assert.equal(nextCalled, true);
  res1.json(payload);
  const out1 = res1._get();
  assert.equal(out1.headers.get('content-encoding'), 'br');
  assert.equal(out1.headers.get('vary'), 'Accept-Encoding');
  const decompressed = JSON.parse(zlib.brotliDecompressSync(out1.endedWith).toString('utf8'));
  assert.deepEqual(decompressed, payload);

  // Small payload falls back to original res.json
  const req2 = { method: 'GET', headers: { 'accept-encoding': 'br' } };
  const res2 = makeMockRes();
  middleware(req2, res2, () => {});
  res2.json({ ok: true });
  assert.equal(res2._get().headers.get('content-encoding'), undefined);
  assert.deepEqual(res2._get().jsonFallback, { ok: true });

  // Non-br request skips wrapping
  const req3 = { method: 'GET', headers: { 'accept-encoding': 'gzip' } };
  const res3 = makeMockRes();
  middleware(req3, res3, () => {});
  res3.json(payload);
  assert.equal(res3._get().headers.get('content-encoding'), undefined);
  assert.deepEqual(res3._get().jsonFallback, payload);
});

test('memoryRateLimit enforces cap, returns 429 with Retry-After, and resets after window', () => {
  let fakeNow = 1_000_000;
  const limiter = createMemoryRateLimit({
    windowMs: 60_000,
    max: 2,
    keyPrefix: 'test-auth',
    now: () => fakeNow,
  });

  const req = { ip: '203.0.113.10' };

  let passed = 0;
  limiter(req, makeMockRes(), () => { passed += 1; });
  limiter(req, makeMockRes(), () => { passed += 1; });
  assert.equal(passed, 2);

  const blockedRes = makeMockRes();
  limiter(req, blockedRes, () => { passed += 1; });
  assert.equal(passed, 2);
  assert.equal(blockedRes.statusCode, 429);
  assert.ok(Number(blockedRes._get().headers.get('retry-after')) >= 1);
  assert.equal(blockedRes._get().jsonFallback.success, false);

  // Window elapses -> allowed again
  fakeNow += 60_001;
  limiter(req, makeMockRes(), () => { passed += 1; });
  assert.equal(passed, 3);
});

test('httpMetrics.snapshot returns per-route p95LatencyMs without clearing window', () => {
  let fakeNow = 10_000;
  const metrics = createHttpMetrics({ now: () => fakeNow, report: () => {} });
  [10, 20, 30, 40, 100].forEach((durationMs) => {
    metrics.record({ path: '/api/v1/clients/550e8400-e29b-41d4-a716-446655440000', status: 200, durationMs });
  });
  const snap1 = metrics.snapshot();
  const snap2 = metrics.snapshot();
  assert.equal(snap1.requests, 5);
  assert.equal(snap2.requests, 5);
  assert.equal(snap1.routes['/api/v1/clients/:id'].p95LatencyMs, 100);
});

test('logger emits redacted single-line JSON when LOG_FORMAT=json', () => {
  const prevFormat = process.env.LOG_FORMAT;
  const origLog = console.log;
  const lines = [];
  console.log = (line) => lines.push(line);
  try {
    process.env.LOG_FORMAT = 'json';
    logger.info('TEST', 'user login', { apiKey: 'sk-secret', note: 'PAN ABCDE1234F ok' });
    assert.equal(lines.length, 1);
    const parsed = JSON.parse(lines[0]);
    assert.equal(parsed.level, 'INFO');
    assert.equal(parsed.scope, 'TEST');
    assert.equal(parsed.msg, 'user login');
    assert.equal(parsed.apiKey, '[redacted]');
    assert.equal(parsed.note, 'PAN [redacted-pan] ok');
  } finally {
    console.log = origLog;
    if (prevFormat === undefined) delete process.env.LOG_FORMAT;
    else process.env.LOG_FORMAT = prevFormat;
  }
});

test('clients opt-in pagination helper rejects invalid params and computes nextOffset', () => {
  assert.equal(parseListPage({}), null);
  assert.equal(parseListPage({ limit: '0' }), false);
  assert.equal(parseListPage({ limit: '501' }), false);
  assert.equal(parseListPage({ offset: '-1' }), false);
  assert.deepEqual(parseListPage({ limit: '2', offset: '4' }), { limit: 2, offset: 4 });
  assert.deepEqual(listPageInfo({ limit: 2, offset: 4 }, 2), { nextOffset: 6 });
  assert.deepEqual(listPageInfo({ limit: 2, offset: 4 }, 1), { nextOffset: null });
});
