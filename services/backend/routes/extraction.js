/**
 * TaxFlow.AI — AI Extraction Routes
 *
 * This module handles:
 *  1. Running isolated deterministic extraction, then the selected approved AI fallback
 *  2. Saving extracted structured fields to Supabase
 *  3. Logging every AI API call to the ai_usage_log table (for analytics & billing)
 *
 * Backend Gemini fallback reads from private Supabase Storage. If the desktop has
 * a local OpenRouter key, only provider output is returned to the backend for validation.
 */

const express = require('express');
const { isDeepStrictEqual } = require('node:util');
const router = express.Router();
const { supabase, isConnected } = require('../db/supabase');
const { getGeminiConfig } = require('../lib/aiProvider');
const {
  EXTRACTION_SCHEMAS,
  EXTRACTION_CONTRACT_VERSION,
  validateExtractionData,
  SUPPORTED_EXTRACTION_CATEGORIES,
  getCategoryUserPrompt,
} = require('../lib/extractionSchema');
const { getOwnedClientIds } = require('../lib/ownership');
const { isItrCategory, assertSupportedAssessmentYear } = require('../lib/filingWorkflow');
const { downloadDocument, isOwnedDocumentObject } = require('../lib/documentStorage');
const { saveInvoiceExport } = require('../lib/invoiceExport');
const { saveReviewedExtractionArtifact } = require('../lib/reviewedExtractionArtifact');
const { compareExtractionVersions } = require('../lib/extractionVersioning');
const { getConfiguredGeminiUsageCost, startExtractionRun, finishExtractionRun } = require('../lib/extractionRuns');
const { isGeminiDocumentProcessingApproved } = require('../lib/extractionPolicy');
const { validateExtractedDataQuality } = require('../lib/extractionValidation');
const { getExtractionProfileCoverage } = require('../lib/extractionProfiles');
const { ORVEXA_EXTRACTION_SYSTEM_PROMPT } = require('../lib/systemPrompt');
const { fetchWithRetry } = require('../lib/providerRequest');
const { getWorkerDisposition, hasUsableExtractionData, getClassificationMismatch } = require('../lib/hybridExtraction');
const { fuseExtractionCandidates } = require('../lib/extractionFusion');
const { enqueueExtractionJob } = require('../lib/extractionQueue');
const { reconcileClientCase, fyFromAssessmentYear } = require('../lib/reconciliationService');
const { consume: consumeRateLimit, RateLimiterUnavailableError } = require('../lib/rateLimiter');
const { classifyReviewSessionError } = require('../lib/supabaseErrors');
const {
  getExtractionAliases,
  mapExtractionFields,
  normalizePracticeAlias,
} = require('../lib/extractionAliases');
const REVIEW_SESSION_UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
const REVIEW_SESSION_STATUSES = new Set([
  'waiting_upload', 'queued', 'uploading', 'extracting', 'awaiting_password', 'ready_for_review', 'approved', 'failed', 'cancelled',
]);

function sendReviewSessionError(res, operation, error, fallbackMessage) {
  const classified = classifyReviewSessionError(error, fallbackMessage);
  console.error(
    `[Extraction] ${operation} failed (code=${error?.code || 'unknown'}, mapped=${classified.code}):`,
    error?.message || error,
  );
  return res.status(classified.status).json({
    success: false,
    code: classified.code,
    retryable: classified.retryable,
    message: classified.message,
  });
}
const {
  saveExtractionVersion,
  processDocumentExtraction,
  GeminiProviderAdapter,
  parseAndValidateExtractionOutput,
} = require('../lib/extractionEngine');
const {
  canonicalResultToExtractionPayload,
  runPythonExtractionWorker,
} = require('../lib/pythonExtractionBridge');

async function createLocalOpenRouterChallenge({ req, res, document, category, model, fieldAliases }) {
  if (typeof model !== 'string' || !model.trim() || model.length > 200) {
    const error = new Error('Choose an OpenRouter model in Settings before AI fallback is required.');
    error.status = 409;
    error.code = 'LOCAL_OPENROUTER_MODEL_REQUIRED';
    throw error;
  }
  const extractionRunId = await startExtractionRun({
    userId: req.user.id,
    document,
    provider: 'openrouter_local',
    model,
    schemaVersion: `${category.toLowerCase()}-v${EXTRACTION_CONTRACT_VERSION}`,
    usageSource: 'client_reported',
  });
  if (!extractionRunId) {
    const error = new Error('Could not start a durable local OpenRouter extraction run.');
    error.status = 503;
    throw error;
  }

  const { error: stateError } = await supabase.from('documents_metadata')
    .update({
      extraction_status: 'awaiting_local_provider',
      pipeline_state: 'EXTRACTING',
      updated_at: new Date().toISOString(),
    })
    .eq('id', document.id)
    .eq('client_id', document.client_id);
  if (stateError) {
    await finishExtractionRun(extractionRunId, {
      status: 'failed',
      errorCode: 'LOCAL_PROVIDER_HANDOFF_FAILED',
      errorMessage: 'The local extraction task could not be prepared.',
    });
    throw stateError;
  }

  return res.status(409).json({
    success: false,
    code: 'LOCAL_OPENROUTER_REQUIRED',
    message: 'The deterministic result needs AI extraction. Continue with the selected OpenRouter model on this device.',
    data: {
      extractionRunId,
      fileName: document.file_name,
      systemPrompt: ORVEXA_EXTRACTION_SYSTEM_PROMPT,
      userPrompt: getCategoryUserPrompt(category, {
        assessmentYear: document.assessment_year,
        clientName: document.client_name,
        fieldAliases,
      }),
    },
  });
}

router.get('/aliases', async (req, res) => {
  const category = typeof req.query.category === 'string' ? req.query.category : '';
  try {
    if (!isConnected || !supabase) {
      return res.status(503).json({ success: false, message: 'Field aliases require the configured cloud database.' });
    }
    const aliases = await getExtractionAliases(req.user.id, category, supabase);
    return res.json({
      success: true,
      data: {
        aliases: [...aliases.values()].map(alias => ({
          id: alias.id || null,
          aliasLabel: alias.aliasLabel,
          canonicalField: alias.canonicalField,
          source: alias.source,
        })),
        canonicalFields: Object.keys(EXTRACTION_SCHEMAS[category]?.properties || {}),
      },
    });
  } catch (error) {
    return res.status(error.status || 500).json({ success: false, message: error.message });
  }
});

router.post('/aliases', async (req, res) => {
  if (!isConnected || !supabase) {
    return res.status(503).json({ success: false, message: 'Field aliases require the configured cloud database.' });
  }
  try {
    const alias = normalizePracticeAlias(req.body || {});
    const { data: existing, error: lookupError } = await supabase.from('extraction_field_aliases')
      .select('id')
      .eq('owner_user_id', req.user.id)
      .eq('category', alias.category)
      .eq('normalized_alias', alias.normalizedAlias)
      .maybeSingle();
    if (lookupError) throw lookupError;

    const query = existing
      ? supabase.from('extraction_field_aliases').update({
        alias_label: alias.aliasLabel,
        canonical_field: alias.canonicalField,
        updated_at: new Date().toISOString(),
      }).eq('id', existing.id).eq('owner_user_id', req.user.id)
      : supabase.from('extraction_field_aliases').insert({
        owner_user_id: req.user.id,
        created_by: req.user.id,
        category: alias.category,
        alias_label: alias.aliasLabel,
        normalized_alias: alias.normalizedAlias,
        canonical_field: alias.canonicalField,
      });
    const { data, error } = await query.select('id, alias_label, category, canonical_field').single();
    if (error) throw error;
    return res.status(existing ? 200 : 201).json({
      success: true,
      data: {
        id: data.id,
        aliasLabel: data.alias_label,
        canonicalField: data.canonical_field,
        source: 'practice',
      },
    });
  } catch (error) {
    if (error.code === '23505') {
      return res.status(409).json({ success: false, message: 'This source label already has a practice alias.' });
    }
    return res.status(error.status || 500).json({ success: false, message: error.message });
  }
});

router.delete('/aliases/:id', async (req, res) => {
  if (!isConnected || !supabase) {
    return res.status(503).json({ success: false, message: 'Field aliases require the configured cloud database.' });
  }
  try {
    const { data, error } = await supabase.from('extraction_field_aliases')
      .delete()
      .eq('id', req.params.id)
      .eq('owner_user_id', req.user.id)
      .select('id')
      .maybeSingle();
    if (error) throw error;
    if (!data) return res.status(404).json({ success: false, message: 'Practice alias not found.' });
    return res.json({ success: true });
  } catch (error) {
    return res.status(500).json({ success: false, message: 'Practice alias could not be removed.' });
  }
});

