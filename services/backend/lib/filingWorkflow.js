const contracts = require('../../../packages/extraction-contracts/contracts.json');
const officialManifests = [
  require('../../../packages/extraction-contracts/official_itr_ay2025_fields.json'),
  require('../../../packages/extraction-contracts/official_itr_ay2026_fields.json'),
].reduce((byYear, manifest) => ({ ...byYear, [manifest.assessmentYear]: manifest }), {});

const SUPPORTED_ASSESSMENT_YEARS = Object.freeze(Object.keys(officialManifests).sort());
const ASSESSMENT_YEAR = SUPPORTED_ASSESSMENT_YEARS.at(-1);

function getOfficialManifest(assessmentYear = ASSESSMENT_YEAR) {
  const year = normalizeAssessmentYear(assessmentYear);
  const manifest = officialManifests[year];
  if (!manifest) throw new Error(`Supported assessment years are ${SUPPORTED_ASSESSMENT_YEARS.join(', ')}.`);
  return manifest;
}

const REQUIRED_FILING_FIELDS = Object.freeze({
  ITR1: new Set(['pan']),
  ITR2: new Set(['pan']),
});

function getFilingSchemaVersion(formCode, assessmentYear = ASSESSMENT_YEAR) {
  const year = assertSupportedAssessmentYear(assessmentYear);
  const category = formCode === 'ITR-1' ? 'ITR1' : formCode === 'ITR-2' ? 'ITR2' : formCode;
  const manifest = getOfficialManifest(year);
  if (!manifest.forms[category]) throw new Error(`Unsupported filing form: ${formCode}`);
  if (manifest.forms[category].schemaVersion) {
    return manifest.forms[category].schemaVersion;
  }
  const sourceUrl = String(manifest.sources?.[category] || '');
  const versionMatch = sourceUrl.match(/_V(\d+\.\d+)\.json$/i);
  const versionTag = versionMatch ? `v${versionMatch[1]}` : 'v1.2';
  return `${category.toLowerCase()}-ay${year.slice(0, 4)}-${versionTag}`;
}

const OFFICIAL_SCHEDULES = Object.freeze(Object.fromEntries(
  Object.entries(getOfficialManifest().forms).map(([form, definition]) => [
    form,
    [...new Set(definition.fields.map(field => field.path.split('.')[0]))],
  ]),
));

function buildOfficialFieldTree(formCode, manifest = getOfficialManifest()) {
  const tree = { children: Object.create(null) };
  for (const field of manifest.forms[formCode]?.fields || []) {
    let node = tree;
    for (const segment of field.path.split('.')) {
      const isArray = segment.endsWith('[]');
      const name = isArray ? segment.slice(0, -2) : segment;
      node.children[name] ||= { children: Object.create(null), array: false };
      node = node.children[name];
      if (isArray) node.array = true;
    }
    node.type = field.type;
  }
  return tree;
}

function buildOfficialFieldTreeForManifest(manifest, formCode) {
  return buildOfficialFieldTree(formCode, manifest);
}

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
  if (!SUPPORTED_ASSESSMENT_YEARS.includes(year)) throw new Error(`Supported assessment years are ${SUPPORTED_ASSESSMENT_YEARS.join(', ')}.`);
  return year;
}

const ITR_CATEGORIES = Object.freeze(['ITR1', 'ITR2']);

function isItrCategory(category) {
  return ITR_CATEGORIES.includes(String(category || '').trim());
}

function hasAssessmentYear(value) {
  return value !== undefined && value !== null && String(value).trim() !== '';
}

/**
 * Resolve the assessment year to persist for a document.
 * ITR categories require an explicit, supported AY (no silent default).
 * Non-ITR categories fall back to the current supported AY when omitted.
 */
function resolveAssessmentYearForCategory(category, assessmentYear) {
  if (isItrCategory(category)) {
    if (!hasAssessmentYear(assessmentYear)) {
      throw new Error('An assessment year is required for ITR documents.');
    }
    return assertSupportedAssessmentYear(assessmentYear);
  }
  if (!hasAssessmentYear(assessmentYear)) return ASSESSMENT_YEAR;
  return assertSupportedAssessmentYear(assessmentYear);
}

