const { sanitizeExtractionCandidate } = require('./extractionSchema');

function invalidWorkerOutput() {
  const error = new Error('The extraction worker returned malformed output.');
  error.status = 502;
  error.code = 'WORKER_INVALID_OUTPUT';
  return error;
}

function hasMeaningfulValue(value) {
  if (value === null || value === undefined) return false;
  if (typeof value === 'string') return value.trim().length > 0;
  if (typeof value === 'number') return Number.isFinite(value);
  if (typeof value === 'boolean') return true;
  if (Array.isArray(value)) return value.some(hasMeaningfulValue);
  if (typeof value === 'object') return Object.values(value).some(hasMeaningfulValue);
  return false;
}

function getWorkerDisposition(result) {
  if (!result || typeof result !== 'object') {
    const error = new Error('The extraction worker returned no result.');
    error.status = 502;
    throw error;
  }

  if (result.pipeline_state === 'QUARANTINED') return 'quarantined';
  if (result.pipeline_state === 'AWAITING_PASSWORD') return 'awaiting_password';
  if (result.pipeline_state === 'FAILED' || result.pipeline_state === 'FAILED_RETRYABLE') {
    const error = new Error(result.error?.message || 'The extraction worker failed.');
    error.status = result.pipeline_state === 'FAILED_RETRYABLE' ? 503 : 502;
    error.code = result.error?.code || 'WORKER_EXECUTION_FAILED';
    error.retryable = result.error?.retryable === true || result.pipeline_state === 'FAILED_RETRYABLE';
    throw error;
  }
  if (result.pipeline_state === 'EXTRACTED') {
    if (!Array.isArray(result.records)
      || result.records.some(record => !record || typeof record !== 'object' || Array.isArray(record)
        || typeof record.field !== 'string' || !record.field.trim()
        || !Object.prototype.hasOwnProperty.call(record, 'value'))) {
      throw invalidWorkerOutput();
    }
    return result.records.length > 0 ? 'extracted' : 'provider';
  }
  if (result.pipeline_state === 'CLASSIFIED') {
    if (!Array.isArray(result.records) || result.records.length > 0) throw invalidWorkerOutput();
    return 'provider';
  }

  const error = new Error('The extraction worker returned an unsupported pipeline state.');
  error.status = 502;
  throw error;
}

function hasUsableExtractionData(data, category) {
  if (!data || typeof data !== 'object' || Array.isArray(data)) return false;
  const { validData } = sanitizeExtractionCandidate(data, category);
  return Object.values(validData || {}).some(hasMeaningfulValue);
}

function getClassificationMismatch(result, category) {
  const detected = String(result?.classification?.doc_type || '').trim();
  const confidence = Number(result?.classification?.confidence);
  if (!detected || !Number.isFinite(confidence) || confidence < 0.7) return null;

  const detectedCategory = {
    form16_part_a: 'Form16',
    form16_part_b: 'Form16',
    salary_slip: 'Form16',
    bank_statement: 'BankStatement',
    interest_certificate: 'BankStatement',
    itr1: 'ITR1',
    itr2: 'ITR2',
    ais_json: 'IncomeTax',
    tis_json: 'IncomeTax',
    notice: 'Notice',
    gst_invoice: 'GST',
    broker_capital_gains: 'General',
    mutual_fund_cas: 'General',
    salary_slip: 'Form16',
    interest_certificate: 'BankStatement',
  }[detected];
  if (!detectedCategory || detectedCategory === category) return null;
  return { detected, detectedCategory, confidence };
}

module.exports = { getWorkerDisposition, hasUsableExtractionData, getClassificationMismatch };
