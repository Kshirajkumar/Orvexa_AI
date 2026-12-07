const assert = require('node:assert/strict');
const test = require('node:test');
const { isGeminiDocumentProcessingApproved } = require('../lib/extractionPolicy');
const { getConfiguredGeminiUsageCost } = require('../lib/extractionRuns');

test('Gemini document processing requires an explicit approval setting', () => {
  assert.equal(isGeminiDocumentProcessingApproved({}), false);
  assert.equal(isGeminiDocumentProcessingApproved({ GEMINI_DOCUMENT_PROCESSING_APPROVED: 'false' }), false);
  assert.equal(isGeminiDocumentProcessingApproved({ GEMINI_DOCUMENT_PROCESSING_APPROVED: 'true' }), true);
});

test('Gemini costs remain unknown until both non-empty valid rates are configured', () => {
  assert.deepEqual(getConfiguredGeminiUsageCost(1000, 500, {}), { costUsd: 0, costSource: 'unknown' });
  assert.deepEqual(getConfiguredGeminiUsageCost(1000, 500, {
    GEMINI_INPUT_COST_PER_MILLION_USD: '',
    GEMINI_OUTPUT_COST_PER_MILLION_USD: '0.3',
  }), { costUsd: 0, costSource: 'unknown' });
  assert.deepEqual(getConfiguredGeminiUsageCost(1000, 500, {
    GEMINI_INPUT_COST_PER_MILLION_USD: '0.1',
    GEMINI_OUTPUT_COST_PER_MILLION_USD: '0.3',
  }), { costUsd: 0.00025, costSource: 'configured_rate' });
});
