'use strict';

// Google's Antigravity CLI (agy), which writes notes with Gemini on the student's own
// Google plan. Claude Code and Codex come from npm, but Google doesn't publish agy
// there, so TNoteTaker downloads it the way Google's own installer does: the build for
// this computer from Google's storage, checked against its SHA-512 from Google's release
// manifest. Like the npm packages it's pinned to one version, and the app turns its
// self-updater off. If Google stops serving that version, it takes the one Google's
// installer would take now, checked the same way. The app never changes the student's
// PATH or shell (Google's installer does, with `agy install`).
//
// `npm install` gets it (scripts/get-agy.js, the postinstall script), and so does
// `npm run setup`. If neither could, the app downloads it when the student clicks
// Sign in on the Antigravity card. It lives in bin/antigravity-<version>/ in the app's
// folder, which git ignores.

const { execFile, spawnSync } = require('node:child_process');
const { createHash } = require('node:crypto');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { Readable, Transform } = require('node:stream');
const { pipeline } = require('node:stream/promises');

const VERSION = '1.5.32';
const BUILD = `${VERSION}-6473668667244544`;
// Where Google keeps every build. A manifest that points anywhere else isn't used.
const STORAGE = 'https://storage.googleapis.com/antigravity-public/antigravity-cli/';
const BASE_URL = `${STORAGE}${BUILD}`;
// Google's installer reads the current build from <MANIFESTS>/<manifest>.json.
const MANIFESTS = 'https://antigravity-cli-auto-updater-974169037036.us-central1.run.app/manifests';
// `file` and `sha512` are copied from those manifests. `size` (bytes) is what the app
// says a download will take. Electron runs only on glibc Linux, so the musl builds
// aren't here.
const BUILDS = {
  'win32-x64': {
    manifest: 'windows_amd64',
    file: 'windows-x64/cli_windows_x64.exe',
    size: 310732544,
    sha512: '4a5492fed2cf8ee1b1fd3918c8ea321652847832eacbe7140ae5a66f168303e5b9ed3da0383789e705b58c0048dd1f164839e26219a08e61e0c6670d16e3a3e9',
  },
  'win32-arm64': {
    manifest: 'windows_arm64',
    file: 'windows-arm/cli_windows_arm64.exe',
    size: 291925352,
    sha512: '0d7e18c84e965b38e6644856b315245d50f6f98c713ce5b951bfc21a4ea7a13580658351598da1b205d2c4b61deb1a4381c3970e73dcaadeacf2993c5714c93f',
  },
  'darwin-arm64': {
    manifest: 'darwin_arm64',
    file: 'darwin-arm/cli_mac_arm64.tar.gz',
    size: 102872311,
    sha512: 'deb377d78df310c2a03dfa93092bc56f20db4152a14d9eda9f81615334a2808f3869e27b4ddc63985dcabc23e88169f5b4a73db9aa26f9b93a3a3069dca09ec6',
  },
  'darwin-x64': {
    manifest: 'darwin_amd64',
    file: 'darwin-x64/cli_mac_x64.tar.gz',
    size: 110043302,
    sha512: '22b36c35b05a53ff6c1f5e3b9d078c9d8b868aba2d35130416baed8c66ec8d1105958cc2215453290f642bb080287da4a4858ba5ddcb94c114347c76b9212aa7',
  },
  'linux-x64': {
    manifest: 'linux_amd64',
    file: 'linux-x64/cli_linux_x64.tar.gz',
    size: 126349382,
    sha512: 'f6ad9a71eaedf44327e9923336b5997566d2c42a960871b7dc900b38fd6a8087b37f5d2a69d155ef885292c76de655cd70d0c4c29c9e0f5592bb7f6895125545',
  },
  'linux-arm64': {
    manifest: 'linux_arm64',
    file: 'linux-arm/cli_linux_arm64.tar.gz',
    size: 115834273,
    sha512: 'b70c88fcc428517080a2b3978b517a85bcbded6ce90d72feb7b377ee3561536fcb58a18e4a250cc853ca2ee06a338a592541c940ae51c905bf6beec41232ee16',
  },
};
// The program inside each .tar.gz.
const ARCHIVE_MEMBER = 'antigravity';

const BIN_DIR = path.join(__dirname, '..', 'bin');
// What every run of the downloaded agy gets: no updating itself, so it stays the
// version this file pins (agy reads only "true" here).
const ENV = { AGY_CLI_DISABLE_AUTO_UPDATE: 'true' };
// A download that gets nothing for this long has stalled.
const STALL_TIMEOUT = 60_000;

