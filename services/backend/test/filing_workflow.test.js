const test = require('node:test');
const assert = require('node:assert/strict');

const {
  ASSESSMENT_YEAR,
  UPLOAD_PURPOSES,
  normalizePurpose,
  normalizeAssessmentYear,
  formFieldRegistry,
  canonicalizeFilingData,
  validateFilingData,
  SUPPORTED_ASSESSMENT_YEARS,
} = require('../lib/filingWorkflow');
const { validateExtractionData } = require('../lib/extractionSchema');

test('uses the latest official AY while retaining prior supported years', () => {
  assert.equal(ASSESSMENT_YEAR, '2026-27');
  assert.deepEqual(SUPPORTED_ASSESSMENT_YEARS, ['2025-26', '2026-27']);
  assert.ok(UPLOAD_PURPOSES.some(purpose => purpose.code === 'FORM16'));
});

test('requires custom text for a custom portal upload purpose', () => {
  assert.throws(() => normalizePurpose('CUSTOM'), /Describe the custom document/);
  assert.equal(normalizePurpose('CUSTOM', 'Foreign dividend statement').customText, 'Foreign dividend statement');
});

test('rejects unknown purposes and malformed assessment years', () => {
  assert.throws(() => normalizePurpose('UNKNOWN'), /valid upload purpose/);
  assert.throws(() => normalizeAssessmentYear('2025'), /YYYY-YY/);
});

test('returns the shared extraction field registry for ITR forms', () => {
  const fields = formFieldRegistry('ITR1');
  assert.ok(fields.some(field => field.fieldKey === 'pan'));
  assert.ok(fields.some(field => field.fieldKey === 'official_sections.PersonalInfo.PAN'));
  assert.ok(fields.length > 250);
  assert.ok(fields.every(field => field.assessmentYear === ASSESSMENT_YEAR));
});

test('canonicalizes equivalent filing field names and reports conflicts', () => {
  const result = canonicalizeFilingData({ ded_80c: 100000, section_80c: 90000, gross_salary: 500000 });
  assert.equal(result.canonical.deduction_80c, 100000);
  assert.equal(result.canonical.salary_income_gross, 500000);
  assert.equal(result.aliases.section_80c.status, 'conflict');
});

test('validates filing data against the selected AY form contract', () => {
  assert.doesNotThrow(() => validateFilingData('ITR1', '2025-26', {
    pan: 'ABCDE1234F',
    official_sections: { Schedule80C: { TotalAmt: 100000 } },
  }));
  assert.throws(() => validateFilingData('ITR1', '2024-25', {}), /Supported assessment years/);
  assert.throws(() => validateFilingData('ITR2', '2025-26', { unknown_field: 1 }), /Unsupported ITR2 field/);
  assert.throws(() => validateFilingData('ITR1', '2025-26', { official_sections: [] }), /official_sections must be an object/);
  assert.throws(() => validateFilingData('ITR1', '2025-26', { official_sections: { NotAnOfficialSection: {} } }), /Unsupported official section/);
  assert.throws(() => validateFilingData('ITR1', '2025-26', { official_sections: { PersonalInfo: { DOB: 123 } } }), /official_sections.PersonalInfo.DOB must be string/);
});

test('applies the official leaf-field manifest to ITR extraction validation', () => {
  assert.doesNotThrow(() => validateExtractionData({
    assessment_year: '2026-27',
    official_sections: { PersonalInfo: { DOB: '1980-01-01' } },
  }, 'ITR1'));
  assert.throws(() => validateExtractionData({
    assessment_year: '2026-27',
    official_sections: { PersonalInfo: { UnknownField: 'x' } },
  }, 'ITR1'), /Unsupported official field/);
});
