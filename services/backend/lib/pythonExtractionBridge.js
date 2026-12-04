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

const execFileAsync = promisify(execFile);

const WORKER_DIR = path.join(__dirname, '..', 'extraction-worker');
const DEFAULT_TIMEOUT_MS = 60_000;
const MAX_STDOUT_BYTES = 10 * 1024 * 1024;

function buildIsolatedWorkerEnv() {
  const safeEnv = {
    PYTHONUTF8: '1',
    PYTHONIOENCODING: 'utf-8',
  };
  for (const key of ['PATH', 'Path', 'SYSTEMROOT', 'SystemRoot', 'TEMP', 'TMP', 'HOME']) {
    if (process.env[key]) safeEnv[key] = process.env[key];
  }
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
  pythonBin = process.env.PYTHON_EXTRACTION_BIN || 'python',
  timeoutMs = DEFAULT_TIMEOUT_MS,
}) {
  if (!Buffer.isBuffer(buffer) || !buffer.length) {
    const err = new Error('Document buffer is empty.');
    err.status = 400;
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
      env: buildIsolatedWorkerEnv(),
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
    const err = new Error(`Extraction worker failed: ${error.killed ? 'timed out' : error.message}`);
    err.status = 502;
    err.code = 'WORKER_EXECUTION_FAILED';
    throw err;
  } finally {
    fs.rmSync(tempDir, { recursive: true, force: true });
  }
}

/**
 * Convert Python worker canonical records into the backend's extraction envelope fields.
 */
function canonicalResultToExtractionPayload(workerResult) {
  const extractedData = {};
  const fieldEvidence = {};
  const fieldConfidence = {};
  const reviewWarnings = [];

  for (const rec of workerResult?.records || []) {
    if (!rec || !rec.field) continue;
    extractedData[rec.field] = rec.value;
    if (rec.source) {
      fieldEvidence[rec.field] = {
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
      fieldConfidence[rec.field] = conf;
    }
    for (const valEntry of rec.validation || []) {
      if (valEntry.status && valEntry.status !== 'pass') {
        reviewWarnings.push({
          path: rec.field,
          code: valEntry.rule,
          message: valEntry.message || `Validation ${valEntry.status} on ${rec.field}`,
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
  resolveFyFromAy,
  runPythonExtractionWorker,
};
