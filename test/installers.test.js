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
const MAC_FILE = path.join(SCRIPTS, 'Install-TNoteTaker.command');
const read = (name) => fs.readFileSync(path.join(SCRIPTS, name), 'utf8');

test('Install-TNoteTaker.cmd is Setup-TNoteTaker.cmd with the user role', () => {
  const result = spawnSync(process.execPath, [path.join(SCRIPTS, 'make-installers.mjs'), '--check'], { encoding: 'utf8' });
  assert.equal(result.status, 0, result.stderr);
  const setup = read('Setup-TNoteTaker.cmd').split(/\r?\n/);
  const install = read('Install-TNoteTaker.cmd').split(/\r?\n/);
  const differences = setup.map((line, i) => [line, install[i]]).filter(([a, b]) => a !== b);
  assert.deepEqual(differences, [["$Role = 'contributor'", "$Role = 'user'"]]);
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

test('the Mac installer is a bash script with Unix line endings', () => {
  const text = fs.readFileSync(MAC_FILE, 'utf8');
  assert.match(text, /^#!\/bin\/bash\n/);
  assert.ok(!text.includes('\r'), 'a CR makes bash fail on every line');
});

test('the Mac installer parses', { skip: process.platform === 'win32' }, () => {
  execFileSync('bash', ['-n', MAC_FILE], { stdio: 'pipe' });
});

test('the Mac installer is committed as a program, so a clone can double-click it', (t) => {
  const result = spawnSync('git', ['ls-files', '--stage', '--', 'scripts/Install-TNoteTaker.command'], {
    cwd: path.join(__dirname, '..'),
    encoding: 'utf8',
  });
  if (result.status !== 0 || !result.stdout) return t.skip('not in a git clone, or not committed yet');
  // Windows git doesn't track the executable bit: add it with `git add --chmod=+x`.
  assert.match(result.stdout, /^100755 /);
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
