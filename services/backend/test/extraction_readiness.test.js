const test = require('node:test');
const assert = require('node:assert/strict');
const { checkExtractionReadiness, createReadinessCache } = require('../lib/extractionReadiness');

function fakeSupabase({ tableErrors = {}, bucket = { public: false }, bucketError = null, hangTables = [] } = {}) {
  return {
    from(table) {
      return {
        select() {
          let signal;
          return {
            abortSignal(nextSignal) { signal = nextSignal; return this; },
            limit: async () => {
              if (hangTables.includes(table)) {
                await new Promise((resolve, reject) => {
                  const rejectOnAbort = () => reject(new Error('request aborted'));
                  if (signal?.aborted) rejectOnAbort();
                  else signal?.addEventListener('abort', rejectOnAbort, { once: true });
                });
              }
              return { data: null, error: tableErrors[table] || null };
            },
          };
        },
      };
    },
    storage: { getBucket: async () => ({ data: bucket, error: bucketError }) },
  };
}

test('extraction readiness requires worker, schema, private storage, and required malware scanner', async () => {
  const result = await checkExtractionReadiness({
    supabase: fakeSupabase(),
    isConnected: true,
    workerReady: true,
    bucketName: 'taxflow-intake',
    requireMalwareScan: true,
    clamAvBin: '/usr/bin/clamscan',
    scanClamAv: () => true,
  });
  assert.deepEqual(result, {
    status: 'ready',
    dependencies: {
      worker: 'ready',
      database: 'ready',
      storage: 'ready',
      queue: 'not_required',
      malwareScanner: 'ready',
    },
  });
});

test('extraction readiness fails closed for missing database schema, public bucket, or unavailable scanner', async () => {
  const missingSchema = await checkExtractionReadiness({
    supabase: fakeSupabase({ tableErrors: { extraction_versions: { code: '42P01' } } }),
    isConnected: true, workerReady: true, bucketName: 'taxflow-intake',
  });
  assert.equal(missingSchema.status, 'unavailable');
  assert.equal(missingSchema.dependencies.database, 'unavailable');
  assert.deepEqual(missingSchema.schemaIssues, ['extraction_versions:42P01']);

  const missingCancelColumn = await checkExtractionReadiness({
    supabase: fakeSupabase({ tableErrors: { documents_metadata: { code: '42703' } } }),
    isConnected: true, workerReady: true, bucketName: 'taxflow-intake',
  });
  assert.equal(missingCancelColumn.status, 'unavailable');
  assert.equal(missingCancelColumn.dependencies.database, 'unavailable');
  assert.deepEqual(missingCancelColumn.schemaIssues, ['documents_metadata:42703']);

  const publicBucket = await checkExtractionReadiness({
    supabase: fakeSupabase({ bucket: { public: true } }),
    isConnected: true, workerReady: true, bucketName: 'taxflow-intake',
  });
  assert.equal(publicBucket.status, 'unavailable');
  assert.equal(publicBucket.dependencies.storage, 'unavailable');

  const missingScanner = await checkExtractionReadiness({
    supabase: fakeSupabase(), isConnected: true, workerReady: true,
    bucketName: 'taxflow-intake', requireMalwareScan: true,
    scanClamAv: () => false,
  });
  assert.equal(missingScanner.status, 'unavailable');
  assert.equal(missingScanner.dependencies.malwareScanner, 'unavailable');
});

test('extraction readiness fails when cloud dependencies are disconnected and skips optional scanner', async () => {
  const result = await checkExtractionReadiness({
    supabase: null, isConnected: false, workerReady: true,
  });
  assert.equal(result.status, 'unavailable');
  assert.equal(result.dependencies.database, 'unavailable');
  assert.equal(result.dependencies.malwareScanner, 'not_required');
});

test('extraction readiness requires queue schema only when async execution is enabled', async () => {
  const result = await checkExtractionReadiness({
    supabase: fakeSupabase({ tableErrors: { extraction_jobs: { code: '42P01' } } }),
    isConnected: true,
    workerReady: true,
    bucketName: 'taxflow-intake',
    queueEnabled: true,
  });
  assert.equal(result.status, 'unavailable');
  assert.equal(result.dependencies.queue, 'unavailable');
});

test('extraction readiness aborts stalled database probes and fails closed within its deadline', async () => {
  const startedAt = Date.now();
  const result = await checkExtractionReadiness({
    supabase: fakeSupabase({ hangTables: ['documents_metadata'] }),
    isConnected: true,
    workerReady: true,
    bucketName: 'taxflow-intake',
    probeTimeoutMs: 5,
  });

  assert.equal(result.status, 'unavailable');
  assert.equal(result.dependencies.database, 'unavailable');
  assert.equal(result.dependencies.storage, 'ready');
  assert.ok(Date.now() - startedAt < 500);
});

test('readiness cache serves immediately and coalesces background checks', async () => {
  const initialResult = { status: 'unavailable', dependencies: { worker: 'unavailable' } };
  const readyResult = { status: 'ready', dependencies: { worker: 'ready' } };
  let resolveCheck;
  let checkCalls = 0;
  const cache = createReadinessCache(() => {
    checkCalls += 1;
    return new Promise((resolve) => { resolveCheck = resolve; });
  }, { initialResult });

  assert.strictEqual(cache.get(), initialResult);
  assert.strictEqual(cache.get(), initialResult);
  await Promise.resolve();
  assert.equal(checkCalls, 1);

  resolveCheck(readyResult);
  await cache.refresh();
  assert.strictEqual(cache.get(), readyResult);
});

test('readiness cache fails closed when a background check throws', async () => {
  const initialResult = { status: 'unavailable', dependencies: { worker: 'unavailable' } };
  const cache = createReadinessCache(async () => { throw new Error('probe failed'); }, { initialResult });

  await cache.refresh();
  assert.strictEqual(cache.get(), initialResult);
});
