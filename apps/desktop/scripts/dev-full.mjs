import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import path from 'node:path';

const desktopDir = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const backendDir = path.resolve(desktopDir, '..', '..', 'services', 'backend');
const viteEntry = path.join(desktopDir, 'node_modules', 'vite', 'bin', 'vite.js');
const node = process.execPath;
const backendHealthUrl = 'http://127.0.0.1:5000/api/v1/health';
const viteUrl = 'http://127.0.0.1:5173';

async function isHealthyBackend() {
  try {
    const response = await fetch(backendHealthUrl, { signal: AbortSignal.timeout(1000) });
    return response.ok;
  } catch {
    return false;
  }
}

async function isHealthyViteServer() {
  try {
    const response = await fetch(`${viteUrl}/@vite/client`, { signal: AbortSignal.timeout(1000) });
    return response.ok && (response.headers.get('content-type') || '').includes('javascript');
  } catch {
    return false;
  }
}

// Probe both dev services in parallel and start whichever ones are not already healthy.
// Starting backend and Vite concurrently avoids blocking Vite behind backend boot.
const [backendHealthy, viteHealthy] = await Promise.all([
  isHealthyBackend(),
  isHealthyViteServer(),
]);

let backend = null;
if (backendHealthy) {
  console.log(`[dev] Reusing the existing backend at http://127.0.0.1:5000`);
} else {
  backend = spawn(node, ['--watch', 'index.js'], {
    cwd: backendDir,
    stdio: 'inherit',
    env: process.env,
  });
  console.log('[dev] Starting TaxFlow.AI backend on http://127.0.0.1:5000');
}

let vite = null;
if (viteHealthy) {
  console.log(`[dev] Reusing the existing Vite frontend at ${viteUrl}`);
} else {
  vite = spawn(node, [viteEntry], {
    cwd: desktopDir,
    stdio: 'inherit',
    env: process.env,
  });
  console.log(`[dev] Starting Vite frontend on ${viteUrl}`);
}

let shuttingDown = false;

function stop() {
  if (shuttingDown) return;
  shuttingDown = true;
  backend?.kill();
  vite?.kill();
}

process.on('SIGINT', () => {
  stop();
  process.exit(0);
});
process.on('SIGTERM', () => {
  stop();
  process.exit(0);
});

if (backend) {
  backend.on('error', (error) => {
    console.error(`[backend] Failed to start: ${error.message}`);
  });
}

if (vite) {
  vite.on('error', (error) => {
    console.error(`[vite] Failed to start: ${error.message}`);
    stop();
    process.exit(1);
  });

  vite.on('exit', (code, signal) => {
    const wasAlreadyStopping = shuttingDown;
    stop();
    if (!wasAlreadyStopping) {
      process.exit(code ?? (signal ? 1 : 0));
    }
  });
}
