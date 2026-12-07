const assert = require('node:assert/strict');
const test = require('node:test');
const { getWorkerDisposition } = require('../lib/hybridExtraction');

test('hybrid extraction accepts deterministic results and sends valid empty results to the provider', () => {
  assert.equal(getWorkerDisposition({ pipeline_state: 'EXTRACTED', records: [{ field: 'name' }] }), 'extracted');
  assert.equal(getWorkerDisposition({ pipeline_state: 'EXTRACTED', records: [] }), 'provider');
  assert.equal(getWorkerDisposition({ pipeline_state: 'CLASSIFIED', records: [] }), 'provider');
});

test('hybrid extraction stops quarantined, password-protected, and invalid worker results', () => {
  assert.equal(getWorkerDisposition({ pipeline_state: 'QUARANTINED' }), 'quarantined');
  assert.equal(getWorkerDisposition({ pipeline_state: 'AWAITING_PASSWORD' }), 'awaiting_password');
  assert.throws(() => getWorkerDisposition({ pipeline_state: 'FAILED' }), { status: 502 });
  assert.throws(() => getWorkerDisposition(null), { status: 502 });
});
