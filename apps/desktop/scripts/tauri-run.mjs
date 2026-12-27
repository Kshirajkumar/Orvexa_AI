import { spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const desktopDir = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const tauriCli = path.join(desktopDir, 'node_modules', '@tauri-apps', 'cli', 'tauri.js');
const env = { ...process.env };

// On Windows, running a Tauri executable from a OneDrive-synced or Low-Mandatory-Level
// workspace folder causes WebView2 initialization to fail with HRESULT 0x8000FFFF and
// slows down incremental Rust builds. Keep Cargo artifacts under LocalAppData by default
// unless the caller or CI explicitly configured CARGO_TARGET_DIR.
if (process.platform === 'win32' && !env.CARGO_TARGET_DIR) {
  const localAppData = env.LOCALAPPDATA || path.join(os.homedir(), 'AppData', 'Local');
  const targetDir = path.join(localAppData, 'orvexa-ai', 'cargo-target');
  fs.mkdirSync(targetDir, { recursive: true });
  env.CARGO_TARGET_DIR = targetDir;
  console.log(`[tauri] Using CARGO_TARGET_DIR=${targetDir}`);
}

const child = spawn(process.execPath, [tauriCli, ...process.argv.slice(2)], {
  cwd: desktopDir,
  stdio: 'inherit',
  env,
});

child.on('error', (error) => {
  console.error(`[tauri] Failed to launch CLI: ${error.message}`);
  process.exit(1);
});

child.on('exit', (code, signal) => {
  if (signal) {
    process.kill(process.pid, signal);
    return;
  }
  process.exit(code ?? 0);
});