const exeName = (platform = process.platform) => (platform === 'win32' ? 'agy.exe' : 'agy');
const versionDir = (binDir, version) => path.join(binDir, `antigravity-${version}`);
// Finished downloads, and the ones still going (or cut short), which end in .part
// like the app's other downloads, so the installers skip them too.
const FINISHED = /^antigravity-(\d+)\.(\d+)\.(\d+)$/;
const UNFINISHED = /^antigravity-[\d.]+-(\d+)\.part$/;

// True for an Intel (x64) copy of Node or Electron running under Rosetta 2 on Apple silicon.
let rosetta = null;
function underRosetta() {
  if (rosetta === null) {
    rosetta =
      process.platform === 'darwin' &&
      process.arch === 'x64' &&
      spawnSync('sysctl', ['-n', 'sysctl.proc_translated'], { encoding: 'utf8' }).stdout?.trim() === '1';
  }
  return rosetta;
}

// The build this computer needs, as a key of BUILDS. Under Rosetta it's the Apple
// silicon build, as Google's installer picks (uname reports arm64 there).
function platformKey({ platform = process.platform, arch = process.arch, translated = underRosetta() } = {}) {
  return translated ? 'darwin-arm64' : `${platform}-${arch}`;
}

const buildFor = (key = platformKey()) => BUILDS[key] || null;

// The downloaded agy: this file's version, or else the newest one an earlier version
// of the app downloaded (a newer one may not have downloaded yet). null if there's none.
function findBundled(binDir = BIN_DIR) {
  const exe = exeName();
  const pinned = path.join(versionDir(binDir, VERSION), exe);
  if (isFile(pinned)) return pinned;
  let entries;
  try {
    entries = fs.readdirSync(binDir);
  } catch {
    return null;
  }
  const versions = entries
    .map((name) => FINISHED.exec(name))
    .filter(Boolean)
    .map((m) => ({ name: m[0], parts: m.slice(1).map(Number) }))
    .sort((a, b) => compareParts(b.parts, a.parts));
  for (const { name } of versions) {
    const bin = path.join(binDir, name, exe);
    if (isFile(bin)) return bin;
  }
  return null;
}

// An agy the student installed: on PATH, or where Google's installer puts it. The app
// uses it instead of a downloaded copy (src/ai.js says why), so the scripts skip the download.
function findInstalled() {
  const exe = exeName();
  const candidates = (process.env.PATH || '')
    .split(path.delimiter)
    .filter(Boolean)
    .map((dir) => path.join(dir, exe));
  if (process.platform === 'win32') {
    if (process.env.LOCALAPPDATA) {
      candidates.push(path.join(process.env.LOCALAPPDATA, 'agy', 'bin', exe), path.join(process.env.LOCALAPPDATA, 'Programs', 'antigravity-cli', exe));
    }
    candidates.push(path.join(os.homedir(), '.local', 'bin', exe));
  } else {
    candidates.push(
      path.join(os.homedir(), '.local', 'bin', exe),
      path.join(os.homedir(), '.antigravity', 'bin', exe),
      `/opt/homebrew/bin/${exe}`,
      `/usr/local/bin/${exe}`,
    );
  }
  return candidates.find(isFile) ?? null;
}

function compareParts(a, b) {
  for (let i = 0; i < a.length; i++) if (a[i] !== b[i]) return a[i] - b[i];
  return 0;
}

function isFile(file) {
  try {
    return fs.statSync(file).isFile();
  } catch {
    return false;
  }
}

