'use strict';

// Tests for src/relaunch.js: the restart after an update or a branch switch.

const test = require('node:test');
const assert = require('node:assert/strict');
const { execFileSync, spawn, spawnSync } = require('node:child_process');
const { AFTER_PID, appEnv, macAppBundle, openNewCopy, restartArgs, waitForExit } = require('../src/relaunch.js');

test('a restart keeps other arguments and drops the one-time flags', () => {
  const argv = ['.', '--file', 'lecture.mp3', '--mute', '--updated-from', 'aaa', '--switched', AFTER_PID, '123', '--remote-debugging-port=9333'];
  assert.deepEqual(restartArgs(argv, 'bbb'), ['.', '--remote-debugging-port=9333', '--updated-from', 'bbb']);
  assert.deepEqual(restartArgs([], 'bbb', { switched: true }), ['--updated-from', 'bbb', '--switched']);
});

test('only the Mac app restarts through Launch Services', () => {
  const execPath = '/Applications/TNoteTaker.app/Contents/MacOS/Electron';
  assert.equal(macAppBundle({ platform: 'darwin', execPath }), '/Applications/TNoteTaker.app');
  assert.equal(
    macAppBundle({ platform: 'darwin', execPath: '/Users/me/Apps/My Tools.app/Contents/MacOS/Electron' }),
    '/Users/me/Apps/My Tools.app',
  );
  // `npm start` runs Electron's own app with the clone on its command line.
  assert.equal(macAppBundle({ platform: 'darwin', execPath: '/x/node_modules/electron/dist/Electron.app/Contents/MacOS/Electron', defaultApp: true }), '');
  assert.equal(macAppBundle({ platform: 'win32', execPath: 'C:\\TNoteTaker\\node_modules\\electron\\dist\\electron.exe' }), '');
  assert.equal(macAppBundle({ platform: 'darwin', execPath: '/usr/local/bin/electron' }), '');
});

test('the new copy is opened as a new instance that waits for this one', () => {
  const calls = [];
  const run = (file, args) => {
    calls.push([file, args]);
    return { status: 0 };
  };
  assert.equal(openNewCopy('/Applications/TNoteTaker.app', ['--updated-from', 'bbb'], { pid: 42, run }), true);
  assert.deepEqual(calls[0], ['/usr/bin/open', ['-n', '-a', '/Applications/TNoteTaker.app', '--args', '--updated-from', 'bbb', AFTER_PID, '42']]);

  // TNoteTaker's own settings go along; `open` doesn't pass the environment on.
  const env = appEnv({ TNT_USER_DATA: 'tnt2', TNT_SUPABASE_URL: 'https://x.supabase.co', PATH: '/usr/bin', HOME: '/Users/me' }, '/tmp/tnt 2');
  assert.deepEqual(env, { TNT_USER_DATA: '/tmp/tnt 2', TNT_SUPABASE_URL: 'https://x.supabase.co' });
  assert.deepEqual(appEnv({ PATH: '/usr/bin' }, '/Users/me/Library/Application Support/TNoteTaker'), {});
  openNewCopy('/Applications/TNoteTaker.app', [], { pid: 42, env, run });
  assert.deepEqual(calls[1][1].slice(0, 6), ['-n', '--env', 'TNT_USER_DATA=/tmp/tnt 2', '--env', 'TNT_SUPABASE_URL=https://x.supabase.co', '-a']);
});

test('only a clear failure of open falls back to app.relaunch', () => {
  const open = (result) => openNewCopy('/Applications/TNoteTaker.app', [], { run: () => result });
  assert.equal(open({ status: 1 }), false);
  assert.equal(open({ status: null, error: Object.assign(new Error('spawnSync /usr/bin/open ENOENT'), { code: 'ENOENT' }) }), false);
  assert.equal(open({ status: null, signal: 'SIGKILL' }), false);
  // Launch Services may have opened the copy before the timeout; a fallback would start a second one.
  assert.equal(open({ status: null, signal: 'SIGTERM', error: Object.assign(new Error('spawnSync /usr/bin/open ETIMEDOUT'), { code: 'ETIMEDOUT' }) }), true);
});

test('a timed-out command reports ETIMEDOUT, as openNewCopy expects', () => {
  const result = spawnSync(process.execPath, ['-e', 'setTimeout(() => {}, 5000)'], { stdio: 'ignore', timeout: 100 });
  assert.equal(result.error?.code, 'ETIMEDOUT');
  assert.throws(() => execFileSync(process.execPath, ['-e', 'setTimeout(() => {}, 5000)'], { stdio: 'ignore', timeout: 100 }), { code: 'ETIMEDOUT' });
});

test('waiting for the old copy ends when it exits, or after the timeout', async () => {
  assert.equal(waitForExit(NaN), true);
  assert.equal(waitForExit(0), true);

  let checks = 0;
  assert.equal(waitForExit(1234, { alive: () => ++checks < 3 }), true);
  assert.equal(checks, 3);

  const started = Date.now();
  assert.equal(waitForExit(1234, { timeout: 120, alive: () => true }), false);
  assert.ok(Date.now() - started >= 120);

  // A real process: still running, then gone.
  const child = spawn(process.execPath, ['-e', 'setTimeout(() => {}, 300)']);
  await new Promise((resolve) => child.once('spawn', resolve));
  const exited = new Promise((resolve) => child.once('exit', resolve));
  assert.equal(waitForExit(child.pid, { timeout: 10 }), false);
  await exited;
  assert.equal(waitForExit(child.pid, { timeout: 5_000 }), true);
});
