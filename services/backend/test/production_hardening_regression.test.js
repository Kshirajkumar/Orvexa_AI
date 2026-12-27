const test = require('node:test');
const assert = require('node:assert/strict');
process.env.SUPABASE_SECRET_KEY = 'sb_secret_production_hardening_test_key';

const { normalizeWhatsAppDigits, findUniquePhoneMatch } = require('../lib/whatsappMatching');
const { matchesFileSignature, sanitizeCsvFormulaBuffer } = require('../lib/fileValidation');
const { normalizeSurveySubmission } = require('../routes/websiteSubmissions');
const fs = require('node:fs');
const path = require('node:path');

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

test('shared file validation rejects macro-enabled office files and preserves numeric CSV values', () => {
  const safeXlsx = Buffer.concat([Buffer.from([0x50, 0x4b, 0x03, 0x04]), Buffer.from('xl/workbook.xml')]);
  const macroXlsx = Buffer.concat([safeXlsx, Buffer.from('vbaProject.bin')]);
  assert.equal(matchesFileSignature('XLSX', safeXlsx), true);
  assert.equal(matchesFileSignature('XLSX', macroXlsx), false);

  const csvInput = Buffer.from('Name,Formula,Quoted,Safe\nAlice,=HYPERLINK("https://evil"),"+1+1",100\n', 'utf8');
  const csvSanitized = sanitizeCsvFormulaBuffer(csvInput).toString('utf8');
  assert.equal(csvSanitized, 'Name,Formula,Quoted,Safe\nAlice,\'=HYPERLINK("https://evil"),"\'+1+1",100\n');

  assert.equal(sanitizeCsvFormulaBuffer(Buffer.from('Amount\n-500.00\n')).toString('utf8'),
    'Amount\n-500.00\n');
  assert.equal(sanitizeCsvFormulaBuffer(Buffer.from('Amount\n"-500.00"\n')).toString('utf8'),
    'Amount\n"-500.00"\n');
  assert.equal(Buffer.from('Amount\n-500.00\n').toString('utf8'), 'Amount\n-500.00\n');
});

test('CSV uploads preserve original bytes and document downloads sanitize spreadsheet formulas', () => {
  const documentsSource = fs.readFileSync(path.join(__dirname, '../routes/documents.js'), 'utf8');
  const portalSource = fs.readFileSync(path.join(__dirname, '../routes/clientPortal.js'), 'utf8');
  assert.equal((documentsSource.match(/sanitizeCsvFormulaBuffer\(rawBuffer\)/g) || []).length, 2);
  assert.doesNotMatch(documentsSource, /safeBuffer\s*=\s*normalizedFileType\s*===\s*'CSV'/);
  assert.doesNotMatch(portalSource, /sanitizeCsvFormulaBuffer/);
});

test('operational hardening includes shutdown hooks, short ownership cache, and ClamAV startup', () => {
  const indexSource = fs.readFileSync(path.join(__dirname, '../index.js'), 'utf8');
  const ownershipSource = fs.readFileSync(path.join(__dirname, '../lib/ownership.js'), 'utf8');
  const dockerSource = fs.readFileSync(path.join(__dirname, '../Dockerfile'), 'utf8');
  assert.match(indexSource, /SIGTERM/);
  assert.match(indexSource, /backgroundWorkerScheduler\?\.stop/);
  assert.match(indexSource, /RUN_WORKERS !== 'false'/);
  assert.doesNotMatch(indexSource, /keepAliveWorker|startKeepAliveWorker/);
  assert.doesNotMatch(indexSource, /start(?:ExtractionQueue|StorageCleanup|TelegramSchedule|WebsiteEmailOutbox)Worker/);
  assert.match(indexSource, /stopWarmWorkerDaemon/);
  assert.match(indexSource, /unhandledRejection/);
  assert.match(indexSource, /uncaughtException/);
  assert.doesNotMatch(indexSource, /catch\s*\{\s*\}/);
  assert.match(ownershipSource, /OWNERSHIP_CACHE_TTL_MS = 5_000/);
  assert.match(dockerSource, /clamd --foreground=true/);
  assert.match(dockerSource, /ORVEXA_REQUIRE_MALWARE_SCAN=true/);
  assert.match(dockerSource, /ORVEXA_CLAMAV_BIN=\/usr\/bin\/clamscan/);
});

test('job workers have one scheduler and API-timer policy is enforced in source tests', () => {
  const workerDirectory = path.join(__dirname, '..', 'lib');
  const workerFiles = [
    'extractionQueueWorker.js',
    'storageCleanupWorker.js',
    'telegramScheduleWorker.js',
    'websiteEmailOutboxWorker.js',
  ];
  for (const file of workerFiles) {
    const source = fs.readFileSync(path.join(workerDirectory, file), 'utf8');
    assert.doesNotMatch(source, /setInterval\s*\(|setTimeout\s*\(/, `${file} must be driven by the shared scheduler`);
  }
  const scheduler = fs.readFileSync(path.join(workerDirectory, 'backgroundWorkerScheduler.js'), 'utf8');
  assert.match(scheduler, /concurrency: 1/);
  assert.match(scheduler, /Math\.min\(Math\.max\(due\.baseDelayMs, due\.delayMs\) \* 2, due\.maxDelayMs\)/);
});

test('document JSON limit accepts the maximum 20 MiB file after base64 encoding', () => {
  const indexSource = fs.readFileSync(path.join(__dirname, '../index.js'), 'utf8');
  const desktopSource = fs.readFileSync(path.join(__dirname, '../../../apps/desktop/src/pages/Extract.tsx'), 'utf8');
  assert.match(indexSource, /app\.use\('\/api\/v1\/documents', requireAuth, express\.json\(\{ limit: '30mb' \}\)\)/);
  assert.match(desktopSource, /const MAX_FILE_BYTES = 20 \* 1024 \* 1024/);
  const maxFileBytes = 20 * 1024 * 1024;
  const maximumBase64Bytes = 4 * Math.ceil(maxFileBytes / 3);
  assert.ok(maximumBase64Bytes + 1024 < 30 * 1024 * 1024);
});

test('sensitive database RPCs are executable only by the backend service role', () => {
  const grants = fs.readFileSync(path.join(__dirname, '../db/hotfix_definer_execute_grants.sql'), 'utf8')
    .replace(/\r\n/g, '\n');
  const functions = [
    'get_telegram_client_previews(UUID, INTEGER)',
    'get_deadlines_summary(UUID)',
    'increment_email_otp_attempt(UUID, INTEGER)',
    'consume_account_deletion_nonce(TEXT, UUID, TIMESTAMPTZ)',
  ];
  for (const signature of functions) {
    assert.ok(grants.includes(`REVOKE ALL ON FUNCTION public.${signature}`));
    assert.ok(grants.includes(`FROM PUBLIC, anon, authenticated;`));
    assert.ok(grants.includes(`GRANT EXECUTE ON FUNCTION public.${signature}\n  TO service_role;`));
  }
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