router.get('/review-sessions/active', async (req, res) => {
  if (!isConnected || !supabase) {
    return res.status(503).json({
      success: false,
      code: 'REVIEW_SESSION_DB_DISCONNECTED',
      retryable: true,
      message: 'Durable review sessions require the configured cloud database.',
    });
  }
  try {
    const { data: activeSessions, error: sessionError } = await supabase.from('extraction_review_sessions')
      .select('id, client_id, status, created_at, updated_at')
      .eq('user_id', req.user.id)
      .eq('status', 'active')
      .order('updated_at', { ascending: false })
      .limit(1);
    if (sessionError) throw sessionError;
    let session = Array.isArray(activeSessions) ? activeSessions[0] || null : activeSessions || null;
    if (!session) return res.json({ success: true, data: null });

    const { data: items, error: itemsError } = await supabase.from('extraction_review_session_items')
      .select('id, document_id, queue_order, source_kind, file_name, category, assessment_year, status, error_message')
      .eq('session_id', session.id)
      .order('queue_order', { ascending: true });
    if (itemsError) throw itemsError;

    const documentIds = (items || []).map(item => item.document_id).filter(Boolean);
    let documentsById = new Map();
    const envelopesByDocumentId = new Map();
    const reconciledItemIds = new Set();
    if (documentIds.length) {
      const { data: documents, error: documentsError } = await supabase.from('documents_metadata')
        .select('id, file_name, category, status, extracted_data, extraction_status, current_extraction_version')
        .in('id', documentIds)
        .is('deletion_requested_at', null);
      if (documentsError) throw documentsError;
      documentsById = new Map((documents || []).map(document => [document.id, document]));

      // Envelopes (evidence/warnings/score) enrich the review UI but are optional;
      // a failure here must not block restoring the active review session.
      try {
        const { data: versions, error: versionsError } = await supabase.from('extraction_versions')
          .select('document_id, version_number, data')
          .in('document_id', documentIds)
          .order('version_number', { ascending: false });
        if (versionsError) {
          console.warn('[Extraction] Could not load extraction envelopes during session restore:', versionsError.message);
        } else {
          for (const version of versions || []) {
            if (!envelopesByDocumentId.has(version.document_id)) {
              envelopesByDocumentId.set(version.document_id, version.data);
            }
          }
        }
      } catch (versionsErr) {
        console.warn('[Extraction] Extraction envelope lookup threw during session restore:', versionsErr?.message || versionsErr);
      }

      const alreadyApproved = (items || []).filter(item =>
        item.status === 'ready_for_review' && documentsById.get(item.document_id)?.status === 'Verified');
      let sessionClosedDuringSync = false;
      for (const item of alreadyApproved) {
        const { error: syncError } = await supabase.rpc('update_extraction_review_session_item', {
          p_user_id: req.user.id,
          p_session_id: session.id,
          p_item_id: item.id,
          p_status: 'approved',
          p_document_id: item.document_id,
          p_error_message: null,
        });
        if (syncError) {
          if (syncError.code === 'P0002') {
            sessionClosedDuringSync = true;
            console.warn('[Extraction] Session or item closed during restore reconciliation:', syncError.message);
            break;
          }
          console.warn('[Extraction] Non-fatal error reconciling verified review item:', syncError.code || '', syncError.message);
          continue;
        }
        reconciledItemIds.add(item.id);
      }
      if (reconciledItemIds.size > 0 || sessionClosedDuringSync) {
        const refreshed = await supabase.from('extraction_review_sessions')
          .select('id, client_id, status, created_at, updated_at')
          .eq('user_id', req.user.id)
          .eq('status', 'active')
          .order('updated_at', { ascending: false })
          .limit(1);
        if (refreshed.error) throw refreshed.error;
        const refreshedSession = Array.isArray(refreshed.data) ? refreshed.data[0] || null : refreshed.data || null;
        if (!refreshedSession) return res.json({ success: true, data: null });
        session = refreshedSession;
      }
    }

    return res.json({
      success: true,
      data: {
        ...session,
        items: (items || []).map(item => ({
          ...item,
          status: reconciledItemIds.has(item.id) ? 'approved' : item.status,
          error_message: reconciledItemIds.has(item.id) ? null : item.error_message,
          document: item.document_id ? documentsById.get(item.document_id) || null : null,
          extractionEnvelope: item.document_id ? envelopesByDocumentId.get(item.document_id) || null : null,
        })),
      },
    });
  } catch (error) {
    return sendReviewSessionError(
      res,
      'Could not restore the active review session',
      error,
      'The active extraction review session could not be restored. Your cloud documents remain unchanged.',
    );
  }
});

router.post('/review-sessions', async (req, res) => {
  if (!isConnected || !supabase) {
    return res.status(503).json({ success: false, message: 'Durable review sessions require the configured cloud database.' });
  }
  const clientId = req.body?.clientId;
  if (typeof clientId !== 'string' || !REVIEW_SESSION_UUID.test(clientId)) {
    return res.status(400).json({ success: false, message: 'A valid client ID is required to start a review session.' });
  }
  try {
    const { data, error } = await supabase.rpc('start_extraction_review_session', {
      p_user_id: req.user.id,
      p_client_id: clientId,
    });
    if (error) {
      if (error.code === 'P0002') return res.status(404).json({ success: false, message: error.message });
      if (error.code === '23505') {
        return res.status(409).json({ success: false, code: 'ACTIVE_REVIEW_SESSION', message: 'Finish or cancel the active review session before starting another client queue.' });
      }
      throw error;
    }
    return res.status(201).json({ success: true, data });
  } catch (error) {
    return sendReviewSessionError(res, 'Could not start review session', error, 'The review session could not be started. No files were processed.');
  }
});

router.post('/review-sessions/:sessionId/items', async (req, res) => {
  if (!isConnected || !supabase) {
    return res.status(503).json({ success: false, message: 'Durable review sessions require the configured cloud database.' });
  }
  if (!REVIEW_SESSION_UUID.test(req.params.sessionId)) {
    return res.status(400).json({ success: false, message: 'A valid review session ID is required.' });
  }
  const items = req.body?.items;
  if (!Array.isArray(items) || items.length < 1 || items.length > 100) {
    return res.status(400).json({ success: false, message: 'Add between 1 and 100 documents to the review session.' });
  }
  const normalizedItems = [];
  for (const item of items) {
    if (!item || typeof item.fileName !== 'string' || !item.fileName.trim() || item.fileName.length > 255
      || !['upload', 'cloud'].includes(item.sourceKind)
      || !SUPPORTED_EXTRACTION_CATEGORIES.includes(item.category)
      || (item.documentId !== undefined && item.documentId !== null && !REVIEW_SESSION_UUID.test(item.documentId))
      || (item.assessmentYear !== undefined && item.assessmentYear !== null && typeof item.assessmentYear !== 'string')) {
      return res.status(400).json({ success: false, message: 'One or more review queue documents are invalid.' });
    }
    if (item.sourceKind === 'cloud' && !item.documentId) {
      return res.status(400).json({ success: false, message: 'A cloud queue item must reference its selected document.' });
    }
    normalizedItems.push({
      documentId: item.documentId || null,
      sourceKind: item.sourceKind,
      fileName: item.fileName.trim(),
      category: item.category,
      assessmentYear: item.assessmentYear || null,
    });
  }
  try {
    const { data, error } = await supabase.rpc('append_extraction_review_session_items', {
      p_user_id: req.user.id,
      p_session_id: req.params.sessionId,
      p_items: normalizedItems,
    });
    if (error) {
      if (error.code === 'P0002') return res.status(404).json({ success: false, message: error.message });
      if (error.code === '22023') return res.status(400).json({ success: false, message: error.message });
      throw error;
    }
    return res.status(201).json({ success: true, data: data || [] });
  } catch (error) {
    return sendReviewSessionError(res, 'Could not append review queue items', error, 'The review queue could not be saved.');
  }
});

router.patch('/review-sessions/:sessionId/items/:itemId', async (req, res) => {
  if (!isConnected || !supabase) {
    return res.status(503).json({ success: false, message: 'Durable review sessions require the configured cloud database.' });
  }
  if (!REVIEW_SESSION_UUID.test(req.params.sessionId) || !REVIEW_SESSION_UUID.test(req.params.itemId)
    || !REVIEW_SESSION_STATUSES.has(req.body?.status)) {
    return res.status(400).json({ success: false, message: 'The review queue update is invalid.' });
  }
  const documentId = req.body?.documentId;
  if (documentId !== undefined && documentId !== null && (typeof documentId !== 'string' || !REVIEW_SESSION_UUID.test(documentId))) {
    return res.status(400).json({ success: false, message: 'The uploaded document reference is invalid.' });
  }
  try {
    const { data, error } = await supabase.rpc('update_extraction_review_session_item', {
      p_user_id: req.user.id,
      p_session_id: req.params.sessionId,
      p_item_id: req.params.itemId,
      p_status: req.body.status,
      p_document_id: documentId || null,
      p_error_message: typeof req.body.errorMessage === 'string' ? req.body.errorMessage.slice(0, 1000) : null,
    });
    if (error) {
      if (error.code === 'P0002') return res.status(404).json({ success: false, message: error.message });
      if (error.code === '22023') return res.status(409).json({ success: false, message: error.message });
      throw error;
    }
    return res.json({ success: true, data });
  } catch (error) {
    return sendReviewSessionError(res, 'Could not update review queue item', error, 'The review queue status could not be saved.');
  }
});

