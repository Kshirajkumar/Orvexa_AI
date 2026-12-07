function getWorkerDisposition(result) {
  if (!result || typeof result !== 'object') {
    const error = new Error('The extraction worker returned no result.');
    error.status = 502;
    throw error;
  }

  if (result.pipeline_state === 'QUARANTINED') return 'quarantined';
  if (result.pipeline_state === 'AWAITING_PASSWORD') return 'awaiting_password';
  if (result.pipeline_state === 'EXTRACTED' && Array.isArray(result.records) && result.records.length > 0) {
    return 'extracted';
  }
  if (result.pipeline_state === 'EXTRACTED' || result.pipeline_state === 'CLASSIFIED') return 'provider';

  const error = new Error('The extraction worker returned an unsupported pipeline state.');
  error.status = 502;
  throw error;
}

module.exports = { getWorkerDisposition };
