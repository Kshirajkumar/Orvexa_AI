const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const {
  createWorkerResponse,
  getCompletionForResponse,
  getConfigHash,
  assessmentYearToFy,
  enqueueExtractionJob,
  processExtractionQueueJob,
} = require('../lib/extractionQueue');

test('claim and completion SQL retain the attempt fence and record the claiming worker', () => {
  const claimSql = fs.readFileSync(path.join(__dirname, '../db/extraction_claim_hot_path.sql'), 'utf8');
  const queueSql = fs.readFileSync(path.join(__dirname, '../db/extraction_pipeline_v2.sql'), 'utf8');
  assert.match(claimSql, /FOR UPDATE SKIP LOCKED/i);
  assert.match(claimSql, /attempt_id\s*=\s*claimed_job\.attempt_id\s*\+\s*1/i);
  assert.match(claimSql, /worker_id\s*=\s*p_worker_id/i);
  for (const name of ['complete_extraction_job', 'renew_extraction_job']) {
    const body = queueSql.match(new RegExp(`CREATE OR REPLACE FUNCTION public\\.${name}\\([\\s\\S]*?AS \\$\\$([\\s\\S]*?)\\$\\$;`, 'i'))?.[1];
    assert.ok(body, `${name} definition missing`);
    assert.match(body, /attempt_id\s*=\s*p_attempt_id/i);
    assert.match(body, /status\s*=\s*'claimed'/i);
  }
});

test('async extraction queue config hashes are deterministic and category-specific', () => {
  assert.equal(
    getConfigHash({ category: 'GST' }),
    getConfigHash({ category: 'GST' }),
  );
  assert.notEqual(
    getConfigHash({ category: 'GST' }),
    getConfigHash({ category: 'Form16' }),
  );
  assert.notEqual(
    getConfigHash({ category: 'GST', preferLocalOpenRouter: false }),
    getConfigHash({ category: 'GST', preferLocalOpenRouter: true }),
  );
});

test('async extraction idempotency fingerprint changes when the configured provider model changes', () => {
  const { getConfigHash } = require('../lib/extractionQueue');
  assert.notEqual(
    getConfigHash({ category: 'Form16', providerModel: 'gemini-fast' }),
    getConfigHash({ category: 'Form16', providerModel: 'gemini-pro' }),
  );
});

test('async extraction carries the source assessment year into its FY', () => {
  assert.equal(assessmentYearToFy('2026-27'), '2025-26');
  assert.equal(assessmentYearToFy('bad'), null);
});

test('async enqueue atomically delegates job creation and document state to the database RPC', async () => {
  const calls = [];
  const document = {
    id: 'doc-1',
    client_id: 'client-1',
    assessment_year: '2026-27',
    file_sha256: 'source-digest',
  };
  const job = { id: 'job-1', document_id: 'doc-1', status: 'queued' };
  const supabaseClient = {
    async rpc(name, args) {
      calls.push({ name, args });
      return { data: job, error: null };
    },
  };

  assert.deepEqual(await enqueueExtractionJob({
    firmId: 'firm-1', document, category: 'GST', supabaseClient,
  }), job);
  assert.equal(calls.length, 1);
  assert.equal(calls[0].name, 'enqueue_extraction_job');
  assert.equal(calls[0].args.p_firm_id, 'firm-1');
  assert.equal(calls[0].args.p_document_id, 'doc-1');
  assert.equal(calls[0].args.p_doc_sha256, 'source-digest');
});

test('atomic enqueue rejects missing or mismatched job results and propagates RPC errors', async () => {
  const document = { id: 'doc-1', client_id: 'client-1', file_sha256: 'source-digest' };
  const call = data => ({ rpc: async () => ({ data, error: null }) });
  await assert.rejects(
    enqueueExtractionJob({ firmId: 'firm-1', document, category: 'GST', supabaseClient: call(null) }),
    /invalid job result/,
  );
  await assert.rejects(
    enqueueExtractionJob({ firmId: 'firm-1', document, category: 'GST', supabaseClient: call({ id: 'job-1', document_id: 'other' }) }),
    /invalid job result/,
  );
  await assert.rejects(
    enqueueExtractionJob({
      firmId: 'firm-1', document, category: 'GST',
      supabaseClient: { rpc: async () => ({ data: null, error: new Error('database unavailable') }) },
    }),
    /database unavailable/,
  );
});

