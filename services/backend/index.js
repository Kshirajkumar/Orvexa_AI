/**
 * Orvexa — Backend API Server
 * ═══════════════════════════════════════════════════════════════
 *
 * ARCHITECTURE SUMMARY:
 *
 * React Desktop App ? Express API ? Supabase Database and private Supabase Storage
 *
 * Supabase Database stores client records, document metadata, extracted fields,
 * audit logs, messages, and compliance tasks. The private Storage bucket stores
 * uploaded originals and generated documents; the backend service-role key is
 * used only on the server.
 */

const crypto = require('node:crypto');
const express = require('express');
const cors = require('cors');
const compression = require('compression');
require('dotenv').config();

// Import all route modules
const authRouter = require('./routes/auth');
const clientsRouter = require('./routes/clients');
const documentsRouter = require('./routes/documents');
const extractionRouter = require('./routes/extraction');
const whatsappRouter = require('./routes/whatsapp');
const telegramRouter = require('./routes/telegram');
const clientPortalRouter = require('./routes/clientPortal');
const templatesRouter = require('./routes/templates');
const schedulesRouter = require('./routes/schedules');
const deadlinesRouter = require('./routes/deadlines');
const generateRouter = require('./routes/generate');
const metadataRouter = require('./routes/metadata');
const chatRouter = require('./routes/chat');
const websiteSubmissionsRouter = require('./routes/websiteSubmissions');
const { requireAuth } = require('./middleware/requireAuth');
const { createBrotliMiddleware } = require('./middleware/brotliMiddleware');

const { supabase, isConnected, isPostgrestCircuitOpen } = require('./db/supabase');
const { captureWhatsAppWebhookBody } = require('./lib/whatsappWebhookSecurity');
const { getRequestAttribution } = require('./lib/requestAttribution');
const { corsOptions } = require('./lib/corsPolicy');
const logger = require('./lib/logger');
const { createDefaultBackgroundWorkerScheduler } = require('./lib/backgroundWorkerScheduler');
const { createHttpMetrics } = require('./lib/httpMetrics');
const { runWithSupabaseSource, startSourceMetricsReporter, stopSourceMetricsReporter } = require('./lib/supabaseSourceAttribution');
const { checkPythonExtractionWorker, getPythonWorkerConfiguration, stopWarmWorkerDaemon } = require('./lib/pythonExtractionBridge');
const { checkExtractionReadiness, createReadinessCache } = require('./lib/extractionReadiness');
const { getStorageBucket } = require('./lib/documentStorage');

const initialExtractionReadiness = {
  status: 'unavailable',
  dependencies: {
    worker: 'unavailable',
    database: 'unavailable',
    storage: 'unavailable',
    queue: process.env.EXTRACTION_ASYNC_ENABLED === 'true' ? 'unavailable' : 'not_required',
    malwareScanner: process.env.ORVEXA_REQUIRE_MALWARE_SCAN === 'true' ? 'unavailable' : 'not_required',
  },
};
const extractionReadinessCache = createReadinessCache(async () => {
  return checkExtractionReadiness({
    supabase,
    isConnected,
    workerReady: getPythonWorkerConfiguration().status === 'configured',
    bucketName: getStorageBucket(),
    queueEnabled: process.env.EXTRACTION_ASYNC_ENABLED === 'true',
    requireMalwareScan: process.env.ORVEXA_REQUIRE_MALWARE_SCAN === 'true',
    clamAvBin: process.env.ORVEXA_CLAMAV_BIN || '',
    isCircuitOpen: isPostgrestCircuitOpen,
  });
}, { intervalMs: 60_000, initialResult: initialExtractionReadiness });

const app = express();
const PORT = process.env.PORT || 5000;
const httpMetrics = createHttpMetrics();
let backgroundWorkerScheduler = null;
const DEFAULT_BODY_LIMIT = '1mb';

