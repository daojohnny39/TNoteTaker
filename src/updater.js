'use strict';

// Self-update from GitHub. The app runs from a git clone and follows the branch
// that clone is on: main, or a test branch picked in Settings. An update is a
// fast-forward of that branch to its copy on GitHub, plus `npm install` when the
// packages changed (or the Antigravity CLI it downloads). main.js restarts the app afterwards.

const { execFile } = require('node:child_process');

const REMOTE = 'origin';
const DEFAULT_BRANCH = 'main';
const LISTED_COMMITS = 10;
// src/agy.js pins the Antigravity CLI that npm install downloads (scripts/get-agy.js).
const PACKAGE_FILES = ['package.json', 'package-lock.json', 'src/agy.js'];
const IS_WINDOWS = process.platform === 'win32';
const NPM_TIMEOUT = 10 * 60_000;

const remoteRef = (branch) => `refs/remotes/${REMOTE}/${branch}`;
// `+` lets the local copy follow a branch that was force-pushed on GitHub.
const fetchSpec = (branch) => `+refs/heads/${branch}:${remoteRef(branch)}`;
const isMissingRef = (err) => /couldn't find remote ref/i.test(err.message);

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
  let message = line?.replace(/^(npm (error|ERR!)|fatal:|error:)\s*/i, '');
  // git lists the files after a line like "...would be overwritten by checkout:".
  if (message?.endsWith(':')) {
    const files = lines.slice(lines.indexOf(line) + 1).filter((l) => !/^(please|aborting)\b/i.test(l));
    message = `${message} ${files.slice(0, 3).join(', ')}${files.length > 3 ? ', …' : ''}`;
  }
  return message;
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
//   installing   applying an update or switching branches (status.message says which step)
//   restarting   update applied, app about to restart
//   missing      the branch this copy is on isn't on GitHub (status.gone: it was deleted there)
//   error        last check failed (status.message)
//   unavailable  this copy can't self-update (status.message)
// status.branch is the branch updates come from ('' on a detached commit).
function createUpdater({ root, updatedFrom, switched, onChange }) {
  let status = { state: 'idle', version: null, branch: null, behind: 0, commits: [], message: '', gone: false, justUpdated: null };
  let queue = Promise.resolve();

  // Never let git open a sign-in prompt or browser window; fail instead.
  const git = (args, timeout = 30_000) =>
    run('git', args, { cwd: root, timeout, env: { GIT_TERMINAL_PROMPT: '0', GCM_INTERACTIVE: 'never' } });

  // `npm` is a .cmd script on Windows, which Node only runs through a shell. TNT_NPM_DEADLINE
  // tells the postinstall script (scripts/get-agy.js) when this gives up on npm.
  const npm = (args) =>
    run(IS_WINDOWS ? 'npm.cmd' : 'npm', args, {
      cwd: root,
      timeout: NPM_TIMEOUT,
      shell: IS_WINDOWS,
      env: { TNT_NPM_DEADLINE: String(Date.now() + NPM_TIMEOUT) },
    });

  function set(patch) {
    status = { ...status, ...patch };
    onChange(status);
    return status;
  }

  // Checks, installs and switches run one at a time.
  function serial(task) {
    const next = queue.then(task, task);
    queue = next.catch(() => {});
    return next;
  }

  // Returns { head, branch } if this folder is its own git clone, else null.
  // `branch` is '' on a detached commit.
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
    if (updatedFrom && !status.justUpdated) await describeUpdate(head, branch);
    return { head, branch };
  }

  // After a restart for an update or a branch switch: what changed since `updatedFrom`.
  async function describeUpdate(head, branch) {
    const justUpdated = { from: updatedFrom.slice(0, 7), to: head.slice(0, 7), branch, switched, count: 0, subjects: [] };
    try {
      const range = `${updatedFrom}..HEAD`;
      justUpdated.subjects = parseLog(await git(['log', `-${LISTED_COMMITS}`, '--format=%h%x09%s', range])).map((c) => c.subject);
      justUpdated.count = Number(await git(['rev-list', '--count', range]));
    } catch {
      // Only the summary is missing; the update itself is fine.
    }
    set({ justUpdated });
  }

  // The branch this copy follows isn't on GitHub: deleted there (usually after
  // merging it) or never pushed. Only a branch that had a GitHub upstream was deleted.
  async function missing(branch) {
    const gone = Boolean(await git(['config', '--get', `branch.${branch}.merge`]).catch(() => ''));
    const message = gone
      ? `The ${branch} branch was deleted from GitHub. Switch to another branch in Settings.`
      : `The ${branch} branch isn't on GitHub yet. Push it to get its updates here.`;
    return set({ state: 'missing', gone, behind: 0, commits: [], message });
  }

  async function checkNow() {
    try {
      const where = await locate();
      if (!where) return status;
      const { head, branch } = where;
      const version = head.slice(0, 7);
      if (!branch) {
        return set({
          state: 'unavailable',
          version,
          branch,
          behind: 0,
          commits: [],
          message: 'This copy is on a detached commit, not a branch. Pick a branch in Settings to get updates.',
        });
      }

      set({ state: 'checking', version, branch, message: '' });
      try {
        await git(['fetch', '--quiet', REMOTE, fetchSpec(branch)], 60_000);
      } catch (err) {
        if (isMissingRef(err)) return missing(branch);
        throw err;
      }

      const upstream = remoteRef(branch);
      const counts = await git(['rev-list', '--left-right', '--count', `${upstream}...HEAD`]);
      const [behind, ahead] = counts.split(/\s+/).map(Number);
      if (behind && ahead) {
        return set({
          state: 'error',
          behind: 0,
          commits: [],
          message: `This copy has ${ahead} commit(s) on ${branch} that aren't on GitHub, so it can't update. Push or drop them first.`,
        });
      }
      const commits = behind
        ? parseLog(await git(['log', `-${LISTED_COMMITS}`, '--format=%h%x09%s', `HEAD..${upstream}`]))
        : [];
      return set({ state: behind ? 'available' : 'current', behind, commits, message: '' });
    } catch (err) {
      return set({ state: 'error', behind: 0, commits: [], message: `Couldn't check for updates: ${err.message}` });
    }
  }

  // Message explaining why `action` can't run on a copy with uncommitted changes, or ''.
  async function uncommitted(action) {
    return (await git(['status', '--porcelain', '--untracked-files=no']))
      ? `This copy has uncommitted changes, so it can't ${action}. Commit or stash them first.`
      : '';
  }

  const changedFiles = async (to) => (await git(['diff', '--name-only', 'HEAD', to])).split('\n');

  // Runs npm install if the code that just went in changed the packages. If that
  // fails, `undo` goes back to the old code so it still matches the installed packages.
  async function installPackages(changed, undo, what) {
    if (!PACKAGE_FILES.some((file) => changed.includes(file))) return;
    set({ message: 'Installing packages…' });
    try {
      // --no-save keeps npm from rewriting package-lock.json, which would block the next update.
      await npm(['install', '--no-save', '--no-audit', '--no-fund']);
    } catch (err) {
      await undo();
      throw new Error(`npm install failed, so the ${what} was undone. ${err.message}`);
    }
  }

  // Applies the update. Resolves { ok: true, from } when the app should restart,
  // or { ok: false, message } when nothing was changed.
  async function installNow() {
    const checked = await checkNow();
    if (checked.state !== 'available') {
      return { ok: false, message: checked.state === 'current' ? 'Already up to date.' : checked.message };
    }

    const upstream = remoteRef(checked.branch);
    try {
      const blocked = await uncommitted('update');
      if (blocked) return { ok: false, message: blocked };
      const from = await git(['rev-parse', 'HEAD']);
      const changed = await changedFiles(upstream);

      set({ state: 'installing', message: 'Updating…' });
      // Ignored files (the model, whisper builds) are only on this machine; never overwrite them.
      await git(['merge', '--ff-only', '--no-overwrite-ignore', '--quiet', upstream]);
      await installPackages(changed, () => git(['reset', '--keep', from]), 'update');

      set({ state: 'restarting', message: 'Restarting…' });
      return { ok: true, from };
    } catch (err) {
      set({ state: 'available', message: '' });
      return { ok: false, message: `Update failed: ${err.message}` };
    }
  }

  // The branches on GitHub for Settings: main first, then newest first.
  // Resolves { current, branches: [{ name, sha, date, subject }], message }.
  async function branchesNow() {
    const where = await locate();
    if (!where) return { current: null, branches: [], message: status.message };

    let message = '';
    try {
      await git(['fetch', '--quiet', '--prune', REMOTE, fetchSpec('*')], 60_000);
    } catch (err) {
      message = `Couldn't reach GitHub, so this list may be out of date. ${err.message}`;
    }
    const format = '%(refname:lstrip=3)%09%(objectname:short)%09%(committerdate:relative)%09%(contents:subject)';
    const refs = await git(['for-each-ref', '--sort=-committerdate', `--format=${format}`, `refs/remotes/${REMOTE}/`]);
    const branches = refs
      .split('\n')
      .filter(Boolean)
      .map((line) => {
        const [name, sha, date, ...subject] = line.split('\t');
        return { name, sha, date, subject: subject.join('\t') };
      })
      .filter((b) => b.name !== 'HEAD')
      .sort((a, b) => (b.name === DEFAULT_BRANCH) - (a.name === DEFAULT_BRANCH));
    return { current: where.branch, branches, message };
  }

  // Moves this copy to another branch from GitHub; updates then follow that branch.
  // Resolves like installNow.
  async function switchNow(target) {
    // Real branch names never start with "-", so this can't be read as a git option.
    if (typeof target !== 'string' || !target || target.startsWith('-')) return { ok: false, message: 'Pick a branch first.' };
    const where = await locate();
    if (!where) return { ok: false, message: status.message };
    if (target === where.branch) return { ok: false, message: `Already on ${target}.` };

    // Busy from the start, so the fetch below already shows as switching.
    set({ state: 'installing', message: `Switching to ${target}…` });
    let result;
    try {
      result = await switchCode(target, where);
    } catch (err) {
      result = { ok: false, message: `Couldn't switch to ${target}: ${err.message}` };
    }
    if (result.ok) set({ state: 'restarting', message: 'Restarting…' });
    else await checkNow();
    return result;
  }

  async function switchCode(target, where) {
    const upstream = remoteRef(target);
    const local = `refs/heads/${target}`;
    const blocked = await uncommitted('switch branches');
    if (blocked) return { ok: false, message: blocked };
    try {
      await git(['fetch', '--quiet', REMOTE, fetchSpec(target)], 60_000);
    } catch (err) {
      if (isMissingRef(err)) return { ok: false, message: `The ${target} branch isn't on GitHub anymore.` };
      throw err;
    }

    // An earlier switch may have left a local copy of this branch. Moving it to
    // GitHub's version must not throw away commits that only exist here.
    if (await git(['rev-parse', '--verify', '--quiet', local]).catch(() => '')) {
      const unpushed = Number(await git(['rev-list', '--count', `${upstream}..${local}`]));
      if (unpushed) {
        return {
          ok: false,
          message: `This copy's ${target} branch has ${unpushed} commit(s) that aren't on GitHub, so it can't switch to it. Push or drop them first.`,
        };
      }
    }

    const changed = await changedFiles(upstream);
    // Creates or moves the local branch to GitHub's version. Ignored files (the
    // model, whisper builds) are only on this machine; never overwrite them.
    await git(['checkout', '--quiet', '--no-overwrite-ignore', '-B', target, upstream]);
    // Track it explicitly: git only infers this for clones that fetch every branch,
    // and missing() relies on it to tell a deleted branch from an unpushed one.
    await git(['config', `branch.${target}.remote`, REMOTE]);
    await git(['config', `branch.${target}.merge`, `refs/heads/${target}`]);
    await installPackages(changed, () => git(['checkout', '--quiet', where.branch || where.head]), 'switch');
    return { ok: true, from: where.head };
  }

  return {
    status: () => status,
    check: () => serial(checkNow),
    install: () => serial(installNow),
    branches: () => serial(branchesNow),
    switchTo: (branch) => serial(() => switchNow(branch)),
  };
}

module.exports = { createUpdater };
