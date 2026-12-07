const assert = require('node:assert/strict');
const test = require('node:test');
const { getWorkerDisposition, hasUsableExtractionData } = require('../lib/hybridExtraction');

test('hybrid extraction accepts deterministic results and sends valid empty results to the provider', () => {
  assert.equal(getWorkerDisposition({ pipeline_state: 'EXTRACTED', records: [{ field: 'name', value: 'Riya Shah' }] }), 'extracted');
  assert.equal(getWorkerDisposition({ pipeline_state: 'EXTRACTED', records: [] }), 'provider');
  assert.equal(getWorkerDisposition({ pipeline_state: 'CLASSIFIED', records: [] }), 'provider');
});

test('hybrid extraction stops quarantined, password-protected, and invalid worker results', () => {
  assert.equal(getWorkerDisposition({ pipeline_state: 'QUARANTINED' }), 'quarantined');
  assert.equal(getWorkerDisposition({ pipeline_state: 'AWAITING_PASSWORD' }), 'awaiting_password');
  assert.throws(() => getWorkerDisposition({ pipeline_state: 'FAILED' }), { status: 502 });
  assert.throws(() => getWorkerDisposition({ pipeline_state: 'EXTRACTED', records: [{ field: 'name' }] }), { status: 502 });
  assert.throws(() => getWorkerDisposition({ pipeline_state: 'EXTRACTED', records: {} }), { status: 502 });
  assert.throws(() => getWorkerDisposition(null), { status: 502 });
});

test('only category-compatible deterministic fields count as usable extraction data', () => {
  assert.equal(hasUsableExtractionData({ rows: [{ Date: '2025-04-01' }] }, 'BankStatement'), false);
  assert.equal(hasUsableExtractionData({ opening_balance: null }, 'BankStatement'), false);
  assert.equal(hasUsableExtractionData({ opening_balance: 0 }, 'BankStatement'), true);
  assert.equal(hasUsableExtractionData({ pan: 'ABCDE1234F' }, 'IncomeTax'), true);
});