test('atomic enqueue migration locks the owned source and grants only the backend role', () => {
  const migration = fs.readFileSync(path.join(__dirname, '../db/extraction_atomic_enqueue.sql'), 'utf8');
  assert.match(migration, /FOR UPDATE OF d, c/);
  assert.match(migration, /client_owner IS DISTINCT FROM p_firm_id/);
  assert.match(migration, /ON CONFLICT DO NOTHING/);
  assert.match(migration, /UPDATE public\.documents_metadata/);
  assert.match(migration, /REVOKE ALL ON FUNCTION public\.enqueue_extraction_job[^;]+FROM PUBLIC, anon, authenticated/s);
  assert.match(migration, /GRANT EXECUTE ON FUNCTION public\.enqueue_extraction_job[^;]+TO service_role/s);
});

test('extraction version writes require a live matching queue lease when fenced', () => {
  const migration = fs.readFileSync(path.join(__dirname, '../db/extraction_version_fencing.sql'), 'utf8');
  assert.match(migration, /attempt_id = p_attempt_id/);
  assert.match(migration, /status = 'claimed'/);
  assert.match(migration, /lock_expires_at > now\(\)/);
  assert.match(migration, /queue_job\.doc_sha256 <> expected_source_hash/);
  assert.match(migration, /p_data->>'document_id' IS DISTINCT FROM p_document_id::text/);
  assert.match(migration, /REVOKE ALL ON FUNCTION public\.save_extraction_version[^;]+FROM PUBLIC, anon, authenticated/s);
});

test('extraction status migration safely backfills legacy rows before enforcing NOT NULL', () => {
  const migration = fs.readFileSync(path.join(__dirname, '../db/extraction_status_not_null.sql'), 'utf8');
  assert.match(migration, /WHERE extraction_status IS NULL/);
  assert.match(migration, /WHEN pipeline_state = 'APPROVED' OR status = 'Verified' THEN 'approved'/);
  assert.match(migration, /ELSE 'uploaded'/);
  assert.match(migration, /ALTER COLUMN extraction_status SET DEFAULT 'uploaded'/);
  assert.match(migration, /ALTER COLUMN extraction_status SET NOT NULL/);
});

test('server cancellation fences document persistence and preserves cancelled queue status', () => {
  const migration = fs.readFileSync(path.join(__dirname, '../db/extraction_cancellation.sql'), 'utf8');
  assert.match(migration, /'cancelled'\s*\n\s*\)\)/);
  assert.match(migration, /client_owner IS DISTINCT FROM p_user_id/);
  assert.match(migration, /extraction_cancel_requested_at = now\(\)/);
  assert.match(migration, /ADD CONSTRAINT extraction_jobs_status_check CHECK \(status IN \([\s\S]*'cancelled'/);
  assert.match(migration, /IF existing_job\.status = 'cancelled' THEN\s+RETURN existing_job/s);
  assert.match(migration, /cancel_extraction_review_session/);
});

test('queue worker maps password responses to resumable jobs', () => {
  const response = createWorkerResponse();
  response.status(409).json({ code: 'AWAITING_PASSWORD', message: 'Password required.' });
  assert.deepEqual(getCompletionForResponse(response), {
    status: 'awaiting_password',
    message: 'Password required.',
  });
});

test('queue worker retries server failures and terminalizes review responses', () => {
  const failure = createWorkerResponse();
  failure.status(503).json({ message: 'Temporary worker failure.' });
  assert.equal(getCompletionForResponse(failure).status, 'failed_retryable');

  const quarantine = createWorkerResponse();
  quarantine.status(422).json({ message: 'Quarantined.' });
  assert.equal(getCompletionForResponse(quarantine).status, 'dead_letter');
});

test('queue worker does not mark an HTTP 200 failure body as completed', () => {
  const response = createWorkerResponse();
  response.status(200).json({ success: false, message: 'Extraction was rejected.' });
  assert.deepEqual(getCompletionForResponse(response), {
    status: 'dead_letter',
    message: 'Extraction was rejected.',
  });
});

