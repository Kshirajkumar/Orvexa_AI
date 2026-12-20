const crypto = require('node:crypto');
const { isConnected, supabase } = require('../db/supabase');
const extractionRouter = require('../routes/extraction');
const { assessmentYearToFy, claimExtractionQueueJob, processExtractionQueueJob } = require('./extractionQueue');
const { reconcileClientCase } = require('./reconciliationService');
const { isRetryableWorkerError, withWorkerClaimSlot } = require('./workerLoadControl');

let polling = false;
let lastPollFailed = false;
let lastPollRetryable = true;
let lastLeaseSweepAt = 0;
const LEASE_SWEEP_INTERVAL_MS = 5 * 60_000;

async function processExtractionQueueJobs() {
  if (!isConnected || !supabase || polling) return 0;
  polling = true;
  lastPollFailed = false;
  lastPollRetryable = true;
  let processed = 0;
  const workerId = `orvexa-${process.pid}-${crypto.randomUUID()}`;
  try {
    if (Date.now() - lastLeaseSweepAt >= LEASE_SWEEP_INTERVAL_MS) {
      const { error: sweepError } = await withWorkerClaimSlot(
        () => supabase.rpc('sweep_expired_extraction_job_leases', { p_limit: 100 }),
        'sweep_expired_extraction_job_leases',
      );
      if (sweepError) throw sweepError;
      lastLeaseSweepAt = Date.now();
    }
    for (let count = 0; count < 2; count += 1) {
      const job = await withWorkerClaimSlot(() => claimExtractionQueueJob(workerId), 'claim_extraction_job');
      if (!job) break;
      const processedJob = await processExtractionQueueJob(job, {
        processRequest: extractionRouter.processExtractionRequest,
        workerId,
      });
      if (processedJob.completion.status === 'completed') {
        try {
          await reconcileClientCase({
            firmId: job.firm_id,
            clientId: job.client_id,
            fy: assessmentYearToFy(job.assessment_year),
          });
        } catch (error) {
          // Reconciliation is review enrichment; it must not rewrite or roll back
          // the already-fenced extraction result.
          console.error(`[Extraction Queue] Reconciliation failed for client=${job.client_id}:`, error.message);
        }
      }
      processed += 1;
    }
  } catch (error) {
    lastPollFailed = true;
    lastPollRetryable = isRetryableWorkerError(error);
    console.error('[Extraction Queue] Could not process extraction job:', error.message);
  } finally {
    polling = false;
  }
  return processed;
}

module.exports = {
  processExtractionQueueJobs,
  didLastPollFail: () => lastPollFailed,
  canRetryLastPoll: () => lastPollRetryable,
};
