const { spawnSync } = require('node:child_process');
const fs = require('node:fs');
const path = require('node:path');

const backendDir = path.resolve(__dirname, '..');
const workerDir = path.join(backendDir, 'extraction-worker');
const candidates = [
  process.env.PYTHON_EXTRACTION_BIN,
  path.join(workerDir, '.venv', 'Scripts', 'python.exe'),
  path.join(workerDir, '.venv', 'bin', 'python'),
  process.platform === 'win32' ? 'python' : '/opt/venv/bin/python',
  'python3',
].filter(Boolean);

function run(binary, args) {
  return spawnSync(binary, args, {
    cwd: workerDir,
    encoding: 'utf8',
    windowsHide: true,
    stdio: ['ignore', 'pipe', 'pipe'],
  });
}

const python = candidates.find(candidate => {
  if (path.isAbsolute(candidate) && !fs.existsSync(candidate)) return false;
  const result = run(candidate, ['-c', 'import PIL, pypdfium2, pdfplumber, openpyxl, paddle, paddleocr, paddlex, docx']);
  return result.status === 0;
});

if (!python) {
  console.error('Extraction worker is not ready. Install Python and services/backend/extraction-worker/requirements.txt.');
  console.error('Windows example: py -3.12 -m venv services/backend/extraction-worker/.venv');
  console.error('Then install requirements with that environment and set PYTHON_EXTRACTION_BIN if needed.');
  process.exit(1);
}

const rustCheck = run(python, ['-c', 'import orvexa_core_rs; assert hasattr(orvexa_core_rs, "run_security_gate")']);
const rustStatus = rustCheck.status === 0 ? 'enabled' : 'python-fallback';
console.log(`Extraction worker ready: ${python} (orvexa_core_rs=${rustStatus})`);
