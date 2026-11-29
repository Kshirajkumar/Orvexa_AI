const express = require('express');
const crypto = require('node:crypto');
const router = express.Router();
const { supabase, isConnected } = require('../db/supabase');
const { assertOwnedClient } = require('../lib/ownership');
const {
  ASSESSMENT_YEAR,
  UPLOAD_PURPOSES,
  formFieldRegistry,
  assertSupportedAssessmentYear,
  canonicalizeFilingData,
  validateFilingData,
} = require('../lib/filingWorkflow');

const OFFICIAL_SCHEMA_SOURCES = Object.freeze({
  ITR1: 'https://www.incometax.gov.in/iec/foportal/sites/default/files/2026-09/ITR-1_2025_Main_V1.2.json',
  ITR2: 'https://www.incometax.gov.in/iec/foportal/sites/default/files/2026-09/ITR-2_2025_Main_V1.2.json',
});
const UUID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
const MAX_FORM_DATA_BYTES = 5 * 1024 * 1024;

function sendFilingError(res, error, message) {
  const code = String(error?.code || '');
  const status = code === 'P0002' ? 404 : code === '22023' ? 400 : code === '40001' ? 409 : code.startsWith('PGRST') || ['08000', '08003', '08006', '53300', '57P01'].includes(code) ? 503 : 500;
  console.error('[Filing] Request failed:', error?.message || error);
  const responseMessage = status === 400 || status === 404 || status === 409 ? (error?.message || message) : message;
  return res.status(status).json({ success: false, message: responseMessage });
}

router.get('/upload-purposes', (_req, res) => {
  res.json({ success: true, source: 'registry', data: UPLOAD_PURPOSES });
});

router.get('/forms', (_req, res) => {
  res.json({
    success: true,
    source: 'registry',
    data: [
      { formCode: 'ITR1', assessmentYear: ASSESSMENT_YEAR, schemaVersion: 'itr1-ay2025-v1.2', sourceUrl: OFFICIAL_SCHEMA_SOURCES.ITR1 },
      { formCode: 'ITR2', assessmentYear: ASSESSMENT_YEAR, schemaVersion: 'itr2-ay2025-v1.2', sourceUrl: OFFICIAL_SCHEMA_SOURCES.ITR2 },
    ],
  });
});

router.get('/fields', (req, res) => {
  try {
    const form = String(req.query.form || 'ITR1').toUpperCase();
    const assessmentYear = assertSupportedAssessmentYear(req.query.assessmentYear || ASSESSMENT_YEAR);
    return res.json({
      success: true,
      source: 'registry',
      data: formFieldRegistry(form, assessmentYear),
    });
  } catch (error) {
    return res.status(400).json({ success: false, message: error.message });
  }
});

router.get('/pending-documents', async (req, res) => {
  if (!isConnected || !supabase) return res.json({ success: true, source: 'demo', data: [] });
  try {
    const { data, error } = await supabase
      .from('documents_metadata')
      .select('id, client_id, client_name, file_name, category, source, status, assessment_year, upload_purpose_code, upload_purpose_text, created_at')
      .eq('source', 'Portal')
      .in('status', ['Pending', 'Extracted'])
      .order('created_at', { ascending: true })
      .limit(200);
    if (error) throw error;
    const ownedClientIds = new Set();
    const clientIds = [...new Set((data || []).map(row => row.client_id).filter(Boolean))];
    if (clientIds.length) {
      const { data: clients, error: clientError } = await supabase
        .from('clients')
        .select('id')
        .eq('user_id', req.user.id)
        .in('id', clientIds);
      if (clientError) throw clientError;
      for (const client of clients || []) ownedClientIds.add(client.id);
    }
    return res.json({
      success: true,
      source: 'supabase',
      data: (data || []).filter(row => ownedClientIds.has(row.client_id)),
    });
  } catch (error) {
    return sendFilingError(res, error, 'Could not load portal documents awaiting filing review.');
  }
});

