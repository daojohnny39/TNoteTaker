// Builds TNoteTaker.app for macOS: a renamed copy of Electron that runs the code
// in this git clone. Because the app loads the code from here, updates (the
// in-app updater, or a plain `git pull`) show up on the next launch without
// rebuilding the app.
//
//   npm run mac-app                  installs /Applications/TNoteTaker.app
//   npm run mac-app -- --dest DIR    installs DIR/TNoteTaker.app
//
// Run it from a terminal: the app remembers that terminal's PATH, because apps
// opened from the Dock get a bare PATH without Homebrew's git, npm or whisper-server.

import { execFileSync } from 'node:child_process';
import { existsSync, readdirSync, readFileSync } from 'node:fs';
import { mkdir, rename, rm, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const NAME = 'TNoteTaker';
const BUNDLE_ID = 'com.daojohnny39.tnotetaker';
const ELECTRON_DIR = path.join(ROOT, 'node_modules', 'electron');
const ELECTRON_APP = path.join(ELECTRON_DIR, 'dist', 'Electron.app');

function argValue(flag) {
  const i = process.argv.indexOf(flag);
  return i !== -1 ? process.argv[i + 1] : undefined;
}

const run = (file, args) => execFileSync(file, args, { stdio: ['ignore', 'ignore', 'pipe'] });
const plist = (file, ...args) => run('/usr/bin/plutil', [...args, file]);

async function main() {
  if (process.platform !== 'darwin') throw new Error('This builds a macOS app. Run it on a Mac.');
  if (!existsSync(path.join(ELECTRON_DIR, 'package.json'))) throw new Error('Electron is missing. Run `npm install` first.');

  // Electron downloads its binary on first use, not at `npm install`.
  if (!existsSync(ELECTRON_APP)) {
    console.log('Downloading Electron…');
    execFileSync(process.execPath, [path.join(ELECTRON_DIR, 'install.js')], { stdio: 'inherit' });
  }

  const dest = path.resolve(argValue('--dest') || '/Applications');
  const target = path.join(dest, `${NAME}.app`);
  // Build next to the target, then swap it in with a rename.
  const staging = path.join(dest, `.${NAME}.app.new`);
  const old = path.join(dest, `.${NAME}.app.old`);
  await mkdir(dest, { recursive: true });
  await rm(staging, { recursive: true, force: true });
  await rm(old, { recursive: true, force: true });

  run('/usr/bin/ditto', [ELECTRON_APP, staging]);
  const contents = path.join(staging, 'Contents');
  const resources = path.join(contents, 'Resources');

  const info = path.join(contents, 'Info.plist');
  plist(info, '-replace', 'CFBundleName', '-string', NAME);
  plist(info, '-replace', 'CFBundleDisplayName', '-string', NAME);
  plist(info, '-replace', 'CFBundleIdentifier', '-string', BUNDLE_ID);
  plist(info, '-replace', 'NSMicrophoneUsageDescription', '-string', `${NAME} listens to the lecture to transcribe it.`);
  // Without it, macOS 14.2 and later never let the app record the computer's audio (audio out).
  plist(info, '-replace', 'NSAudioCaptureUsageDescription', '-string', `${NAME} records your computer's audio with the lecture when you turn on audio out.`);
  try {
    // Checksum of the demo app removed below.
    plist(info, '-remove', 'ElectronAsarIntegrity');
  } catch {
    // Not in this Electron version.
  }
  for (const helper of readdirSync(path.join(contents, 'Frameworks')).filter((name) => name.endsWith('.app'))) {
    plist(path.join(contents, 'Frameworks', helper, 'Contents', 'Info.plist'), '-replace', 'CFBundleIdentifier', '-string', `${BUNDLE_ID}.helper`);
  }

  // Electron runs Resources/app instead of its demo app. It's a stub that loads this clone.
  await rm(path.join(resources, 'default_app.asar'), { force: true });
  const appDir = path.join(resources, 'app');
  await mkdir(appDir);
  const { version } = JSON.parse(readFileSync(path.join(ROOT, 'package.json'), 'utf8'));
  await writeFile(
    path.join(appDir, 'package.json'),
    JSON.stringify({ name: 'tnotetaker', productName: NAME, version, main: 'main.js', private: true }, null, 2),
  );
  await writeFile(path.join(appDir, 'main.js'), stub({ clone: ROOT, target, pathEnv: launchPath() }));

  // Changing Info.plist breaks Electron's signature; sign again for this Mac only.
  run('/usr/bin/codesign', ['--force', '--deep', '--sign', '-', staging]);
  run('/usr/bin/xattr', ['-cr', staging]);

  if (existsSync(target)) await rename(target, old);
  await rename(staging, target);
  // A running copy keeps the files it has open, so this is safe even mid-run.
  await rm(old, { recursive: true, force: true });

  console.log(`Installed ${target}`);
  console.log(`It runs the code in ${ROOT}. Open it from Applications, Spotlight or Launchpad.`);
}

// This terminal's PATH, minus the entries `npm run` adds for itself.
function launchPath() {
  const dirs = (process.env.PATH || '').split(':').filter((dir) => dir && !/node_modules[/\\]\.bin|node-gyp-bin/.test(dir));
  for (const dir of ['/opt/homebrew/bin', '/usr/local/bin', '/usr/bin', '/bin', '/usr/sbin', '/sbin']) {
    if (!dirs.includes(dir)) dirs.push(dir);
  }
  return [...new Set(dirs)].join(':');
}

function stub({ clone, target, pathEnv }) {
  return `'use strict';

// Written by scripts/mac-app.mjs; rebuild with \`npm run mac-app\` in the clone.
// Runs TNoteTaker from its git clone, so pulled code shows up on the next launch.

const { app, dialog } = require('electron');
const { execFileSync } = require('node:child_process');
const fs = require('node:fs');
const path = require('node:path');

const CLONE = ${JSON.stringify(clone)};
const TARGET = ${JSON.stringify(target)};

// Apps opened from the Dock get a bare PATH. Use the one from the terminal that
// built this app, so git, npm and whisper-server are found.
process.env.PATH = ${JSON.stringify(pathEnv)};

// This app carries its own copy of Electron. If an update changed the Electron
// version, rebuild the app around the new one and start again.
function electronChanged() {
  try {
    const { version } = JSON.parse(fs.readFileSync(path.join(CLONE, 'node_modules', 'electron', 'package.json'), 'utf8'));
    return version !== process.versions.electron;
  } catch {
    return false;
  }
}

function argValue(flag) {
  const i = process.argv.indexOf(flag);
  return i !== -1 ? process.argv[i + 1] : undefined;
}

// Blocks until process pid has exited, for at most 20 seconds.
function waitForExit(pid) {
  if (!Number.isSafeInteger(pid) || pid <= 0) return;
  const pause = new Int32Array(new SharedArrayBuffer(4));
  const deadline = Date.now() + 20_000;
  while (Date.now() < deadline) {
    try {
      process.kill(pid, 0);
    } catch {
      return;
    }
    Atomics.wait(pause, 0, 0, 50);
  }
}

// Starts the rebuilt app through Launch Services, the way the Dock does. A copy
// started with app.relaunch() counts as part of this one, and about a second
// after this one exits, macOS kills its page and helpers, leaving a blank window.
// --after-pid makes the new copy wait for this one to exit.
function relaunch(args) {
  const kept = [];
  for (let i = 0; i < args.length; i++) {
    if (args[i] === '--after-pid') i++;
    else kept.push(args[i]);
  }
  // \`open\` doesn't pass this process's environment on, so TNoteTaker's own
  // settings (TNT_USER_DATA and the like) go along by hand.
  const env = [];
  for (const [key, value] of Object.entries(process.env)) {
    if (key.startsWith('TNT_')) env.push('--env', key + '=' + (key === 'TNT_USER_DATA' && value ? path.resolve(value) : value));
  }
  try {
    execFileSync('/usr/bin/open', ['-n', ...env, '-a', TARGET, '--args', ...kept, '--after-pid', String(process.pid)], {
      stdio: 'ignore',
      timeout: 15_000,
    });
  } catch (err) {
    // A timeout can come after the new copy already started; a second one
    // would share its data folder.
    if (err.code !== 'ETIMEDOUT') app.relaunch({ args: kept });
  }
}

// After an update, the old copy opens this one while it shuts down. Wait until
// it's gone, so a rebuild doesn't replace the app under it.
waitForExit(Number(argValue('--after-pid')));

// Set on the restart after a rebuild, so a failed rebuild can't loop.
const rebuilt = process.argv.includes('--rebuilt');
process.argv = process.argv.filter((arg) => arg !== '--rebuilt');

if (!fs.existsSync(path.join(CLONE, 'src', 'main.js'))) {
  app.whenReady().then(() => {
    dialog.showErrorBox('TNoteTaker', \`The code isn't at \${CLONE} anymore. Clone it again and run \\\`npm run mac-app\\\` there.\`);
    app.quit();
  });
} else if (!rebuilt && electronChanged()) {
  try {
    execFileSync('node', [path.join(CLONE, 'scripts', 'mac-app.mjs'), '--dest', path.dirname(TARGET)], {
      cwd: CLONE,
      stdio: ['ignore', 'ignore', 'pipe'],
      timeout: 5 * 60_000,
    });
    relaunch([...process.argv.slice(1), '--rebuilt']);
    app.exit(0);
  } catch (err) {
    app.whenReady().then(() =>
      dialog.showErrorBox('TNoteTaker', \`Electron was updated, but rebuilding the app failed. Run \\\`npm run mac-app\\\` in \${CLONE}.\\n\\n\${err.message}\`),
    );
    require(path.join(CLONE, 'src', 'main.js'));
  }
} else {
  require(path.join(CLONE, 'src', 'main.js'));
}
`;
}

main().catch((err) => {
  console.error(`\nBuilding the Mac app failed: ${err.message}`);
  process.exit(1);
});
