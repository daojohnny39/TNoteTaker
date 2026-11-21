'use strict';

// Checks for the installers in scripts/: Install-TNoteTaker.cmd has to match the
// Setup-TNoteTaker.cmd it's made from, and every installer has to parse with the line
// endings its shell needs.

const test = require('node:test');
const assert = require('node:assert/strict');
const { execFileSync, spawnSync } = require('node:child_process');
const fs = require('node:fs');
const path = require('node:path');

const SCRIPTS = path.join(__dirname, '..', 'scripts');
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
