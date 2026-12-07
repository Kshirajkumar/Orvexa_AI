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

module.exports = { getWorkerDisposition, hasUsableExtractionData };
