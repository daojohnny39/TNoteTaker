// Writes Install-TNoteTaker.cmd from Setup-TNoteTaker.cmd and
// Install-TNoteTaker.sh from Setup-TNoteTaker.sh.
//
// Each pair is one script. Setup-* sets up a contributor (their own branch);
// Install-* is the same file with the role set to 'user', so it installs the
// latest version (main) for someone who just uses the app. Each has to be one
// file, so the installer can't load the other one at run time.
//
//   node scripts/make-installers.mjs           write both Install-* scripts
//   node scripts/make-installers.mjs --check   fail if either is out of date (npm test runs this)

import { chmodSync, readFileSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const SCRIPTS = path.dirname(fileURLToPath(import.meta.url));
const PAIRS = [
  {
    setup: 'Setup-TNoteTaker.cmd',
    install: 'Install-TNoteTaker.cmd',
    rolePattern: /^\$Role = 'contributor'$/m,
    roleUser: "$Role = 'user'",
    // Batch files only run correctly with CRLF line endings.
    format: (text) => text.replace(/\r?\n/g, '\r\n'),
  },
  {
    setup: 'Setup-TNoteTaker.sh',
    install: 'Install-TNoteTaker.sh',
    rolePattern: /^ROLE='contributor'$/m,
    roleUser: "ROLE='user'",
    format: (text) => text,
    mode: 0o755,
  },
];

function render({ setup, rolePattern, roleUser, format }) {
  const source = readFileSync(path.join(SCRIPTS, setup), 'utf8').replace(/\r\n/g, '\n');
  if ((source.match(new RegExp(rolePattern.source, 'gm')) || []).length !== 1) {
    throw new Error(`${setup} needs exactly one role line matching ${rolePattern}`);
  }
  return format(source.replace(rolePattern, roleUser));
}

const check = process.argv.includes('--check');
const outOfDate = [];

for (const pair of PAIRS) {
  const expected = render(pair);
  const installPath = path.join(SCRIPTS, pair.install);
  if (check) {
    let actual = '';
    try {
      actual = readFileSync(installPath, 'utf8');
    } catch {
      // Missing counts as out of date.
    }
    // Compare without line endings: a checkout's own settings may change them.
    if (actual.replace(/\r\n/g, '\n') !== expected.replace(/\r\n/g, '\n')) {
      outOfDate.push(`scripts/${pair.install}`);
    }
  } else {
    writeFileSync(installPath, expected);
    if (pair.mode) chmodSync(installPath, pair.mode);
    console.log(`Wrote ${path.relative(process.cwd(), installPath) || installPath}`);
  }
}

if (check && outOfDate.length) {
  console.error(`${outOfDate.join(', ')} out of date. Run: node scripts/make-installers.mjs`);
  process.exit(1);
}
