'use strict';

// Self-update from GitHub. The app runs from a git clone, so an update is a
// fast-forward of the local `main` branch to `origin/main`, plus `npm install`
// when the packages changed. main.js restarts the app afterwards.

const { execFile } = require('node:child_process');

const REMOTE = 'origin';
const BRANCH = 'main';
const UPSTREAM = `${REMOTE}/${BRANCH}`;
const LISTED_COMMITS = 10;
const PACKAGE_FILES = ['package.json', 'package-lock.json'];
const IS_WINDOWS = process.platform === 'win32';

// Runs a command and resolves with its trimmed stdout.
function run(file, args, { cwd, timeout, shell = false, env = {} }) {
  // `npm start` adds npm_* variables; drop them so a nested `npm install` behaves normally.
  const baseEnv = Object.fromEntries(Object.entries(process.env).filter(([key]) => !/^npm_/i.test(key)));
  return new Promise((resolve, reject) => {
    execFile(
      file,
      args,
      { cwd, timeout, shell, windowsHide: true, maxBuffer: 8 * 1024 * 1024, env: { ...baseEnv, ...env } },
      (err, stdout, stderr) => {
        if (!err) resolve(stdout.trim());
        else if (err.code === 'ENOENT') reject(new Error(`${file} isn't installed or isn't on PATH.`));
        else if (err.killed) reject(new Error(`\`${file} ${args[0]}\` timed out.`));
        else reject(new Error(errorLine(stderr) || err.message));
      },
    );
  });
}

// The most useful line of a failed command's output, without its "fatal:" or "npm error" prefix.
function errorLine(output) {
  const lines = String(output).split(/\r?\n/).map((line) => line.trim()).filter(Boolean);
  const line =
    // npm prints "npm error code E404" and similar fields before the actual reason.
    lines.find((l) => /^npm (error|ERR!) /.test(l) && !/^npm (error|ERR!) (code|syscall|errno|path|dest)\b/.test(l)) ??
    lines.find((l) => /^(fatal|error):/i.test(l)) ??
    lines.at(-1);
  return line?.replace(/^(npm (error|ERR!)|fatal:|error:)\s*/i, '');
}

function parseLog(log) {
  return log
    .split('\n')
    .filter(Boolean)
    .map((line) => {
      const tab = line.indexOf('\t');
      return { sha: line.slice(0, tab), subject: line.slice(tab + 1) };
    });
}

