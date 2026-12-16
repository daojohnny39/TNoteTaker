'use strict';

// Runs notes-board.js on the real notes page in a hidden Electron window:
// `npm run test:dom`. It prints each failed check and exits non-zero if any.

const path = require('node:path');
const { app, BrowserWindow } = require('electron');

app.whenReady().then(async () => {
  const win = new BrowserWindow({ show: false, width: 1100, height: 1000, webPreferences: { contextIsolation: false } });
  let result;
  try {
    await win.loadFile(path.join(__dirname, 'index.html'));
    result = await win.webContents.executeJavaScript('runChecks()');
  } catch (err) {
    result = { checks: 0, fails: [String(err?.stack || err)] };
  }
  for (const fail of result.fails) process.stdout.write(`not ok - ${fail}\n`);
  process.stdout.write(`${result.checks - result.fails.length} of ${result.checks} checks passed\n`);
  app.exit(result.fails.length ? 1 : 0);
});
