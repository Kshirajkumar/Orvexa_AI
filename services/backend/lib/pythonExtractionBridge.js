/**
 * Isolated Node.js -> Python extraction-worker bridge.
 *
 * Security boundaries:
 * - Spawns Python with a minimal stripped environment (zero SUPABASE_*, DATABASE_URL,
 *   GEMINI_API_KEY, or other backend secrets).
 * - Writes the document bytes to an ephemeral temp directory and always deletes it.
 * - Enforces hard timeout and output buffer limits.
 */

const { execFile } = require('node:child_process');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { promisify } = require('node:util');
const { EXTRACTION_SCHEMAS } = require('./extractionSchema');

const execFileAsync = promisify(execFile);

const WORKER_DIR = path.join(__dirname, '..', 'extraction-worker');
const DEFAULT_TIMEOUT_MS = 60_000;
const MAX_STDOUT_BYTES = 10 * 1024 * 1024;
const DEFAULT_PYTHON_CANDIDATES = process.platform === 'win32'
  ? ['python', 'python3']
  : ['/opt/venv/bin/python', 'python3', 'python'];

function buildIsolatedWorkerEnv(pdfPassword) {
  const safeEnv = {
    PYTHONUTF8: '1',
    PYTHONIOENCODING: 'utf-8',
  };
  for (const key of [
    'PATH', 'Path', 'SYSTEMROOT', 'SystemRoot', 'TEMP', 'TMP', 'HOME',
    'ORVEXA_CLAMAV_BIN', 'ORVEXA_REQUIRE_MALWARE_SCAN',
  ]) {
    if (process.env[key]) safeEnv[key] = process.env[key];
  }
  if (typeof pdfPassword === 'string' && pdfPassword.length > 0) safeEnv.ORVEXA_PDF_PASSWORD = pdfPassword;
  return safeEnv;
}

function resolveFyFromAy(assessmentYear) {
  const match = String(assessmentYear || '').trim().match(/^(\d{4})-(\d{2})$/);
  if (!match) return '2025-26';
  const ayStart = Number(match[1]);
  const fyStart = ayStart - 1;
  const fyEnd = String(ayStart % 100).padStart(2, '0');
  return `${fyStart}-${fyEnd}`;
}

function mapCategoryToDocType(category) {
  switch (String(category || '').trim()) {
    case 'Form16':
      return 'form16_part_b';
    case 'BankStatement':
      return 'bank_statement';
    case 'ITR1':
      return 'itr1';
    case 'ITR2':
      return 'itr2';
    case 'IncomeTax':
      return 'ais_json';
    case 'Notice':
      return 'notice';
    default:
      return 'general';
  }
}

function normalizeWorkerExecutionError(error) {
  const diagnostic = [error?.message, error?.stderr]
    .filter((value) => typeof value === 'string')
    .join('\n');
  const missingPillow = /No module named ['"]PIL['"]/.test(diagnostic);
  const missingPython = error?.code === 'ENOENT' || /not found|is not recognized/i.test(diagnostic);
  const normalized = new Error(missingPillow
    ? 'Image extraction is unavailable because Pillow is missing from the backend worker environment. Install services/backend/extraction-worker/requirements.txt and redeploy.'
    : missingPython
      ? 'Extraction is unavailable because the configured Python worker is not installed. Set PYTHON_EXTRACTION_BIN to the Python interpreter with the extraction-worker requirements installed, then redeploy.'
    : error?.killed
      ? 'The extraction worker timed out. The original document is safe in private storage; retry when ready.'
      : 'The extraction worker failed. Check the backend worker configuration and logs, then retry.');
  normalized.status = missingPillow || missingPython ? 503 : 502;
  normalized.code = missingPillow || missingPython ? 'WORKER_DEPENDENCY_MISSING' : 'WORKER_EXECUTION_FAILED';
  return normalized;
}

function resolvePythonBinary(explicitBinary) {
  if (explicitBinary) return explicitBinary;
  return process.env.PYTHON_EXTRACTION_BIN || DEFAULT_PYTHON_CANDIDATES[0];
}

async function checkPythonExtractionWorker({ pythonBin = resolvePythonBinary(), timeoutMs = 5_000 } = {}) {
  try {
    await execFileAsync(pythonBin, ['-c', 'import shutil; import PIL, pypdfium2, pdfplumber, openpyxl, pytesseract; assert shutil.which("tesseract"), "tesseract executable is missing"'], {
      cwd: WORKER_DIR,
      env: buildIsolatedWorkerEnv(),
      timeout: timeoutMs,
      windowsHide: true,
    });
    return { status: 'ready', pythonBin };
  } catch (error) {
    const normalized = normalizeWorkerExecutionError(error);
    return { status: 'unavailable', pythonBin, code: normalized.code, message: normalized.message };
  }
}

/**
 * Execute the isolated Python extraction-worker on an in-memory Buffer.
 */
async function runPythonExtractionWorker({
  buffer,
  fileName,
  docId,
  clientId,
  firmId,
  assessmentYear = '2026-27',
  category = 'General',
  pdfPassword,
  pythonBin = resolvePythonBinary(),
  timeoutMs = DEFAULT_TIMEOUT_MS,
}) {
  if (!Buffer.isBuffer(buffer) || !buffer.length) {
    const err = new Error('Document buffer is empty.');
    err.status = 400;
    throw err;
  }
  if (pdfPassword !== undefined && (typeof pdfPassword !== 'string' || pdfPassword.length > 256)) {
    const err = new Error('The PDF password is invalid or too long.');
    err.status = 400;
    err.code = 'INVALID_PDF_PASSWORD';
    throw err;
  }

  const safeName = path.basename(String(fileName || 'document.bin')).replace(/[^a-zA-Z0-9._-]/g, '_') || 'document.bin';
  const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'orvexa-extract-'));
  const tempFilePath = path.join(tempDir, safeName);

  try {
    fs.writeFileSync(tempFilePath, buffer);
    const args = [
      '-m',
      'extraction_worker.cli',
      '--input',
      tempFilePath,
      '--doc-id',
      String(docId),
      '--client-id',
      String(clientId),
      '--firm-id',
      String(firmId),
      '--fy',
      resolveFyFromAy(assessmentYear),
      '--ay',
      String(assessmentYear || '2026-27'),
      '--doc-type',
      mapCategoryToDocType(category),
    ];

    const { stdout } = await execFileAsync(pythonBin, args, {
      cwd: WORKER_DIR,
      env: buildIsolatedWorkerEnv(pdfPassword),
      timeout: timeoutMs,
      maxBuffer: MAX_STDOUT_BYTES,
      windowsHide: true,
    });

    try {
      return JSON.parse(stdout);
    } catch (parseErr) {
      const err = new Error('Extraction worker returned invalid JSON.');
      err.status = 502;
      err.code = 'WORKER_INVALID_OUTPUT';
      throw err;
    }
  } catch (error) {
    if (error.status) throw error;
    throw normalizeWorkerExecutionError(error);
  } finally {
    fs.rmSync(tempDir, { recursive: true, force: true });
  }
}

