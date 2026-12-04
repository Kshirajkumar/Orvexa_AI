const test = require('node:test');
const assert = require('node:assert/strict');
const logger = require('../lib/logger');
const { sanitize, formatValue } = logger;

test('logger redacts secrets recursively', () => {
  const result = sanitize({ token: 'secret-value', nested: { apiKey: 'another-secret', status: 200 } });
  assert.deepEqual(result, { token: '[redacted]', nested: { apiKey: '[redacted]', status: 200 } });
});

test('logger formats human-readable values without exposing JSON noise', () => {
  assert.equal(formatValue('GET'), 'GET');
  assert.equal(formatValue('hello world'), '"hello world"');
  assert.equal(formatValue(500), '500');
});

test('logger identifies Orvexa in log output', () => {
  const originalLog = console.log;
  let output;
  console.log = (line) => { output = line; };
  try {
    logger.info('TEST', 'brand check');
  } finally {
    console.log = originalLog;
  }

  assert.match(output, /\[Orvexa\]/);
  assert.doesNotMatch(output, /\[TaxFlow\]/);
});

test('logger redacts PAN, Aadhaar, bank account numbers, and extracted amounts (DPDP)', () => {
  const result = sanitize({
    docId: 'doc_123',
    stage: 'EXTRACTING',
    pan: 'ABCDE1234F',
    aadhaar: '123456789012',
    account_number: '98765432101234',
    gross_salary: 1250000,
    amount: 50000,
    note: 'Matched PAN ABCDE1234F and Aadhaar 1234 5678 9012',
  });
  assert.equal(result.docId, 'doc_123');
  assert.equal(result.stage, 'EXTRACTING');
  assert.equal(result.pan, '[redacted]');
  assert.equal(result.aadhaar, '[redacted]');
  assert.equal(result.account_number, '[redacted]');
  assert.equal(result.gross_salary, '[redacted]');
  assert.equal(result.amount, '[redacted]');
  assert.doesNotMatch(result.note, /ABCDE1234F/);
  assert.doesNotMatch(result.note, /1234\s*5678\s*9012/);
});
