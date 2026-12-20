const test = require('node:test');
const assert = require('node:assert/strict');
const {
  buildIsolatedWorkerEnv,
  canonicalResultToExtractionPayload,
  mapCategoryToDocType,
  normalizeWorkerExecutionError,
  resolvePythonBinary,
  runPythonExtractionWorker,
  withWarmDaemonLock,
} = require('../lib/pythonExtractionBridge');

test('missing Pillow is reported as an actionable non-retryable worker dependency error', () => {
  const error = normalizeWorkerExecutionError({
    message: 'Command failed',
    stderr: "ModuleNotFoundError: No module named 'PIL'",
  });

  assert.equal(error.code, 'WORKER_DEPENDENCY_MISSING');
  assert.equal(error.status, 503);
  assert.match(error.message, /Pillow/);
  assert.doesNotMatch(error.message, /Traceback|ModuleNotFoundError/);
});

test('worker failures do not expose command arguments or Python tracebacks to API callers', () => {
  const error = normalizeWorkerExecutionError({
    message: 'Command failed: python -m extraction_worker.cli --input /tmp/private.png',
    stderr: 'Traceback (most recent call last): secret detail',
  });

  assert.equal(error.code, 'WORKER_EXECUTION_FAILED');
  assert.equal(error.status, 502);
  assert.doesNotMatch(error.message, /private\.png|Traceback|secret detail/);
});

test('missing Python interpreter is reported as a deployment dependency error', () => {
  const error = normalizeWorkerExecutionError({
    code: 'ENOENT',
    message: 'spawn missing-python ENOENT',
  });

  assert.equal(error.code, 'WORKER_DEPENDENCY_MISSING');
  assert.equal(error.status, 503);
  assert.match(error.message, /PYTHON_EXTRACTION_BIN/);
});

test('worker uses the explicit deployment interpreter when configured', () => {
  const previous = process.env.PYTHON_EXTRACTION_BIN;
  process.env.PYTHON_EXTRACTION_BIN = '/opt/venv/bin/python';
  try {
    assert.equal(resolvePythonBinary(), '/opt/venv/bin/python');
  } finally {
    if (previous === undefined) delete process.env.PYTHON_EXTRACTION_BIN;
    else process.env.PYTHON_EXTRACTION_BIN = previous;
  }
});

test('buildIsolatedWorkerEnv strips Supabase, database, and AI secrets', () => {
  const prevUrl = process.env.SUPABASE_URL;
  const prevKey = process.env.SUPABASE_SECRET_KEY;
  const prevGem = process.env.GEMINI_API_KEY;
  process.env.SUPABASE_URL = 'https://secret.supabase.co';
  process.env.SUPABASE_SECRET_KEY = 'super-secret-role-key';
  process.env.GEMINI_API_KEY = 'secret-gemini-key';
  try {
    const env = buildIsolatedWorkerEnv();
    assert.equal(env.SUPABASE_URL, undefined);
    assert.equal(env.SUPABASE_SECRET_KEY, undefined);
    assert.equal(env.GEMINI_API_KEY, undefined);
    assert.notEqual(env.ORVEXA_WORKER_ALLOWED_ROOT, require('node:os').tmpdir());
  } finally {
    if (prevUrl === undefined) delete process.env.SUPABASE_URL; else process.env.SUPABASE_URL = prevUrl;
    if (prevKey === undefined) delete process.env.SUPABASE_SECRET_KEY; else process.env.SUPABASE_SECRET_KEY = prevKey;
    if (prevGem === undefined) delete process.env.GEMINI_API_KEY; else process.env.GEMINI_API_KEY = prevGem;
  }
});

test('buildIsolatedWorkerEnv forwards OCR capacity and PaddleOCR cache/offline env', () => {
  const prevCache = process.env.PADDLE_PDX_CACHE_HOME;
  const prevCheck = process.env.PADDLE_PDX_DISABLE_MODEL_SOURCE_CHECK;
  const prevConcurrency = process.env.ORVEXA_WORKER_CONCURRENCY;
  const prevOcrEnabled = process.env.ORVEXA_OCR_ENABLED;
  process.env.PADDLE_PDX_CACHE_HOME = '/opt/orvexa-paddle-models';
  process.env.PADDLE_PDX_DISABLE_MODEL_SOURCE_CHECK = 'True';
  process.env.ORVEXA_WORKER_CONCURRENCY = '2';
  process.env.ORVEXA_OCR_ENABLED = 'false';
  try {
    const env = buildIsolatedWorkerEnv();
    assert.equal(env.PADDLE_PDX_CACHE_HOME, '/opt/orvexa-paddle-models');
    assert.equal(env.PADDLE_PDX_DISABLE_MODEL_SOURCE_CHECK, 'True');
    assert.equal(env.ORVEXA_WORKER_CONCURRENCY, '2');
    assert.equal(env.ORVEXA_OCR_ENABLED, 'false');
    assert.equal(env.PYTHONUNBUFFERED, '1');
  } finally {
    if (prevCache === undefined) delete process.env.PADDLE_PDX_CACHE_HOME; else process.env.PADDLE_PDX_CACHE_HOME = prevCache;
    if (prevCheck === undefined) delete process.env.PADDLE_PDX_DISABLE_MODEL_SOURCE_CHECK; else process.env.PADDLE_PDX_DISABLE_MODEL_SOURCE_CHECK = prevCheck;
    if (prevConcurrency === undefined) delete process.env.ORVEXA_WORKER_CONCURRENCY; else process.env.ORVEXA_WORKER_CONCURRENCY = prevConcurrency;
    if (prevOcrEnabled === undefined) delete process.env.ORVEXA_OCR_ENABLED; else process.env.ORVEXA_OCR_ENABLED = prevOcrEnabled;
  }
});

