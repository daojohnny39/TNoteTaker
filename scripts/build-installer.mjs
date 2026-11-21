// Builds the installer people download, for the OS this runs on:
//   Windows: dist/TNoteTaker-Setup.exe, a setup wizard (installer/windows/TNoteTaker.iss).
//            Needs Inno Setup 7 (https://jrsoftware.org/isdl.php).
//   macOS:   dist/TNoteTaker-Setup.dmg, which holds the Install TNoteTaker app
//            (installer/mac). Needs Xcode or its command line tools, for swiftc.
//
// Both are online installers: they carry scripts/Install-TNoteTaker.cmd or .command, which
// gets the latest version (main) from GitHub when it runs, and carries on with main's own
// copy of itself if that's newer. So a build keeps installing the latest version; it only
// needs rebuilding when the installer itself changes. .github/workflows/installers.yml
// builds both on GitHub and puts them on the Installers release.
//
//   npm run installer
//   npm run installer -- --out DIR   build into DIR instead of dist/

import { execFileSync } from 'node:child_process';
import { chmodSync, copyFileSync, existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const NAME = 'TNoteTaker';
const INSTALLER_APP = `Install ${NAME}`;
const BUNDLE_ID = 'com.daojohnny39.tnotetaker.installer';
const MIN_MACOS = '13.0';

function argValue(flag) {
  const i = process.argv.indexOf(flag);
  return i !== -1 ? process.argv[i + 1] : undefined;
}

const OUT = path.resolve(argValue('--out') || path.join(ROOT, 'dist'));
const { version } = JSON.parse(readFileSync(path.join(ROOT, 'package.json'), 'utf8'));
const run = (file, args, options = {}) => execFileSync(file, args, { stdio: 'inherit', ...options });

function findIscc() {
  const candidates = [
    process.env.ISCC,
    process.env.LOCALAPPDATA && path.join(process.env.LOCALAPPDATA, 'Programs', 'Inno Setup 7', 'ISCC.exe'),
    process.env.ProgramFiles && path.join(process.env.ProgramFiles, 'Inno Setup 7', 'ISCC.exe'),
    process.env['ProgramFiles(x86)'] && path.join(process.env['ProgramFiles(x86)'], 'Inno Setup 7', 'ISCC.exe'),
  ];
  return candidates.find((file) => file && existsSync(file));
}

function buildWindows() {
  // The wizard carries Install-TNoteTaker.cmd, so it must match Setup-TNoteTaker.cmd.
  run(process.execPath, [path.join(ROOT, 'scripts', 'make-installers.mjs'), '--check']);
  const iscc = findIscc();
  if (!iscc) throw new Error('Inno Setup 7 is missing. Install it from https://jrsoftware.org/isdl.php, or set ISCC to its ISCC.exe.');
  mkdirSync(OUT, { recursive: true });
  run(iscc, ['/Qp', `/DAppVersion=${version}`, `/O${OUT}`, path.join(ROOT, 'installer', 'windows', `${NAME}.iss`)]);
  console.log(`Built ${path.join(OUT, `${NAME}-Setup.exe`)}`);
}

function infoPlist() {
  const entries = {
    CFBundleDevelopmentRegion: 'en',
    CFBundleDisplayName: INSTALLER_APP,
    CFBundleExecutable: INSTALLER_APP,
    CFBundleIdentifier: BUNDLE_ID,
    CFBundleInfoDictionaryVersion: '6.0',
    CFBundleName: INSTALLER_APP,
    CFBundlePackageType: 'APPL',
    CFBundleShortVersionString: version,
    CFBundleVersion: version,
    LSMinimumSystemVersion: MIN_MACOS,
    NSHighResolutionCapable: true,
    NSPrincipalClass: 'NSApplication',
  };
  const escape = (text) => text.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
  const body = Object.entries(entries)
    .map(([key, value]) => `  <key>${key}</key>\n  ${value === true ? '<true/>' : `<string>${escape(value)}</string>`}`)
    .join('\n');
  return `<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
${body}
</dict>
</plist>
`;
}

const HOW_TO_OPEN = `How to open Install ${NAME}

Double-click Install ${NAME}. The first time, macOS may say it can't check it
for malicious software, because it isn't signed with an Apple developer account.
If it does:

  1. Click Done (not Move to Trash).
  2. Open System Settings > Privacy & Security.
  3. Scroll down to the message about Install ${NAME} and click Open Anyway.
     Type your Mac's password if it asks.
  4. Click Open Anyway again in the message that comes up.

After that it opens with a double-click.
`;

function buildMac() {
  const work = path.join(OUT, 'mac');
  const app = path.join(work, 'dmg', `${INSTALLER_APP}.app`);
  const contents = path.join(app, 'Contents');
  rmSync(work, { recursive: true, force: true });
  mkdirSync(path.join(contents, 'MacOS'), { recursive: true });
  mkdirSync(path.join(contents, 'Resources'), { recursive: true });

  // One program for both Apple silicon and Intel Macs.
  const source = path.join(ROOT, 'installer', 'mac', 'InstallTNoteTaker.swift');
  const builds = ['arm64', 'x86_64'].map((arch) => {
    const out = path.join(work, `installer-${arch}`);
    run('xcrun', ['swiftc', '-O', '-swift-version', '5', '-target', `${arch}-apple-macos${MIN_MACOS}`, source, '-o', out]);
    return out;
  });
  run('lipo', ['-create', ...builds, '-output', path.join(contents, 'MacOS', INSTALLER_APP)]);
  writeFileSync(path.join(contents, 'Info.plist'), infoPlist());
  const script = path.join(contents, 'Resources', 'Install-TNoteTaker.command');
  copyFileSync(path.join(ROOT, 'scripts', 'Install-TNoteTaker.command'), script);
  chmodSync(script, 0o755);
  // Apple silicon only runs signed programs. This signs it for no one in particular
  // (no Apple developer account), which is also why macOS asks before the first open.
  run('codesign', ['--force', '--sign', '-', app]);
  writeFileSync(path.join(work, 'dmg', 'How to open.txt'), HOW_TO_OPEN);

  const dmg = path.join(OUT, `${NAME}-Setup.dmg`);
  rmSync(dmg, { force: true });
  const args = ['create', '-volname', `${NAME} Setup`, '-srcfolder', path.join(work, 'dmg'), '-fs', 'HFS+', '-format', 'UDZO', '-ov', dmg];
  // hdiutil sometimes fails with "Resource busy" while Spotlight looks at the new files.
  for (let attempt = 1; ; attempt++) {
    try {
      run('hdiutil', args, { stdio: ['ignore', 'ignore', 'inherit'] });
      break;
    } catch (err) {
      if (attempt === 3) throw err;
      execFileSync('sleep', ['5']);
    }
  }
  rmSync(work, { recursive: true, force: true });
  console.log(`Built ${dmg}`);
}

try {
  if (process.platform === 'win32') buildWindows();
  else if (process.platform === 'darwin') buildMac();
  else throw new Error('Build the installer on Windows (TNoteTaker-Setup.exe) or a Mac (TNoteTaker-Setup.dmg).');
} catch (err) {
  console.error(`\nBuilding the installer failed: ${err.message}`);
  process.exit(1);
}
