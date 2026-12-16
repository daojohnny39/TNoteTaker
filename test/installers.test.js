'use strict';

// Checks for the installers: Install-TNoteTaker.cmd has to match the Setup-TNoteTaker.cmd
// it's made from, every script has to parse with the line endings its shell needs, and the
// installer windows (installer/) have to understand what the scripts tell them.

const test = require('node:test');
const assert = require('node:assert/strict');
const { execFileSync, spawnSync } = require('node:child_process');
const fs = require('node:fs');
const path = require('node:path');

const SCRIPTS = path.join(__dirname, '..', 'scripts');
const INSTALLER = path.join(__dirname, '..', 'installer');
const WINDOWS_FILES = ['Setup-TNoteTaker.cmd', 'Install-TNoteTaker.cmd'];
const LINUX_FILES = ['Setup-TNoteTaker.sh', 'Install-TNoteTaker.sh'];
const MAC_FILE = path.join(SCRIPTS, 'Install-TNoteTaker.command');
const BASH_FILES = [MAC_FILE, ...LINUX_FILES.map((name) => path.join(SCRIPTS, name))];
const read = (name) => fs.readFileSync(path.join(SCRIPTS, name), 'utf8');

function diffLines(a, b) {
  const linesA = read(a).split(/\r?\n/);
  const linesB = read(b).split(/\r?\n/);
  return linesA.map((line, i) => [line, linesB[i]]).filter(([x, y]) => x !== y);
}

test('Install-TNoteTaker.cmd and Install-TNoteTaker.sh match their Setup-* scripts with the user role', () => {
  const result = spawnSync(process.execPath, [path.join(SCRIPTS, 'make-installers.mjs'), '--check'], { encoding: 'utf8' });
  assert.equal(result.status, 0, result.stderr);
  assert.deepEqual(diffLines('Setup-TNoteTaker.cmd', 'Install-TNoteTaker.cmd'), [["$Role = 'contributor'", "$Role = 'user'"]]);
  assert.deepEqual(diffLines('Setup-TNoteTaker.sh', 'Install-TNoteTaker.sh'), [["ROLE='contributor'", "ROLE='user'"]]);
});

test('the Windows files have CRLF line endings, which batch files need', () => {
  for (const name of WINDOWS_FILES) {
    assert.ok(!/(^|[^\r])\n/.test(read(name)), `${name} has a line that ends without CR`);
  }
});

test('the Windows files parse as PowerShell', { skip: process.platform !== 'win32' }, () => {
  for (const name of WINDOWS_FILES) {
    const file = path.join(SCRIPTS, name).replace(/'/g, "''");
    const script =
      `$errors = $null; [void][Management.Automation.Language.Parser]::ParseFile('${file}', [ref]$null, [ref]$errors); ` +
      'if ($errors) { $errors | ForEach-Object { $_.ToString() }; exit 1 }';
    execFileSync('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', script], { stdio: 'pipe' });
  }
});

test('the Mac and Linux installers are bash scripts with Unix line endings', () => {
  for (const file of BASH_FILES) {
    const text = fs.readFileSync(file, 'utf8');
    assert.match(text, /^#!\/bin\/bash\n/);
    assert.ok(!text.includes('\r'), `${path.basename(file)} has a CR, which makes bash fail`);
  }
});

test('the Mac and Linux installers parse', { skip: process.platform === 'win32' }, () => {
  for (const file of BASH_FILES) {
    execFileSync('bash', ['-n', file], { stdio: 'pipe' });
  }
});

test('the Mac and Linux installers are committed as programs, so a clone can run them directly', (t) => {
  let checked = 0;
  for (const file of BASH_FILES) {
    const rel = path.relative(path.join(__dirname, '..'), file).replace(/\\/g, '/');
    const result = spawnSync('git', ['ls-files', '--stage', '--', rel], {
      cwd: path.join(__dirname, '..'),
      encoding: 'utf8',
    });
    if (result.status !== 0 || !result.stdout) continue;
    checked++;
    // Windows git doesn't track the executable bit: add it with `git add --chmod=+x`.
    assert.match(result.stdout, /^100755 /, `${rel} is missing executable mode 100755`);
  }
  if (checked === 0) return t.skip('not in a git clone, or not committed yet');
});

// The installers' windows read "::tnt <kind>" lines from the scripts. Every kind a script
// sends must be one its window handles.
test('the installer windows handle every event their scripts send', () => {
  // Comments name the kinds too, in prose; only code counts.
  const code = (text) => text.split(/\r?\n/).filter((line) => !/^\s*(#|\/\/)/.test(line)).join('\n');
  const kinds = (text, pattern) => new Set([...code(text).matchAll(pattern)].map((m) => m[1]));
  const windowsSent = kinds(read('Setup-TNoteTaker.cmd'), /Send-Event '(\w+)'/g);
  const windowsHandled = kinds(fs.readFileSync(path.join(INSTALLER, 'windows', 'TNoteTaker.iss'), 'utf8'), /Kind = '(\w+)'/g);
  const macSent = kinds(fs.readFileSync(MAC_FILE, 'utf8'), /(?:^\s*|&&\s*|\|\|\s*|;\s*|\)\s*)tell "?(\w+)/gm);
  const macHandled = kinds(fs.readFileSync(path.join(INSTALLER, 'mac', 'InstallTNoteTaker.swift'), 'utf8'), /case "(\w+)"/g);
  for (const [sent, handled, name] of [[windowsSent, windowsHandled, 'Windows'], [macSent, macHandled, 'Mac']]) {
    assert.ok(sent.size >= 5, `found only ${[...sent]} in the ${name} script`);
    for (const kind of sent) assert.ok(handled.has(kind), `the ${name} installer doesn't handle "${kind}"`);
    assert.ok(sent.has('done'), `the ${name} script never says done, so its installer never finishes`);
  }
});

test('TNoteTaker-Setup.exe builds', { skip: process.platform !== 'win32' || !findIscc() }, () => {
  const out = fs.mkdtempSync(path.join(require('node:os').tmpdir(), 'tnt-installer-'));
  try {
    execFileSync(process.execPath, [path.join(SCRIPTS, 'build-installer.mjs'), '--out', out], { stdio: 'pipe' });
    assert.ok(fs.statSync(path.join(out, 'TNoteTaker-Setup.exe')).size > 100_000);
  } finally {
    fs.rmSync(out, { recursive: true, force: true });
  }
});

test('the Mac installer app compiles', { skip: process.platform !== 'darwin' || !hasSwift() }, () => {
  execFileSync('xcrun', ['swiftc', '-typecheck', '-swift-version', '5', path.join(INSTALLER, 'mac', 'InstallTNoteTaker.swift')], { stdio: 'pipe' });
});

function findIscc() {
  const dirs = [process.env.LOCALAPPDATA && path.join(process.env.LOCALAPPDATA, 'Programs'), process.env.ProgramFiles, process.env['ProgramFiles(x86)']];
  return process.env.ISCC || dirs.some((dir) => dir && fs.existsSync(path.join(dir, 'Inno Setup 7', 'ISCC.exe')));
}

function hasSwift() {
  return spawnSync('xcrun', ['--find', 'swiftc'], { stdio: 'ignore' }).status === 0;
}