// status.state is one of:
//   idle         not checked yet
//   checking     fetching from GitHub
//   current      up to date
//   available    newer commits on GitHub (status.behind, status.commits)
//   installing   applying an update (status.message says which step)
//   restarting   update applied, app about to restart
//   error        last check failed (status.message)
//   unavailable  this copy can't self-update (status.message)
function createUpdater({ root, updatedFrom, onChange }) {
  let status = { state: 'idle', version: null, behind: 0, commits: [], message: '', justUpdated: null };
  let queue = Promise.resolve();

  // Never let git open a sign-in prompt or browser window; fail instead.
  const git = (args, timeout = 30_000) =>
    run('git', args, { cwd: root, timeout, env: { GIT_TERMINAL_PROMPT: '0', GCM_INTERACTIVE: 'never' } });

  // `npm` is a .cmd script on Windows, which Node only runs through a shell.
  const npm = (args) => run(IS_WINDOWS ? 'npm.cmd' : 'npm', args, { cwd: root, timeout: 10 * 60_000, shell: IS_WINDOWS });

  function set(patch) {
    status = { ...status, ...patch };
    onChange(status);
    return status;
  }

  // Checks and installs run one at a time.
  function serial(task) {
    const next = queue.then(task, task);
    queue = next.catch(() => {});
    return next;
  }

  // Returns HEAD's hash if this folder is its own git clone on `main`, else null.
  async function locate() {
    let cdup;
    try {
      cdup = await git(['rev-parse', '--show-cdup']);
    } catch (err) {
      const message = /not a git repository/i.test(err.message)
        ? "This copy isn't a git clone, so it can't update itself."
        : `Updates are off: ${err.message}`;
      set({ state: 'unavailable', message });
      return null;
    }
    // A non-empty answer means the app sits inside some other repository.
    if (cdup) {
      set({ state: 'unavailable', message: "This copy isn't a git clone, so it can't update itself." });
      return null;
    }

    const head = await git(['rev-parse', 'HEAD']);
    const branch = await git(['branch', '--show-current']);
    if (branch !== BRANCH) {
      const where = branch ? `the "${branch}" branch` : 'a detached commit';
      set({ state: 'unavailable', version: head.slice(0, 7), message: `Updates follow ${BRANCH}, and this copy is on ${where}.` });
      return null;
    }

    if (updatedFrom && !status.justUpdated) await describeUpdate(head);
    return head;
  }

  // After a restart for an update: what changed since `updatedFrom`.
  async function describeUpdate(head) {
    const justUpdated = { from: updatedFrom.slice(0, 7), to: head.slice(0, 7), count: 0, subjects: [] };
    try {
      const range = `${updatedFrom}..HEAD`;
      justUpdated.subjects = parseLog(await git(['log', `-${LISTED_COMMITS}`, '--format=%h%x09%s', range])).map((c) => c.subject);
      justUpdated.count = Number(await git(['rev-list', '--count', range]));
    } catch {
      // Only the summary is missing; the update itself is fine.
    }
    set({ justUpdated });
  }

  async function checkNow() {
    try {
      const head = await locate();
      if (!head) return status;
      set({ state: 'checking', version: head.slice(0, 7), message: '' });
      await git(['fetch', '--quiet', REMOTE, BRANCH], 60_000);

      const counts = await git(['rev-list', '--left-right', '--count', `${UPSTREAM}...HEAD`]);
      const [behind, ahead] = counts.split(/\s+/).map(Number);
      if (behind && ahead) {
        return set({
          state: 'error',
          behind: 0,
          commits: [],
          message: `This copy has ${ahead} commit(s) on ${BRANCH} that aren't on GitHub, so it can't update. Push or drop them first.`,
        });
      }
      const commits = behind
        ? parseLog(await git(['log', `-${LISTED_COMMITS}`, '--format=%h%x09%s', `HEAD..${UPSTREAM}`]))
        : [];
      return set({ state: behind ? 'available' : 'current', behind, commits, message: '' });
    } catch (err) {
      return set({ state: 'error', behind: 0, commits: [], message: `Couldn't check for updates: ${err.message}` });
    }
  }

  // Applies the update. Resolves { ok: true, from } when the app should restart,
  // or { ok: false, message } when nothing was changed.
  async function installNow() {
    const checked = await checkNow();
    if (checked.state !== 'available') {
      return { ok: false, message: checked.state === 'current' ? 'Already up to date.' : checked.message };
    }

    try {
      if (await git(['status', '--porcelain', '--untracked-files=no'])) {
        return { ok: false, message: "This copy has uncommitted changes, so it can't update. Commit or stash them first." };
      }
      const from = await git(['rev-parse', 'HEAD']);
      const changed = (await git(['diff', '--name-only', 'HEAD', UPSTREAM])).split('\n');

      set({ state: 'installing', message: 'Updating…' });
      await git(['merge', '--ff-only', '--quiet', UPSTREAM]);

      if (PACKAGE_FILES.some((file) => changed.includes(file))) {
        set({ message: 'Installing packages…' });
        try {
          // --no-save keeps npm from rewriting package-lock.json, which would block the next update.
          await npm(['install', '--no-save', '--no-audit', '--no-fund']);
        } catch (err) {
          // Go back to the old code so it still matches the installed packages.
          await git(['reset', '--keep', from]);
          throw new Error(`npm install failed, so the update was undone. ${err.message}`);
        }
      }

      set({ state: 'restarting', message: 'Restarting…' });
      return { ok: true, from };
    } catch (err) {
      set({ state: 'available', message: '' });
      return { ok: false, message: `Update failed: ${err.message}` };
    }
  }

  return {
    status: () => status,
    check: () => serial(checkNow),
    install: () => serial(installNow),
  };
}

module.exports = { createUpdater };
