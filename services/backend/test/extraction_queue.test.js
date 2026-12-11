const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const {
  createWorkerResponse,
  getCompletionForResponse,
  getConfigHash,
  assessmentYearToFy,
  processExtractionQueueJob,
} = require('../lib/extractionQueue');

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

test('async extraction carries the source assessment year into its FY', () => {
  assert.equal(assessmentYearToFy('2026-27'), '2025-26');
  assert.equal(assessmentYearToFy('bad'), null);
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

test('queue worker renews leases and the SQL migration grants renewal only to service role', () => {
  const workerSource = fs.readFileSync(path.join(__dirname, '../lib/extractionQueue.js'), 'utf8');
  const sqlSource = fs.readFileSync(path.join(__dirname, '../db/extraction_pipeline_v2.sql'), 'utf8');
  assert.match(workerSource, /renew_extraction_job/);
  assert.match(sqlSource, /CREATE OR REPLACE FUNCTION public\.renew_extraction_job/);
  assert.match(sqlSource, /REVOKE ALL ON FUNCTION public\.renew_extraction_job\(UUID, BIGINT, INTEGER\) FROM PUBLIC, anon, authenticated/);
});

test('queue completion uses the claimed fencing token and preserves retry status', async () => {
  const calls = [];
  const supabaseClient = {
    async rpc(name, args) {
      calls.push({ name, args });
      return { data: { id: 'job-1', status: 'failed_retryable' }, error: null };
    },
  };
  const result = await processExtractionQueueJob({ id: 'job-1', attempt_id: 7, firm_id: 'firm-1', document_id: 'doc-1' }, {
    workerId: 'worker-1',
    supabaseClient,
    processRequest: async (_req, res) => res.status(503).json({ message: 'temporary' }),
  });
  assert.equal(result.completion.status, 'failed_retryable');
  assert.equal(calls[0].name, 'complete_extraction_job');
  assert.equal(calls[0].args.p_attempt_id, 7);
  assert.equal(calls[0].args.p_job_id, 'job-1');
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
