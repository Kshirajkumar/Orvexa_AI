const test = require('node:test');
const assert = require('node:assert/strict');
const {
  parseAndValidateExtractionOutput,
  processDocumentExtraction,
  MockProviderAdapter,
} = require('../lib/extractionEngine');

test('parseAndValidateExtractionOutput parses valid JSON and populates extraction fields', () => {
  const samplePayload = {
    document_type: 'Invoice',
    document_date: '2026-04-14',
    names: [{ type: 'supplier', value: 'ABC Corp' }],
    identifiers: { invoice_number: 'INV-1001' },
    amounts: { total: 1500, subtotal: 1271.19 },
    line_items: [],
    other_fields: [],
    unreadable_fields: [],
    model_overall_confidence: 0.95,
  };

  const { extractedData, providerPayload } = parseAndValidateExtractionOutput(JSON.stringify(samplePayload), 'General');
  assert.equal(extractedData.document_type, 'Invoice');
  assert.equal(extractedData.identifiers.invoice_number, 'INV-1001');
  assert.equal(providerPayload.model_overall_confidence, 0.95);
});

test('parseAndValidateExtractionOutput rejects empty or non-string inputs with status 502', () => {
  assert.throws(() => parseAndValidateExtractionOutput('', 'General'), {
    status: 502,
    message: /no usable text/i,
  });
  assert.throws(() => parseAndValidateExtractionOutput('   ', 'General'), {
    status: 502,
    message: /no usable text/i,
  });
});

test('parseAndValidateExtractionOutput rejects malformed JSON with status 502', () => {
  assert.throws(() => parseAndValidateExtractionOutput('not a json string', 'General'), {
    status: 502,
    message: /did not match the required format/i,
  });
});

test('Gemini provider rejects truncated candidate responses', async () => {
  const { GeminiProviderAdapter } = require('../lib/extractionEngine');
  const provider = new GeminiProviderAdapter({
    apiKey: 'test-key',
    fetchImpl: async () => new Response(JSON.stringify({
      candidates: [{ finishReason: 'MAX_TOKENS', content: { parts: [{ text: '{"invoice_number":"INV-1"' }] } }],
    }), { status: 200, headers: { 'content-type': 'application/json' } }),
  });
  await assert.rejects(provider.extract({
    mimeType: 'application/pdf',
    base64Content: 'ZmFrZQ==',
    docCategory: 'GST',
    assessmentYear: '2026-27',
  }), error => error.code === 'PROVIDER_OUTPUT_TRUNCATED' && error.status === 502);
});

test('hybrid fusion preserves deterministic values and rejects unsupported AI-only values', () => {
  const { fuseExtractionCandidates } = require('../lib/extractionFusion');
  const fused = fuseExtractionCandidates({
    deterministicData: { invoice_number: 'INV-1', grand_total: 100 },
    deterministicEvidence: { invoice_number: { page: 1, quote: 'Invoice No INV-1' } },
    providerData: { invoice_number: 'INV-1', grand_total: 200, vendor_name: 'Acme' },
    providerEvidence: {
      invoice_number: { page: 1, quote: 'Invoice No INV-1' },
      grand_total: { page: 1, quote: 'Grand Total 200' },
      vendor_name: { page: 1, quote: 'Vendor Acme' },
    },
  });
  assert.equal(fused.extractedData.invoice_number, 'INV-1');
  assert.equal(fused.extractedData.grand_total, undefined);
  assert.equal(fused.extractedData.vendor_name, 'Acme');
  assert.equal(fused.reviewWarnings.find(w => w.path === 'grand_total').code, 'FIELD_CONFLICT');
  assert.equal(fused.reviewWarnings.find(w => w.path === 'vendor_name'), undefined);
});

test('hybrid fusion does not let AI resolve a deterministic conflict silently', () => {
  const { fuseExtractionCandidates } = require('../lib/extractionFusion');
  const fused = fuseExtractionCandidates({
    deterministicData: {},
    deterministicWarnings: [],
    providerData: { closing_balance: 12000 },
    providerEvidence: { closing_balance: { page: 5, quote: 'Closing Balance 12,000' } },
    blockedFields: new Set(['closing_balance']),
  });
  assert.equal(fused.extractedData.closing_balance, undefined);
  assert.equal(fused.reviewWarnings[0].code, 'FIELD_CONFLICT');
});

test('processDocumentExtraction executes end-to-end with MockProviderAdapter', async () => {
  const sampleData = {
    document_type: 'Invoice',
    document_date: '2026-04-14',
    names: [{ type: 'supplier', value: 'ABC Corp' }],
    identifiers: { invoice_number: 'INV-1001' },
    amounts: { total: 1500 },
    line_items: [],
    other_fields: [],
    unreadable_fields: [],
  };

  const mockAdapter = new MockProviderAdapter({
    data: sampleData,
    field_evidence: { document_type: { page: 1, quote: 'Invoice' } },
  });
  const mockDocument = {
    id: '11111111-1111-4111-8111-111111111111',
    client_id: '22222222-2222-4222-8222-222222222222',
    file_name: 'test.pdf',
    mime_type: 'application/pdf',
    storage_bucket: 'documents',
    storage_object_path: 'test/path.pdf',
    assessment_year: '2026-27',
  };

  const fakeDownload = async () => Buffer.from('mock pdf binary content');
  let savedVersionArgs;
  const fakeSupabase = {
    rpc: async (name, params) => {
      assert.equal(name, 'save_extraction_version');
      savedVersionArgs = params;
      return { data: { version_number: 1, id: 'v-1', document_id: '11111111-1111-4111-8111-111111111111' }, error: null };
    },
  };

  const result = await processDocumentExtraction({
    userId: 'user-123',
    document: mockDocument,
    category: 'General',
    providerAdapter: mockAdapter,
    downloadFn: fakeDownload,
    supabaseClient: fakeSupabase,
    extractionRunId: 'run-1',
    queueAttempt: { jobId: 'job-7', attemptId: 4 },
  });

  assert.equal(result.extractedData.document_type, 'Invoice');
  assert.equal(result.inputTokens, 100);
  assert.equal(result.outputTokens, 50);
  assert.equal(result.providerRequestId, 'mock-request-id-123');
  assert.equal(result.versionResult.version.version_number, 1);
  assert.equal(result.versionResult.envelope.extraction_run_id, 'run-1');
  assert.equal(savedVersionArgs.p_job_id, 'job-7');
  assert.equal(savedVersionArgs.p_attempt_id, 4);
});

test('processDocumentExtraction rejects unsupported categories with status 422', async () => {
  const mockAdapter = new MockProviderAdapter({});
  const mockDocument = { id: 'doc-1' };

  await assert.rejects(
    () => processDocumentExtraction({
      userId: 'user-123',
      document: mockDocument,
      category: 'UnsupportedCategory123',
      providerAdapter: mockAdapter,
    }),
    { status: 422, message: /not supported yet/ }
  );
});