async function getOwnedCase(caseId, userId) {
  if (!UUID_PATTERN.test(String(caseId || ''))) return null;
  const { data, error } = await supabase.from('filing_cases')
    .select('*')
    .eq('id', caseId)
    .eq('user_id', userId)
    .maybeSingle();
  if (error) throw error;
  return data;
}

router.post('/cases', async (req, res) => {
  const { clientId, formCode, assessmentYear = ASSESSMENT_YEAR } = req.body || {};
  const normalizedForm = String(formCode || '').toUpperCase();
  if (!['ITR1', 'ITR2'].includes(normalizedForm)) {
    return res.status(400).json({ success: false, message: 'Choose ITR1 or ITR2.' });
  }
  if (!clientId) return res.status(400).json({ success: false, message: 'A client is required.' });
  let year;
  try { year = assertSupportedAssessmentYear(assessmentYear); } catch (error) {
    return res.status(400).json({ success: false, message: error.message });
  }
  if (!isConnected || !supabase) return res.status(503).json({ success: false, message: 'Filing cases require the connected Supabase database.' });
  try {
    if (!(await assertOwnedClient(req.user.id, clientId))) return res.status(404).json({ success: false, message: 'Client not found.' });
    const { data, error } = await supabase.from('filing_cases').upsert({
      client_id: clientId,
      user_id: req.user.id,
      form_code: normalizedForm,
      assessment_year: year,
      updated_at: new Date().toISOString(),
    }, { onConflict: 'client_id,form_code,assessment_year' }).select().single();
    if (error) throw error;
    return res.status(201).json({ success: true, source: 'supabase', data });
  } catch (error) {
    return sendFilingError(res, error, 'The filing case could not be created.');
  }
});

router.post('/cases/:id/documents', async (req, res) => {
  const { documentId, purposeCode, required = false } = req.body || {};
  if (!documentId || !purposeCode) return res.status(400).json({ success: false, message: 'A document and purpose are required.' });
  if (!UUID_PATTERN.test(String(documentId))) return res.status(400).json({ success: false, message: 'The document ID is invalid.' });
  const normalizedPurposeCode = String(purposeCode).trim().toUpperCase();
  if (!UPLOAD_PURPOSES.some(purpose => purpose.code === normalizedPurposeCode)) {
    return res.status(400).json({ success: false, message: 'Choose a valid upload purpose.' });
  }
  if (!isConnected || !supabase) return res.status(503).json({ success: false, message: 'Filing cases require the connected Supabase database.' });
  try {
    const filingCase = await getOwnedCase(req.params.id, req.user.id);
    if (!filingCase) return res.status(404).json({ success: false, message: 'Filing case not found.' });
    const { data: document, error: documentError } = await supabase.from('documents_metadata')
      .select('id, client_id, upload_purpose_code')
      .eq('id', documentId)
      .eq('client_id', filingCase.client_id)
      .maybeSingle();
    if (documentError) throw documentError;
    if (!document) return res.status(404).json({ success: false, message: 'Document not found for this client.' });
    const { data, error } = await supabase.from('filing_case_documents').upsert({
      filing_case_id: filingCase.id,
      document_id: document.id,
      purpose_code: normalizedPurposeCode,
      required: Boolean(required),
    }, { onConflict: 'filing_case_id,document_id' }).select().single();
    if (error) throw error;
    return res.status(201).json({ success: true, source: 'supabase', data });
  } catch (error) {
    return sendFilingError(res, error, 'The document could not be linked to the filing case.');
  }
});