/**
 * Convert Python worker canonical records into the backend's extraction envelope fields.
 */
function canonicalResultToExtractionPayload(workerResult, category = 'General') {
  const extractedData = {};
  const fieldEvidence = {};
  const fieldConfidence = {};
  const reviewWarnings = [];
  const properties = EXTRACTION_SCHEMAS[category]?.properties || {};

  for (const rec of workerResult?.records || []) {
    if (!rec || !rec.field) continue;
    if (/^page_\d+_readability$/.test(rec.field)) {
      reviewWarnings.push({
        path: rec.field,
        code: 'PAGE_READABILITY',
        message: 'The worker recorded page readability diagnostics; review the original page before relying on extracted values.',
        status: 'review',
      });
      continue;
    }

    let field = rec.field;
    if (category === 'Form16' && field === 'pan') field = 'employee_pan';
    else if (category === 'BankStatement' && field === 'rows') field = 'transactions';

    if (Object.prototype.hasOwnProperty.call(properties, field)) {
      extractedData[field] = rec.value;
    } else if (Object.prototype.hasOwnProperty.call(properties, 'official_sections')) {
      extractedData.official_sections = {
        ...(extractedData.official_sections || {}),
        [field]: rec.value,
      };
      field = `official_sections.${field}`;
    } else if (Object.prototype.hasOwnProperty.call(properties, 'other_fields')) {
      extractedData.other_fields = [
        ...(extractedData.other_fields || []),
        { label: field, value: rec.value },
      ];
      field = `other_fields.${extractedData.other_fields.length - 1}`;
    } else {
      reviewWarnings.push({
        path: field,
        code: 'UNMAPPED_WORKER_FIELD',
        message: 'A deterministic worker field did not match the selected category contract and was not saved.',
        status: 'review',
      });
      continue;
    }
    if (rec.source) {
      fieldEvidence[field] = {
        page: rec.source.page ?? null,
        quote: rec.source.text ?? null,
        bbox: rec.source.bbox ?? null,
        page_rotation: rec.source.page_rotation ?? 0,
        source_dimensions: rec.source.source_dimensions ?? null,
        method: rec.method ?? null,
      };
    }
    const conf = rec.ocr_confidence ?? rec.map_confidence ?? null;
    if (conf !== null && conf !== undefined) {
      fieldConfidence[field] = conf;
    }
    for (const valEntry of rec.validation || []) {
      if (valEntry.status && valEntry.status !== 'pass') {
        reviewWarnings.push({
          path: field,
          code: valEntry.rule,
          message: valEntry.message || `Validation ${valEntry.status} on ${field}`,
          status: rec.status === 'CONFLICT' ? 'conflict' : 'review',
        });
      }
    }
  }

  return {
    extractedData,
    fieldEvidence,
    fieldConfidence,
    reviewWarnings,
  };
}

module.exports = {
  buildIsolatedWorkerEnv,
  canonicalResultToExtractionPayload,
  mapCategoryToDocType,
  normalizeWorkerExecutionError,
  resolvePythonBinary,
  checkPythonExtractionWorker,
  resolveFyFromAy,
  runPythonExtractionWorker,
};
