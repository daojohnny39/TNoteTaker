// Starts TNoteTaker in Electron, forwarding any CLI flags (such as --file or --mute).
// On Linux, clears ELECTRON_RUN_AS_NODE (inherited when launched from Electron-based
// editors/tools) and disables Chromium's SUID sandbox fallback when AppArmor restricts
// unprivileged user namespaces and chrome-sandbox isn't setuid root.

import { spawn } from 'node:child_process';
import { readFileSync, statSync } from 'node:fs';
import { createRequire } from 'node:module';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const require = createRequire(import.meta.url);
const electronBin = require('electron');

function needsLinuxSandboxDisable(args) {
  if (process.platform !== 'linux') return false;
  if (process.env.ELECTRON_DISABLE_SANDBOX || args.includes('--no-sandbox')) return false;
  try {
    if (readFileSync('/proc/sys/kernel/apparmor_restrict_unprivileged_userns', 'utf8').trim() !== '1') return false;
  } catch {
    return false;
  }
  try {
    const sandbox = statSync(path.join(path.dirname(electronBin), 'chrome-sandbox'));
    return !(sandbox.uid === 0 && (sandbox.mode & 0o4000) !== 0);
  } catch {
    return true;
  }
}

const args = process.argv.slice(2);
const env = { ...process.env };
delete env.ELECTRON_RUN_AS_NODE;
if (needsLinuxSandboxDisable(args)) env.ELECTRON_DISABLE_SANDBOX = '1';

const child = spawn(electronBin, ['.', ...args], { cwd: ROOT, env, stdio: 'inherit' });
child.on('error', (err) => {
  console.error(`Failed to start Electron: ${err.message}`);
  process.exit(1);
});
child.on('exit', (code, signal) => {
  if (signal) process.kill(process.pid, signal);
  process.exit(code ?? 0);
});
