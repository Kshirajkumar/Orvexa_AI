const test = require('node:test');
const assert = require('node:assert/strict');

const {
  ASSESSMENT_YEAR,
  isItrCategory,
  resolveAssessmentYearForCategory,
} = require('../lib/filingWorkflow');

test('isItrCategory recognizes only ITR-1 and ITR-2 categories', () => {
  assert.equal(isItrCategory('ITR1'), true);
  assert.equal(isItrCategory('ITR2'), true);
  assert.equal(isItrCategory('  ITR1  '), true);
  assert.equal(isItrCategory('GST'), false);
  assert.equal(isItrCategory('Form16'), false);
  assert.equal(isItrCategory(''), false);
  assert.equal(isItrCategory(undefined), false);
});

test('ITR categories require an explicit supported assessment year', () => {
  assert.equal(resolveAssessmentYearForCategory('ITR1', '2026-27'), '2026-27');
  assert.equal(resolveAssessmentYearForCategory('ITR2', '2025-26'), '2025-26');
  assert.throws(() => resolveAssessmentYearForCategory('ITR1', undefined), /assessment year is required/i);
  assert.throws(() => resolveAssessmentYearForCategory('ITR1', ''), /assessment year is required/i);
  assert.throws(() => resolveAssessmentYearForCategory('ITR2', null), /assessment year is required/i);
  assert.throws(() => resolveAssessmentYearForCategory('ITR1', '2024-25'), /Supported assessment years/i);
});

test('non-ITR categories default to the current AY but still reject unsupported values', () => {
  assert.equal(resolveAssessmentYearForCategory('GST', undefined), ASSESSMENT_YEAR);
  assert.equal(resolveAssessmentYearForCategory('GST', ''), ASSESSMENT_YEAR);
  assert.equal(resolveAssessmentYearForCategory('Form16', '2025-26'), '2025-26');
  assert.throws(() => resolveAssessmentYearForCategory('GST', '2024-25'), /Supported assessment years/i);
});