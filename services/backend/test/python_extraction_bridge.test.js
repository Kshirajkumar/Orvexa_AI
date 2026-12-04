const test = require('node:test');
const assert = require('node:assert/strict');
const {
  buildIsolatedWorkerEnv,
  canonicalResultToExtractionPayload,
  runPythonExtractionWorker,
} = require('../lib/pythonExtractionBridge');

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
  } finally {
    if (prevUrl === undefined) delete process.env.SUPABASE_URL; else process.env.SUPABASE_URL = prevUrl;
    if (prevKey === undefined) delete process.env.SUPABASE_SECRET_KEY; else process.env.SUPABASE_SECRET_KEY = prevKey;
    if (prevGem === undefined) delete process.env.GEMINI_API_KEY; else process.env.GEMINI_API_KEY = prevGem;
  }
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
  const mapped = canonicalResultToExtractionPayload(result);
  assert.equal(mapped.extractedData.pan, 'ABCPE1234F');
  assert.equal(mapped.extractedData.tds_total, 150000);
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