router.delete('/review-sessions/:sessionId', async (req, res) => {
  if (!isConnected || !supabase) {
    return res.status(503).json({ success: false, message: 'Durable review sessions require the configured cloud database.' });
  }
  if (!REVIEW_SESSION_UUID.test(req.params.sessionId)) {
    return res.status(400).json({ success: false, message: 'A valid review session ID is required.' });
  }
  try {
    const { data, error } = await supabase.rpc('cancel_extraction_review_session', {
      p_user_id: req.user.id,
      p_session_id: req.params.sessionId,
    });
    if (error) {
      if (error.code === 'P0002') return res.status(404).json({ success: false, message: error.message });
      throw error;
    }
    return res.json({ success: true, data });
  } catch (error) {
    return sendReviewSessionError(res, 'Could not cancel review session', error, 'The review session could not be cancelled.');
  }
});

router.post('/local-provider-runs/:runId/fail', async (req, res) => {
  if (!isConnected || !supabase) {
    return res.status(503).json({ success: false, message: 'Cloud extraction is unavailable because the database is not connected.' });
  }
  const { status } = req.body || {};
  if (!REVIEW_SESSION_UUID.test(req.params.runId)
    || !['failed', 'cancelled'].includes(status)) {
    return res.status(400).json({ success: false, message: 'A valid local extraction run and failure status are required.' });
  }
  try {
    const { data: run, error } = await supabase.from('extraction_runs')
      .select('id, user_id, client_id, document_id, provider, status')
      .eq('id', req.params.runId)
      .eq('user_id', req.user.id)
      .maybeSingle();
    if (error) throw error;
    if (!run || run.provider !== 'openrouter_local' || run.status !== 'processing') {
      return res.status(404).json({ success: false, message: 'The active local OpenRouter extraction run was not found.' });
    }
    const { data: failedDocument, error: documentStatusError } = await supabase.from('documents_metadata')
      .update({
        extraction_status: 'extraction_failed',
        pipeline_state: 'FAILED_RETRYABLE',
        extraction_error: status === 'cancelled'
          ? 'Local OpenRouter extraction was cancelled.'
          : 'Local OpenRouter extraction failed before review.',
        updated_at: new Date().toISOString(),
      })
      .eq('id', run.document_id)
      .eq('client_id', run.client_id)
      .in('extraction_status', ['awaiting_local_provider', 'extraction_failed'])
      .select('id')
      .maybeSingle();
    if (documentStatusError) throw documentStatusError;
    if (!failedDocument) {
      return res.status(409).json({ success: false, message: 'The source document is no longer waiting for local extraction.' });
    }

    const runFinished = await finishExtractionRun(run.id, {
      status,
      errorCode: status === 'cancelled' ? 'LOCAL_PROVIDER_CANCELLED' : 'LOCAL_PROVIDER_FAILED',
      errorMessage: status === 'cancelled'
        ? 'The local OpenRouter extraction was cancelled.'
        : 'The local OpenRouter extraction did not complete.',
    });
    if (!runFinished) throw new Error('The local extraction run status could not be saved.');
    return res.json({ success: true, data: { id: run.id, status } });
  } catch (error) {
    console.error('[Extraction] Could not record local OpenRouter failure:', error.message);
    return res.status(503).json({ success: false, message: 'The local extraction attempt status could not be saved.' });
  }
});

router.get('/jobs/:jobId', async (req, res) => {
  if (!isConnected || !supabase) {
    return res.status(503).json({ success: false, message: 'Extraction job status requires the cloud database.' });
  }
  if (!REVIEW_SESSION_UUID.test(req.params.jobId)) {
    return res.status(400).json({ success: false, message: 'A valid extraction job ID is required.' });
  }
  try {
    const { data, error } = await supabase.from('extraction_jobs')
      .select('id, document_id, stage, status, attempt_id, retry_count, max_retries, dead_letter_reason, created_at, updated_at')
      .eq('id', req.params.jobId)
      .eq('firm_id', req.user.id)
      .maybeSingle();
    if (error) throw error;
    if (!data) return res.status(404).json({ success: false, message: 'Extraction job not found.' });
    if (data.status === 'completed') {
      const ownedClientIds = await getOwnedClientIds(req.user.id);
      const { data: document, error: documentError } = await supabase.from('documents_metadata')
        .select('id, extracted_data, current_extraction_version, extraction_status, category, confidence_score')
        .eq('id', data.document_id)
        .in('client_id', ownedClientIds.length ? ownedClientIds : ['00000000-0000-0000-0000-000000000000'])
        .maybeSingle();
      if (documentError) throw documentError;
      return res.json({ success: true, data: { ...data, result: document || null } });
    }
    return res.json({ success: true, data });
  } catch (error) {
    console.error('[Extraction] Could not load extraction job status:', error.message);
    return res.status(503).json({ success: false, message: 'Extraction job status is temporarily unavailable.' });
  }
});

router.post('/jobs/:jobId/retry', async (req, res) => {
  if (!isConnected || !supabase) {
    return res.status(503).json({ success: false, message: 'Extraction job retry requires the cloud database.' });
  }
  if (!REVIEW_SESSION_UUID.test(req.params.jobId)) {
    return res.status(400).json({ success: false, message: 'A valid extraction job ID is required.' });
  }
  try {
    const { data: existing, error: lookupError } = await supabase.from('extraction_jobs')
      .select('id, status')
      .eq('id', req.params.jobId)
      .eq('firm_id', req.user.id)
      .maybeSingle();
    if (lookupError) throw lookupError;
    if (!existing) return res.status(404).json({ success: false, message: 'Extraction job not found.' });
    if (existing.status !== 'dead_letter') {
      return res.status(409).json({
        success: false,
        message: 'Only a terminally failed extraction job can be retried.',
      });
    }

    const { data, error } = await supabase.rpc('retry_dead_letter_extraction_job', {
      p_job_id: existing.id,
      p_firm_id: req.user.id,
    });
    if (error) throw error;
    const job = Array.isArray(data) ? data[0] : data;
    if (!job) {
      return res.status(409).json({
        success: false,
        message: 'This job changed before it could be retried. Refresh its status and try again.',
      });
    }
    return res.status(202).json({ success: true, data: job });
  } catch (error) {
    console.error('[Extraction] Could not retry extraction job:', error.message);
    return res.status(503).json({ success: false, message: 'The extraction job could not be retried right now.' });
  }
});

router.get('/reconciliation/:clientId', async (req, res) => {
  if (!isConnected || !supabase) {
    return res.status(503).json({ success: false, message: 'Reconciliation requires the cloud database.' });
  }
  const fy = typeof req.query.fy === 'string' ? req.query.fy : '';
  if (!REVIEW_SESSION_UUID.test(req.params.clientId) || !/^\d{4}-\d{2}$/.test(fy)) {
    return res.status(400).json({ success: false, message: 'A valid client ID and financial year are required.' });
  }
  try {
    const { data, error } = await supabase.from('reconciliation_results')
      .select('client_id, fy, findings, finding_count, updated_at')
      .eq('client_id', req.params.clientId)
      .eq('firm_id', req.user.id)
      .eq('fy', fy)
      .maybeSingle();
    if (error) throw error;
    if (!data) return res.status(404).json({ success: false, message: 'No reconciliation result is available yet.' });
    return res.json({ success: true, data });
  } catch (error) {
    console.error('[Extraction] Could not load reconciliation result:', error.message);
    return res.status(503).json({ success: false, message: 'Reconciliation results are temporarily unavailable.' });
  }
});

