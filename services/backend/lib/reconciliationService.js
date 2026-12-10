const crypto = require('node:crypto');
const { supabase, isConnected } = require('../db/supabase');
const { runPythonReconciliationWorker } = require('./pythonExtractionBridge');

function fyFromAssessmentYear(assessmentYear) {
  const match = String(assessmentYear || '').match(/^(\d{4})-(\d{2})$/);
  if (!match) return null;
  const start = Number(match[1]) - 1;
  return `${start}-${String(Number(match[1]) % 100).padStart(2, '0')}`;
}

function normalizeDocumentForReconciliation(document) {
  const fields = document.extracted_data && typeof document.extracted_data === 'object'
    ? { ...document.extracted_data }
    : {};
  if (fields.employee_pan && !fields.pan) fields.pan = fields.employee_pan;
  if (fields.transactions && !fields.rows) fields.rows = fields.transactions;
  return {
    doc_id: document.id,
    doc_type: document.doc_type,
    fields,
  };
}

async function reconcileClientCase({ firmId, clientId, fy = null, supabaseClient = supabase }) {
  if (!isConnected || !supabaseClient) {
    const error = new Error('Reconciliation requires the configured cloud database.');
    error.status = 503;
    error.code = 'RECONCILIATION_UNAVAILABLE';
    throw error;
  }

  const [{ data: client, error: clientError }, { data: documents, error: documentsError }] = await Promise.all([
    supabaseClient.from('clients')
      .select('id, name, pan, user_id')
      .eq('id', clientId)
      .eq('user_id', firmId)
      .maybeSingle(),
    supabaseClient.from('documents_metadata')
      .select('id, category, assessment_year, extracted_data, status, deletion_requested_at')
      .eq('client_id', clientId)
      .is('deletion_requested_at', null)
      .in('status', ['Extracted', 'Verified']),
  ]);
  if (clientError) throw clientError;
  if (documentsError) throw documentsError;
  if (!client) {
    const error = new Error('The reconciliation client is not owned by this firm.');
    error.status = 404;
    error.code = 'CLIENT_NOT_FOUND';
    throw error;
  }

  const selectedFy = fy || fyFromAssessmentYear(documents?.find(document => document.assessment_year)?.assessment_year);
  if (!selectedFy) {
    const error = new Error('A supported financial year is required for reconciliation.');
    error.status = 422;
    error.code = 'RECONCILIATION_FY_REQUIRED';
    throw error;
  }

  const mappedDocuments = (documents || [])
    .filter(document => document.extracted_data && typeof document.extracted_data === 'object')
    .map(document => ({
      ...normalizeDocumentForReconciliation(document),
      doc_type: mapCategoryToReconciliationType(document.category),
    }));
  const workerId = `reconcile-${process.pid}-${crypto.randomUUID()}`;
  const { data: claimedJob, error: jobError } = await supabaseClient.rpc('claim_reconciliation_job', {
    p_firm_id: firmId,
    p_client_id: clientId,
    p_fy: selectedFy,
    p_worker_id: workerId,
    p_lease_seconds: 300,
  });
  if (jobError) throw jobError;
  if (!claimedJob) return { fy: selectedFy, findings: [], documentCount: mappedDocuments.length, skipped: true };

  try {
    const result = await runPythonReconciliationWorker({
      documents: mappedDocuments,
      fy: selectedFy,
      profilePan: client.pan,
      profileName: client.name,
    });
    const findings = Array.isArray(result.findings) ? result.findings : [];
    const { error: resultError } = await supabaseClient.from('reconciliation_results').upsert({
      firm_id: firmId,
      client_id: clientId,
      fy: selectedFy,
      findings,
      finding_count: findings.length,
      updated_at: new Date().toISOString(),
    }, { onConflict: 'firm_id,client_id,fy' });
    if (resultError) throw resultError;
    const { error: completeError } = await supabaseClient.from('reconciliation_jobs').update({
      status: 'completed',
      locked_at: null,
      lock_expires_at: null,
      last_error: null,
      updated_at: new Date().toISOString(),
    }).eq('firm_id', firmId).eq('client_id', clientId).eq('fy', selectedFy).eq('worker_id', workerId).eq('status', 'claimed');
    if (completeError) throw completeError;
    return { fy: selectedFy, findings, documentCount: mappedDocuments.length };
  } catch (error) {
    await supabaseClient.from('reconciliation_jobs').update({
      status: 'failed',
      last_error: String(error.message || 'Reconciliation failed').slice(0, 2000),
      locked_at: null,
      lock_expires_at: null,
      updated_at: new Date().toISOString(),
    }).eq('firm_id', firmId).eq('client_id', clientId).eq('fy', selectedFy).eq('worker_id', workerId).eq('status', 'claimed');
    throw error;
  }
}

function mapCategoryToReconciliationType(category) {
  return {
    IncomeTax: 'ais_json',
    ITR1: 'itr1',
    ITR2: 'itr2',
    Form16: 'form16_part_b',
    BankStatement: 'bank_statement',
    InterestCertificate: 'interest_certificate',
    BrokerCapitalGains: 'broker_capital_gains',
    MutualFundCAS: 'mutual_fund_cas',
  }[category] || String(category || 'general').toLowerCase();
}

module.exports = { fyFromAssessmentYear, mapCategoryToReconciliationType, reconcileClientCase };
