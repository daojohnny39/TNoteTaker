'use strict';

// `npm install` runs this (the "prepare" script). It turns on .githooks/pre-push,
// which checks the Supabase project has what a push needs. Only in this folder's
// own git clone, so a copy unzipped inside some other repository leaves that
// repository's hooks alone. Without git, or outside a clone, it does nothing.

const { execFileSync } = require('node:child_process');
const path = require('node:path');

const git = (args) =>
  execFileSync('git', args, { cwd: path.join(__dirname, '..'), encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'], windowsHide: true }).trim();

try {
  // Empty only at the top of a clone (the updater asks git the same way).
  if (git(['rev-parse', '--show-cdup']) === '') git(['config', 'core.hooksPath', '.githooks']);
} catch {
  // No git, or not a clone: nothing to turn on.
}
