const logger = require('./logger');

const REPORT_INTERVAL_MS = 60_000;
const MAX_LATENCIES_PER_ROUTE = 2_000;

function routeKey(path) {
  return String(path || '/').replace(/[0-9a-f]{8}-[0-9a-f-]{27,}/gi, ':id').replace(/\/\d+(?=\/|$)/g, '/:id');
}

function createHttpMetrics({ now = Date.now, report = (fields) => logger.info('HTTP_METRICS', 'request window', fields) } = {}) {
  let windowStartedAt = now();
  let requests = 0;
  let successful = 0;
  let routes = new Map();

  function buildSnapshot(currentTime) {
    const routeMetrics = Object.fromEntries([...routes.entries()].map(([route, data]) => {
      const samples = [...data.latencies].sort((a, b) => a - b);
      return [route, {
        requests: data.requests,
        p95LatencyMs: samples[Math.min(samples.length - 1, Math.ceil(samples.length * 0.95) - 1)] || 0,
      }];
    }));
    return {
      windowSeconds: Math.max(0, Math.round((currentTime - windowStartedAt) / 1000)),
      requests,
      successRate: requests > 0 ? successful / requests : 1,
      routes: routeMetrics,
    };
  }

  function flush(currentTime) {
    if (currentTime - windowStartedAt < REPORT_INTERVAL_MS || requests === 0) return;
    report(buildSnapshot(currentTime));
    windowStartedAt = currentTime;
    requests = 0;
    successful = 0;
    routes = new Map();
  }

  function snapshot() {
    return buildSnapshot(now());
  }

  function record({ path, status, durationMs }) {
    const currentTime = now();
    flush(currentTime);
    const key = routeKey(path);
    const route = routes.get(key) || { requests: 0, latencies: [] };
    route.requests += 1;
    if (route.latencies.length < MAX_LATENCIES_PER_ROUTE) route.latencies.push(Math.max(0, Number(durationMs) || 0));
    routes.set(key, route);
    requests += 1;
    if (status >= 200 && status < 300) successful += 1;
  }

  return { record, snapshot };
}

module.exports = { createHttpMetrics, routeKey };
