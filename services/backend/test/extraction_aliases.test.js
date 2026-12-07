const assert = require('node:assert/strict');
const test = require('node:test');
const { mapExtractionFields, normalizePracticeAlias } = require('../lib/extractionAliases');
const { parseAndValidateExtractionOutput } = require('../lib/extractionEngine');

const invoiceAliases = new Map([
  ['invoice no', {
    aliasLabel: 'Invoice No.',
    canonicalField: 'invoice_number',
    source: 'system',
  }],
  ['bill ref', {
    aliasLabel: 'Bill Ref.',
    canonicalField: 'invoice_number',
    source: 'practice',
  }],
]);

test('maps recognized source labels before strict schema validation and retains source provenance', () => {
  const parsed = parseAndValidateExtractionOutput(JSON.stringify({
    data: { 'Invoice No.': 'INV-204', grand_total: 250 },
    field_confidence: { 'Invoice No.': 0.91 },
    field_evidence: { 'Invoice No.': { page: 1, quote: 'Invoice No. INV-204' } },
  }), 'GST', invoiceAliases);

  assert.deepEqual(parsed.extractedData, { invoice_number: 'INV-204', grand_total: 250 });
  assert.equal(parsed.fieldSourceLabels.invoice_number, 'Invoice No.');
  assert.equal(parsed.aliasMappings[0].normalized_alias, 'invoice no');
  assert.equal(parsed.fieldConfidence.invoice_number, 0.91);
  assert.deepEqual(parsed.fieldEvidence.invoice_number, { page: 1, quote: 'Invoice No. INV-204' });
  assert.equal(parsed.aliasMappings[0].source, 'system');
});

test('does not silently choose between a canonical field and a conflicting alias', () => {
  assert.throws(
    () => mapExtractionFields({
      invoice_number: 'INV-1',
      'Bill Ref.': 'INV-2',
    }, 'GST', invoiceAliases),
    (error) => error.status === 422 && error.code === 'AMBIGUOUS_FIELD_ALIAS',
  );
});

test('practice aliases must target a field in the selected extraction contract', () => {
  assert.deepEqual(normalizePracticeAlias({
    category: 'GST',
    aliasLabel: 'Bill Ref.',
    canonicalField: 'invoice_number',
  }), {
    category: 'GST',
    aliasLabel: 'Bill Ref.',
    normalizedAlias: 'bill ref',
    canonicalField: 'invoice_number',
  });
  assert.throws(
    () => normalizePracticeAlias({
      category: 'GST',
      aliasLabel: 'Invoice total',
      canonicalField: 'unknown_field',
    }),
    (error) => error.status === 400,
  );
});