router.post('/local-provider-result', async (req, res) => {
  const {
    documentId,
    category,
    extractionRunId,
    model,
    rawText,
    inputTokens,
    outputTokens,
    durationMs,
    providerRequestId,
  } = req.body || {};
  if (typeof documentId !== 'string' || !REVIEW_SESSION_UUID.test(documentId)
    || typeof extractionRunId !== 'string' || !REVIEW_SESSION_UUID.test(extractionRunId)
    || typeof category !== 'string' || !SUPPORTED_EXTRACTION_CATEGORIES.includes(category)
    || typeof model !== 'string' || !model.trim() || model.length > 200
    || typeof rawText !== 'string' || !rawText.trim() || rawText.length > 200_000
    || !Number.isSafeInteger(inputTokens) || inputTokens < 0 || inputTokens > 2_000_000_000
    || !Number.isSafeInteger(outputTokens) || outputTokens < 0 || outputTokens > 2_000_000_000
    || !Number.isSafeInteger(durationMs) || durationMs < 0 || durationMs > 600_000
    || (providerRequestId !== null && providerRequestId !== undefined
      && (typeof providerRequestId !== 'string' || providerRequestId.length > 255))) {
    return res.status(400).json({ success: false, message: 'The local OpenRouter extraction result is invalid or too large.' });
  }

  let runId = null;
  try {
    if (!isConnected || !supabase) {
      return res.status(503).json({ success: false, message: 'Cloud extraction storage is unavailable.' });
    }
    const ownedClientIds = await getOwnedClientIds(req.user.id);
    const [{ data: document, error: documentError }, { data: run, error: runError }] = await Promise.all([
      supabase.from('documents_metadata')
        .select('id, client_id, file_name, client_name, category, assessment_year, mime_type, file_type, file_size_kb, file_sha256, current_extraction_version, extraction_status, source, storage_bucket, storage_object_path, deletion_requested_at')
        .eq('id', documentId)
        .is('deletion_requested_at', null)
        .in('client_id', ownedClientIds.length ? ownedClientIds : ['00000000-0000-0000-0000-000000000000'])
        .maybeSingle(),
      supabase.from('extraction_runs')
        .select('id, document_id, user_id, provider, model, status')
        .eq('id', extractionRunId)
        .eq('user_id', req.user.id)
        .maybeSingle(),
    ]);
    if (documentError) throw documentError;
    if (runError) throw runError;
    if (!document || document.source === 'Telegram') {
      return res.status(404).json({ success: false, message: 'The source document was not found.' });
    }
    if (!isOwnedDocumentObject({
      bucket: document.storage_bucket,
      objectKey: document.storage_object_path,
      userId: req.user.id,
      clientId: document.client_id,
      documentId: document.id,
    })) {
      return res.status(409).json({ success: false, message: 'The source document is not available in private storage.' });
    }
    if (document.extraction_status !== 'awaiting_local_provider' || document.category !== category
      || !run || run.document_id !== document.id || run.provider !== 'openrouter_local'
      || run.status !== 'processing' || run.model !== model) {
      return res.status(409).json({ success: false, message: 'This local extraction request is no longer active. Retry extraction from the queue.' });
    }
    runId = run.id;

    const fieldAliases = await getExtractionAliases(req.user.id, category, supabase);
    const parsed = parseAndValidateExtractionOutput(rawText, category, fieldAliases);
    const { data: deterministicVersion, error: deterministicVersionError } = await supabase
      .from('extraction_versions')
      .select('data, version_number')
      .eq('document_id', document.id)
      .eq('version_kind', 'deterministic')
      .order('version_number', { ascending: false })
      .limit(1)
      .maybeSingle();
    if (deterministicVersionError) throw deterministicVersionError;

    const deterministicEnvelope = deterministicVersion?.data || null;
    const deterministicData = deterministicEnvelope?.source_data
      && typeof deterministicEnvelope.source_data === 'object'
      ? deterministicEnvelope.source_data
      : {};
    const deterministicEvidence = {};
    const deterministicConfidence = {};
    for (const [field, fieldValue] of Object.entries(deterministicEnvelope?.fields || {})) {
      if (fieldValue && (fieldValue.page || fieldValue.raw_text)) {
        deterministicEvidence[field] = {
          page: fieldValue.page,
          quote: fieldValue.raw_text,
        };
      }
      if (fieldValue?.confidence !== null && fieldValue?.confidence !== undefined) {
        deterministicConfidence[field] = fieldValue.confidence;
      }
    }
    const blockedFields = new Set(
      (deterministicEnvelope?.warnings || [])
        .filter(warning => warning?.code === 'FIELD_CONFLICT' && typeof warning.path === 'string')
        .map(warning => warning.path),
    );
    const fused = fuseExtractionCandidates({
      deterministicData,
      deterministicEvidence,
      deterministicConfidence,
      providerData: parsed.extractedData,
      providerEvidence: parsed.fieldEvidence,
      providerConfidence: parsed.fieldConfidence,
      blockedFields,
    });
    const finalData = validateExtractionData(fused.extractedData, category);
    const coverage = getExtractionProfileCoverage(finalData, category);
    const validationWarnings = [
      ...(deterministicEnvelope?.warnings || []),
      ...fused.reviewWarnings,
      ...validateExtractedDataQuality(finalData, category),
      ...(coverage.complete ? [] : [{
        code: 'REQUIRED_FIELDS_MISSING',
        message: `The ${category} extraction profile is incomplete. Missing one field from each group: ${coverage.missingGroups.map(group => group.join(' or ')).join('; ')}.`,
        status: 'review',
      }]),
    ];
    const versionResult = await saveExtractionVersion({
      userId: req.user.id,
      document,
      data: finalData,
      category,
      queueAttempt: req.extractionJobAttempt || null,
      versionKind: document.current_extraction_version ? 'ai_rerun' : 'ai',
      providerScore: parsed.providerPayload?.model_overall_confidence
        ?? parsed.providerPayload?.accuracy_score
        ?? parsed.providerPayload?.confidence_score,
      providerRaw: parsed.providerPayload,
      fieldConfidence: fused.fieldConfidence,
      fieldEvidence: fused.fieldEvidence,
      fieldCandidates: fused.fieldCandidates,
      fieldSourceLabels: parsed.fieldSourceLabels,
      aliasMappings: parsed.aliasMappings,
      confidenceSource: 'openrouter_local',
      validationWarnings,
      extractionRunId,
      supabaseClient: supabase,
    });
    const { data: updatedDocument, error: updateError } = await supabase.from('documents_metadata')
      .update({
        status: 'Extracted',
        extraction_status: 'needs_review',
        pipeline_state: 'NEEDS_REVIEW',
        extracted_data: finalData,
        category,
        confidence_score: versionResult.envelope?.overall_score?.review_score
          ?? versionResult.envelope?.overall_score?.computed_score
          ?? null,
        updated_at: new Date().toISOString(),
      })
      .eq('id', document.id)
      .eq('client_id', document.client_id)
      .eq('current_extraction_version', versionResult.version.version_number)
      .select()
      .single();
    if (updateError) throw updateError;

    await finishExtractionRun(extractionRunId, {
      status: 'succeeded',
      inputTokens,
      outputTokens,
      durationMs,
      providerRequestId,
      costSource: 'unknown',
    });
    const { error: usageError } = await supabase.from('ai_usage_log').insert([{
      client_id: document.client_id,
      document_id: document.id,
      operation: 'extraction',
      model_used: model,
      input_tokens: inputTokens,
      output_tokens: outputTokens,
      cost_usd: 0,
      cost_source: 'unknown',
      duration_ms: durationMs,
      success: true,
      usage_source: 'client_reported',
    }]);
    if (usageError) console.warn('[Extraction] Local OpenRouter usage logging was skipped:', usageError.message);

    return res.json({
      success: true,
      source: 'openrouter_local',
      message: 'OpenRouter extraction is ready for human review.',
      data: {
        ...updatedDocument,
        extraction_version: versionResult.version || null,
        extraction_envelope: versionResult.envelope || null,
      },
      review_warnings: validationWarnings,
    });
  } catch (error) {
    if (runId) {
      await finishExtractionRun(runId, {
        status: 'failed',
        errorCode: 'LOCAL_RESULT_VALIDATION_FAILED',
        errorMessage: 'The local OpenRouter result could not be validated or saved.',
      });
    }
    console.error('[Extraction] Local OpenRouter result could not be finalized:', error.message);
    return res.status(Number.isInteger(error.status) ? error.status : 503).json({
      success: false,
      code: error.status === 502 ? 'LOCAL_PROVIDER_INVALID_OUTPUT' : undefined,
      message: error.message || 'The local OpenRouter result could not be validated or saved.',
    });
  }
});

/**
 * POST /api/v1/extraction/process
 * Read private source → Run deterministic extraction → Use selected AI fallback if needed
 * Body: { documentId, category? }
 */