// ─── Middleware ────────────────────────────────────────────────
// Render terminates the public connection at a trusted reverse proxy. This keeps
// req.ip client-specific for portal rate limiting instead of using proxy IPs.
app.set('trust proxy', 1);
app.disable('x-powered-by');
if (process.env.DISABLE_COMPRESSION !== 'true') {
  app.use(createBrotliMiddleware({ threshold: 1024 }));
  app.use(compression({
    threshold: 1024,
    filter: (req, res) => {
      if (res.getHeader('Content-Encoding')) return false;
      return compression.filter(req, res);
    },
  }));
}
app.use((_req, res, next) => {
  res.setHeader('X-Content-Type-Options', 'nosniff');
  res.setHeader('X-Frame-Options', 'DENY');
  res.setHeader('Referrer-Policy', 'strict-origin-when-cross-origin');
  next();
});
app.use(cors(corsOptions));
app.use('/api/v1/public/website', express.json({ limit: '64kb' }));
// Authenticate large-payload routes before parsing >1 MB JSON bodies so
// unauthenticated callers cannot force 25 MB / 5 MB buffering.
app.use('/api/v1/documents', requireAuth, express.json({ limit: '30mb' }));
app.use('/api/v1/telegram', express.json({ limit: '2mb' }));
app.use('/telegram', express.json({ limit: '2mb' }));
app.use(express.json({ limit: DEFAULT_BODY_LIMIT, verify: captureWhatsAppWebhookBody }));
app.use(express.urlencoded({ extended: false, limit: '100kb' }));

app.use((req, _res, next) => {
  const path = req.path;
  const source = path.includes('/telegram/unread') ? 'route:telegram-unread'
    : path.startsWith('/api/v1/clients') ? 'route:clients'
      : path.startsWith('/api/v1/documents') ? 'route:documents'
        : path.startsWith('/api/v1/deadlines') ? 'route:deadlines'
          : path.startsWith('/api/v1/extraction') ? 'route:extraction'
            : path === '/api/v1/health/ready' ? 'health:readiness' : 'backend:default';
  runWithSupabaseSource(source, next);
});

// Request logger
app.use((req, res, next) => {
  const startedAt = Date.now();
  const requestId = crypto.randomUUID();
  req.requestId = requestId;
  res.setHeader('x-request-id', requestId);
  const requestPath = (req.originalUrl || req.url || req.path || '/').split('?')[0];
  const attribution = getRequestAttribution(req);
  res.on('finish', () => {
    const level = res.statusCode >= 500 ? 'error' : res.statusCode >= 400 ? 'warn' : 'info';
    logger[level]('HTTP', `${req.method} ${requestPath}`, {
      status: res.statusCode,
      durationMs: Date.now() - startedAt,
      requestId,
      ...attribution
    });
    httpMetrics.record({ path: requestPath, status: res.statusCode, durationMs: Date.now() - startedAt });
  });
  next();
});

// ─── Mount Routes ─────────────────────────────────────────────
app.use('/api/v1/auth', authRouter);
app.use('/api/v1/client-portal', clientPortalRouter);
app.use('/api/v1/public/website', websiteSubmissionsRouter);
app.use('/api/v1/templates', templatesRouter);
app.use('/api/v1/schedules', requireAuth, schedulesRouter);
app.use('/api/v1/metadata', requireAuth, metadataRouter);
app.use('/api/v1/clients', requireAuth, clientsRouter);
app.use('/api/v1/storage-cleanup', requireAuth, require('./routes/storageCleanup'));
app.use('/api/v1/notifications', requireAuth, require('./routes/notifications'));
app.use('/api/v1/documents', requireAuth, documentsRouter);
app.use('/api/v1/extraction', requireAuth, extractionRouter);
app.use('/api/v1/whatsapp', whatsappRouter);
app.use('/api/v1/telegram', telegramRouter);
// Backward-compatible webhook path for the existing Render bot configuration.
app.post('/telegram/webhook', (req, res, next) => {
  req.url = '/webhook';
  telegramRouter(req, res, next);
});
app.use('/api/v1/deadlines', requireAuth, deadlinesRouter);
app.use('/api/v1/generate', requireAuth, generateRouter);
app.use('/api/v1/chat', requireAuth, chatRouter);

// Render's default health check probes the service root. Keep this response
// lightweight and independent of Supabase so platform checks only verify that
// the HTTP process is accepting traffic.
app.get('/', (_req, res) => {
  res.json({
    success: true,
    service: 'Orvexa Backend API',
    health: '/api/v1/health'
  });
});

// ─── Health & System Status ────────────────────────────────────
app.get('/api/v1/health', (_req, res) => {
  res.json({ status: 'ok', service: 'Orvexa Backend API' });
});