function formFieldRegistry(formCode, assessmentYear = ASSESSMENT_YEAR) {
  const year = assertSupportedAssessmentYear(assessmentYear);
  const manifest = getOfficialManifest(year);
  const category = formCode === 'ITR-1' ? 'ITR1' : formCode === 'ITR-2' ? 'ITR2' : formCode;
  const schema = contracts.categories[category];
  if (!schema) throw new Error(`Unsupported filing form: ${formCode}`);
  const requiredSet = REQUIRED_FILING_FIELDS[category] || new Set();
  const schemaVersion = getFilingSchemaVersion(category, year);
  const fields = Object.entries(schema.properties || {}).filter(([key]) => key !== 'official_sections').map(([key, definition]) => ({
    formCode: category,
    assessmentYear: year,
    fieldKey: key,
    canonicalKey: CANONICAL_ALIASES[key] || key,
    type: definition.type || 'string',
    required: requiredSet.has(key),
    source: 'extraction-contracts',
  }));
  const officialFields = (manifest.forms[category]?.fields || []).map(field => ({
    formCode: category,
    assessmentYear: year,
    fieldKey: `official_sections.${field.path}`,
    canonicalKey: `official_sections.${field.path}`,
    type: field.type,
    required: false,
    source: `CBDT-${year}-${schemaVersion}`,
  }));
  return fields.concat(officialFields);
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

function matchesOfficialType(value, type) {
  if (value === null || type === 'any') return true;
  if (type === 'string') return typeof value === 'string';
  if (type === 'integer') return Number.isInteger(value);
  if (type === 'number') return typeof value === 'number' && Number.isFinite(value);
  if (type === 'boolean') return typeof value === 'boolean';
  if (type === 'array') return Array.isArray(value);
  return true;
}

function validateOfficialNode(value, node, path) {
  if (value === null || value === undefined) return;
  if (node.array) {
    if (!Array.isArray(value)) throw new Error(`Official field ${path} must be an array.`);
    const itemNode = { ...node, array: false, type: undefined };
    value.forEach((item, index) => validateOfficialNode(item, itemNode, `${path}[${index}]`));
    return;
  }
  if (node.type && !matchesOfficialType(value, node.type)) {
    throw new Error(`Official field ${path} must be ${node.type}.`);
  }
  const children = Object.keys(node.children || {});
  if (!children.length) return;
  if (typeof value !== 'object' || Array.isArray(value)) throw new Error(`Official field ${path} must be an object.`);
  for (const [key, childValue] of Object.entries(value)) {
    const child = node.children[key];
    if (!child) throw new Error(`Unsupported official field: ${path}.${key}`);
    validateOfficialNode(childValue, child, `${path}.${key}`);
  }
}

function validateOfficialSections(formCode, sections = {}, manifest) {
  const category = formCode === 'ITR-1' ? 'ITR1' : formCode === 'ITR-2' ? 'ITR2' : formCode;
  const tree = buildOfficialFieldTreeForManifest(manifest, category);
  if (!tree) throw new Error(`Unsupported filing form: ${formCode}`);
  if (!sections || typeof sections !== 'object' || Array.isArray(sections)) {
    throw new Error('official_sections must be an object when provided.');
  }
  for (const [section, value] of Object.entries(sections)) {
    const node = tree.children[section];
    if (!node) throw new Error(`Unsupported official section: ${section}`);
    validateOfficialNode(value, node, `official_sections.${section}`);
  }
}

function validateFilingData(formCode, assessmentYear, data = {}, { enforceRequired = false } = {}) {
  const category = formCode === 'ITR-1' ? 'ITR1' : formCode === 'ITR-2' ? 'ITR2' : formCode;
  const year = assertSupportedAssessmentYear(assessmentYear);
  const manifest = getOfficialManifest(year);
  const schema = contracts.categories[category];
  if (!schema) throw new Error(`Unsupported filing form: ${formCode}`);
  if (!data || typeof data !== 'object' || Array.isArray(data)) {
    throw new Error('Filing data must be an object.');
  }
  const allowedKeys = new Set(Object.keys(schema.properties || {}));
  for (const key of Object.keys(data)) {
    if (!allowedKeys.has(key)) throw new Error(`Unsupported ${category} field: ${key}`);
    const expectedType = schema.properties[key]?.type;
    if (key !== 'official_sections' && expectedType && data[key] !== undefined && !matchesOfficialType(data[key], expectedType)) {
      throw new Error(`${category} field ${key} must be ${expectedType}.`);
    }
  }
  if (enforceRequired) {
    const requiredSet = REQUIRED_FILING_FIELDS[category] || new Set();
    for (const reqKey of requiredSet) {
      const val = data[reqKey];
      if (val === undefined || val === null || (typeof val === 'string' && !val.trim())) {
        throw new Error(`${category} field ${reqKey} is required.`);
      }
    }
  }
  if (data.official_sections !== undefined && (!data.official_sections || typeof data.official_sections !== 'object' || Array.isArray(data.official_sections))) {
    throw new Error('official_sections must be an object when provided.');
  }
  if (data.official_sections !== undefined) validateOfficialSections(category, data.official_sections, manifest);
  return data;
}

function validatePurposeHeaders(code, customText, assessmentYear) {
  const purpose = normalizePurpose(code, customText);
  return { purpose, assessmentYear: normalizeAssessmentYear(assessmentYear) };
}

module.exports = {
  ASSESSMENT_YEAR,
  SUPPORTED_ASSESSMENT_YEARS,
  getOfficialManifest,
  getFilingSchemaVersion,
  OFFICIAL_SCHEDULES,
  UPLOAD_PURPOSES,
  normalizePurpose,
  normalizeAssessmentYear,
  assertSupportedAssessmentYear,
  isItrCategory,
  resolveAssessmentYearForCategory,
  validatePurposeHeaders,
  formFieldRegistry,
  canonicalizeFilingData,
  validateFilingData,
};
