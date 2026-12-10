const test = require('node:test');
const assert = require('node:assert/strict');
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
  assert.equal(getCompletionForResponse(quarantine).status, 'completed');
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
