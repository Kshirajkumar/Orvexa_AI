const test = require('node:test');
const assert = require('node:assert/strict');
process.env.SUPABASE_SECRET_KEY = 'sb_secret_production_hardening_test_key';

const { normalizeWhatsAppDigits, findUniquePhoneMatch } = require('../lib/whatsappMatching');
const { matchesFileSignature, sanitizeCsvFormulaBuffer } = require('../lib/fileValidation');
const { normalizeSurveySubmission } = require('../routes/websiteSubmissions');

test('WhatsApp digit normalization preserves 10-digit numbers starting with 91 and strips +91/0 prefixes', () => {
  assert.equal(normalizeWhatsAppDigits('9123456789'), '9123456789');
  assert.equal(normalizeWhatsAppDigits('+91 91234 56789'), '9123456789');
  assert.equal(normalizeWhatsAppDigits('09123456789'), '9123456789');
  assert.equal(normalizeWhatsAppDigits('12345'), '');

  const clients = [
    { id: 'c1', name: 'Client One', phone: '+91 9123456789' },
    { id: 'c2', name: 'Client Two', phone: '9876543210' }
  ];
  assert.deepEqual(findUniquePhoneMatch(clients, '919123456789'), { id: 'c1', name: 'Client One' });
  assert.equal(findUniquePhoneMatch([...clients, { id: 'c3', name: 'Dup', phone: '9123456789' }], '919123456789'), null);
});

test('shared file validation rejects macro-enabled office files and neutralizes CSV formula prefixes', () => {
  const safeXlsx = Buffer.concat([Buffer.from([0x50, 0x4b, 0x03, 0x04]), Buffer.from('xl/workbook.xml')]);
  const macroXlsx = Buffer.concat([safeXlsx, Buffer.from('vbaProject.bin')]);
  assert.equal(matchesFileSignature('XLSX', safeXlsx), true);
  assert.equal(matchesFileSignature('XLSX', macroXlsx), false);

  const csvInput = Buffer.from('Name,Formula,Quoted,Safe\nAlice,=HYPERLINK("https://evil"),"+1+1",100\n', 'utf8');
  const csvSanitized = sanitizeCsvFormulaBuffer(csvInput).toString('utf8');
  assert.equal(csvSanitized, 'Name,Formula,Quoted,Safe\nAlice,\'=HYPERLINK("https://evil"),"\'+1+1",100\n');
});

test('survey normalizer accepts structured ResearchForm object fields while rejecting arbitrary objects elsewhere', () => {
  const valid = normalizeSurveySubmission({
    email: 'ca@example.com',
    research_consent: true,
    pain_points: [{ id: 'chasing', severity: 4, hours: 6 }],
    doc_type_mix: { pdf: 60, xlsx: 40 },
    team_roles: { ca: 1, articles: 3 },
    staff_breakdown: { senior: 1 }
  });
  assert.ok(valid);
  assert.deepEqual(valid.pain_points, [{ id: 'chasing', severity: 4, hours: 6 }]);
  assert.deepEqual(valid.doc_type_mix, { pdf: 60, xlsx: 40 });

  assert.equal(normalizeSurveySubmission({
    email: 'ca@example.com',
    research_consent: true,
    firm_size: { nested: 'not-allowed' }
  }), null);
});