async function processExtractionRequest(req, res) {
  const startTime = Date.now();
  const {
    documentId,
    category,
    pdfPassword,
    preferLocalOpenRouter = false,
    localOpenRouterModel,
  } = req.body || {};

  if (typeof documentId !== 'string' || !REVIEW_SESSION_UUID.test(documentId)) {
    return res.status(400).json({ success: false, message: 'A valid documentId is required.' });
  }
  if (!req.internalQueueWorker && isConnected && supabase) {
    try {
      const rate = await consumeRateLimit(`extraction:process:user:${req.user.id}:minute`, 20, 60);
      if (!rate.allowed) {
        res.setHeader('Retry-After', String(rate.retryAfterSeconds));
        return res.status(429).json({ success: false, message: 'Too many extraction requests. Please wait a moment and retry.' });
      }
    } catch (rlErr) {
      if (rlErr instanceof RateLimiterUnavailableError) {
        return res.status(503).json({ success: false, code: rlErr.code, message: rlErr.message });
      }
    }
  }
  if (typeof preferLocalOpenRouter !== 'boolean'
    || (localOpenRouterModel !== undefined && (typeof localOpenRouterModel !== 'string'
      || localOpenRouterModel.length > 200))
    || (!preferLocalOpenRouter && localOpenRouterModel !== undefined)) {
    return res.status(400).json({ success: false, message: 'The local OpenRouter model selection is invalid.' });
  }
  if (pdfPassword !== undefined && (typeof pdfPassword !== 'string' || pdfPassword.length > 256)) {
    return res.status(400).json({ success: false, message: 'The PDF password is invalid or too long.' });
  }

  let ownedDocument = null;
  let extractionClaimed = false;
  let extractionRunId = null;
  let deterministicRunId = null;
  const reconcileAfterSyncExtraction = async (document) => {
    if (req.internalQueueWorker) return;
    try {
      const fy = fyFromAssessmentYear(document.assessment_year);
      if (!fy) return;
      await reconcileClientCase({ firmId: req.user.id, clientId: document.client_id, fy });
    } catch (error) {
      console.error(`[Extraction] Reconciliation failed for client=${document.client_id}:`, error.message);
    }
  };
  try {
    // Step 1: Fetch document metadata from Supabase (or fallback)
    let doc = null;
    if (isConnected && supabase) {
      const ownedClientIds = await getOwnedClientIds(req.user.id);
      const { data, error } = await supabase
        .from('documents_metadata').select('id,client_id,client_name,file_name,file_type,file_size_kb,category,source,status,vault_path,assessment_year,confidence_score,extracted_data,verified_by,verified_at,whatsapp_message_id,created_at,storage_bucket,storage_object_path,file_sha256,mime_type,deletion_requested_at,updated_at,extraction_status,current_extraction_version,approved_extraction_version,extraction_schema_version,upload_purpose_code,upload_purpose_text,classification_status,pipeline_state,extraction_error,extraction_cancel_requested_at').eq('id', documentId).is('deletion_requested_at', null)
        .in('client_id', ownedClientIds.length ? ownedClientIds : ['00000000-0000-0000-0000-000000000000']).single();
      if (error) throw new Error(`Document not found in database: ${error.message}`);
      doc = data;
      ownedDocument = doc;
    } else {
      return res.status(503).json({
        success: false,
        message: 'Cloud extraction is unavailable in this environment. Reconnect to the configured database and extraction provider.',
      });
    }

    if (doc.source === 'Telegram') {
      return res.status(404).json({ success: false, message: 'Telegram files are not available for extraction. Use the secure client portal for document uploads.' });
    }
    if (doc.file_sha256) {
      const { data: duplicateDocument, error: duplicateError } = await supabase
        .from('documents_metadata')
        .select('id, file_name, status')
        .eq('client_id', doc.client_id)
        .eq('file_sha256', doc.file_sha256)
        .neq('id', doc.id)
        .in('status', ['Extracted', 'Verified'])
        .not('extracted_data', 'is', null)
        .limit(1)
        .maybeSingle();
      if (duplicateError) throw duplicateError;
      if (duplicateDocument) {
        return res.status(409).json({
          success: false,
          code: 'DUPLICATE_DOCUMENT',
          message: 'This exact document was already extracted for this client. Review the existing result instead of running another paid extraction.',
          data: { existingDocumentId: duplicateDocument.id, existingFileName: duplicateDocument.file_name },
        });
      }
    }
    const docCategory = category || doc.category || 'General';
    if (!SUPPORTED_EXTRACTION_CATEGORIES.includes(docCategory)) {
      return res.status(422).json({ success: false, message: `The extraction category "${docCategory}" is not supported yet.` });
    }
    const fieldAliases = await getExtractionAliases(req.user.id, docCategory, supabase);
    if (isItrCategory(docCategory)) {
      try {
        assertSupportedAssessmentYear(doc.assessment_year);
      } catch (assessmentYearError) {
        return res.status(409).json({ success: false, message: `This ITR document needs a supported assessment year before extraction. ${assessmentYearError.message}` });
      }
    }

    // Step 2: Validate private storage reference before setting processing status
    if (!doc.storage_bucket || !doc.storage_object_path || !isOwnedDocumentObject({
        bucket: doc.storage_bucket,
        objectKey: doc.storage_object_path,
        userId: req.user.id,
        clientId: doc.client_id,
        documentId: doc.id
      })) {
      console.error(`[Extraction] Refusing unexpected cloud storage reference for document ${doc.id}.`);
      return res.status(409).json({ success: false, message: 'This document has not been migrated to private cloud storage.' });
    }
    const mimeType = doc.mime_type || getMimeType(doc.file_type || 'PDF');
    const ALLOWED_EXTRACTION_MIMES = [
      'application/pdf',
      'image/png',
      'image/jpeg',
      'image/webp',
      'application/json',
      'text/csv',
      'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
      'application/vnd.ms-excel',
      'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
      'text/plain',
    ];
    if (!ALLOWED_EXTRACTION_MIMES.includes(mimeType)) {
      return res.status(415).json({ success: false, message: 'Extraction supports PDF, PNG, JPEG, WEBP, JSON, CSV, Excel, DOCX, and TXT documents.' });
    }
    if (pdfPassword !== undefined && mimeType !== 'application/pdf') {
      return res.status(400).json({ success: false, message: 'A PDF password can only be used with a PDF document.' });
    }

    if (process.env.EXTRACTION_ASYNC_ENABLED === 'true'
      && process.env.RUN_WORKERS !== 'false'
      && !req.internalQueueWorker
      && !preferLocalOpenRouter
      && pdfPassword === undefined) {
      let providerModel = null;
      if (isGeminiDocumentProcessingApproved()) {
        try {
          providerModel = (await getGeminiConfig(req.user.id)).model || null;
        } catch (configError) {
          // Preserve deterministic extraction availability; provider setup errors
          // are handled if the deterministic result needs fallback.
          providerModel = 'unavailable';
        }
      }
      const job = await enqueueExtractionJob({
        firmId: req.user.id,
        document: doc,
        category: docCategory,
        preferLocalOpenRouter,
        providerModel,
      });
      return res.status(202).json({
        success: true,
        code: 'EXTRACTION_QUEUED',
        message: 'Extraction was queued safely and will continue in the background.',
        data: {
          jobId: job.id,
          documentId: doc.id,
          status: job.status,
        },
      });
    }

    const { data: claimedDocument, error: processingError } = await supabase.rpc('claim_document_extraction', {
      p_user_id: req.user.id,
      p_document_id: doc.id,
      p_stale_after_seconds: 300,
    });
    if (processingError) throw processingError;
    if (!claimedDocument) {
      return res.status(409).json({ success: false, code: 'EXTRACTION_IN_PROGRESS', message: 'This document is already being extracted. Wait for the current run to finish before retrying.' });
    }
    extractionClaimed = true;
    let deterministicHybridContext = null;
    const { error: categoryError } = await supabase.from('documents_metadata')
      .update({ category: docCategory, extraction_error: null })
      .eq('id', doc.id)
      .eq('client_id', doc.client_id);
    if (categoryError) throw categoryError;

    // Every format passes the isolated intake/security and deterministic worker before provider extraction.
    const deterministicRunStartedAt = Date.now();
    deterministicRunId = await startExtractionRun({
      userId: req.user.id,
      document: doc,
      provider: 'deterministic_worker',
      model: 'orvexa-python-worker',
      schemaVersion: `${docCategory.toLowerCase()}-v${EXTRACTION_CONTRACT_VERSION}`,
      usageSource: 'unknown',
    });
    extractionRunId = deterministicRunId;
    try {
      const fileBuffer = await downloadDocument(doc.storage_bucket, doc.storage_object_path);
      const workerResult = await runPythonExtractionWorker({
        buffer: fileBuffer,
        fileName: doc.file_name,
        docId: doc.id,
        clientId: doc.client_id,
        firmId: req.user.id,
        assessmentYear: doc.assessment_year || '2026-27',
        category: docCategory,
        pdfPassword,
      });
      const workerDisposition = getWorkerDisposition(workerResult);
      const workerRejected = workerDisposition === 'quarantined' || workerDisposition === 'awaiting_password';
      await finishExtractionRun(deterministicRunId, {
        status: workerRejected ? 'failed' : 'succeeded',
        durationMs: Date.now() - deterministicRunStartedAt,
        errorCode: workerRejected ? workerResult.error?.code || workerDisposition.toUpperCase() : null,
        errorMessage: workerRejected ? workerResult.error?.message : null,
      });
      extractionRunId = null;

      const categoryMismatch = getClassificationMismatch(workerResult, docCategory);
      if (categoryMismatch) {
        const mismatchError = new Error(`This file appears to be ${categoryMismatch.detectedCategory}, but it is selected as ${docCategory}. Choose the matching document type and retry.`);
        mismatchError.status = 422;
        mismatchError.code = 'DOCUMENT_CATEGORY_MISMATCH';
        throw mismatchError;
      }

      if (workerDisposition === 'quarantined') {
        const { error: stateError } = await supabase.from('documents_metadata').update({
          extraction_status: 'failed',
          pipeline_state: 'QUARANTINED',
          extraction_error: workerResult.error?.message || 'Document quarantined by security gate.',
          updated_at: new Date().toISOString(),
        }).eq('id', doc.id).eq('client_id', doc.client_id);
        if (stateError) throw stateError;
        return res.status(422).json({
          success: false,
          code: workerResult.error?.code || 'QUARANTINED',
          message: workerResult.error?.message || 'Document failed intake security checks.',
        });
      }

      if (workerDisposition === 'awaiting_password') {
        const { error: stateError } = await supabase.from('documents_metadata').update({
          extraction_status: 'awaiting_password',
          pipeline_state: 'AWAITING_PASSWORD',
          updated_at: new Date().toISOString(),
        }).eq('id', doc.id).eq('client_id', doc.client_id);
        if (stateError) throw stateError;
        return res.status(409).json({
          success: false,
          code: 'AWAITING_PASSWORD',
          message: workerResult.error?.message || 'This PDF is password-protected.',
        });
      }

      if (workerDisposition === 'extracted') {
        const mapped = canonicalResultToExtractionPayload(workerResult, docCategory);
        const aliased = mapExtractionFields(mapped.extractedData, docCategory, fieldAliases, {
          fieldConfidence: mapped.fieldConfidence,
          fieldEvidence: mapped.fieldEvidence,
        });
        mapped.extractedData = aliased.data;
        mapped.fieldConfidence = aliased.relatedFields.fieldConfidence || {};
        mapped.fieldEvidence = aliased.relatedFields.fieldEvidence || {};
        deterministicHybridContext = {
          data: mapped.extractedData,
          evidence: mapped.fieldEvidence,
          confidence: mapped.fieldConfidence,
          warnings: mapped.reviewWarnings,
        };
        if (hasUsableExtractionData(mapped.extractedData, docCategory)) {
          try {
            validateExtractionData(mapped.extractedData, docCategory);
          } catch {
            const invalidWorkerResult = new Error('The deterministic extractor returned fields outside the selected extraction profile.');
            invalidWorkerResult.status = 502;
            throw invalidWorkerResult;
          }
          const qualityWarnings = validateExtractedDataQuality(mapped.extractedData, docCategory);
          const coverage = getExtractionProfileCoverage(mapped.extractedData, docCategory);
          const completenessWarnings = coverage.complete ? [] : [{
            code: 'REQUIRED_FIELDS_MISSING',
            message: `The ${docCategory} extraction profile is incomplete. Missing one field from each group: ${coverage.missingGroups.map(group => group.join(' or ')).join('; ')}.`,
            status: 'review',
          }];
          const combinedWarnings = [...mapped.reviewWarnings, ...qualityWarnings, ...completenessWarnings];
          const geminiApproved = isGeminiDocumentProcessingApproved();
          let deterministicVersionResult = null;
          const deterministicFallbackRequired = !coverage.complete
            && !pdfPassword
            && (preferLocalOpenRouter || geminiApproved);
          if (deterministicFallbackRequired) {
            // Preserve the worker result before either provider handoff. A provider
            // failure must never erase the last deterministic evidence available to
            // the reviewer.
            deterministicVersionResult = await saveExtractionVersion({
              userId: req.user.id,
              document: doc,
              data: mapped.extractedData,
              category: docCategory,
              extractionRunId: deterministicRunId,
              queueAttempt: req.extractionJobAttempt || null,
              versionKind: 'deterministic',
              fieldConfidence: mapped.fieldConfidence,
              fieldEvidence: mapped.fieldEvidence,
              fieldSourceLabels: aliased.fieldSourceLabels,
              aliasMappings: aliased.aliasMappings,
              fieldCandidates: mapped.fieldCandidates,
              confidenceSource: 'deterministic_worker',
              validationWarnings: combinedWarnings,
              supabaseClient: supabase,
            });
            const { error: deterministicUpdateError } = await supabase
              .from('documents_metadata')
              .update({
                status: 'Extracted',
                extraction_status: 'needs_review',
                pipeline_state: 'NEEDS_REVIEW',
                extracted_data: mapped.extractedData,
                category: docCategory,
                updated_at: new Date().toISOString(),
              })
              .eq('id', doc.id)
              .eq('client_id', doc.client_id)
              .eq('current_extraction_version', deterministicVersionResult.version.version_number)
              .select('id')
              .single();
            if (deterministicUpdateError) throw deterministicUpdateError;
          }
          if (!coverage.complete && preferLocalOpenRouter && !pdfPassword) {
            return await createLocalOpenRouterChallenge({
              req,
              res,
              document: doc,
              category: docCategory,
              model: localOpenRouterModel,
              fieldAliases,
            });
          }
          if (!coverage.complete && geminiApproved && !pdfPassword) {
            console.info(`[Extraction] Deterministic ${docCategory} result is incomplete for doc=${doc.id}; attempting approved Gemini fallback.`);
            console.info(`[Extraction] Deterministic version preserved before Gemini fallback version=${deterministicVersionResult?.version?.id || 'unknown'}.`);
          } else {
            const versionResult = await saveExtractionVersion({
              userId: req.user.id,
              document: doc,
              data: mapped.extractedData,
              category: docCategory,
              extractionRunId: deterministicRunId,
              queueAttempt: req.extractionJobAttempt || null,
              versionKind: 'deterministic',
              fieldConfidence: mapped.fieldConfidence,
              fieldEvidence: mapped.fieldEvidence,
              fieldSourceLabels: aliased.fieldSourceLabels,
              aliasMappings: aliased.aliasMappings,
              confidenceSource: 'deterministic_worker',
              validationWarnings: combinedWarnings,
              supabaseClient: supabase,
            });
            const { data: updatedDoc, error: updateErr } = await supabase
              .from('documents_metadata')
              .update({
                status: 'Extracted',
                extraction_status: 'needs_review',
                pipeline_state: 'NEEDS_REVIEW',
                extracted_data: mapped.extractedData,
                category: docCategory,
                updated_at: new Date().toISOString(),
              })
              .eq('id', doc.id)
              .eq('client_id', doc.client_id)
              .eq('current_extraction_version', versionResult.version.version_number)
              .select()
              .single();
            if (updateErr) throw updateErr;
            await reconcileAfterSyncExtraction(doc);
            return res.json({
              success: true,
              source: 'deterministic_worker',
              message: coverage.complete
                ? 'Deterministic extraction is ready for human review.'
                : geminiApproved
                  ? 'Partial deterministic extraction is saved for human review; Gemini was not used for this password-protected original.'
                  : 'Partial deterministic extraction is saved for human review; required profile fields are missing and Gemini fallback is disabled.',
              data: updatedDoc,
              extraction_version: versionResult?.version || null,
              extraction_envelope: versionResult?.envelope || null,
              review_warnings: combinedWarnings,
            });
          }
        }
        console.info(`[Extraction] Deterministic worker found no usable or profile-complete ${docCategory} fields for doc=${doc.id}; checking approved Gemini fallback.`);
      }
    } catch (workerError) {
      console.error(`[Extraction] Intake worker failed for doc=${doc.id}:`, workerError.message);
      throw workerError;
    }

    if (preferLocalOpenRouter && !pdfPassword) {
      return await createLocalOpenRouterChallenge({
        req,
        res,
        document: doc,
        category: docCategory,
        model: localOpenRouterModel,
        fieldAliases,
      });
    }

    // Step 3: Delegate execution to deep ExtractionEngine (AI fallback)
    if (pdfPassword) {
      const error = new Error('The password-protected PDF could not yield structured fields. To protect the password and document, Gemini fallback is not used for encrypted originals; upload an unlocked copy or review the source manually.');
      error.status = 422;
      error.code = 'PASSWORD_PDF_REQUIRES_MANUAL_REVIEW';
      throw error;
    }
    if (!isGeminiDocumentProcessingApproved()) {
      const error = new Error('Deterministic extraction could not produce a complete result for this category. Gemini processing is disabled until the practice explicitly approves third-party document processing and sets GEMINI_DOCUMENT_PROCESSING_APPROVED=true on Render.');
      error.status = 503;
      error.code = 'GEMINI_DOCUMENT_PROCESSING_NOT_APPROVED';
      throw error;
    }
    const geminiConfig = await getGeminiConfig(req.user.id);
    extractionRunId = await startExtractionRun({
      userId: req.user.id,
      document: doc,
      provider: 'gemini',
      model: geminiConfig?.model || 'database-configured',
      schemaVersion: `${docCategory.toLowerCase()}-v${EXTRACTION_CONTRACT_VERSION}`,
      usageSource: 'provider_response',
    });

    const providerAdapter = new GeminiProviderAdapter({
      apiKey: geminiConfig.apiKey,
      model: geminiConfig.model,
      fetchImpl: (url, options, config) => fetchWithRetry(url, options, config),
      timeoutMs: 30000,
    });

    const {
      extractedData,
      inputTokens,
      outputTokens,
      providerRequestId,
      versionResult,
    } = await processDocumentExtraction({
      userId: req.user.id,
      document: doc,
      category: docCategory,
      providerAdapter,
      downloadFn: downloadDocument,
      supabaseClient: supabase,
      extractionRunId,
      queueAttempt: req.extractionJobAttempt || null,
      fieldAliases,
      deterministicData: deterministicHybridContext?.data || {},
      deterministicEvidence: deterministicHybridContext?.evidence || {},
      deterministicConfidence: deterministicHybridContext?.confidence || {},
      deterministicWarnings: deterministicHybridContext?.warnings || [],
    });

    const duration = Date.now() - startTime;
    const usageCost = getConfiguredGeminiUsageCost(inputTokens, outputTokens);
    const reviewScore = versionResult?.envelope?.overall_score?.review_score ?? versionResult?.envelope?.overall_score?.computed_score ?? null;
    const { data: updatedDoc, error: updateErr } = await supabase
      .from('documents_metadata')
      .update({
        status: 'Extracted',
        extraction_status: 'needs_review',
        pipeline_state: 'NEEDS_REVIEW',
        extracted_data: extractedData,
        category: docCategory,
        confidence_score: reviewScore,
      })
      .eq('id', doc.id)
      .eq('client_id', doc.client_id)
      .eq('current_extraction_version', versionResult.version.version_number)
      .select().single();
    if (updateErr) throw updateErr;

    // Step 4: Log AI usage to Supabase ai_usage_log
    const { error: usageError } = await supabase.from('ai_usage_log').insert([{
      client_id: doc.client_id, document_id: documentId,
      operation: 'extraction', model_used: geminiConfig?.model || 'database-configured',
      input_tokens: inputTokens, output_tokens: outputTokens,
      cost_usd: usageCost.costUsd,
      cost_source: usageCost.costSource,
      duration_ms: duration, success: true, usage_source: 'provider_response'
    }]);
    if (usageError) console.warn('[Extraction] AI usage logging was skipped:', usageError.message);
    await finishExtractionRun(extractionRunId, {
      status: 'succeeded',
      inputTokens,
      outputTokens,
      costUsd: usageCost.costUsd,
      costSource: usageCost.costSource,
      durationMs: duration,
      providerRequestId,
    });

    await reconcileAfterSyncExtraction(doc);

    // Step 6: Increment AI call counter for this client
    try {
      const { error: rpcErr } = await supabase.rpc('increment_client_ai_calls', { cid: doc.client_id });
      if (rpcErr) console.warn('[Extraction] Could not increment client AI call count:', rpcErr.message);
    } catch (rpcError) {
      console.warn('[Extraction] Could not increment client AI call count:', rpcError.message);
    }

    res.json({
      success: true, source: 'supabase',
      message: 'Document extracted. Review all values before use.',
      data: {
        ...updatedDoc,
        extraction_version: versionResult?.version || null,
        extraction_envelope: versionResult?.envelope || null,
      }
    });

  } catch (err) {
    const extractionCancelled = err.code === '57014';
    if (extractionClaimed && ownedDocument && supabase && !extractionCancelled) {
      try {
        const { error: statusError } = await supabase.from('documents_metadata')
          .update({
            extraction_status: 'extraction_failed',
            pipeline_state: 'FAILED_RETRYABLE',
            extraction_error: typeof err.message === 'string' ? err.message.slice(0, 2000) : 'Extraction failed.',
            updated_at: new Date().toISOString(),
          })
          .eq('id', ownedDocument.id)
          .eq('client_id', ownedDocument.client_id)
          .is('extraction_cancel_requested_at', null);
        if (statusError) {
          console.error(
            `[Extraction] Failed to release lock with cancel guard for doc=${ownedDocument.id} (code=${statusError.code || 'unknown'}): ${statusError.message}`,
          );
          if (statusError.code === '42703') {
            const { error: fallbackError } = await supabase.from('documents_metadata')
              .update({
                extraction_status: 'extraction_failed',
                pipeline_state: 'FAILED_RETRYABLE',
                extraction_error: typeof err.message === 'string' ? err.message.slice(0, 2000) : 'Extraction failed.',
                updated_at: new Date().toISOString(),
              })
              .eq('id', ownedDocument.id)
              .eq('client_id', ownedDocument.client_id)
              .eq('extraction_status', 'processing');
            if (fallbackError) {
              console.error(`[Extraction] Fallback lock release failed for doc=${ownedDocument.id}:`, fallbackError.message);
            }
          }
        }
      } catch (statusError) {
        console.error('[Extraction] Exception while recording failed extraction status:', statusError.message);
      }
    }
    await finishExtractionRun(extractionRunId, {
      status: extractionCancelled ? 'cancelled' : 'failed',
      durationMs: Date.now() - startTime,
      errorCode: err.code || (err.status ? String(err.status) : 'EXTRACTION_FAILED'),
      errorMessage: err.message,
    });
    console.error('[Extraction] Error:', err.message);
    res.status(extractionCancelled ? 409 : (Number.isInteger(err.status) ? err.status : 500)).json({
      success: false,
      ...(extractionCancelled
        ? { code: 'EXTRACTION_CANCELLED', retryable: false }
        : (typeof err.code === 'string' ? { code: err.code } : {})),
      ...(typeof err.retryable === 'boolean' ? { retryable: err.retryable } : {}),
      message: err.message,
    });
  }
}

