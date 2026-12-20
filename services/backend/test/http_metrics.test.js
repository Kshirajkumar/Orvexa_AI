const test = require('node:test');
const assert = require('node:assert/strict');
const { createHttpMetrics, routeKey } = require('../lib/httpMetrics');

test('HTTP metrics report per-route p95 and successful response share once per minute', () => {
  let now = 1_000;
  const reports = [];
  const metrics = createHttpMetrics({ now: () => now, report: (data) => reports.push(data) });
  metrics.record({ path: '/api/v1/clients/123', status: 200, durationMs: 10 });
  metrics.record({ path: '/api/v1/clients/456', status: 503, durationMs: 100 });
  now += 60_000;
  metrics.record({ path: '/api/v1/health', status: 200, durationMs: 5 });
  assert.equal(reports.length, 1);
  assert.equal(reports[0].successRate, 0.5);
  assert.equal(reports[0].routes['/api/v1/clients/:id'].p95LatencyMs, 100);
  assert.equal(routeKey('/api/v1/clients/123'), '/api/v1/clients/:id');
});
