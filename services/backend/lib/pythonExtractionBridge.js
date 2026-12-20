/**
 * Isolated Node.js -> Python extraction-worker bridge.
 *
 * Security boundaries:
 * - Spawns Python with a minimal stripped environment (zero SUPABASE_*, DATABASE_URL,
 *   GEMINI_API_KEY, or other backend secrets).
 * - Writes the document bytes to an ephemeral temp directory and always deletes it.
 * - Enforces hard timeout and output buffer limits.
 */

const { execFile, spawn } = require('node:child_process');
const crypto = require('node:crypto');
const fs = require('node:fs');
const http = require('node:http');
const os = require('node:os');
const path = require('node:path');
const { promisify } = require('node:util');
const { EXTRACTION_SCHEMAS } = require('./extractionSchema');

const execFileAsync = promisify(execFile);

const WORKER_DIR = path.join(__dirname, '..', 'extraction-worker');
const DEFAULT_TIMEOUT_MS = 60_000;
const MAX_STDOUT_BYTES = 10 * 1024 * 1024;
const MAX_RECONCILIATION_INPUT_BYTES = 2 * 1024 * 1024;
const WORKER_TEMP_ROOT = path.join(os.tmpdir(), `orvexa-worker-${process.pid}-${crypto.randomBytes(16).toString('hex')}`);
const DEFAULT_PYTHON_CANDIDATES = process.platform === 'win32'
  ? [path.join(WORKER_DIR, '.venv', 'Scripts', 'python.exe'), 'python', 'python3']
  : [path.join(WORKER_DIR, '.venv', 'bin', 'python'), '/opt/venv/bin/python', 'python3', 'python'];

let warmDaemonState = null; // { child, port, readyPromise, token }
let warmDaemonTail = Promise.resolve();

async function withWarmDaemonLock(operation) {
  const previous = warmDaemonTail;
  let release;
  warmDaemonTail = new Promise((resolve) => { release = resolve; });
  await previous;
  try {
    return await operation();
  } finally {
    release();
  }
}

function buildIsolatedWorkerEnv(pdfPassword) {
  const safeEnv = {
    PYTHONUTF8: '1',
    PYTHONIOENCODING: 'utf-8',
    PYTHONUNBUFFERED: '1',
    ORVEXA_WORKER_TOKEN: crypto.randomBytes(32).toString('hex'),
    ORVEXA_WORKER_ALLOWED_ROOT: WORKER_TEMP_ROOT,
  };
  for (const key of [
    'PATH', 'Path', 'SYSTEMROOT', 'SystemRoot', 'TEMP', 'TMP', 'HOME',
    'ORVEXA_CLAMAV_BIN', 'ORVEXA_REQUIRE_MALWARE_SCAN',
    'ORVEXA_OCR_ENABLED',
    'PADDLE_PDX_CACHE_HOME', 'PADDLE_PDX_DISABLE_MODEL_SOURCE_CHECK',
    'ORVEXA_WORKER_CONCURRENCY',
  ]) {
    if (process.env[key]) safeEnv[key] = process.env[key];
  }
  if (typeof pdfPassword === 'string' && pdfPassword.length > 0) safeEnv.ORVEXA_PDF_PASSWORD = pdfPassword;
  return safeEnv;
}

async function createWorkerTempDir(prefix) {
  await fs.promises.mkdir(WORKER_TEMP_ROOT, { recursive: true, mode: 0o700 });
  return fs.promises.mkdtemp(path.join(WORKER_TEMP_ROOT, prefix));
}

process.once('exit', () => {
  try {
    fs.rmSync(WORKER_TEMP_ROOT, { recursive: true, force: true });
  } catch (error) {
    console.error('[Extraction Worker] Could not remove its private temporary directory:', error.message);
  }
});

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
    case 'GST':
      return 'gst_invoice';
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
    case 'SalarySlip':
      return 'salary_slip';
    case 'InterestCertificate':
      return 'interest_certificate';
    case 'BrokerCapitalGains':
      return 'broker_capital_gains';
    case 'MutualFundCAS':
      return 'mutual_fund_cas';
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

function getPythonCandidates(explicitBinary) {
  if (explicitBinary) return [explicitBinary];
  if (process.env.PYTHON_EXTRACTION_BIN) return [process.env.PYTHON_EXTRACTION_BIN];
  return [...DEFAULT_PYTHON_CANDIDATES];
}

