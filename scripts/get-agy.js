'use strict';

// `npm install` runs this (the "postinstall" script): it downloads Google's Antigravity
// CLI into bin/, so Gemini notes work without installing agy (src/agy.js says how).
// A student who installed agy themselves keeps using theirs, so it skips the download.
// It never fails the install. Without agy only the Antigravity account waits, and
// `npm run setup` (which the installers run next) or the app itself tries again.
//
// It stops after 5 minutes. The app's updater kills npm install after 10 and then undoes
// the update, so under the updater (which says when in TNT_NPM_DEADLINE) it also leaves
// npm a minute to finish.

const agy = require('../src/agy');

const CAP = 5 * 60_000;
const deadline = Number(process.env.TNT_NPM_DEADLINE) || 0;
const timeout = deadline ? Math.min(CAP, deadline - Date.now() - 60_000) : CAP;

const own = agy.findInstalled();
if (own) {
  console.log(`Antigravity CLI: the app uses yours, ${own}`);
} else {
  // One that's already there returns at once, whatever the time left.
  agy.ensure({ timeout: Math.max(timeout, 1) }).then(
    (bin) => console.log(`Antigravity CLI: ${bin}`),
    (err) => console.warn(`The Antigravity CLI didn't download (${err.message}). npm run setup tries again, and so does the app when you sign in to Antigravity.`),
  );
}