router.post('/process', processExtractionRequest);

router.post('/cancel', async (req, res) => {
  const documentId = req.body?.documentId;
  if (typeof documentId !== 'string' || !REVIEW_SESSION_UUID.test(documentId)) {
    return res.status(400).json({ success: false, message: 'A valid documentId is required.' });
  }
  if (!isConnected || !supabase) {
    return res.status(503).json({ success: false, message: 'Extraction cancellation requires the cloud database.' });
  }
  try {
    const { data, error } = await supabase.rpc('cancel_document_extraction', {
      p_user_id: req.user.id,
      p_document_id: documentId,
    });
    if (error?.code === 'P0002') return res.status(404).json({ success: false, message: 'Document not found.' });
    if (error) throw error;
    return res.json({ success: true, source: 'supabase', data });
  } catch (error) {
    console.error('[Extraction] Could not cancel document extraction:', error.message);
    return res.status(503).json({ success: false, message: 'The extraction could not be cancelled safely.' });
  }
});

router.post('/review', async (req, res) => {
  const { documentId, correctedData, existingInvoiceId } = req.body || {};
  const uuidPattern = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
  if (typeof documentId !== 'string' || !uuidPattern.test(documentId)) {
    return res.status(400).json({ success: false, message: 'A valid source document ID is required.' });
  }
  if (existingInvoiceId !== undefined && (typeof existingInvoiceId !== 'string' || !uuidPattern.test(existingInvoiceId))) {
    return res.status(400).json({ success: false, message: 'The selected existing invoice is invalid.' });
  }
  try {
    validateExtractionData(correctedData, 'GST');
  } catch (error) {
    return res.status(400).json({ success: false, message: error.message });
  }

  const serializedData = JSON.stringify(correctedData);
  if (serializedData.length > 200_000) {
    return res.status(413).json({ success: false, message: 'Reviewed invoice data is too large to save.' });
  }
  if (!isConnected || !supabase) {
    return res.status(503).json({ success: false, message: 'Invoice approval requires the cloud database and private document storage.' });
  }

  try {
    const { data: review, error: reviewError } = await supabase.rpc('begin_invoice_review', {
      p_user_id: req.user.id,
      p_document_id: documentId,
      p_reviewed_data: correctedData,
      p_existing_invoice_id: existingInvoiceId || null,
      p_reviewed_by: req.user.email || req.user.id
    });
    if (reviewError) {
      if (reviewError.code === 'P0002') return res.status(404).json({ success: false, message: reviewError.message });
      if (reviewError.code === '22023') return res.status(409).json({ success: false, message: reviewError.message });
      throw reviewError;
    }

    if (review?.status === 'duplicate_exact' || review?.status === 'duplicate_match') {
      return res.status(409).json({
        success: false,
        code: review.status === 'duplicate_exact' ? 'DUPLICATE_EXACT' : 'DUPLICATE_MATCH',
        message: review.status === 'duplicate_exact'
          ? 'This original file is already part of an approved invoice. No invoice or export was changed.'
          : 'An approved invoice with this supplier and invoice number already exists. Review the existing values before choosing whether to update it.',
        data: review
      });
    }
    if (review?.status === 'review_in_progress') {
      return res.status(409).json({
        success: false,
        code: 'REVIEW_IN_PROGRESS',
        message: 'This invoice is already being saved. Wait briefly, then retry this review.'
      });
    }
    if (!review || !['pending_export', 'completed'].includes(review.status)) {
      throw new Error('The invoice review could not be started.');
    }
    if (review.status === 'completed') {
      const reviewedArtifact = await saveReviewedExtractionArtifact({
        userId: req.user.id,
        documentId,
        reviewedData: review.reviewedData,
        reviewedBy: review.reviewedBy || req.user.email || req.user.id,
      });
      return res.json({
        success: true,
        source: 'supabase',
        message: 'This invoice and its reviewed JSON artifact were already saved successfully.',
        data: { ...review, reviewedArtifact },
      });
    }
    if (!isDeepStrictEqual(correctedData, review.reviewedData)) {
      return res.status(409).json({
        success: false,
        code: 'PENDING_REVIEW_DATA',
        message: 'A previous save attempt has a saved review snapshot. We restored it below; verify it and retry.',
        data: { reviewedData: review.reviewedData }
      });
    }

    const [{ data: client, error: clientError }, { data: sourceDocument, error: sourceError }, { data: invoice, error: invoiceError }] = await Promise.all([
      supabase.from('clients').select('id, name').eq('id', review.clientId).eq('user_id', req.user.id).maybeSingle(),
      supabase.from('documents_metadata').select('id, assessment_year, created_at').eq('id', documentId).eq('client_id', review.clientId).maybeSingle(),
      supabase.from('invoice_records').select('current_version').eq('id', review.invoiceRecordId).eq('client_id', review.clientId).maybeSingle()
    ]);
    if (clientError) throw clientError;
    if (sourceError) throw sourceError;
    if (invoiceError) throw invoiceError;
    if (!client || !sourceDocument || !invoice) {
      throw new Error('The client, source document, or pending invoice record is no longer available.');
    }

    const invoiceVersion = Number(invoice.current_version || 0) + 1;
    const exportSha256 = await saveInvoiceExport({
      request: {
        ...review,
        clientId: review.clientId,
        createdAt: review.createdAt || sourceDocument.created_at,
        reviewedBy: review.reviewedBy || req.user.email || req.user.id
      },
      userId: req.user.id,
      client,
      sourceDocument,
      invoiceVersion
    });

    const { data: completed, error: completionError } = await supabase.rpc('complete_invoice_review', {
      p_user_id: req.user.id,
      p_document_id: documentId,
      p_export_sha256: exportSha256
    });
    if (completionError) throw completionError;
    if (completed?.status !== 'completed') throw new Error('The invoice export was saved, but approval could not be finalized.');
    const reviewedArtifact = await saveReviewedExtractionArtifact({
      userId: req.user.id,
      documentId,
      reviewedData: completed.reviewedData || review.reviewedData,
      reviewedBy: review.reviewedBy || req.user.email || req.user.id,
    });

    return res.json({
      success: true,
      source: 'supabase',
      message: review.action === 'update'
        ? 'The existing invoice was updated. Its previous version remains in history.'
        : 'The invoice, review history, and private Extracted-folder export were saved.',
      data: { ...completed, reviewedArtifact }
    });
  } catch (error) {
    console.error(`[Extraction] Invoice review could not be finalized for ${documentId}:`, error.message);
    return res.status(Number.isInteger(error.status) ? error.status : 503).json({
      success: false,
      code: 'INVOICE_REVIEW_PENDING',
      message: 'Invoice approval or its private reviewed JSON artifact is not fully confirmed. Keep this review open and retry the save.'
    });
  }
});