test('queue worker renews leases and the SQL migration grants renewal only to service role', () => {
  const workerSource = fs.readFileSync(path.join(__dirname, '../lib/extractionQueue.js'), 'utf8');
  const sqlSource = fs.readFileSync(path.join(__dirname, '../db/extraction_pipeline_v2.sql'), 'utf8');
  assert.match(workerSource, /renew_extraction_job/);
  assert.match(sqlSource, /CREATE OR REPLACE FUNCTION public\.renew_extraction_job/);
  assert.match(sqlSource, /REVOKE ALL ON FUNCTION public\.renew_extraction_job\(UUID, BIGINT, INTEGER\) FROM PUBLIC, anon, authenticated/);
});

test('queue completion uses the claimed fencing token and preserves retry status', async () => {
  const calls = [];
  let workerRequest;
  const supabaseClient = {
    async rpc(name, args) {
      calls.push({ name, args });
      return { data: { id: 'job-1', status: 'failed_retryable' }, error: null };
    },
  };
  const result = await processExtractionQueueJob({ id: 'job-1', attempt_id: 7, firm_id: 'firm-1', document_id: 'doc-1' }, {
    workerId: 'worker-1',
    supabaseClient,
    processRequest: async (req, res) => {
      workerRequest = req;
      return res.status(503).json({ message: 'temporary' });
    },
  });
  assert.equal(result.completion.status, 'failed_retryable');
  assert.deepEqual(workerRequest.extractionJobAttempt, { jobId: 'job-1', attemptId: 7 });
  assert.equal(calls[0].name, 'complete_extraction_job');
  assert.equal(calls[0].args.p_attempt_id, 7);
  assert.equal(calls[0].args.p_job_id, 'job-1');
});

test('queue completion accepts the database cancellation fence without resurrecting the job', async () => {
  const result = await processExtractionQueueJob({
    id: 'job-cancelled', attempt_id: 9, firm_id: 'firm-1', document_id: 'doc-1',
  }, {
    workerId: 'worker-1',
    supabaseClient: {
      async rpc(name) {
        assert.equal(name, 'complete_extraction_job');
        return { data: { id: 'job-cancelled', status: 'cancelled' }, error: null };
      },
    },
    processRequest: async (_req, res) => res.status(409).json({ success: false, code: 'EXTRACTION_CANCELLED' }),
  });
  assert.equal(result.job.status, 'cancelled');
});

test('queue reports resolved Supabase lease errors and waits for renewal before completion', async () => {
  const originalSetInterval = global.setInterval;
  const originalClearInterval = global.clearInterval;
  const originalConsoleError = console.error;
  let renew;
  let renewalFinished = false;
  const calls = [];
  const loggedErrors = [];
  global.setInterval = (callback) => { renew = callback; return 1; };
  global.clearInterval = () => {};
  console.error = (...args) => loggedErrors.push(args);
  try {
    const result = await processExtractionQueueJob(
      { id: 'job-2', attempt_id: 3, firm_id: 'firm-1', document_id: 'doc-2' },
      {
        workerId: 'worker-1',
        supabaseClient: {
          async rpc(name) {
            calls.push(name);
            if (name === 'renew_extraction_job') {
              await new Promise(resolve => setImmediate(resolve));
              renewalFinished = true;
              return { data: null, error: new Error('lease denied') };
            }
            assert.equal(renewalFinished, true);
            return { data: { id: 'job-2', status: 'completed' }, error: null };
          },
        },
        processRequest: async (_req, res) => {
          renew();
          await new Promise(resolve => setImmediate(resolve));
          res.status(200).json({ success: true });
        },
      },
    );
    assert.equal(result.completion.status, 'completed');
    assert.deepEqual(calls, ['renew_extraction_job', 'complete_extraction_job']);
    assert.equal(loggedErrors.length, 1);
    assert.match(loggedErrors[0][0], /Lease renewal failed for job job-2/);
  } finally {
    global.setInterval = originalSetInterval;
    global.clearInterval = originalClearInterval;
    console.error = originalConsoleError;
  }
});
