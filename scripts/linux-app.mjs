// Installs a Linux desktop entry and launcher script for TNoteTaker that run the
// code in this git clone. Because it runs straight from the clone, updates (the
// in-app updater, or `git pull`) show up on the next launch without rebuilding.
//
//   npm run linux-app                            installs ~/.local/share/applications/tnotetaker.desktop
//                                                and ~/.local/bin/tnotetaker
//   npm run linux-app -- --dest DIR --bin-dir B  custom folders (for scripted runs/tests)
//
// Run it from a terminal: the launcher remembers that terminal's PATH, so desktop
// launches find user-installed node, npm, git, and whisper-server too.

import { execFileSync } from 'node:child_process';
import { chmodSync, existsSync } from 'node:fs';
import { mkdir, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const ELECTRON_DIR = path.join(ROOT, 'node_modules', 'electron');

function argValue(flag) {
  const i = process.argv.indexOf(flag);
  return i !== -1 ? process.argv[i + 1] : undefined;
}

function launchPath() {
  const dirs = (process.env.PATH || '').split(':').filter((dir) => dir && !/node_modules[/\\]\.bin|node-gyp-bin/.test(dir));
  for (const dir of [path.dirname(process.execPath), path.join(os.homedir(), '.local', 'bin'), '/usr/local/bin', '/usr/bin', '/bin']) {
    if (dir && !dirs.includes(dir)) dirs.push(dir);
  }
  return [...new Set(dirs)].join(':');
}

const shQuote = (value) => `'${String(value).replace(/'/g, `'\\''`)}'`;

function launcherScript({ root, nodePath, pathEnv }) {
  return `#!/bin/sh
# Written by scripts/linux-app.mjs; rebuild with \`npm run linux-app\` in the clone.
export PATH=${shQuote(pathEnv)}
if [ ! -f ${shQuote(path.join(root, 'src', 'main.js'))} ]; then
  echo "TNoteTaker code not found at ${root}. Re-run Setup-TNoteTaker.sh or npm run linux-app." >&2
  exit 1
fi
exec ${shQuote(nodePath)} ${shQuote(path.join(root, 'scripts', 'start.mjs'))} "$@"
`;
}

function desktopEntry({ binPath }) {
  // Desktop entry Exec quotes spaces with double quotes.
  const execPath = /[\s"\\$`]/.test(binPath) ? `"${binPath.replace(/(["\\$`])/g, '\\$1')}"` : binPath;
  return `[Desktop Entry]
Type=Application
Name=TNoteTaker
Comment=Live lecture transcription and AI note-taking
Exec=${execPath} %U
Icon=audio-input-microphone
Terminal=false
Categories=Education;AudioVideo;Utility;
StartupNotify=true
`;
}

async function main() {
  if (process.platform !== 'linux') throw new Error('This builds a Linux launcher. Run it on Linux.');
  if (!existsSync(path.join(ELECTRON_DIR, 'package.json'))) throw new Error('Electron is missing. Run `npm install` first.');

  const requireElectronBin = () => {
    const installScript = path.join(ELECTRON_DIR, 'install.js');
    const pathTxt = path.join(ELECTRON_DIR, 'path.txt');
    if (!existsSync(pathTxt) && existsSync(installScript)) {
      console.log('Downloading Electron…');
      execFileSync(process.execPath, [installScript], { cwd: ROOT, stdio: 'inherit' });
    }
  };
  requireElectronBin();

  const dataHome = process.env.XDG_DATA_HOME || path.join(os.homedir(), '.local', 'share');
  const desktopDir = path.resolve(argValue('--dest') || path.join(dataHome, 'applications'));
  const binDir = path.resolve(argValue('--bin-dir') || path.join(os.homedir(), '.local', 'bin'));

  await mkdir(desktopDir, { recursive: true });
  await mkdir(binDir, { recursive: true });

  const binPath = path.join(binDir, 'tnotetaker');
  const desktopPath = path.join(desktopDir, 'tnotetaker.desktop');

  await writeFile(binPath, launcherScript({ root: ROOT, nodePath: process.execPath, pathEnv: launchPath() }), 'utf8');
  chmodSync(binPath, 0o755);

  await writeFile(desktopPath, desktopEntry({ binPath }), 'utf8');
  chmodSync(desktopPath, 0o755);

  console.log(`Installed ${binPath}`);
  console.log(`Installed ${desktopPath}`);
  console.log(`It runs the code in ${ROOT}.`);
}

main().catch((err) => {
  console.error(`\nCreating the Linux launcher failed: ${err.message}`);
  process.exit(1);
});