// Makes sure this file's version is in binDir, downloading it if it isn't, and
// resolves with its path. If Google no longer has it, resolves with the path of the
// build Google's manifest names now (downloaded if need be). `onProgress({ received,
// total })` follows the download (total is 0 if the server didn't say). `signal` (an
// AbortSignal) stops it, and so does `timeout` (ms, none by default) or `stall` ms
// without any data. `build`, `url`, `manifestUrl` and `storage` swap in another
// download (tests only).
async function ensure({
  binDir = BIN_DIR,
  onProgress,
  signal,
  timeout,
  stall = STALL_TIMEOUT,
  build = buildFor(),
  url = build && `${BASE_URL}/${build.file}`,
  manifestUrl = build?.manifest && `${MANIFESTS}/${build.manifest}.json`,
  storage = STORAGE,
} = {}) {
  if (!build) throw new Error(`Google has no Antigravity CLI for this computer (${platformKey()}).`);
  const pinned = path.join(versionDir(binDir, VERSION), exeName());
  if (isFile(pinned)) return pinned;
  const deadline = timeout ? Date.now() + timeout : 0;
  const options = { binDir, onProgress, signal, deadline, stall };
  try {
    return await install({ ...options, version: VERSION, url, sha512: build.sha512 });
  } catch (err) {
    if (!err.gone || !manifestUrl) throw err;
  }
  const latest = await currentBuild(manifestUrl, build, storage, signal);
  const bin = path.join(versionDir(binDir, latest.version), exeName());
  if (isFile(bin)) return bin;
  return install({ ...options, ...latest });
}

// The build Google's installer would download now, from its manifest.
async function currentBuild(manifestUrl, build, storage, signal) {
  let manifest;
  try {
    const res = await fetch(manifestUrl, { signal: AbortSignal.any([signal, AbortSignal.timeout(30_000)].filter(Boolean)) });
    if (!res.ok) throw Object.assign(new Error(`Google's server answered ${res.status} for ${manifestUrl}`), { status: res.status });
    manifest = await res.json();
  } catch (err) {
    if (signal?.aborted) throw new Error('Stopped.');
    if (err.status) throw err;
    const why = err.name === 'TimeoutError' ? 'no answer in 30 s' : err.cause?.code || err.message;
    throw new Error(`Couldn’t read Google’s list of builds (${why}). Check your internet connection`);
  }
  const { version, url, sha512 } = manifest || {};
  // Checked as fetch will read it, so "../" or "%2e%2e" can't leave Google's folder.
  let parsed = null;
  try {
    parsed = new URL(url);
  } catch {
    // Not a URL.
  }
  const kind = (file) => (file.endsWith('.tar.gz') ? '.tar.gz' : path.extname(file));
  if (
    typeof version !== 'string' ||
    !/^\d+\.\d+\.\d+$/.test(version) ||
    !parsed?.href.startsWith(storage) ||
    // No query or fragment, not even a bare "?" or "#" (which leaves search and hash empty).
    parsed.href !== parsed.origin + parsed.pathname ||
    kind(parsed.pathname) !== kind(build.file) ||
    typeof sha512 !== 'string' ||
    !/^[0-9a-f]{128}$/i.test(sha512)
  ) {
    throw new Error(`Google no longer has version ${VERSION}, and its manifest (${manifestUrl}) doesn't name a build the app can use`);
  }
  return { version, url: parsed.href, sha512: sha512.toLowerCase() };
}

// Downloads one build into binDir/antigravity-<version>/ and resolves with the program's path.
async function install({ binDir, version, url, sha512, onProgress, signal, deadline, stall }) {
  const finalDir = versionDir(binDir, version);
  const bin = path.join(finalDir, exeName());
  await fs.promises.mkdir(binDir, { recursive: true });
  removeAbandoned(binDir);
  const part = path.join(binDir, `antigravity-${version}-${process.pid}.part`);
  await fs.promises.rm(part, { recursive: true, force: true });
  await fs.promises.mkdir(part);
  try {
    const payload = path.join(part, url.endsWith('.tar.gz') ? 'agy.tar.gz' : 'agy-download');
    const timeout = deadline ? Math.max(1, deadline - Date.now()) : 0;
    await download(url, payload, sha512, { onProgress, signal, timeout, stall });
    const exe = path.join(part, path.basename(bin));
    if (payload.endsWith('.tar.gz')) {
      await untar(payload, part, ARCHIVE_MEMBER, signal);
      await fs.promises.rename(path.join(part, ARCHIVE_MEMBER), exe);
      await fs.promises.rm(payload);
    } else {
      await fs.promises.rename(payload, exe);
    }
    if (process.platform !== 'win32') await fs.promises.chmod(exe, 0o755);
    await moveIntoPlace(exe, finalDir, bin);
  } finally {
    await fs.promises.rm(part, { recursive: true, force: true }).catch(() => {});
  }
  removeOtherVersions(binDir, version);
  return bin;
}

