const crypto = require('node:crypto');
const { supabase, isConnected } = require('../db/supabase');
const { EXTRACTION_CONTRACT_VERSION } = require('./extractionSchema');

const PIPELINE_VERSION = `node-hybrid-${EXTRACTION_CONTRACT_VERSION}`;
const DEFAULT_LEASE_SECONDS = 300;

function getConfigHash({ category, preferLocalOpenRouter = false }) {
  return crypto.createHash('sha256')
    .update(JSON.stringify({
      category: category || 'General',
      preferLocalOpenRouter: Boolean(preferLocalOpenRouter),
      pipelineVersion: PIPELINE_VERSION,
    }))
    .digest('hex');
}

function getDocumentDigest(document) {
  return document.file_sha256 || crypto.createHash('sha256')
    .update(`document:${document.id}`)
    .digest('hex');
}

function assessmentYearToFy(assessmentYear) {
  const match = String(assessmentYear || '').match(/^(\d{4})-(\d{2})$/);
  if (!match) return null;
  return `${Number(match[1]) - 1}-${String(Number(match[1]) % 100).padStart(2, '0')}`;
}

async function enqueueExtractionJob({ firmId, document, category, preferLocalOpenRouter = false }) {
  if (!isConnected || !supabase) {
    const error = new Error('Durable extraction queue requires the configured cloud database.');
    error.status = 503;
    error.code = 'EXTRACTION_QUEUE_UNAVAILABLE';
    throw error;
  }
  const payload = {
    firm_id: firmId,
    client_id: document.client_id,
    document_id: document.id,
    assessment_year: document.assessment_year || null,
    doc_sha256: getDocumentDigest(document),
    pipeline_version: PIPELINE_VERSION,
    stage: 'EXTRACT',
    config_hash: getConfigHash({ category, preferLocalOpenRouter }),
    status: 'queued',
  };
  const { data, error } = await supabase.from('extraction_jobs')
    .insert(payload)
    .select('id, document_id, doc_sha256, status, attempt_id, retry_count, created_at')
    .single();
  if (!error) return data;
  if (error.code !== '23505') throw error;

  const { data: existing, error: lookupError } = await supabase.from('extraction_jobs')
    .select('id, document_id, doc_sha256, status, attempt_id, retry_count, created_at')
    .eq('firm_id', firmId)
    .eq('document_id', document.id)
    .eq('doc_sha256', payload.doc_sha256)
    .eq('pipeline_version', PIPELINE_VERSION)
    .eq('stage', 'EXTRACT')
    .eq('config_hash', payload.config_hash)
    .maybeSingle();
  if (lookupError) throw lookupError;
  if (!existing) throw error;
  return existing;
}

function createWorkerResponse() {
  const response = {
    statusCode: 200,
    body: null,
    status(code) {
      response.statusCode = code;
      return response;
    },
    json(body) {
      response.body = body;
      return response;
    },
  };
  return response;
}

function getCompletionForResponse(response) {
  const body = response.body || {};
  if (response.statusCode === 409 && body.code === 'AWAITING_PASSWORD') {
    return { status: 'awaiting_password', message: body.message };
  }
  if (response.statusCode >= 500) {
    return { status: 'failed_retryable', message: body.message || 'Extraction worker request failed.' };
  }
  if (response.statusCode >= 400) {
    return { status: 'dead_letter', message: body.message || 'Extraction reached a terminal review state.' };
  }
  return {
    status: 'completed',
    message: null,
  };
}

async function processExtractionQueueJob(job, { processRequest, workerId, supabaseClient = supabase }) {
  if (!job || typeof processRequest !== 'function') throw new Error('A queue job processor is required.');
  const response = createWorkerResponse();
  let leaseRenewal = null;
  const renewLease = () => {
    if (leaseRenewal) return leaseRenewal;
    leaseRenewal = (async () => {
      try {
        const { data, error } = await supabaseClient.rpc('renew_extraction_job', {
          p_job_id: job.id,
          p_attempt_id: job.attempt_id,
          p_lease_seconds: DEFAULT_LEASE_SECONDS,
        });
        if (error) throw error;
        if (!data) throw new Error('Lease renewal returned no active job.');
      } catch (error) {
        console.error(`[Extraction Queue] Lease renewal failed for job ${job.id}:`, error.message);
      } finally {
        leaseRenewal = null;
      }
    })();
    return leaseRenewal;
  };
  const leaseTimer = setInterval(() => { void renewLease(); }, 60_000);
  leaseTimer.unref?.();
  try {
    await processRequest({
      user: { id: job.firm_id },
      body: { documentId: job.document_id },
      internalQueueWorker: true,
      get: () => undefined,
    }, response);
  } catch (error) {
    response.statusCode = 500;
    response.body = { success: false, message: 'Extraction worker failed before completing the request.' };
    console.error(`[Extraction Queue] Processor ${workerId} failed for job ${job.id}:`, error.message);
  }
  const completion = getCompletionForResponse(response);
  clearInterval(leaseTimer);
  if (leaseRenewal) await leaseRenewal;
  const { data, error } = await supabaseClient.rpc('complete_extraction_job', {
    p_job_id: job.id,
    p_attempt_id: job.attempt_id,
    p_status: completion.status,
    p_artifact_storage_path: null,
    p_artifact_sha256: null,
    p_error_message: typeof completion.message === 'string' ? completion.message.slice(0, 2000) : null,
  });
  if (error) throw error;
  return { response, completion, job: Array.isArray(data) ? data[0] : data };
}

async function claimExtractionQueueJob(workerId, leaseSeconds = DEFAULT_LEASE_SECONDS, supabaseClient = supabase) {
  if (!isConnected || !supabaseClient) return null;
  const { data, error } = await supabaseClient.rpc('claim_extraction_job', {
    p_worker_id: workerId,
    p_lease_seconds: leaseSeconds,
  });
  if (error) throw error;
  return Array.isArray(data) ? data[0] || null : data || null;
}

module.exports = {
  PIPELINE_VERSION,
  claimExtractionQueueJob,
  createWorkerResponse,
  enqueueExtractionJob,
  getCompletionForResponse,
  getConfigHash,
  assessmentYearToFy,
  processExtractionQueueJob,
};
