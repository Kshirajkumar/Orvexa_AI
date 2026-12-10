const test = require('node:test');
const assert = require('node:assert/strict');
const {
  fyFromAssessmentYear,
  mapCategoryToReconciliationType,
} = require('../lib/reconciliationService');

test('reconciliation derives the financial year from a supported assessment year', () => {
  assert.equal(fyFromAssessmentYear('2026-27'), '2025-26');
  assert.equal(fyFromAssessmentYear('invalid'), null);
});

test('reconciliation maps extraction categories to the Python case contract', () => {
  assert.equal(mapCategoryToReconciliationType('IncomeTax'), 'ais_json');
  assert.equal(mapCategoryToReconciliationType('Form16'), 'form16_part_b');
  assert.equal(mapCategoryToReconciliationType('BrokerCapitalGains'), 'broker_capital_gains');
});
