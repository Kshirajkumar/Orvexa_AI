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