test('warm extraction daemon requests are serialized to isolate timeout recovery', async () => {
  const order = [];
  const first = withWarmDaemonLock(async () => {
    order.push('first-start');
    await new Promise(resolve => setTimeout(resolve, 10));
    order.push('first-end');
  });
  const second = withWarmDaemonLock(async () => {
    order.push('second-start');
    order.push('second-end');
  });
  await Promise.all([first, second]);
  assert.deepEqual(order, ['first-start', 'first-end', 'second-start', 'second-end']);
});

test('PDF password is passed only as a bounded one-run worker environment value', async () => {
  const env = buildIsolatedWorkerEnv('one-run-password');
  assert.equal(env.ORVEXA_PDF_PASSWORD, 'one-run-password');
  assert.equal(buildIsolatedWorkerEnv('').ORVEXA_PDF_PASSWORD, undefined);
  await assert.rejects(
    runPythonExtractionWorker({
      buffer: Buffer.from('%PDF-1.7'),
      fileName: 'locked.pdf',
      docId: 'doc-locked',
      clientId: 'client',
      firmId: 'firm',
      pdfPassword: 'x'.repeat(257),
    }),
    error => error.code === 'INVALID_PDF_PASSWORD' && error.status === 400,
  );
});

test('Node -> Python bridge extracts AIS JSON deterministically end-to-end', async () => {
  const aisPayload = JSON.stringify({
    ais: {
      header: { pan: 'ABCPE1234F', taxpayerName: 'Rohan Verma' },
      tdsTcsDetails: [{ tan: 'BLRA12345B', deductorName: 'Acme Corp', tdsDeposited: '1,50,000', section: '192' }],
    },
  });

  const result = await runPythonExtractionWorker({
    buffer: Buffer.from(aisPayload, 'utf8'),
    fileName: 'client_ais.json',
    docId: 'doc-ais-1',
    clientId: 'cli-1',
    firmId: 'firm-1',
    assessmentYear: '2026-27',
    category: 'IncomeTax',
  });

  assert.equal(result.pipeline_state, 'EXTRACTED');
  assert.equal(result.doc_type, 'ais_json');
  const mapped = canonicalResultToExtractionPayload(result, 'IncomeTax');
  assert.equal(mapped.extractedData.pan, 'ABCPE1234F');
  assert.equal(mapped.extractedData.official_sections.tds_entries[0].tds_deposited, 150000);
});

test('worker fields are adapted into supported Form 16 and bank statement contracts', () => {
  const form16 = canonicalResultToExtractionPayload({
    records: [{ field: 'pan', value: 'ABCDE1234F', source: { page: 1, text: 'PAN ABCDE1234F' } }],
  }, 'Form16');
  assert.equal(form16.extractedData.employee_pan, 'ABCDE1234F');

  const bank = canonicalResultToExtractionPayload({
    records: [{ field: 'rows', value: [{ Date: '2025-04-01', Amount: 100 }], source: { page: null, text: '2 rows' } }],
  }, 'BankStatement');
  assert.deepEqual(bank.extractedData.transactions, [{ Date: '2025-04-01', Amount: 100 }]);
});

test('bridge preserves every supported extraction category for the worker', () => {
  assert.equal(mapCategoryToDocType('GST'), 'gst_invoice');
  assert.equal(mapCategoryToDocType('SalarySlip'), 'salary_slip');
  assert.equal(mapCategoryToDocType('InterestCertificate'), 'interest_certificate');
  assert.equal(mapCategoryToDocType('BrokerCapitalGains'), 'broker_capital_gains');
  assert.equal(mapCategoryToDocType('MutualFundCAS'), 'mutual_fund_cas');
});

test('repeated deterministic fields become conflicts instead of last-write-wins', () => {
  const mapped = canonicalResultToExtractionPayload({
    records: [
      { field: 'closing_balance', value: 482310.55, source: { page: 1, text: 'Closing Balance 482,310.55' } },
      { field: 'closing_balance', value: 12000, source: { page: 5, text: 'Closing Balance 12,000' } },
    ],
  }, 'BankStatement');
  assert.equal(mapped.extractedData.closing_balance, undefined);
  assert.equal(mapped.fieldCandidates.closing_balance.length, 2);
  assert.equal(mapped.reviewWarnings[0].code, 'FIELD_CONFLICT');
});

test('Node -> Python bridge quarantines disguised executable renamed to .pdf', async () => {
  const result = await runPythonExtractionWorker({
    buffer: Buffer.from('MZ\x90\x00\x03\x00\x00\x00', 'binary'),
    fileName: 'evil.pdf',
    docId: 'doc-evil-1',
    clientId: 'cli-1',
    firmId: 'firm-1',
    assessmentYear: '2026-27',
    category: 'ITR1',
  });

  assert.equal(result.pipeline_state, 'QUARANTINED');
  assert.equal(result.error?.code, 'UNSUPPORTED_BINARY');
});
