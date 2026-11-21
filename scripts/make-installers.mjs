// Writes scripts/Install-TNoteTaker.cmd from scripts/Setup-TNoteTaker.cmd.
//
// They're one script. Setup-TNoteTaker.cmd sets up a contributor (their own branch);
// Install-TNoteTaker.cmd is the same file with $Role set to 'user', so it installs the
// latest version (main) for someone who just uses the app. Each has to be one file that
// people can double-click, so the installer can't load the other one at run time.
//
//   node scripts/make-installers.mjs           write Install-TNoteTaker.cmd
//   node scripts/make-installers.mjs --check   fail if it's out of date (npm test runs this)

import { readFileSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const SCRIPTS = path.dirname(fileURLToPath(import.meta.url));
const SETUP = path.join(SCRIPTS, 'Setup-TNoteTaker.cmd');
const INSTALL = path.join(SCRIPTS, 'Install-TNoteTaker.cmd');
const ROLE_LINE = /^\$Role = 'contributor'$/m;

// Batch files only run correctly with CRLF line endings.
const crlf = (text) => text.replace(/\r?\n/g, '\r\n');

function installer() {
  const setup = readFileSync(SETUP, 'utf8').replace(/\r\n/g, '\n');
  if ((setup.match(new RegExp(ROLE_LINE.source, 'gm')) || []).length !== 1) {
    throw new Error(`${path.basename(SETUP)} needs exactly one line: $Role = 'contributor'`);
  }
  return crlf(setup.replace(ROLE_LINE, "$Role = 'user'"));
}

const expected = installer();
if (process.argv.includes('--check')) {
  let actual = '';
  try {
    actual = readFileSync(INSTALL, 'utf8');
  } catch {
    // Missing counts as out of date.
  }
  // Compare without line endings: a checkout's own settings may change them.
  if (actual.replace(/\r\n/g, '\n') !== expected.replace(/\r\n/g, '\n')) {
    console.error('scripts/Install-TNoteTaker.cmd is out of date. Run: node scripts/make-installers.mjs');
    process.exit(1);
  }
} else {
  writeFileSync(INSTALL, expected);
  console.log(`Wrote ${path.relative(process.cwd(), INSTALL) || INSTALL}`);
}
