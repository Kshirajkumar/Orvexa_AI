const crypto = require('node:crypto');
const { isConnected, supabase } = require('../db/supabase');
const extractionRouter = require('../routes/extraction');
const { assessmentYearToFy, claimExtractionQueueJob, processExtractionQueueJob } = require('./extractionQueue');
const { reconcileClientCase } = require('./reconciliationService');
const { getNextWorkerPollDelay, getWorkerStartupDelay, isRetryableWorkerError, withWorkerClaimSlot } = require('./workerLoadControl');

const BASE_POLL_INTERVAL_MS = 2_000;
const MAX_IDLE_POLL_INTERVAL_MS = 30_000;
let running = false;
let polling = false;
let pollTimer = null;
let startupTimer = null;
let currentDelayMs = BASE_POLL_INTERVAL_MS;
let lastPollFailed = false;

async function processExtractionQueueJobs() {
  if (!isConnected || !supabase || polling) return 0;
  polling = true;
  lastPollFailed = false;
  let processed = 0;
  const workerId = `orvexa-${process.pid}-${crypto.randomUUID()}`;
  try {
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
    if (!isRetryableWorkerError(error)) running = false;
    console.error('[Extraction Queue] Could not process extraction job:', error.message);
  } finally {
    polling = false;
  }
  return processed;
}

function scheduleNextPoll() {
  if (!running) return;
  pollTimer = setTimeout(async () => {
    const processed = await processExtractionQueueJobs();
    currentDelayMs = getNextWorkerPollDelay({ processed, failed: lastPollFailed, currentDelayMs, baseDelayMs: BASE_POLL_INTERVAL_MS, maxDelayMs: MAX_IDLE_POLL_INTERVAL_MS });
    scheduleNextPoll();
  }, currentDelayMs);
  pollTimer.unref?.();
}

function startExtractionQueueWorker() {
  if (running || pollTimer || !isConnected || !supabase) return;
  running = true;
  currentDelayMs = BASE_POLL_INTERVAL_MS;
  startupTimer = setTimeout(() => {
    startupTimer = null;
    if (!running) return;
    void processExtractionQueueJobs().then((processed) => {
      currentDelayMs = getNextWorkerPollDelay({ processed, failed: lastPollFailed, currentDelayMs, baseDelayMs: BASE_POLL_INTERVAL_MS, maxDelayMs: MAX_IDLE_POLL_INTERVAL_MS });
      scheduleNextPoll();
    });
  }, getWorkerStartupDelay(BASE_POLL_INTERVAL_MS));
  startupTimer.unref?.();
  console.info('[Extraction Queue] Durable extraction worker started.');
}

function stopExtractionQueueWorker() {
  running = false;
  if (startupTimer) clearTimeout(startupTimer);
  startupTimer = null;
  if (pollTimer) clearTimeout(pollTimer);
  pollTimer = null;
}

module.exports = {
  processExtractionQueueJobs,
  startExtractionQueueWorker,
  stopExtractionQueueWorker,
};