function getPythonWorkerConfiguration() {
  const candidates = getPythonCandidates();
  const configured = candidates.some((candidate) => path.isAbsolute(candidate)
    ? fs.existsSync(candidate)
    : candidate === process.env.PYTHON_EXTRACTION_BIN);
  return { status: configured ? 'configured' : 'unavailable' };
}

async function checkPythonExtractionWorker({ pythonBin, timeoutMs = 15_000 } = {}) {
  let lastUnavailable = null;
  for (const candidate of getPythonCandidates(pythonBin)) {
    if (path.isAbsolute(candidate) && !fs.existsSync(candidate)) continue;
    try {
      // Readiness runs repeatedly in production. Importing Paddle/PaddleOCR here
      // can take several seconds and hundreds of MiB, starving the API on small
      // instances. The image build performs real imports; this runtime probe
      // checks that every required module is discoverable without loading models.
      await execFileAsync(candidate, ['-c', "import importlib.util, os, sys; modules = ['PIL', 'pypdfium2', 'pdfplumber', 'openpyxl', 'docx', 'orvexa_core_rs']; modules += ['paddle', 'paddleocr', 'paddlex'] if os.environ.get('ORVEXA_OCR_ENABLED', 'false').lower() == 'true' else []; missing = [name for name in modules if importlib.util.find_spec(name) is None]; print(','.join(missing)); sys.exit(1 if missing else 0)"], {
        cwd: WORKER_DIR,
        env: buildIsolatedWorkerEnv(),
        timeout: timeoutMs,
        windowsHide: true,
      });
      return { status: 'ready', pythonBin: candidate };
    } catch (error) {
      const normalized = normalizeWorkerExecutionError(error);
      lastUnavailable = { status: 'unavailable', pythonBin: candidate, code: normalized.code, message: normalized.message };
      if (normalized.code !== 'WORKER_DEPENDENCY_MISSING' || !/Python worker is not installed/i.test(normalized.message)) break;
    }
  }
  return lastUnavailable || { status: 'unavailable', pythonBin: resolvePythonBinary(pythonBin), code: 'WORKER_DEPENDENCY_MISSING', message: 'Extraction worker is unavailable.' };
}

function postJsonToDaemon(port, routePath, payload, timeoutMs, token) {
  return new Promise((resolve, reject) => {
    const body = Buffer.from(JSON.stringify(payload), 'utf8');
    const req = http.request({
      hostname: '127.0.0.1',
      port,
      path: routePath,
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'Content-Length': body.length,
        'X-ORVEXA-Worker-Token': token,
      },
      timeout: timeoutMs,
    }, (res) => {
      const chunks = [];
      let total = 0;
      res.on('data', (chunk) => {
        total += chunk.length;
        if (total > MAX_STDOUT_BYTES) {
          req.destroy(new Error('Extraction worker output exceeded maximum size.'));
          return;
        }
        chunks.push(chunk);
      });
      res.on('end', () => {
        try {
          resolve(JSON.parse(Buffer.concat(chunks).toString('utf8')));
        } catch {
          const err = new Error('Extraction worker returned invalid JSON.');
          err.status = 502;
          err.code = 'WORKER_INVALID_OUTPUT';
          reject(err);
        }
      });
    });
    req.on('timeout', () => req.destroy(Object.assign(new Error('The extraction worker timed out.'), { killed: true })));
    req.on('error', reject);
    req.write(body);
    req.end();
  });
}