router.post('/cases/:id/versions', async (req, res) => {
  const { formData = {}, sourceDocumentIds = [], schemaVersion } = req.body || {};
  if (!formData || typeof formData !== 'object' || Array.isArray(formData)) {
    return res.status(400).json({ success: false, message: 'Filing data must be an object.' });
  }
  if (!Array.isArray(sourceDocumentIds) || sourceDocumentIds.some(value => typeof value !== 'string')) {
    return res.status(400).json({ success: false, message: 'Source document IDs must be an array of strings.' });
  }
  if (sourceDocumentIds.length > 200 || sourceDocumentIds.some(value => !UUID_PATTERN.test(value))) {
    return res.status(400).json({ success: false, message: 'Source document IDs must be valid UUIDs and contain at most 200 items.' });
  }
  if (Buffer.byteLength(JSON.stringify(formData), 'utf8') > MAX_FORM_DATA_BYTES) {
    return res.status(413).json({ success: false, message: 'Filing data exceeds the 5 MB limit.' });
  }
  if (!isConnected || !supabase) return res.status(503).json({ success: false, message: 'Filing cases require the connected Supabase database.' });
  try {
    const filingCase = await getOwnedCase(req.params.id, req.user.id);
    if (!filingCase) return res.status(404).json({ success: false, message: 'Filing case not found.' });
    try {
      validateFilingData(filingCase.form_code, filingCase.assessment_year, formData);
    } catch (error) {
      return res.status(400).json({ success: false, message: error.message });
    }
    const requestedDocumentIds = [...new Set(sourceDocumentIds.filter(value => typeof value === 'string' && value.trim()))];
    if (requestedDocumentIds.length) {
      const { data: linkedDocuments, error: linkedDocumentError } = await supabase.from('filing_case_documents')
        .select('document_id')
        .eq('filing_case_id', filingCase.id)
        .in('document_id', requestedDocumentIds);
      if (linkedDocumentError) throw linkedDocumentError;
      const linkedIds = new Set((linkedDocuments || []).map(row => row.document_id));
      if (linkedIds.size !== requestedDocumentIds.length) {
        return res.status(400).json({ success: false, message: 'Every source document must be linked to this filing case first.' });
      }
    }
    const canonical = canonicalizeFilingData(formData);
    const expectedSchema = `${filingCase.form_code.toLowerCase()}-ay2025-v1.2`;
    const schema = String(schemaVersion || expectedSchema);
    if (schema !== expectedSchema) return res.status(400).json({ success: false, message: `Schema version must be ${expectedSchema}.` });
    const contentSha256 = crypto.createHash('sha256')
      .update(JSON.stringify({ canonical: canonical.canonical, formData, sourceDocumentIds: requestedDocumentIds }))
      .digest('hex');
    const { data, error } = await supabase.rpc('save_filing_data_version', {
      p_user_id: req.user.id,
      p_case_id: filingCase.id,
      p_canonical_data: canonical.canonical,
      p_form_data: formData,
      p_source_document_ids: requestedDocumentIds,
      p_schema_version: schema,
      p_content_sha256: contentSha256,
    });
    if (error) throw error;
    return res.status(201).json({ success: true, source: 'supabase', data: { ...data, aliases: canonical.aliases } });
  } catch (error) {
    return sendFilingError(res, error, 'The filing data version could not be saved.');
  }
});

router.post('/cases/:id/approve', async (req, res) => {
  const versionNumber = Number(req.body?.versionNumber);
  if (!Number.isInteger(versionNumber) || versionNumber < 1) return res.status(400).json({ success: false, message: 'A valid version number is required.' });
  if (!isConnected || !supabase) return res.status(503).json({ success: false, message: 'Filing cases require the connected Supabase database.' });
  try {
    const filingCase = await getOwnedCase(req.params.id, req.user.id);
    if (!filingCase) return res.status(404).json({ success: false, message: 'Filing case not found.' });
    if (filingCase.current_version !== versionNumber) return res.status(409).json({ success: false, message: 'A newer filing data version exists. Reload the review before approving.' });
    const { data, error } = await supabase.rpc('approve_filing_data_version', {
      p_user_id: req.user.id,
      p_case_id: filingCase.id,
      p_version_number: versionNumber,
    });
    if (error) {
      if (error.code === '40001') return res.status(409).json({ success: false, message: error.message });
      throw error;
    }
    return res.json({ success: true, source: 'supabase', data });
  } catch (error) {
    return sendFilingError(res, error, 'The filing data could not be approved.');
  }
});