async function getOwnedExtractionDocument(userId, documentId) {
  const ownedClientIds = await getOwnedClientIds(userId);
  const { data, error } = await supabase
    .from('documents_metadata')
    .select('id, client_id, category, extraction_status, current_extraction_version, approved_extraction_version')
    .eq('id', documentId)
    .is('deletion_requested_at', null)
    .in('client_id', ownedClientIds.length ? ownedClientIds : ['00000000-0000-0000-0000-000000000000'])
    .maybeSingle();
  if (error) throw error;
  return data;
}

/**
 * GET /api/v1/extraction/versions/:documentId
 * Read immutable extraction history, distinct from physical file versions.
 */
router.get('/versions/:documentId', async (req, res) => {
  try {
    if (!isConnected || !supabase) return res.status(503).json({ success: false, message: 'Extraction history requires the cloud database.' });
    const document = await getOwnedExtractionDocument(req.user.id, req.params.documentId);
    if (!document) return res.status(404).json({ success: false, message: 'Document not found.' });
    const { data, error } = await supabase
      .from('extraction_versions')
      .select('id,document_id,client_id,version_number,version_kind,data,provider_score,computed_score,review_score,schema_version,changed_field_count,changed_field_paths,note,base_version,content_sha256,previous_sha256,extraction_run_id,created_by,created_at,source_data')
      .eq('document_id', document.id)
      .order('version_number', { ascending: true });
    if (error) throw error;
    return res.json({ success: true, source: 'supabase', data: { document, versions: data || [] } });
  } catch (error) {
    return res.status(500).json({ success: false, message: 'Extraction history could not be loaded.' });
  }
});