async function ensureWarmWorkerDaemon(pythonBin) {
  if (warmDaemonState?.port) return warmDaemonState.port;
  if (warmDaemonState?.readyPromise) return warmDaemonState.readyPromise;

  const candidate = getPythonCandidates(pythonBin).find(c => !path.isAbsolute(c) || fs.existsSync(c)) || resolvePythonBinary(pythonBin);
  const token = crypto.randomBytes(32).toString('hex');
  let resolveReady;
  let rejectReady;
  const readyPromise = new Promise((resolve, reject) => {
    resolveReady = resolve;
    rejectReady = reject;
  });
  const child = spawn(candidate, ['-m', 'extraction_worker.server', '--host', '127.0.0.1', '--port', '0'], {
    cwd: WORKER_DIR,
    env: {
      ...buildIsolatedWorkerEnv(),
      ORVEXA_WORKER_TOKEN: token,
      ORVEXA_PRELOAD_PADDLE: process.env.ORVEXA_OCR_ENABLED === 'true' ? 'true' : 'false',
    },
    stdio: ['ignore', 'pipe', 'pipe'],
    windowsHide: true,
  });
  const startingState = { child, port: null, readyPromise, token };
  warmDaemonState = startingState;
  let buffer = '';
  let ready = false;
  const timer = setTimeout(() => {
    child.kill();
    if (warmDaemonState === startingState) warmDaemonState = null;
    rejectReady(new Error('Warm extraction daemon timed out during startup.'));
  }, 60_000);
  child.stderr.on('data', (chunk) => {
    const text = chunk.toString('utf8').trim();
    if (text) console.error(`[Extraction Worker Daemon] ${text.slice(0, 2000)}`);
  });
  child.stdout.on('data', (chunk) => {
    if (ready) return;
    buffer += chunk.toString('utf8');
    const nl = buffer.indexOf('\n');
    if (nl < 0) return;
    clearTimeout(timer);
    try {
      const info = JSON.parse(buffer.slice(0, nl));
      if (!Number.isInteger(info.port) || info.port < 1 || info.port > 65535) {
        throw new Error('Warm extraction daemon returned an invalid port.');
      }
      ready = true;
      warmDaemonState = { child, port: info.port, readyPromise: null, token };
      resolveReady(info.port);
    } catch (error) {
      child.kill();
      if (warmDaemonState === startingState) warmDaemonState = null;
      rejectReady(error);
    }
  });
  child.once('exit', (code, signal) => {
    clearTimeout(timer);
    if (warmDaemonState?.child === child) warmDaemonState = null;
    if (!ready) rejectReady(new Error(`Warm extraction daemon exited before readiness (code ${code}, signal ${signal || 'none'}).`));
  });
  child.once('error', (error) => {
    clearTimeout(timer);
    if (warmDaemonState?.child === child) warmDaemonState = null;
    rejectReady(error);
  });
  return readyPromise;
}