// Readiness is refreshed out of band so diagnostics never block the API or platform probes.
app.get('/api/v1/health/ready', (_req, res) => {
  const readiness = extractionReadinessCache.get();
  const ready = readiness.status === 'ready';
  res.status(ready ? 200 : 503).json({
    status: ready ? 'ok' : 'not_ready',
    service: 'Orvexa Backend API',
    dependencies: readiness.dependencies,
  });
});

function requireOpsToken(req, res, next) {
  const expected = Buffer.from(process.env.OPS_HEALTH_TOKEN || '');
  const given = Buffer.from(req.get('x-ops-token') || '');
  const ok = expected.length >= 32
    && given.length === expected.length
    && crypto.timingSafeEqual(given, expected);
  return ok ? next() : res.status(404).end();
}

app.get('/api/v1/health/detailed', requireOpsToken, async (_req, res) => {
  let dbStatus = 'demo_mode';
  let totalClients = 0;
  let cleanupTrackingStatus = 'not_checked';
  const extractionWorker = await checkPythonExtractionWorker();

  if (isConnected) {
    const [clientsResult, cleanupResult] = await Promise.allSettled([
      supabase.from('clients').select('id', { count: 'estimated', head: true }),
      supabase.from('storage_cleanup_jobs').select('id', { count: 'estimated', head: true })
    ]);

    if (clientsResult.status === 'fulfilled') {
      totalClients = clientsResult.value?.count || 0;
      dbStatus = 'connected';
    } else {
      dbStatus = 'error';
    }

    if (cleanupResult.status === 'fulfilled') {
      const error = cleanupResult.value?.error;
      if (!error) {
        cleanupTrackingStatus = 'connected';
      } else if (error.code === 'PGRST205' || error.code === '42P01') {
        cleanupTrackingStatus = 'missing_schema';
      } else if (error.code === '42501') {
        cleanupTrackingStatus = 'permission_denied';
      } else {
        cleanupTrackingStatus = 'error';
      }
    } else {
      cleanupTrackingStatus = 'error';
    }
  }

  res.json({
    status: 'ok',
    service: 'Orvexa Backend API',
    timestamp: new Date().toISOString(),
    database: {
      provider: 'Supabase',
      status: dbStatus,
      totalClients
    },
    documentStorage: {
      provider: 'Supabase Storage',
      status: isConnected && process.env.SUPABASE_STORAGE_BUCKET ? 'configured' : 'not_configured',
      bucket: process.env.SUPABASE_STORAGE_BUCKET || null
    },
    cleanupTracking: {
      status: cleanupTrackingStatus,
      migration: 'document_lifecycle.sql'
    },
    extractionWorker,
    metrics: httpMetrics.snapshot(),
    ai: {
      provider: 'Google Gemini',
      model: process.env.GEMINI_MODEL || 'gemini-1.5-flash',
      apiKeyConfigured: 'database_vault'
    },
    whatsapp: {
      apiKeyConfigured: !!(process.env.WHATSAPP_ACCESS_TOKEN && !process.env.WHATSAPP_ACCESS_TOKEN.includes('your_'))
    },
    routes: [
      'GET  /api/v1/clients',
      'POST /api/v1/clients',
      'GET  /api/v1/clients/:id',
      'DELETE /api/v1/clients/:id',
      'GET  /api/v1/storage-cleanup',
      'GET  /api/v1/storage-cleanup/:id',
      'POST /api/v1/storage-cleanup/:id/retry',
      'GET  /api/v1/documents',
      'POST /api/v1/documents',
      'GET  /api/v1/documents/:id/file',
      'PATCH /api/v1/documents/:id',
      'GET  /api/v1/documents/:id/versions',
      'POST /api/v1/documents/:id/versions',
      'POST /api/v1/documents/:id/verify',
      'POST /api/v1/extraction/process',
      'GET  /api/v1/extraction/jobs/:jobId',
      'POST /api/v1/extraction/jobs/:jobId/retry',
      'GET  /api/v1/extraction/reconciliation/:clientId',
      'GET  /api/v1/extraction/pending',
      'GET  /api/v1/extraction/ai-usage',
      'GET  /api/v1/whatsapp/messages',
      'GET  /api/v1/whatsapp/webhook (Meta verification)',
      'POST /api/v1/whatsapp/webhook (Incoming messages)',
      'POST /api/v1/whatsapp/send',
      'GET  /api/v1/telegram/status',
      'POST /api/v1/telegram/clients/:clientId/link',
      'POST /api/v1/telegram/webhook',
      'GET  /api/v1/telegram/clients/:clientId/messages',
      'POST /api/v1/telegram/send',
      'GET  /api/v1/templates',
      'POST /api/v1/templates',
      'GET  /api/v1/schedules/timezones',
      'GET  /api/v1/schedules',
      'POST /api/v1/schedules',
      'GET  /api/v1/deadlines',
      'GET  /api/v1/deadlines/upcoming',
      'GET  /api/v1/deadlines/summary',
      'POST /api/v1/deadlines',
      'POST /api/v1/generate/notice-response',
      'POST /api/v1/generate/computation-sheet'
      , 'POST /api/v1/chat'
    ]
  });
});