async function download(url, dest, sha512, { onProgress, signal, timeout, stall }) {
  const controller = new AbortController();
  let reason = null;
  const stop = (why) => {
    reason ??= why;
    controller.abort();
  };
  const onAbort = () => stop(new Error('Stopped.'));
  if (signal?.aborted) onAbort();
  signal?.addEventListener('abort', onAbort, { once: true });
  const deadline = timeout ? setTimeout(() => stop(new Error('it took too long')), timeout) : null;
  let stallTimer = null;
  const resetStall = () => {
    clearTimeout(stallTimer);
    stallTimer = setTimeout(() => stop(new Error(`nothing arrived for ${Math.round(stall / 1000)} s`)), stall);
  };
  try {
    resetStall();
    const res = await fetch(url, { signal: controller.signal });
    if (!res.ok) {
      // This version is gone from Google's storage.
      throw Object.assign(new Error(`Google's server answered ${res.status} for ${url}`), { gone: [403, 404, 410].includes(res.status) });
    }
    const total = Number(res.headers.get('content-length')) || 0;
    const hash = createHash('sha512');
    let received = 0;
    const meter = new Transform({
      transform(chunk, _encoding, callback) {
        resetStall();
        hash.update(chunk);
        received += chunk.length;
        onProgress?.({ received, total });
        callback(null, chunk);
      },
    });
    await pipeline(Readable.fromWeb(res.body), meter, fs.createWriteStream(dest), { signal: controller.signal });
    if (hash.digest('hex') !== sha512) throw new Error("the download doesn't match Google's checksum");
  } catch (err) {
    throw reason ?? reachError(err);
  } finally {
    clearTimeout(deadline);
    clearTimeout(stallTimer);
    signal?.removeEventListener('abort', onAbort);
  }
}

// fetch's own failures say only "fetch failed" or "terminated".
function reachError(err) {
  if (err?.name !== 'TypeError') return err;
  const why = err.cause?.code || err.cause?.message;
  const what = err.message === 'terminated' ? 'The connection to Google dropped' : 'Couldn’t reach Google';
  return new Error(`${what}${why ? ` (${why})` : ''}. Check your internet connection`);
}

// Unpacks one file from a .tar.gz with the system's tar (every Mac and Linux has one).
function untar(archive, dir, member, signal) {
  return new Promise((resolve, reject) => {
    execFile('tar', ['-xzf', path.basename(archive), member], { cwd: dir, signal }, (err, _stdout, stderr) => {
      if (err) reject(new Error(`Couldn't unpack the Antigravity CLI: ${String(stderr).trim() || err.message}`));
      else resolve();
    });
  });
}

// Moves a checked program into its version folder. Only the file moves and nothing is
// deleted, so a copy that's there is never missing, even for a moment. One that another
// download put there first (npm install and the app at once) stays, or is replaced in
// one step by the same file. A version folder that lost its program (antivirus took it,
// say) gets it back. Antivirus may still be reading a file that was just written, which
// makes renaming fail for a moment on Windows.
async function moveIntoPlace(exe, finalDir, bin) {
  await fs.promises.mkdir(finalDir, { recursive: true });
  for (let attempt = 1; ; attempt++) {
    if (isFile(bin)) return;
    try {
      return await fs.promises.rename(exe, bin);
    } catch (err) {
      if (isFile(bin)) return;
      if (attempt === 10 || !['EPERM', 'EBUSY', 'EACCES'].includes(err.code)) throw err;
      await new Promise((resolve) => setTimeout(resolve, 1000));
    }
  }
}

// Downloads cut short by a process that has ended (the app quit, npm install was stopped).
function removeAbandoned(binDir) {
  for (const name of safeList(binDir)) {
    const m = UNFINISHED.exec(name);
    if (m && !isRunning(Number(m[1]))) fs.rmSync(path.join(binDir, name), { recursive: true, force: true });
  }
}

// The other versions, once `version` is in. One that's running (Windows won't delete it) goes next time.
function removeOtherVersions(binDir, version) {
  for (const name of safeList(binDir)) {
    if (FINISHED.test(name) && name !== `antigravity-${version}`) {
      try {
        fs.rmSync(path.join(binDir, name), { recursive: true, force: true });
      } catch {
        // In use.
      }
    }
  }
}

function safeList(dir) {
  try {
    return fs.readdirSync(dir);
  } catch {
    return [];
  }
}

function isRunning(pid) {
  if (pid === process.pid) return true;
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    return err.code === 'EPERM';
  }
}

module.exports = { VERSION, BUILDS, BIN_DIR, ENV, exeName, platformKey, buildFor, findBundled, findInstalled, ensure, underRosetta };
