const { spawnSync } = require('node:child_process');

function probeClamAv(executable) {
  if (typeof executable !== 'string' || !executable.trim()) return false;
  try {
    const result = spawnSync(executable, ['--no-summary', '--stdin'], {
      input: Buffer.from('Orvexa extraction readiness probe'),
      encoding: 'utf8',
      timeout: 5000,
      windowsHide: true,
      stdio: ['pipe', 'ignore', 'ignore'],
    });
    return !result.error && result.status === 0;
  } catch {
    return false;
  }
}

function createReadinessCache(check, {
  intervalMs = 30_000,
  initialResult,
  now = Date.now,
} = {}) {
  let result = initialResult;
  let checkedAt = 0;
  let refreshPromise = null;

  function refresh() {
    if (refreshPromise) return refreshPromise;
    refreshPromise = Promise.resolve()
      .then(check)
      .then((nextResult) => {
        result = nextResult;
        checkedAt = now();
        return result;
      })
      .catch(() => {
        result = initialResult;
        checkedAt = now();
        return result;
      })
      .finally(() => {
        refreshPromise = null;
      });
    return refreshPromise;
  }

  function get() {
    if (!refreshPromise && now() - checkedAt >= intervalMs) refresh();
    return result;
  }

  return { get, refresh };
}

async function checkExtractionReadiness({
  supabase,
  isConnected,
  workerReady,
  bucketName,
  queueEnabled = false,
  requireMalwareScan = false,
  clamAvBin = '',
  scanClamAv = probeClamAv,
  probeTimeoutMs = 8_000,
  isCircuitOpen = () => false,
}) {
  const result = {
    worker: workerReady ? 'ready' : 'unavailable',
    database: 'unavailable',
    storage: 'unavailable',
    queue: queueEnabled ? 'unavailable' : 'not_required',
    malwareScanner: requireMalwareScan ? 'unavailable' : 'not_required',
  };

  // Short-circuit immediately when the shared PostgREST circuit is open so
  // readiness checks never pile extra probes onto an unhealthy gateway.
  if (typeof isCircuitOpen === 'function' && isCircuitOpen()) {
    return {
      status: 'unavailable',
      dependencies: result,
    };
  }

  const schemaIssues = [];
  if (isConnected && supabase) {
    const probeSignal = AbortSignal.timeout(probeTimeoutMs);
    let storageTimer;
    const storageTimeout = new Promise((resolve) => {
      storageTimer = setTimeout(() => resolve({ data: null, error: new Error('Storage readiness probe timed out.') }), probeTimeoutMs);
      storageTimer.unref?.();
    });
    let probeTimer;
    const probeDeadline = new Promise((resolve) => {
      probeTimer = setTimeout(() => resolve(null), probeTimeoutMs);
    });
    const probes = await Promise.race([
      Promise.allSettled([
        supabase.from('documents_metadata').select('id, extraction_cancel_requested_at, extraction_error', { head: true }).abortSignal(probeSignal).limit(1),
        supabase.from('extraction_versions').select('id', { head: true }).abortSignal(probeSignal).limit(1),
        queueEnabled
          ? supabase.from('extraction_jobs').select('id', { head: true }).abortSignal(probeSignal).limit(1)
          : Promise.resolve({ error: null }),
        bucketName
          ? Promise.race([supabase.storage.getBucket(bucketName), storageTimeout]).finally(() => clearTimeout(storageTimer))
          : Promise.resolve({ error: new Error('Storage bucket is not configured.') }),
      ]),
      probeDeadline,
    ]).finally(() => clearTimeout(probeTimer));
    if (!probes) return {
      status: 'unavailable',
      dependencies: result,
    };
    const [documents, versions, queue, storage] = probes;
    if (documents.status === 'fulfilled' && documents.value?.error) {
      schemaIssues.push(`documents_metadata:${documents.value.error.code || 'error'}`);
    }
    if (versions.status === 'fulfilled' && versions.value?.error) {
      schemaIssues.push(`extraction_versions:${versions.value.error.code || 'error'}`);
    }
    result.database = documents.status === 'fulfilled' && !documents.value?.error
      && versions.status === 'fulfilled' && !versions.value?.error
      ? 'ready'
      : 'unavailable';
    result.storage = storage.status === 'fulfilled'
      && !storage.value?.error
      && storage.value?.data?.public === false
      ? 'ready'
      : 'unavailable';
    if (queueEnabled) {
      if (queue.status === 'fulfilled' && queue.value?.error) {
        schemaIssues.push(`extraction_jobs:${queue.value.error.code || 'error'}`);
      }
      result.queue = queue.status === 'fulfilled' && !queue.value?.error ? 'ready' : 'unavailable';
    }
  }

  if (requireMalwareScan && scanClamAv(clamAvBin)) result.malwareScanner = 'ready';
  const ready = Object.values(result).every(status => status === 'ready' || status === 'not_required');
  return {
    status: ready ? 'ready' : 'unavailable',
    dependencies: result,
    ...(schemaIssues.length ? { schemaIssues } : {}),
  };
}

module.exports = { checkExtractionReadiness, createReadinessCache, probeClamAv };