// ─── 404 Handler ──────────────────────────────────────────────
app.use((req, res) => {
  logger.warn('HTTP', 'route not found', { method: req.method, path: req.path, status: 404 });
  res.status(404).json({ success: false, message: `Route not found: ${req.method} ${req.path}` });
});

// ─── Global Error Handler ─────────────────────────────────────
app.use((err, req, res, _next) => {
  if (err.type === 'entity.too.large') {
    const message = req.path.endsWith('/client-portal/documents')
      ? 'Files must be 20 MB or smaller.'
      : 'The request body is too large.';
    return res.status(413).json({ success: false, message });
  }
  logger.error('HTTP', 'unhandled request error', {
    method: req.method,
    path: req.path,
    status: 500,
    error: err
  });
  res.status(500).json({
    success: false,
    message: 'Internal server error'
  });
});

// ─── Start Server ─────────────────────────────────────────────
const server = app.listen(PORT, () => {
  logger.info('SERVER', 'Orvexa backend started', {
    url: `http://localhost:${PORT}`,
    mode: process.env.NODE_ENV || 'development',
    database: isConnected ? 'supabase' : 'demo_mode',
    storage: process.env.SUPABASE_STORAGE_BUCKET ? 'configured' : 'not_configured'
  });
  logger.info('SERVER', 'health endpoint ready', { path: '/api/v1/health' });
  startSourceMetricsReporter();
  extractionReadinessCache.refresh();
  telegramRouter.configureWebhook().catch((error) => {
    logger.error('TELEGRAM', 'webhook auto-configuration failed', { error });
  });
  if (process.env.RUN_WORKERS !== 'false') {
    backgroundWorkerScheduler = createDefaultBackgroundWorkerScheduler();
    backgroundWorkerScheduler.start();
  } else {
    logger.info('SERVER', 'background workers disabled on web process (RUN_WORKERS=false)');
  }
});
// Keep server timeouts aligned with Render's reverse proxy (60s idle) and
// protect against hung / slowloris connections.
server.keepAliveTimeout = 65_000;
server.headersTimeout = 66_000;
server.requestTimeout = 120_000;

let shuttingDown = false;
function stopWorker(name, stop) {
  try {
    stop();
  } catch (error) {
    logger.error('SERVER', `Could not stop ${name} cleanly`, { error });
  }
}

function shutdown(signal, exitCode = 0) {
  if (shuttingDown) return;
  shuttingDown = true;
  logger.info('SERVER', `Received ${signal}; stopping background workers.`);
  stopWorker('shared background worker scheduler', () => backgroundWorkerScheduler?.stop());
  stopWorker('Supabase source metrics reporter', stopSourceMetricsReporter);
  stopWorker('warm Python extraction daemon', stopWarmWorkerDaemon);
  server.close((error) => {
    if (error) {
      logger.error('SERVER', 'HTTP server did not close cleanly', { error });
      process.exit(1);
      return;
    }
    process.exit(exitCode);
  });
  setTimeout(() => process.exit(1), 10_000).unref();
}

process.once('SIGTERM', () => shutdown('SIGTERM'));
process.once('SIGINT', () => shutdown('SIGINT'));
process.once('unhandledRejection', (reason) => {
  logger.error('SERVER', 'Unhandled promise rejection; initiating shutdown', { error: reason });
  shutdown('unhandledRejection', 1);
});
process.once('uncaughtException', (error) => {
  logger.error('SERVER', 'Uncaught exception; initiating shutdown', { error });
  shutdown('uncaughtException', 1);
});