function stopWarmWorkerDaemon() {
  const child = warmDaemonState?.child;
  warmDaemonState = null;
  if (child && !child.killed) child.kill();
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
  pythonBin,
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
  const tempDir = await createWorkerTempDir('extract-');
  const tempFilePath = path.join(tempDir, safeName);
  const usingWarmDaemon = process.env.EXTRACTION_WARM_DAEMON === 'true' && !pythonBin;

  try {
    await fs.promises.writeFile(tempFilePath, buffer);
    if (usingWarmDaemon) {
      return await withWarmDaemonLock(async () => {
        const port = await ensureWarmWorkerDaemon(pythonBin);
        const token = warmDaemonState?.token;
        if (!token) throw new Error('Warm extraction daemon is missing its authentication token.');
        try {
          return await postJsonToDaemon(port, '/extract', {
            input_path: tempFilePath,
            doc_id: String(docId),
            client_id: String(clientId),
            firm_id: String(firmId),
            fy: resolveFyFromAy(assessmentYear),
            ay: String(assessmentYear || '2026-27'),
            doc_type: mapCategoryToDocType(category),
            pdf_password: pdfPassword || null,
          }, timeoutMs, token);
        } catch (error) {
          if (error?.killed && warmDaemonState?.child) {
            const timedOutChild = warmDaemonState.child;
            timedOutChild.kill();
            if (warmDaemonState?.child === timedOutChild) warmDaemonState = null;
          }
          throw error;
        }
      });
    }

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

    let stdout;
    let stderr = '';
    let lastError = null;
    for (const candidate of getPythonCandidates(pythonBin)) {
      if (path.isAbsolute(candidate) && !fs.existsSync(candidate)) continue;
      try {
        ({ stdout, stderr } = await execFileAsync(candidate, args, {
          cwd: WORKER_DIR,
          env: buildIsolatedWorkerEnv(pdfPassword),
          timeout: timeoutMs,
          maxBuffer: MAX_STDOUT_BYTES,
          windowsHide: true,
        }));
        break;
      } catch (error) {
        lastError = error;
        const normalized = normalizeWorkerExecutionError(error);
        if (normalized.code !== 'WORKER_DEPENDENCY_MISSING' || !/Python worker is not installed/i.test(normalized.message)) break;
      }
    }
    if (lastError && stdout === undefined) throw lastError;

    try {
      const parsed = JSON.parse(stdout);
      if ((parsed?.pipeline_state === 'FAILED' || parsed?.pipeline_state === 'FAILED_RETRYABLE') && stderr && stderr.trim()) {
        console.error(`[Extraction Worker CLI] doc=${docId} stderr=${stderr.trim().slice(0, 2000)}`);
      }
      return parsed;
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
    await fs.promises.rm(tempDir, { recursive: true, force: true }).catch(() => {});
  }
}

async function runPythonReconciliationWorker({
  documents,
  fy,
  profilePan = null,
  profileName = null,
  pythonBin,
  timeoutMs = DEFAULT_TIMEOUT_MS,
}) {
  const payload = { documents, fy, profile_pan: profilePan, profile_name: profileName };
  const serialized = JSON.stringify(payload);
  if (Buffer.byteLength(serialized, 'utf8') > MAX_RECONCILIATION_INPUT_BYTES) {
    const error = new Error('The reconciliation input is too large to process safely.');
    error.status = 413;
    error.code = 'RECONCILIATION_INPUT_TOO_LARGE';
    throw error;
  }
  const tempDir = await createWorkerTempDir('reconcile-');
  const inputPath = path.join(tempDir, 'case.json');
  try {
    await fs.promises.writeFile(inputPath, serialized, { encoding: 'utf8', flag: 'wx' });
    const args = ['-m', 'extraction_worker.reconciler_cli', '--input', inputPath];
    let stdout;
    let lastError = null;
    for (const candidate of getPythonCandidates(pythonBin)) {
      try {
        ({ stdout } = await execFileAsync(candidate, args, {
          cwd: WORKER_DIR,
          env: buildIsolatedWorkerEnv(),
          timeout: timeoutMs,
          maxBuffer: MAX_STDOUT_BYTES,
          windowsHide: true,
        }));
        break;
      } catch (error) {
        lastError = error;
        const normalized = normalizeWorkerExecutionError(error);
        if (normalized.code !== 'WORKER_DEPENDENCY_MISSING' || !/Python worker is not installed/i.test(normalized.message)) break;
      }
    }
    if (lastError && stdout === undefined) throw lastError;
    try {
      const result = JSON.parse(stdout);
      if (!result || !Array.isArray(result.findings)) throw new Error('Invalid reconciliation result.');
      return result;
    } catch {
      const error = new Error('The reconciliation worker returned invalid JSON.');
      error.status = 502;
      error.code = 'RECONCILIATION_INVALID_OUTPUT';
      throw error;
    }
  } catch (error) {
    if (error.status) throw error;
    throw normalizeWorkerExecutionError(error);
  } finally {
    await fs.promises.rm(tempDir, { recursive: true, force: true }).catch(() => {});
  }
}

/**
 * Convert Python worker canonical records into the backend's extraction envelope fields.
 */
function canonicalResultToExtractionPayload(workerResult, category = 'General') {
  const extractedData = {};
  const fieldEvidence = {};
  const fieldConfidence = {};
  const fieldCandidates = {};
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
      const candidate = {
        value: rec.value,
        method: rec.method || null,
        confidence: rec.ocr_confidence ?? rec.map_confidence ?? null,
        source: rec.source || null,
      };
      const prior = fieldCandidates[field] || [];
      const distinct = prior.some(item => JSON.stringify(item.value) !== JSON.stringify(rec.value));
      fieldCandidates[field] = [...prior, candidate];
      if (distinct) {
        delete extractedData[field];
        reviewWarnings.push({
          path: field,
          code: 'FIELD_CONFLICT',
          message: `Deterministic extraction found conflicting values for ${field}; manual review is required.`,
          status: 'conflict',
          candidates: fieldCandidates[field],
        });
      } else if (!Object.prototype.hasOwnProperty.call(extractedData, field)) {
        extractedData[field] = rec.value;
      }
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
    fieldCandidates,
  };
}

module.exports = {
  buildIsolatedWorkerEnv,
  canonicalResultToExtractionPayload,
  mapCategoryToDocType,
  normalizeWorkerExecutionError,
  resolvePythonBinary,
  getPythonCandidates,
  getPythonWorkerConfiguration,
  checkPythonExtractionWorker,
  stopWarmWorkerDaemon,
  withWarmDaemonLock,
  resolveFyFromAy,
  runPythonExtractionWorker,
  runPythonReconciliationWorker,
};