router.post('/cases/:id/reject', async (req, res) => {
  const reason = String(req.body?.reason || '').trim();
  if (reason.length < 3 || reason.length > 1000) return res.status(400).json({ success: false, message: 'Provide a rejection reason between 3 and 1000 characters.' });
  if (!isConnected || !supabase) return res.status(503).json({ success: false, message: 'Filing cases require the connected Supabase database.' });
  try {
    const filingCase = await getOwnedCase(req.params.id, req.user.id);
    if (!filingCase) return res.status(404).json({ success: false, message: 'Filing case not found.' });
    if (!filingCase.current_version) return res.status(409).json({ success: false, message: 'There is no filing version to reject.' });
    const { data: version, error: versionError } = await supabase.from('filing_data_versions').update({
      status: 'rejected',
      rejected_by: req.user.id,
      rejected_at: new Date().toISOString(),
      rejection_reason: reason,
    }).eq('filing_case_id', filingCase.id).eq('version_number', filingCase.current_version).eq('status', 'draft').select('id, version_number, status, rejection_reason').maybeSingle();
    if (versionError) throw versionError;
    if (!version) return res.status(409).json({ success: false, message: 'This filing version is no longer available for rejection.' });
    const { error } = await supabase.from('filing_cases').update({ status: 'rejected', updated_at: new Date().toISOString() }).eq('id', filingCase.id).eq('user_id', req.user.id).eq('current_version', filingCase.current_version);
    if (error) throw error;
    return res.json({ success: true, source: 'supabase', data: { id: filingCase.id, status: 'rejected', reason } });
  } catch (error) {
    return sendFilingError(res, error, 'The filing case could not be rejected.');
  }
});

router.get('/cases/:id/export', async (req, res) => {
  if (!isConnected || !supabase) return res.status(503).json({ success: false, message: 'Filing cases require the connected Supabase database.' });
  try {
    const filingCase = await getOwnedCase(req.params.id, req.user.id);
    if (!filingCase || !filingCase.approved_version) return res.status(409).json({ success: false, message: 'Only an approved filing version can be exported.' });
    const { data: version, error } = await supabase.from('filing_data_versions').select('*').eq('filing_case_id', filingCase.id).eq('version_number', filingCase.approved_version).eq('status', 'approved').single();
    if (error) throw error;
    return res.json({ success: true, source: 'supabase', data: { exportType: 'internal_reviewed_filing_dataset', filingCase, version } });
  } catch (error) {
    return sendFilingError(res, error, 'The approved filing export could not be loaded.');
  }
});

router.get('/cases/:id', async (req, res) => {
  if (!isConnected || !supabase) return res.status(503).json({ success: false, message: 'Filing cases require the connected Supabase database.' });
  try {
    const data = await getOwnedCase(req.params.id, req.user.id);
    if (!data) return res.status(404).json({ success: false, message: 'Filing case not found.' });
    const { data: documents, error: documentError } = await supabase.from('filing_case_documents').select('*').eq('filing_case_id', data.id);
    if (documentError) throw documentError;
    const { data: versions, error: versionError } = await supabase.from('filing_data_versions').select('id, version_number, status, schema_version, source_document_ids, created_by, approved_by, approved_at, created_at').eq('filing_case_id', data.id).order('version_number', { ascending: false });
    if (versionError) throw versionError;
    return res.json({ success: true, source: 'supabase', data: { ...data, documents: documents || [], versions: versions || [] } });
  } catch (error) {
    return sendFilingError(res, error, 'The filing case could not be loaded.');
  }
});

module.exports = router;
