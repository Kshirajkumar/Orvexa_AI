const PROFILE_REQUIREMENTS = Object.freeze({
  GST: [
    ['invoice_number'],
    ['invoice_date'],
    ['vendor_name', 'vendor_gstin'],
    ['grand_total', 'taxable_value'],
  ],
  IncomeTax: [
    ['pan', 'taxpayer_name', 'name'],
    ['gross_total_income', 'total_income', 'tds_total', 'tds_deducted', 'official_sections'],
  ],
  ITR1: [
    ['pan'],
    ['total_income', 'gross_total_income', 'acknowledgement_number', 'official_sections'],
  ],
  ITR2: [
    ['pan'],
    ['total_income', 'gross_total_income', 'acknowledgement_number', 'official_sections'],
  ],
  Form16: [
    ['employee_name', 'taxpayer_name'],
    ['employee_pan'],
    ['gross_salary', 'income_from_salary', 'total_taxable_income'],
  ],
  BankStatement: [
    ['account_holder', 'account_number'],
    ['transactions', 'opening_balance', 'closing_balance'],
  ],
  Notice: [
    ['notice_type', 'section', 'authority'],
    ['notice_date', 'due_date'],
    ['demand_amount', 'reason', 'action_required'],
  ],
  General: [
    ['document_type', 'document_date', 'names', 'identifiers', 'amounts', 'line_items', 'other_fields'],
  ],
});

function hasMeaningfulValue(value) {
  if (value === null || value === undefined) return false;
  if (typeof value === 'string') return value.trim().length > 0;
  if (typeof value === 'number') return Number.isFinite(value);
  if (typeof value === 'boolean') return true;
  if (Array.isArray(value)) return value.some(hasMeaningfulValue);
  if (typeof value === 'object') return Object.values(value).some(hasMeaningfulValue);
  return false;
}

function getExtractionProfileCoverage(data, category) {
  const groups = PROFILE_REQUIREMENTS[category];
  if (!groups) {
    const error = new Error(`No extraction completeness profile is configured for "${category}".`);
    error.status = 422;
    throw error;
  }
  const missingGroups = groups.filter(group => !group.some(field => hasMeaningfulValue(data?.[field])));
  return {
    complete: missingGroups.length === 0,
    missingGroups,
  };
}

module.exports = { getExtractionProfileCoverage };
