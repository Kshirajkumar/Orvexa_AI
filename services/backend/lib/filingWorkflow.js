const contracts = require('../../../packages/extraction-contracts/contracts.json');

const ASSESSMENT_YEAR = '2025-26';

const OFFICIAL_SCHEDULES = Object.freeze({
  ITR1: [
    'CreationInfo', 'Form_ITR1', 'PartA_139_8A', 'PartB-ATI', 'PersonalInfo', 'FilingStatus',
    'ITR1_IncomeDeductions', 'ITR1_TaxComputation', 'TaxPaid', 'Refund', 'Schedule80G',
    'Schedule80GGA', 'Schedule80GGC', 'Schedule80D', 'Schedule80DD', 'Schedule80U', 'Schedule80E',
    'Schedule80EE', 'Schedule80EEA', 'Schedule80EEB', 'Schedule80C', 'ScheduleUs24B',
    'ScheduleEA10_13A', 'TDSonSalaries', 'TDSonOthThanSals', 'ScheduleTDS3Dtls', 'ScheduleTCS',
    'TaxPayments', 'LTCG112A', 'Verification', 'TaxReturnPreparer',
  ],
  ITR2: [
    'CreationInfo', 'Form_ITR2', 'PartA_139_8A', 'PartB-ATI', 'PartA_GEN1', 'ScheduleS', 'ScheduleHP',
    'ScheduleCGFor23', 'Schedule112A', 'Schedule115AD', 'ScheduleVDA', 'ScheduleOS', 'ScheduleCYLA',
    'ScheduleBFLA', 'ScheduleCFL', 'ScheduleVIA', 'Schedule80C', 'Schedule80D', 'Schedule80G',
    'Schedule80GGC', 'Schedule80DD', 'Schedule80U', 'Schedule80E', 'Schedule80EE', 'Schedule80EEA',
    'Schedule80EEB', 'Schedule80GGA', 'ScheduleAMT', 'ScheduleAMTC', 'ScheduleSPI', 'ScheduleSI',
    'ScheduleEI', 'SchedulePTI', 'ScheduleFSI', 'ScheduleTR1', 'ScheduleFA', 'Schedule5A2014',
    'ScheduleAL', 'PartB-TI', 'PartB_TTI', 'ScheduleIT', 'ScheduleTDS1', 'ScheduleTDS2',
    'ScheduleTDS3', 'ScheduleTCS', 'Verification', 'TaxReturnPreparer', 'ScheduleESOP',
  ],
});

const UPLOAD_PURPOSES = Object.freeze([
  { code: 'FORM16', label: 'Form 16', extractionCategory: 'Form16' },
  { code: 'SALARY_SLIPS', label: 'Salary slips', extractionCategory: 'Form16' },
  { code: 'AIS', label: 'AIS', extractionCategory: 'IncomeTax' },
  { code: 'TIS', label: 'TIS', extractionCategory: 'IncomeTax' },
  { code: 'FORM_26AS', label: 'Form 26AS', extractionCategory: 'IncomeTax' },
  { code: 'BANK_STATEMENT', label: 'Bank statement', extractionCategory: 'BankStatement' },
  { code: 'BANK_INTEREST', label: 'Bank interest certificate', extractionCategory: 'BankStatement' },
  { code: 'CAPITAL_GAINS', label: 'Capital-gains statement', extractionCategory: 'ITR2' },
  { code: 'DEDUCTION_PROOF', label: 'Investment or deduction proof', extractionCategory: 'General' },
  { code: 'HOME_LOAN', label: 'Home-loan certificate', extractionCategory: 'IncomeTax' },
  { code: 'ITR1', label: 'Existing ITR-1 or ITR-V', extractionCategory: 'ITR1' },
  { code: 'ITR2', label: 'Existing ITR-2 or ITR-V', extractionCategory: 'ITR2' },
  { code: 'NOTICE', label: 'Tax notice', extractionCategory: 'Notice' },
  { code: 'OTHER_TAX_DOCUMENT', label: 'Other tax document', extractionCategory: 'General' },
  { code: 'CUSTOM', label: 'Custom', extractionCategory: 'General' },
]);

const PURPOSE_BY_CODE = new Map(UPLOAD_PURPOSES.map(purpose => [purpose.code, purpose]));

const CANONICAL_ALIASES = Object.freeze({
  salary_gross: 'salary_income_gross',
  gross_salary: 'salary_income_gross',
  income_from_salary: 'salary_income',
  total_deductions_chapter_vi_a: 'chapter_vi_a_deductions_total',
  ded_80c: 'deduction_80c',
  section_80c: 'deduction_80c',
  ded_80ccd_1b: 'deduction_80ccd_1b',
  section_80ccd_1b: 'deduction_80ccd_1b',
  ded_80d: 'deduction_80d',
  section_80d: 'deduction_80d',
  ded_80g: 'deduction_80g',
  ded_80tta_ttb: 'deduction_80tta_ttb',
  tds_total: 'tds_total',
  total_tds: 'tds_total',
  tds_deducted_total: 'tds_total',
  refund_due: 'refund_amount',
});