/**
 * GET /api/v1/extraction/versions/:documentId/compare?from=1&to=2
 */
router.get('/versions/:documentId/compare', async (req, res) => {
  const from = Number(req.query.from);
  const to = Number(req.query.to);
  if (!Number.isInteger(from) || from < 1 || !Number.isInteger(to) || to < 1 || from === to) {
    return res.status(400).json({ success: false, message: 'Choose two different positive extraction version numbers.' });
  }
  try {
    if (!isConnected || !supabase) return res.status(503).json({ success: false, message: 'Extraction comparison requires the cloud database.' });
    const document = await getOwnedExtractionDocument(req.user.id, req.params.documentId);
    if (!document) return res.status(404).json({ success: false, message: 'Document not found.' });
    const { data, error } = await supabase.from('extraction_versions')
      .select('version_number, version_kind, data, created_by, created_at')
      .eq('document_id', document.id)
      .in('version_number', [from, to]);
    if (error) throw error;
    const before = (data || []).find(version => version.version_number === from);
    const after = (data || []).find(version => version.version_number === to);
    if (!before || !after) return res.status(404).json({ success: false, message: 'One or both extraction versions were not found.' });
    return res.json({ success: true, source: 'supabase', data: {
      document,
      from: before,
      to: after,
      comparison: compareExtractionVersions(before.data, after.data),
    } });
  } catch (error) {
    return res.status(500).json({ success: false, message: 'Extraction versions could not be compared.' });
  }
});

/**
 * POST /api/v1/extraction/versions/:documentId/restore
 * Restore creates a new immutable version; it never overwrites history.
 */
router.post('/versions/:documentId/restore', async (req, res) => {
  const sourceVersion = Number(req.body?.versionNumber);
  const expectedCurrentVersion = Number(req.body?.expectedCurrentVersion);
  if (!Number.isInteger(sourceVersion) || sourceVersion < 1) {
    return res.status(400).json({ success: false, message: 'A positive source extraction version is required.' });
  }
  if (!Number.isInteger(expectedCurrentVersion) || expectedCurrentVersion < 1) {
    return res.status(400).json({ success: false, message: 'The current extraction version is required for safe restore.' });
  }
  try {
    if (!isConnected || !supabase) return res.status(503).json({ success: false, message: 'Extraction restore requires the cloud database.' });
    const document = await getOwnedExtractionDocument(req.user.id, req.params.documentId);
    if (!document) return res.status(404).json({ success: false, message: 'Document not found.' });
    const { data, error } = await supabase.rpc('restore_extraction_version', {
      p_user_id: req.user.id,
      p_document_id: document.id,
      p_source_version: sourceVersion,
      p_expected_current_version: expectedCurrentVersion,
      p_note: typeof req.body.note === 'string' ? req.body.note.slice(0, 2000) : null,
    });
    if (error) {
      if (error.code === 'P0002') return res.status(404).json({ success: false, message: error.message });
      if (error.code === '40001') return res.status(409).json({ success: false, message: error.message });
      if (error.code === '22023') return res.status(409).json({ success: false, message: error.message });
      throw error;
    }
    return res.json({ success: true, source: 'supabase', message: 'A new restored extraction version was created and the document requires review again.', data });
  } catch (error) {
    return res.status(500).json({ success: false, message: 'The extraction version could not be restored.' });
  }
});

/**
 * GET /api/v1/extraction/pending
 * Get all documents awaiting CA review/verification
 */
router.get('/pending', async (req, res) => {
  try {
    if (isConnected && supabase) {
      const ownedClientIds = await getOwnedClientIds(req.user.id);
      const { data, error } = await supabase
        .from('documents_metadata')
        .select('id, client_id, file_name, file_type, status, confidence_score, category, assessment_year, created_at')
        .in('client_id', ownedClientIds.length ? ownedClientIds : ['00000000-0000-0000-0000-000000000000'])
        .is('deletion_requested_at', null)
        .neq('source', 'Telegram')
        .in('status', ['Extracted'])
        .order('created_at', { ascending: false })
        .limit(200);
      if (error) throw error;
      return res.json({ success: true, count: data.length, source: 'supabase', data });
    }
    if (process.env.NODE_ENV === 'production') {
      return res.status(503).json({ success: false, message: 'Pending extraction data is unavailable because the production database is not connected.' });
    }
    res.json({ success: true, count: 1, source: 'demo', data: [
      { id: 'doc-101', file_name: 'GST_Invoice_Sep_2026.pdf', status: 'Extracted', confidence_score: 96, category: 'GST' }
    ]});
  } catch (err) {
    console.error('[Extraction] /pending error:', err.message);
    res.status(500).json({ success: false, message: 'Could not load pending documents for review.' });
  }
});

/**
 * GET /api/v1/extraction/ai-usage
 * Get AI usage statistics (total calls, tokens, cost)
 */
router.get('/ai-usage', async (req, res) => {
  try {
    if (isConnected && supabase) {
      const ownedClientIds = await getOwnedClientIds(req.user.id);
      const { data, error } = await supabase
        .from('ai_usage_log')
        .select('operation, model_used, input_tokens, output_tokens, cost_usd, cost_source, success, created_at')
        .in('client_id', ownedClientIds.length ? ownedClientIds : ['00000000-0000-0000-0000-000000000000'])
        .order('created_at', { ascending: false })
        .limit(100);
      if (error) throw error;

      const costsAreKnown = data.every((row) => row.cost_source === 'configured_rate');
      const totalCost = costsAreKnown
        ? data.reduce((sum, row) => sum + (row.cost_usd || 0), 0).toFixed(4)
        : null;
      const totalCalls = data.length;
      return res.json({ success: true, source: 'supabase', totalCalls, totalCostUSD: totalCost, data });
    }
    if (process.env.NODE_ENV === 'production') {
      return res.status(503).json({ success: false, message: 'AI usage statistics are unavailable because the production database is not connected.' });
    }
    res.json({
      success: true, source: 'demo',
      totalCalls: 22, totalCostUSD: '0.0034',
      data: [{ operation: 'extraction', model_used: 'database-configured', success: true, created_at: new Date().toISOString() }]
    });
  } catch (err) {
    console.error('[Extraction] AI usage statistics could not be loaded:', err.message);
    res.status(500).json({ success: false, message: 'AI usage statistics could not be loaded.' });
  }
});

// --- Helpers ---

function getMimeType(fileType) {
  const map = {
    PDF: 'application/pdf',
    PNG: 'image/png',
    JPG: 'image/jpeg',
    JPEG: 'image/jpeg',
    WEBP: 'image/webp',
    JSON: 'application/json',
    CSV: 'text/csv',
    XLS: 'application/vnd.ms-excel',
    XLSX: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
    DOCX: 'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
    OTHER: 'text/plain',
    TXT: 'text/plain',
  };
  return map[fileType?.toUpperCase()] || 'application/pdf';
}

router.processExtractionRequest = processExtractionRequest;
module.exports = router;
