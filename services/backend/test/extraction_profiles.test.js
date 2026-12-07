const assert = require('node:assert/strict');
const test = require('node:test');
const { getExtractionProfileCoverage } = require('../lib/extractionProfiles');

test('GST completeness requires invoice identity, counterparty, and value groups', () => {
  const partial = getExtractionProfileCoverage({
    invoice_number: 'INV-1',
    vendor_name: 'Supplier',
    grand_total: 0,
  }, 'GST');

  assert.equal(partial.complete, false);
  assert.deepEqual(partial.missingGroups, [['invoice_date']]);
});

test('category alternatives satisfy profile groups without rejecting zero amounts', () => {
  const coverage = getExtractionProfileCoverage({
    pan: 'ABCDE1234F',
    acknowledgement_number: 'ACK-1',
  }, 'ITR1');
  assert.equal(coverage.complete, true);

  const bank = getExtractionProfileCoverage({
    account_number: '00123',
    opening_balance: 0,
  }, 'BankStatement');
  assert.equal(bank.complete, true);
});

test('unsupported categories fail explicitly instead of bypassing completeness checks', () => {
  assert.throws(
    () => getExtractionProfileCoverage({}, 'TDS'),
    error => error.status === 422,
  );
});