function normalizePurpose(code, customText = '') {
  const normalizedCode = String(code || '').trim().toUpperCase();
  const purpose = PURPOSE_BY_CODE.get(normalizedCode);
  if (!purpose) throw new Error('Choose a valid upload purpose.');
  const text = String(customText || '').trim();
  if (normalizedCode === 'CUSTOM' && (text.length < 3 || text.length > 160)) {
    throw new Error('Describe the custom document in 3 to 160 characters.');
  }
  if (text.length > 160) throw new Error('The upload description must be 160 characters or fewer.');
  return { ...purpose, customText: normalizedCode === 'CUSTOM' ? text : null };
}

function normalizeAssessmentYear(value) {
  const year = String(value || ASSESSMENT_YEAR).trim();
  if (!/^\d{4}-\d{2}$/.test(year)) throw new Error('Assessment year must use YYYY-YY format.');
  return year;
}

function assertSupportedAssessmentYear(value) {
  const year = normalizeAssessmentYear(value);
  if (year !== ASSESSMENT_YEAR) throw new Error(`Only AY ${ASSESSMENT_YEAR} is currently supported.`);
  return year;
}

function formFieldRegistry(formCode, assessmentYear = ASSESSMENT_YEAR) {
  assertSupportedAssessmentYear(assessmentYear);
  const category = formCode === 'ITR-1' ? 'ITR1' : formCode === 'ITR-2' ? 'ITR2' : formCode;
  const schema = contracts.categories[category];
  if (!schema) throw new Error(`Unsupported filing form: ${formCode}`);
  const fields = Object.entries(schema.properties || {}).map(([key, definition]) => ({
    formCode: category,
    assessmentYear,
    fieldKey: key,
    canonicalKey: CANONICAL_ALIASES[key] || key,
    type: definition.type || 'string',
    required: false,
    source: 'extraction-contracts',
  }));
  return fields.concat((OFFICIAL_SCHEDULES[category] || []).map(schedule => ({
    formCode: category,
    assessmentYear,
    fieldKey: `official_sections.${schedule}`,
    canonicalKey: `official_sections.${schedule}`,
    type: 'object',
    required: false,
    source: 'CBDT-AY2025-26-schema-v1.2',
  })));
}

function canonicalizeFilingData(data = {}) {
  const canonical = {};
  const aliases = {};
  for (const [key, value] of Object.entries(data)) {
    const canonicalKey = CANONICAL_ALIASES[key] || key;
    if (Object.prototype.hasOwnProperty.call(canonical, canonicalKey) && canonical[canonicalKey] !== value) {
      aliases[key] = { canonicalKey, value, status: 'conflict' };
      continue;
    }
    canonical[canonicalKey] = value;
    if (canonicalKey !== key) aliases[key] = { canonicalKey, value, status: 'mapped' };
  }
  return { canonical, aliases };
}

function validateFilingData(formCode, assessmentYear, data = {}) {
  const category = formCode === 'ITR-1' ? 'ITR1' : formCode === 'ITR-2' ? 'ITR2' : formCode;
  assertSupportedAssessmentYear(assessmentYear);
  const schema = contracts.categories[category];
  if (!schema) throw new Error(`Unsupported filing form: ${formCode}`);
  if (!data || typeof data !== 'object' || Array.isArray(data)) {
    throw new Error('Filing data must be an object.');
  }
  const allowedKeys = new Set(Object.keys(schema.properties || {}));
  for (const key of Object.keys(data)) {
    if (!allowedKeys.has(key)) throw new Error(`Unsupported ${category} field: ${key}`);
  }
  if (data.official_sections !== undefined && (!data.official_sections || typeof data.official_sections !== 'object' || Array.isArray(data.official_sections))) {
    throw new Error('official_sections must be an object when provided.');
  }
  return data;
}

function validatePurposeHeaders(code, customText, assessmentYear) {
  const purpose = normalizePurpose(code, customText);
  return { purpose, assessmentYear: normalizeAssessmentYear(assessmentYear) };
}

module.exports = {
  ASSESSMENT_YEAR,
  OFFICIAL_SCHEDULES,
  UPLOAD_PURPOSES,
  normalizePurpose,
  normalizeAssessmentYear,
  assertSupportedAssessmentYear,
  validatePurposeHeaders,
  formFieldRegistry,
  canonicalizeFilingData,
  validateFilingData,
};
