'use strict';

// Restarting after an update or a branch switch.
//
// On macOS, app.relaunch() starts the new copy from inside the old one, so macOS
// counts the new copy as part of the old app. About a second after the old app
// exits, macOS quits what it thinks is left of it: the new copy keeps its window,
// but its page, whisper-server and voice model are killed, and the window stays
// blank. So the Mac app starts its new copy through Launch Services (`open`), the
// way the Dock does, and the new copy waits for the old one to exit (--after-pid).

const { spawnSync } = require('node:child_process');

const AFTER_PID = '--after-pid';
// Flags that only make sense once, and how many values follow each.
const ONE_TIME_FLAGS = { '--file': 1, '--mute': 0, '--updated-from': 1, '--switched': 0, [AFTER_PID]: 1 };

// The restarted copy's arguments: this copy's (argv without the executable),
// minus the one-time flags, plus the commit the update came from.
function restartArgs(argv, from, { switched = false } = {}) {
  const args = [];
  for (let i = 0; i < argv.length; i++) {
    if (Object.hasOwn(ONE_TIME_FLAGS, argv[i])) i += ONE_TIME_FLAGS[argv[i]];
    else args.push(argv[i]);
  }
  return [...args, '--updated-from', from, ...(switched ? ['--switched'] : [])];
}

// The .app this copy runs as (TNoteTaker.app from `npm run mac-app`), or '' when
// it isn't one: Windows, Linux, or `npm start`, where Electron's own app runs the
// clone given on its command line.
function macAppBundle({ platform = process.platform, execPath = process.execPath, defaultApp = process.defaultApp } = {}) {
  if (platform !== 'darwin' || defaultApp) return '';
  return /^(\/.+?\.app)\/Contents\/MacOS\/[^/]+$/.exec(execPath)?.[1] ?? '';
}

// TNoteTaker's own settings in this copy's environment (TNT_USER_DATA and the
// like), which `open` doesn't hand on by itself. `userData` is the data folder
// TNT_USER_DATA resolved to, since the new copy starts in a different folder.
function appEnv(env, userData) {
  const out = Object.fromEntries(Object.entries(env).filter(([key]) => key.startsWith('TNT_')));
  if (out.TNT_USER_DATA) out.TNT_USER_DATA = userData;
  return out;
}

// Starts a new copy of the app through Launch Services, with `env` added to its
// environment. Returns false if `open` failed. A timeout counts as started: it can
// come after Launch Services already opened the copy, and falling back then would
// start a second one on the same data folder.
function openNewCopy(bundle, args, { env = {}, pid = process.pid, run = spawnSync } = {}) {
  const envArgs = Object.entries(env).flatMap(([key, value]) => ['--env', `${key}=${value}`]);
  const result = run('/usr/bin/open', ['-n', ...envArgs, '-a', bundle, '--args', ...args, AFTER_PID, String(pid)], {
    stdio: 'ignore',
    timeout: 15_000,
  });
  if (result.error) return result.error.code === 'ETIMEDOUT';
  return result.status === 0;
}

// Blocks until process `pid` has exited, for at most `timeout` ms. Returns true
// if it exited (or there was nothing to wait for).
function waitForExit(pid, { timeout = 20_000, alive = isAlive } = {}) {
  if (!Number.isSafeInteger(pid) || pid <= 0) return true;
  const pause = new Int32Array(new SharedArrayBuffer(4));
  const deadline = Date.now() + timeout;
  while (alive(pid)) {
    if (Date.now() >= deadline) return false;
    Atomics.wait(pause, 0, 0, 50);
  }
  return true;
}

function isAlive(pid) {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    // ESRCH: gone. EPERM: the number now belongs to another user's process.
    return false;
  }
}

module.exports = { AFTER_PID, appEnv, restartArgs, macAppBundle, openNewCopy, waitForExit };
