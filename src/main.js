'use strict';

// Electron main process: runs whisper-server (whisper.cpp) in the background and
// forwards audio chunks from the window to it. A second background process
// (voice-worker.js) makes voice prints, so the window can tell speakers apart.
// account.js signs in to the TNoteTaker account, which devices.js uses to find
// the student's other computers, so one can run Whisper for another. ai.js signs
// in to the Claude and ChatGPT accounts that write the notes, and notes requests
// stream their answers back to the window (renderer/notes.js draws them).

const {
  app,
  BrowserWindow,
  clipboard,
  desktopCapturer,
  dialog,
  ipcMain,
  nativeTheme,
  powerSaveBlocker,
  safeStorage,
  session,
  shell,
  systemPreferences,
  utilityProcess,
} = require('electron');
const { spawn } = require('node:child_process');
const crypto = require('node:crypto');
const fs = require('node:fs');
const net = require('node:net');
const os = require('node:os');
const path = require('node:path');
const { createAccount } = require('./account');
const { createAi } = require('./ai');
const { createAudioLoopback } = require('./audio-loopback');
const { SYSTEM_PROMPT: NOTES_SYSTEM_PROMPT } = require('./renderer/notes-core');
const { passWithoutLoops } = require('./renderer/loops');
const { createDevices } = require('./devices');
const { createLibrary } = require('./library');
const { mergeStoragePrefs, storageKeyFor } = require('./storage-keys');
const {
  SHARE_POLICIES,
  createStorageBackend,
  createRemoteStore,
  createStorageServer,
  suggestServerUrl,
  decodeClassInvite,
  decodeClaimLink,
  probeCertificate,
  urlIdentity,
} = require('./storage');
const { loadOrMakeCertificate, cleanFingerprint } = require('./tls');
const { connectionSecurity, openNetworkStatus } = require('./network');
const { AFTER_PID, appEnv, macAppBundle, openNewCopy, restartArgs, waitForExit } = require('./relaunch');
const { collectSpecs } = require('./specs');
const { createUpdater } = require('./updater');
const { encodeWav, WavWriter } = require('./wav');

const ROOT = path.join(__dirname, '..');
const MODEL_FILE = 'ggml-large-v3-turbo-q5_0.bin';
const MODEL_LABEL = 'large-v3-turbo (q5_0)';
const LANGUAGE = 'en';
const SAMPLE_RATE = 16000;
const MAX_CHUNK_SECONDS = 60;
const VOICE_MODEL_FILE = 'nemo_en_titanet_small.onnx';
const VOICE_MODEL_LABEL = 'TitaNet small';
// A print takes well under a second. A worker that takes longer is stuck: it's
// stopped, and every voice is kept from then on, rather than stalling each pass.
const VOICE_PRINT_TIMEOUT = 5_000;
// whisper.cpp runs best on physical cores; most CPUs expose 2 threads per core.
const THREADS = Math.max(1, Math.min(8, Math.floor(os.availableParallelism() / 2)));
const UPDATE_CHECK_EVERY = 60_000;
// Switching back to the window checks again, at most this often.
const FOCUS_CHECK_GAP = 15_000;
// Window background before the page paints; matches --bg in styles.css.
const WINDOW_BACKGROUND = { light: '#f5f4f0', dark: '#121211' };
// Height of the top bar (.topbar in styles.css). On macOS the window has no
// title bar, and the traffic lights sit in the top bar instead.
const TOP_BAR_HEIGHT = 52;
const THEMES = ['system', 'light', 'dark'];
const MAX_SAVE_CHARS = 50_000_000;
const NOTES_PROVIDERS = ['claude', 'openai', 'antigravity'];
const NOTE_FONTS = ['playpen', 'shantell', 'inter', 'opendyslexic'];
const STORAGE_MODES = ['none', 'folder', 'remote'];
const DEFAULT_STORAGE_PORT = 47832;
const DEFAULT_FRIEND_PORT = 47833;
const NOTES_TIMEOUT = 90_000;
const MAX_NOTES_PROMPT = 40_000;

// `npm start -- --file lecture.mp3 [--mute]` transcribes a recording as if it were live.
const startupFile = argValue('--file');
const startupMuted = process.argv.includes('--mute');
// Set by the app itself when it restarts after an update or a branch switch.
const updatedFrom = argValue('--updated-from');
const switched = process.argv.includes('--switched');
// The Mac app starts its restarted copy while it's still shutting down (see
// relaunch.js). This copy waits until the old one is gone, so the two never use
// the data folder at the same time.
waitForExit(Number(argValue(AFTER_PID)));

// A second copy on one computer (for trying out offloading) needs its own data
// folder, so it gets its own sign-in and device id: TNT_USER_DATA=<folder>.
if (process.env.TNT_USER_DATA) app.setPath('userData', path.resolve(process.env.TNT_USER_DATA));
// When one computer runs Whisper for another, the two connect directly over
// WebRTC (renderer/remote.js). Chromium hides this computer's own addresses
// behind mDNS names, which only resolve on the same network; with them, the
// other computer can also connect through a VPN such as Tailscale. Only the
// account's own computers ever see them.
app.commandLine.appendSwitch('disable-features', 'WebRtcHideLocalIpsWithMdns');

let win = null;
let server = null; // { proc, port }
let voiceWorker = null; // { proc, pending: Map<id, { resolve, reject, timer }>, nextId }
let prefs = null; // loaded once the app is ready
let ai = null; // AI accounts, created once the app is ready
let account = null; // the TNoteTaker account, created once the app is ready
let devices = null; // the account's other computers, created once the app is ready
let library = null; // saved lectures, created once the app is ready
let storageServer = null; // built-in long-term storage HTTP host
let storageHostState = { enabled: false, running: false, url: '', port: DEFAULT_STORAGE_PORT, error: '' };
let friendServer = null; // lightweight direct friend & shared-class host (no personal drive shared)
let friendHostState = { enabled: false, running: false, url: '', port: DEFAULT_FRIEND_PORT, error: '' };
// The address and certificate each host last ran with, to ask the library to sync
// when one starts or moves (see refreshForHost).
const hostRefreshed = { storage: '', friend: '' };
let servingBlocker = null; // keeps this computer awake while it runs Whisper for another
let relaunchArgs = null; // the Mac app's restart after an update, opened in will-quit
let status = {
  state: 'starting',
  message: 'Loading model…',
  model: MODEL_LABEL,
  backend: null,
  threads: THREADS,
  // Voice prints: 'starting', 'ready', 'missing' (model not downloaded) or 'error'.
  voice: { state: 'starting', model: VOICE_MODEL_LABEL, message: 'Loading the voice model…' },
};

function argValue(flag) {
  const i = process.argv.indexOf(flag);
  return i !== -1 ? process.argv[i + 1] : undefined;
}

function send(channel, payload) {
  if (win && !win.isDestroyed()) win.webContents.send(channel, payload);
}

function setStatus(patch) {
  status = { ...status, ...patch };
  send('whisper:status', status);
  // The account's other computers see whether this one can run Whisper for them.
  devices?.update({ engine: { state: status.state, backend: status.backend || '' } });
}

const updater = createUpdater({ root: ROOT, updatedFrom, switched, onChange: (update) => send('update:status', update) });
let lastUpdateCheck = 0;
let lastLibraryCheck = 0;
const LIBRARY_CHECK_GAP = 60_000;

function checkForUpdates() {
  lastUpdateCheck = Date.now();
  return updater.check();
}

// Restarts with the same command line, minus the flags that only make sense once.
// The Mac app opens its new copy once this one has shut down (in will-quit).
function restartAfterUpdate(from, { switchedBranch = false } = {}) {
  const args = restartArgs(process.argv.slice(1), from, { switched: switchedBranch });
  if (macAppBundle()) relaunchArgs = args;
  else app.relaunch({ args });
  app.quit();
}

// Opens the Mac app's restarted copy through Launch Services. If that fails,
// app.relaunch() is still better than not coming back at all.
function openRestartedCopy(args) {
  const env = appEnv(process.env, app.getPath('userData'));
  if (!openNewCopy(macAppBundle(), args, { env })) app.relaunch({ args });
}

async function installUpdate() {
  const result = await updater.install();
  if (result.ok) restartAfterUpdate(result.from);
  return result;
}

async function switchBranch(branch) {
  const result = await updater.switchTo(branch);
  if (result.ok) restartAfterUpdate(result.from, { switchedBranch: true });
  return result;
}

// Preferences from Settings, kept in the user-data folder (not the git clone).
const prefsFile = () => path.join(app.getPath('userData'), 'preferences.json');

// Keeps only known keys with valid values.
function cleanPrefs(input) {
  const out = {};
  if (!input || typeof input !== 'object') return out;
  if (THEMES.includes(input.theme)) out.theme = input.theme;
  if (typeof input.showStats === 'boolean') out.showStats = input.showStats;
  if (typeof input.micId === 'string' && input.micId.length <= 512) out.micId = input.micId;
  if (typeof input.captureAudioOut === 'boolean') out.captureAudioOut = input.captureAudioOut;
  if (typeof input.audioOutId === 'string' && input.audioOutId.length <= 512) out.audioOutId = input.audioOutId;
  if (typeof input.filterVoices === 'boolean') out.filterVoices = input.filterVoices;
  // Which computer runs Whisper: '' for this one, or another computer's device id.
  if (typeof input.engineDevice === 'string' && /^([0-9a-f-]{36})?$/.test(input.engineDevice)) out.engineDevice = input.engineDevice;
  // Its name, to show while it's offline.
  if (typeof input.engineDeviceName === 'string') out.engineDeviceName = input.engineDeviceName.slice(0, 80);
  if (typeof input.shareEngine === 'boolean') out.shareEngine = input.shareEngine;
  // Settings show every technical detail, not just the simple view.
  if (typeof input.advancedSettings === 'boolean') out.advancedSettings = input.advancedSettings;
  // Notes: on or off, and which AI account writes them ('' for whichever is signed in).
  if (typeof input.notesEnabled === 'boolean') out.notesEnabled = input.notesEnabled;
  if (input.notesProvider === '' || NOTES_PROVIDERS.includes(input.notesProvider)) out.notesProvider = input.notesProvider;
  // The transcript column next to the notes: shown or not, and how wide.
  if (typeof input.transcriptOpen === 'boolean') out.transcriptOpen = input.transcriptOpen;
  if (Number.isFinite(input.transcriptWidth)) out.transcriptWidth = Math.round(Math.min(640, Math.max(240, input.transcriptWidth)));
  // The font notes are written in.
  if (NOTE_FONTS.includes(input.noteFont)) out.noteFont = input.noteFont;
  // Prefer an available GPU compute device automatically when recording away from a desk.
  if (typeof input.preferRemoteGpu === 'boolean') out.preferRemoteGpu = input.preferRemoteGpu;
  // Friendly name shown on lectures shared with classmates.
  if (typeof input.displayName === 'string') out.displayName = input.displayName.slice(0, 60);
  // Long-term storage target: none (account only), mounted NAS/folder, or remote storage server.
  if (STORAGE_MODES.includes(input.storageMode)) out.storageMode = input.storageMode;
  if (typeof input.storageFolder === 'string' && input.storageFolder.length <= 1024) out.storageFolder = input.storageFolder.trim();
  if (typeof input.storageUrl === 'string' && input.storageUrl.length <= 512) out.storageUrl = input.storageUrl.trim().replace(/\/+$/, '');
  if (typeof input.storageKey === 'string' && input.storageKey.length <= 256) out.storageKey = input.storageKey.trim();
  // The URL the key was given for (set by setPrefs, never by the window).
  if (typeof input.storageKeyUrl === 'string' && input.storageKeyUrl.length <= 512) out.storageKeyUrl = input.storageKeyUrl.trim();
  if (typeof input.storageAutoOff === 'boolean') out.storageAutoOff = input.storageAutoOff;
  // The server this computer last put in each account's profile (user id → url).
  if (input.publishedServer && typeof input.publishedServer === 'object' && !Array.isArray(input.publishedServer)) {
    const published = {};
    for (const [id, url] of Object.entries(input.publishedServer).slice(0, 20)) {
      if (/^[0-9a-f-]{36}$/i.test(id) && typeof url === 'string' && url.length <= 300) published[id] = url;
    }
    out.publishedServer = published;
  }
  // Certificate fingerprints of servers with a certificate they made themselves
  // (origin → SHA-256, see tls.js): the app takes no other certificate from them.
  if (input.serverPins && typeof input.serverPins === 'object' && !Array.isArray(input.serverPins)) {
    const pins = {};
    for (const [origin, fp] of Object.entries(input.serverPins).slice(0, 50)) {
      const clean = cleanFingerprint(fp);
      if (clean && /^https:\/\/[^/\s]{1,300}$/i.test(origin)) pins[origin] = clean;
    }
    out.serverPins = pins;
  }
  // Built-in storage server host settings (for a home desktop / NAS-attached machine).
  if (typeof input.storageHostEnabled === 'boolean') out.storageHostEnabled = input.storageHostEnabled;
  if (Number.isFinite(Number(input.storageHostPort))) {
    const port = Math.round(Number(input.storageHostPort));
    if (port >= 1024 && port <= 65535) out.storageHostPort = port;
  }
  if (typeof input.storageHostDir === 'string' && input.storageHostDir.length <= 1024) out.storageHostDir = input.storageHostDir.trim();
  if (typeof input.storageHostKey === 'string' && input.storageHostKey.length <= 256) out.storageHostKey = input.storageHostKey.trim();
  if (typeof input.storageHostSecret === 'string' && input.storageHostSecret.length <= 256) out.storageHostSecret = input.storageHostSecret.trim();
  if (SHARE_POLICIES.includes(input.storageSharePolicy)) out.storageSharePolicy = input.storageSharePolicy;
  // Lightweight direct friend host (connects with friends without sharing any personal drive).
  if (typeof input.friendHostEnabled === 'boolean') out.friendHostEnabled = input.friendHostEnabled;
  if (Number.isFinite(Number(input.friendHostPort))) {
    const port = Math.round(Number(input.friendHostPort));
    if (port >= 1024 && port <= 65535) out.friendHostPort = port;
  }
  if (typeof input.friendHostKey === 'string' && input.friendHostKey.length <= 256) out.friendHostKey = input.friendHostKey.trim();
  if (typeof input.friendHostSecret === 'string' && input.friendHostSecret.length <= 256) out.friendHostSecret = input.friendHostSecret.trim();
  if (typeof input.serverClientId === 'string' && /^[a-zA-Z0-9._-]{8,120}$/.test(input.serverClientId)) {
    out.serverClientId = input.serverClientId;
  }
  // Saved custom update branches starred in Settings → Updates.
  if (Array.isArray(input.starredBranches)) {
    const clean = [];
    for (const raw of input.starredBranches) {
      if (typeof raw !== 'string') continue;
      const name = raw.trim().slice(0, 120);
      if (!name || name.startsWith('-') || /\s/.test(name) || ['main', 'nightly', 'release-nightly'].includes(name)) continue;
      if (!clean.includes(name)) clean.push(name);
      if (clean.length >= 20) break;
    }
    out.starredBranches = clean;
  }
  return out;
}

function loadPrefs() {
  const defaults = {
    theme: 'system',
    showStats: false,
    micId: '',
    captureAudioOut: false,
    audioOutId: '',
    filterVoices: true,
    engineDevice: '',
    engineDeviceName: '',
    shareEngine: true,
    preferRemoteGpu: false,
    advancedSettings: false,
    notesEnabled: true,
    notesProvider: '',
    transcriptOpen: true,
    transcriptWidth: 380,
    noteFont: 'playpen',
    displayName: '',
    storageMode: 'none',
    storageFolder: '',
    storageUrl: '',
    storageKey: '',
    storageKeyUrl: '',
    storageHostEnabled: false,
    storageHostPort: DEFAULT_STORAGE_PORT,
    storageHostDir: '',
    storageHostKey: '',
    storageHostSecret: '',
    storageSharePolicy: 'shared-classes',
    friendHostEnabled: false,
    friendHostPort: DEFAULT_FRIEND_PORT,
    friendHostKey: '',
    friendHostSecret: '',
    starredBranches: [],
    serverPins: {},
  };
  try {
    const saved = cleanPrefs(JSON.parse(fs.readFileSync(prefsFile(), 'utf8')));
    // Performance stats show only with Advanced settings on, so whoever turned them
    // on before that switch existed keeps seeing them.
    if (saved.advancedSettings === undefined && saved.showStats) saved.advancedSettings = true;
    // Saved before keys were tied to a URL: the key is for the URL saved with it.
    if (saved.storageKey && saved.storageKeyUrl === undefined) saved.storageKeyUrl = saved.storageUrl || '';
    return { ...defaults, ...saved };
  } catch {
    return defaults;
  }
}

const windowBackground = () => WINDOW_BACKGROUND[nativeTheme.shouldUseDarkColors ? 'dark' : 'light'];

// The theme goes through nativeTheme, so the page's prefers-color-scheme, the
// window background and native dialogs all agree.
function applyTheme() {
  nativeTheme.themeSource = prefs.theme;
  if (win && !win.isDestroyed()) win.setBackgroundColor(windowBackground());
}

function writePrefsFile() {
  try {
    fs.mkdirSync(path.dirname(prefsFile()), { recursive: true });
    fs.writeFileSync(prefsFile(), JSON.stringify(prefs, null, 2));
  } catch (err) {
    console.error(`Couldn't save preferences: ${err.message}`);
  }
}

function resolveAuthorName() {
  const explicit = String(prefs?.displayName || '').trim();
  if (explicit) return explicit;
  // Classmates see this name, so it's never made from the email address.
  const metaName = account?.status()?.user?.name;
  if (typeof metaName === 'string' && metaName.trim()) return metaName.trim().slice(0, 60);
  return 'Classmate';
}

// The remote server this computer uses as its owner (the one the account claimed),
// shown to the account's other computers. A friend's server isn't listed.
// The certificate fingerprint to insist on for `url` ('' for http, or for a
// certificate from an authority the computer trusts): one you confirmed, or one
// that came from somewhere already trusted (your account's claimed server, this
// computer's own servers).
function originOf(url) {
  try {
    return new URL(String(url || '')).origin;
  } catch {
    return '';
  }
}

function pinFor(url) {
  const origin = originOf(url);
  if (!origin.startsWith('https:')) return '';
  const claimed = account?.claimedServer?.();
  if (prefs?.serverPins?.[origin]) return prefs.serverPins[origin];
  if (claimed?.pin && originOf(claimed.url) === origin) return claimed.pin;
  if (storageServer && originOf(storageHostState.url) === origin) return storageServer.fingerprint();
  if (friendServer && originOf(friendHostState.url) === origin) return friendServer.fingerprint();
  // (A friend's fingerprint is used for that friend's server only, in friendStore():
  // anyone can put any address in their profile.)
  return '';
}

// Remembers a fingerprint the user confirmed (or one from a claim link).
function trustPin(url, pin) {
  const clean = cleanFingerprint(pin);
  const origin = originOf(url);
  if (!clean || !origin.startsWith('https:')) return;
  if (prefs.serverPins?.[origin] === clean) return;
  prefs = { ...prefs, serverPins: { ...(prefs.serverPins || {}), [origin]: clean } };
  writePrefsFile();
}

let friendList = []; // the account's friends, as account.friends() last said
let afterStorageChange = null; // tells friends' computers where this account's server is now

function ownedServerUrl() {
  const claimed = account?.claimedServer?.();
  if (!prefs || prefs.storageMode !== 'remote' || !prefs.storageUrl || !claimed?.key) return '';
  return claimed.url === prefs.storageUrl && claimed.key === storageKey() ? prefs.storageUrl : '';
}

function activeHostRoot() {
  return prefs.storageHostDir || prefs.storageFolder || path.join(app.getPath('userData'), 'storage-host');
}

// The signed-in account a built-in server belongs to, and the stand-in id a server
// started before sign-in was given, whose classes that account takes over.
function hostOwner() {
  const uid = account?.status()?.user?.id;
  return { claimedBy: uid || '', ownerName: uid ? resolveAuthorName() : '', adoptFrom: [prefs?.serverClientId].filter(Boolean) };
}

function currentOwnerId() {
  const uid = account?.status()?.user?.id || prefs?.serverClientId;
  if (uid) return uid;
  if (!prefs) return '';
  prefs.serverClientId = crypto.randomUUID();
  writePrefsFile();
  return prefs.serverClientId;
}

function sharedClassAllowList(classes = library?.status()?.classes || []) {
  return classes.map((c) => c.shareId || (c.publishedDir ? c.id : '')).filter(Boolean);
}

// This computer's own server, as others reach it: https, on its LAN or Tailscale address.
const hostUrl = (port) => suggestServerUrl(port).replace(/^http:/, 'https:');

function storageHostSnapshot() {
  const allowedShareIds = new Set(sharedClassAllowList());
  return {
    ...storageHostState,
    enabled: Boolean(prefs?.storageHostEnabled),
    port: prefs?.storageHostPort || DEFAULT_STORAGE_PORT,
    rootDir: prefs ? activeHostRoot() : '',
    ownerKey: prefs?.storageHostKey || '',
    secret: prefs?.storageHostSecret || '',
    sharePolicy: prefs?.storageSharePolicy || 'shared-classes',
    pin: storageServer?.fingerprint() || '',
    allowedShareIds,
  };
}

function friendRelayRoot() {
  return path.join(app.getPath('userData'), 'friends-relay');
}

function friendHostSnapshot() {
  return {
    ...friendHostState,
    enabled: Boolean(prefs?.friendHostEnabled && !prefs?.storageHostEnabled),
    port: prefs?.friendHostPort || DEFAULT_FRIEND_PORT,
    rootDir: friendRelayRoot(),
    ownerKey: prefs?.friendHostKey || '',
    secret: prefs?.friendHostSecret || '',
    sharePolicy: 'shared-classes',
    pin: friendServer?.fingerprint() || '',
    allowedShareIds: new Set(sharedClassAllowList()),
  };
}

function activeShareHostSnapshot() {
  if (prefs?.storageHostEnabled) return storageHostSnapshot();
  if (prefs?.friendHostEnabled) return friendHostSnapshot();
  return storageHostSnapshot();
}

// The library publishes your class names to the host that's running (see
// syncExternalStorage in library.js), so it syncs again when a host starts, or comes
// back on a new address or certificate; not on every settings change.
function refreshForHost(which, snap) {
  const key = snap.running ? `${snap.url}|${snap.pin}` : '';
  if (key && key !== hostRefreshed[which]) {
    library?.refresh?.();
    afterStorageChange?.();
  }
  hostRefreshed[which] = key;
}

async function syncStorageHost() {
  if (!prefs) return storageHostSnapshot();
  if (!prefs.storageHostEnabled) {
    if (storageServer) {
      await storageServer.close().catch(() => {});
      storageServer = null;
    }
    storageHostState = { enabled: false, running: false, url: '', port: prefs.storageHostPort, error: '' };
    hostRefreshed.storage = '';
    send('storage:host-status', storageHostSnapshot());
    return storageHostSnapshot();
  }
  let generated = false;
  if (!prefs.storageHostKey) {
    prefs.storageHostKey = crypto.randomBytes(18).toString('base64url');
    generated = true;
  }
  if (!prefs.storageHostSecret) {
    prefs.storageHostSecret = crypto.randomBytes(24).toString('base64url');
    generated = true;
  }
  if (generated) writePrefsFile();

  const rootDir = activeHostRoot();
  const allowedShareIds = sharedClassAllowList();
  const currentPort = storageServer?.address()?.port;

  if (storageServer && currentPort !== prefs.storageHostPort) {
    await storageServer.close().catch(() => {});
    storageServer = null;
  }
  try {
    fs.mkdirSync(rootDir, { recursive: true });
    if (!storageServer) {
      storageServer = createStorageServer({
        rootDir,
        // Keys and tokens stay with the app, out of a folder classmates may mount.
        stateDir: path.join(app.getPath('userData'), 'storage-host-state'),
        // https only, on a certificate made the first time (kept with the keys).
        tls: loadOrMakeCertificate(path.join(app.getPath('userData'), 'storage-host-state')),
        httpsOnly: true,
        claimedBy: currentOwnerId(),
        ownerName: resolveAuthorName(),
        ownerKey: prefs.storageHostKey,
        secret: prefs.storageHostSecret,
        sharePolicy: prefs.storageSharePolicy,
        allowedShareIds,
      });
      // Saved state names who owned it last; it's the signed-in account's now.
      storageServer.updateConfig(hostOwner());
      const addr = await storageServer.listen(prefs.storageHostPort, '0.0.0.0');
      storageHostState = {
        enabled: true,
        running: true,
        url: hostUrl(addr.port),
        port: addr.port,
        error: '',
      };
    } else {
      storageServer.updateConfig({
        rootDir,
        ...hostOwner(),
        ownerKey: prefs.storageHostKey,
        secret: prefs.storageHostSecret,
        sharePolicy: prefs.storageSharePolicy,
        allowedShareIds,
      });
      storageHostState = {
        ...storageHostState,
        enabled: true,
        running: true,
        url: hostUrl(currentPort || prefs.storageHostPort),
        port: currentPort || prefs.storageHostPort,
        error: '',
      };
    }
  } catch (err) {
    storageHostState = { enabled: true, running: false, url: '', port: prefs.storageHostPort, error: err.message };
  }
  const snap = storageHostSnapshot();
  send('storage:host-status', snap);
  refreshForHost('storage', snap);
  return snap;
}

async function syncFriendHost() {
  if (!prefs) return friendHostSnapshot();
  if (!prefs.friendHostEnabled || prefs.storageHostEnabled) {
    if (friendServer) {
      await friendServer.close().catch(() => {});
      friendServer = null;
    }
    friendHostState = { enabled: Boolean(prefs.friendHostEnabled), running: false, url: '', port: prefs.friendHostPort, error: '' };
    hostRefreshed.friend = '';
    return friendHostSnapshot();
  }
  let generated = false;
  if (!prefs.friendHostKey) {
    prefs.friendHostKey = crypto.randomBytes(18).toString('base64url');
    generated = true;
  }
  if (!prefs.friendHostSecret) {
    prefs.friendHostSecret = crypto.randomBytes(24).toString('base64url');
    generated = true;
  }
  if (generated) writePrefsFile();

  const rootDir = friendRelayRoot();
  const allowedShareIds = sharedClassAllowList();
  try {
    fs.mkdirSync(rootDir, { recursive: true });
    if (!friendServer) {
      friendServer = createStorageServer({
        rootDir,
        tls: loadOrMakeCertificate(rootDir),
        httpsOnly: true,
        claimedBy: currentOwnerId(),
        ownerName: resolveAuthorName(),
        ownerKey: prefs.friendHostKey,
        secret: prefs.friendHostSecret,
        sharePolicy: 'shared-classes',
        allowFriendSharedClasses: true,
        allowFriendPersonalBackups: false,
        requireJoinApproval: true,
        allowedShareIds,
      });
      // Saved state names who owned it last; it's the signed-in account's now.
      friendServer.updateConfig(hostOwner());
      let addr;
      try {
        addr = await friendServer.listen(prefs.friendHostPort, '0.0.0.0');
      } catch (err) {
        if (err.code !== 'EADDRINUSE') throw err;
        addr = await friendServer.listen(0, '0.0.0.0');
      }
      friendHostState = {
        enabled: true,
        running: true,
        url: hostUrl(addr.port),
        port: addr.port,
        error: '',
      };
    } else {
      const currentPort = friendServer.address()?.port || prefs.friendHostPort;
      friendServer.updateConfig({
        rootDir,
        ...hostOwner(),
        ownerKey: prefs.friendHostKey,
        secret: prefs.friendHostSecret,
        sharePolicy: 'shared-classes',
        allowedShareIds,
      });
      friendHostState = {
        enabled: true,
        running: true,
        url: hostUrl(currentPort),
        port: currentPort,
        error: '',
      };
    }
  } catch (err) {
    friendHostState = { enabled: true, running: false, url: '', port: prefs.friendHostPort, error: err.message };
  }
  const snap = friendHostSnapshot();
  refreshForHost('friend', snap);
  return snap;
}

// The storage key, only while the URL is the one it was given for (storage-keys.js).
function storageKey(p = prefs) {
  return storageKeyFor(p);
}

async function setPrefs(patch, { bindKey = false } = {}) {
  const prevStorage = prefs
    ? `${prefs.storageMode}|${prefs.storageFolder}|${prefs.storageUrl}|${storageKey()}|${prefs.storageHostEnabled}|${prefs.storageHostDir}|${prefs.friendHostEnabled}`
    : '';
  const before = prefs;
  prefs = mergeStoragePrefs(prefs, cleanPrefs(patch), { bindKey });
  // "Account cloud sync only" picked by the user: the account's server isn't
  // connected again behind the user's back (see maybeAutoConnectClaimedServer).
  if (before && patch?.storageMode !== undefined && prefs.storageMode !== before.storageMode) {
    prefs.storageAutoOff = prefs.storageMode === 'none';
  }
  applyTheme();
  devices?.update({ sharing: prefs.shareEngine, claimedServerUrl: ownedServerUrl() });
  writePrefsFile();
  await Promise.all([syncStorageHost(), syncFriendHost()]);
  const nextStorage = `${prefs.storageMode}|${prefs.storageFolder}|${prefs.storageUrl}|${storageKey()}|${prefs.storageHostEnabled}|${prefs.storageHostDir}|${prefs.friendHostEnabled}`;
  if (nextStorage !== prevStorage) {
    library?.refresh();
    afterStorageChange?.();
  }
  return prefs;
}

// Notes: each request goes to the AI account that writes notes, and its answer
// streams back to the window as 'notes:text' events while it's written.
const notesRequests = new Map(); // request id → AbortController

async function writeNotes({ id, prompt } = {}) {
  if (!Number.isSafeInteger(id) || notesRequests.has(id)) throw new Error('Bad notes request.');
  if (typeof prompt !== 'string' || !prompt || prompt.length > MAX_NOTES_PROMPT) throw new Error('Bad notes request.');
  const provider = ai.notesAccount(prefs.notesProvider);
  if (!provider) throw new Error('Sign in to Claude or ChatGPT in Settings to have notes written.');
  const abort = new AbortController();
  notesRequests.set(id, abort);
  try {
    return await ai.complete(provider, {
      system: NOTES_SYSTEM_PROMPT,
      prompt,
      timeout: NOTES_TIMEOUT,
      signal: abort.signal,
      onText: (text) => send('notes:text', { id, text }),
    });
  } finally {
    notesRequests.delete(id);
  }
}

function cancelNotes(id) {
  notesRequests.get(id)?.abort();
}

// Asks where to save a file, starting in Documents. Returns the path, or null if
// the user cancelled.
async function askSavePath({ title, name, fallback, filters }) {
  const base = (typeof name === 'string' ? name : '').replace(/[\\/:*?"<>|\x00-\x1f]+/g, '-').trim().slice(0, 120) || fallback;
  let folder;
  try {
    folder = app.getPath('documents');
  } catch {
    folder = os.homedir();
  }
  const options = { title, defaultPath: path.join(folder, `${base}.${filters[0].extensions[0]}`), filters };
  const { canceled, filePath } = await (win && !win.isDestroyed() ? dialog.showSaveDialog(win, options) : dialog.showSaveDialog(options));
  return canceled || !filePath ? null : filePath;
}

// Asks where to save the transcript, then writes it as UTF-8 text.
async function saveTranscript({ text, name } = {}) {
  if (typeof text !== 'string' || !text) return { ok: false, message: 'There is no transcript to save yet.' };
  if (text.length > MAX_SAVE_CHARS) return { ok: false, message: 'The transcript is too long to save.' };
  const filePath = await askSavePath({
    title: 'Save transcript',
    name,
    fallback: 'Transcript',
    filters: [
      { name: 'Text', extensions: ['txt'] },
      { name: 'Markdown', extensions: ['md'] },
    ],
  });
  if (!filePath) return { ok: false, canceled: true };
  try {
    await fs.promises.writeFile(filePath, text.endsWith('\n') ? text : `${text}\n`, 'utf8');
  } catch (err) {
    return { ok: false, message: err.message };
  }
  return { ok: true, name: path.basename(filePath) };
}

// Saves the notes page as a standalone HTML file.
async function saveNotes({ html, name } = {}) {
  if (typeof html !== 'string' || !html) return { ok: false, message: 'There are no notes to save yet.' };
  if (html.length > MAX_SAVE_CHARS) return { ok: false, message: 'The notes are too long to save.' };
  const filePath = await askSavePath({ title: 'Save notes', name, fallback: 'Notes', filters: [{ name: 'Web page', extensions: ['html'] }] });
  if (!filePath) return { ok: false, canceled: true };
  try {
    await fs.promises.writeFile(filePath, html, 'utf8');
  } catch (err) {
    return { ok: false, message: err.message };
  }
  return { ok: true, name: path.basename(filePath) };
}

// Font files from renderer/fonts, by name, for embedding in saved notes.
async function noteFonts(files) {
  const dir = path.join(__dirname, 'renderer', 'fonts');
  const out = {};
  const names = Array.isArray(files) ? files.filter((f) => typeof f === 'string' && /^[A-Za-z0-9-]+\.(woff2|ttf)$/.test(f)).slice(0, 12) : [];
  for (const file of names) {
    try {
      out[file] = (await fs.promises.readFile(path.join(dir, file))).toString('base64');
    } catch {
      // Saved notes fall back to the reader's own fonts.
    }
  }
  return out;
}

// Opens a transcript (.txt) the student dropped or picked, as text.
async function readTextFile(filePath) {
  const stat = await fs.promises.stat(filePath);
  if (stat.size > 20 * 1024 * 1024) throw new Error('That file is too big to be a transcript.');
  return fs.promises.readFile(filePath, 'utf8');
}

// Saving the recording. It can run to hundreds of MB, more than one message
// should carry, so the window sends it a block at a time: begin (asks where, and
// says how many samples), write each block, then finish (or abort).
const recordingSaves = new Map(); // id → WavWriter
let nextRecordingSave = 1;

async function beginRecordingSave({ name, samples } = {}) {
  if (!Number.isSafeInteger(samples) || samples <= 0) return { ok: false, message: 'There is no recording to save yet.' };
  const filePath = await askSavePath({
    title: 'Save recording',
    name,
    fallback: 'Recording',
    filters: [{ name: 'WAV audio', extensions: ['wav'] }],
  });
  if (!filePath) return { ok: false, canceled: true };
  let writer;
  try {
    writer = await WavWriter.create(filePath, samples);
  } catch (err) {
    return { ok: false, message: err.message };
  }
  const id = nextRecordingSave++;
  recordingSaves.set(id, writer);
  return { ok: true, id };
}

function recordingSave(id) {
  const writer = recordingSaves.get(id);
  if (!writer) throw new Error('That save already ended.');
  return writer;
}

async function writeRecording({ id, pcm } = {}) {
  const writer = recordingSave(id);
  try {
    await writer.write(pcm);
  } catch (err) {
    recordingSaves.delete(id);
    await writer.abort();
    throw err;
  }
}

async function finishRecordingSave(id) {
  const writer = recordingSave(id);
  recordingSaves.delete(id);
  try {
    await writer.finish();
  } catch (err) {
    return { ok: false, message: err.message };
  }
  return { ok: true, name: path.basename(writer.filePath) };
}

async function abortRecordingSave(id) {
  const writer = recordingSaves.get(id);
  recordingSaves.delete(id);
  if (writer) await writer.abort();
}

function findServerBinary() {
  const manifest = path.join(ROOT, 'bin', 'whisper.json');
  if (fs.existsSync(manifest)) {
    const { server: relPath, build } = JSON.parse(fs.readFileSync(manifest, 'utf8'));
    // Relative to bin/ for the Windows builds; absolute for a system install (e.g. Homebrew).
    const binPath = path.resolve(ROOT, 'bin', relPath);
    if (fs.existsSync(binPath)) return { binPath, build };
  }
  // Fall back to PATH, e.g. `brew install whisper-cpp` on macOS.
  const exe = process.platform === 'win32' ? 'whisper-server.exe' : 'whisper-server';
  for (const dir of (process.env.PATH || '').split(path.delimiter)) {
    const binPath = dir && path.join(dir, exe);
    if (binPath && fs.existsSync(binPath)) return { binPath, build: 'system' };
  }
  return null;
}

// whisper.cpp logs which compute backend it loaded; show that in the UI.
function detectBackend(log) {
  if (/CUDA\d|ggml_cuda_init: found [1-9]/.test(log)) return 'NVIDIA GPU (CUDA)';
  if (/using Metal|ggml_metal_(device_)?init/.test(log)) return 'Apple GPU (Metal)';
  if (/using Vulkan|ggml_vulkan: Found [1-9]/.test(log)) return 'GPU (Vulkan)';
  return `CPU, ${THREADS} threads`;
}

function freePort() {
  return new Promise((resolve, reject) => {
    const probe = net.createServer();
    probe.unref();
    probe.on('error', reject);
    probe.listen(0, '127.0.0.1', () => {
      const { port } = probe.address();
      probe.close(() => resolve(port));
    });
  });
}

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

async function startServer() {
  const bin = findServerBinary();
  const modelPath = path.join(ROOT, 'models', MODEL_FILE);
  if (!bin) {
    setStatus({ state: 'error', message: 'whisper-server not found. Run `npm run setup`.' });
    return;
  }
  if (!fs.existsSync(modelPath)) {
    setStatus({ state: 'error', message: `Model missing (models/${MODEL_FILE}). Run \`npm run setup\`.` });
    return;
  }

  const port = await freePort();
  const cwd = path.dirname(bin.binPath);
  const args = [
    // On Windows, whisper-server can't open a path with letters outside the Windows code
    // page (a copy under C:\Users\Đào). From its own folder, the model's path is plain.
    '-m', process.platform === 'win32' ? path.relative(cwd, modelPath) : modelPath,
    '--host', '127.0.0.1',
    '--port', String(port),
    '-t', String(THREADS),
    '-l', LANGUAGE,
    '-fa',
  ];
  const proc = spawn(bin.binPath, args, { cwd, windowsHide: true });
  server = { proc, port };

  let log = '';
  const collect = (chunk) => {
    log = (log + chunk.toString()).slice(-50_000);
  };
  proc.stdout.on('data', collect);
  proc.stderr.on('data', collect);
  proc.on('error', (err) => {
    if (server?.proc === proc) server = null;
    setStatus({ state: 'error', message: `Couldn't start whisper-server: ${err.message}` });
  });
  proc.on('exit', (code) => {
    if (server?.proc !== proc) return;
    server = null;
    console.error(log.slice(-3000));
    setStatus({ state: 'error', message: `whisper-server stopped (exit code ${code}).` });
  });

  const deadline = Date.now() + 180_000;
  while (server?.proc === proc && Date.now() < deadline) {
    try {
      const res = await fetch(`http://127.0.0.1:${port}/health`);
      if (res.ok) {
        const backend = detectBackend(log);
        setStatus({ state: 'ready', message: 'Ready', backend });
        publishSpecs(backend, log);
        return;
      }
    } catch {
      // Not listening yet.
    }
    await sleep(250);
  }
  if (server?.proc === proc) {
    setStatus({ state: 'error', message: 'whisper-server took too long to load the model.' });
  }
}

// Tells the account's other computers what hardware runs Whisper here, so they
// can tell whether it's fast enough for them (specs.js).
function publishSpecs(backend, log) {
  collectSpecs({ backend, log })
    .then((specs) => devices?.update({ specs }))
    .catch((err) => console.error(`Couldn't read this computer's specs: ${err.message}`));
}

// Keeps this computer from sleeping while it runs Whisper for another.
function setServing(names) {
  const list = Array.isArray(names) ? names.filter((name) => typeof name === 'string').map((name) => name.slice(0, 80)).slice(0, 8) : [];
  devices?.update({ serving: list });
  if (list.length && servingBlocker === null) servingBlocker = powerSaveBlocker.start('prevent-app-suspension');
  else if (!list.length && servingBlocker !== null) {
    powerSaveBlocker.stop(servingBlocker);
    servingBlocker = null;
  }
}

function focusWindow() {
  if (!win || win.isDestroyed()) return;
  if (win.isMinimized()) win.restore();
  win.show();
  win.focus();
  if (process.platform === 'darwin') app.focus({ steal: true });
}

async function transcribe({ pcm, prompt, final }) {
  if (!server || status.state !== 'ready') throw new Error('whisper-server is not ready.');
  if (!(pcm instanceof Int16Array) || pcm.length === 0 || pcm.length > SAMPLE_RATE * MAX_CHUNK_SECONDS) {
    throw new Error('Invalid audio chunk.');
  }

  const audio = new Blob([encodeWav(pcm)], { type: 'audio/wav' });
  const started = performance.now();
  // Whisper sometimes gets stuck repeating itself; renderer/loops.js keeps that out of the transcript.
  const run = (context, retries) => inference(audio, context, retries);
  const { text, looped } = await passWithoutLoops(run, typeof prompt === 'string' ? prompt : '', Boolean(final));
  return { text, ms: Math.round(performance.now() - started), looped };
}

async function inference(audio, prompt, retries) {
  if (!server) throw new Error('whisper-server is not ready.');
  const form = new FormData();
  form.append('file', audio, 'chunk.wav');
  form.append('response_format', 'json');
  form.append('language', LANGUAGE);
  form.append('prompt', prompt);
  form.append('temperature', '0');
  form.append('temperature_inc', retries ? '0.2' : '0');
  form.append('suppress_non_speech', 'true');

  const res = await fetch(`http://127.0.0.1:${server.port}/inference`, { method: 'POST', body: form });
  const body = await res.text();
  if (!res.ok) throw new Error(`whisper-server error ${res.status}: ${body.slice(0, 200)}`);
  return JSON.parse(body).text ?? '';
}

function setVoice(patch) {
  setStatus({ voice: { ...status.voice, ...patch } });
}

// Stops a voice worker for good: fails what it still owes and reports why.
function stopVoiceWorker(worker, message) {
  for (const request of worker.pending.values()) {
    clearTimeout(request.timer);
    request.reject(new Error(message));
  }
  worker.pending.clear();
  if (voiceWorker !== worker) return;
  voiceWorker = null;
  worker.proc.kill();
  setVoice({ state: 'error', message });
}

// Voice prints come from a utility process, so a crash in its native code (ONNX
// Runtime) can't take the app down. Without it, the window keeps every voice.
function startVoiceWorker() {
  const modelPath = path.join(ROOT, 'models', VOICE_MODEL_FILE);
  if (!fs.existsSync(modelPath)) {
    setVoice({ state: 'missing', message: `Voice model missing (models/${VOICE_MODEL_FILE}). Run \`npm run setup\`.` });
    return;
  }
  const proc = utilityProcess.fork(path.join(__dirname, 'voice-worker.js'), [modelPath], {
    serviceName: 'TNoteTaker voices',
    stdio: 'pipe',
  });
  const worker = { proc, pending: new Map(), nextId: 1 };
  voiceWorker = worker;

  let log = '';
  const collect = (chunk) => {
    log = (log + chunk.toString()).slice(-5_000);
  };
  proc.stdout?.on('data', collect);
  proc.stderr?.on('data', collect);

  proc.on('message', (message) => {
    if (message?.type === 'ready') {
      setVoice({ state: 'ready', message: 'Ready' });
    } else if (message?.type === 'error') {
      stopVoiceWorker(worker, `The voice model didn't load: ${message.message}`);
    } else if (worker.pending.has(message?.id)) {
      const request = worker.pending.get(message.id);
      worker.pending.delete(message.id);
      clearTimeout(request.timer);
      if (message.error) request.reject(new Error(message.error));
      else request.resolve(message.embedding);
    }
  });
  proc.on('exit', (code) => {
    if (voiceWorker === worker && log.trim()) console.error(log.slice(-2000));
    const message = status.voice.state === 'error' ? status.voice.message : `The voice model stopped (exit code ${code}).`;
    stopVoiceWorker(worker, message);
  });
}

// A voice print (speaker embedding) for a stretch of speech, or null while the
// voice model isn't running.
function voicePrint(pcm) {
  if (!(pcm instanceof Int16Array) || pcm.length === 0 || pcm.length > SAMPLE_RATE * MAX_CHUNK_SECONDS) {
    throw new Error('Invalid audio chunk.');
  }
  const worker = voiceWorker;
  if (!worker || status.voice.state !== 'ready') return null;
  const id = worker.nextId++;
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => stopVoiceWorker(worker, 'The voice model stopped responding.'), VOICE_PRINT_TIMEOUT);
    worker.pending.set(id, { resolve, reject, timer });
    worker.proc.postMessage({ id, pcm });
  });
}

async function readStartupFile() {
  if (!startupFile) return null;
  const filePath = path.resolve(startupFile);
  // A transcript opens as text; anything else plays as a recording.
  if (/\.txt$/i.test(filePath)) return { name: path.basename(filePath), text: await readTextFile(filePath) };
  return { name: path.basename(filePath), data: await fs.promises.readFile(filePath), muted: startupMuted };
}

function createWindow() {
  win = new BrowserWindow({
    width: 1200,
    height: 780,
    minWidth: 560,
    minHeight: 420,
    title: 'TNoteTaker',
    backgroundColor: windowBackground(),
    autoHideMenuBar: true,
    ...(process.platform === 'darwin' && {
      titleBarStyle: 'hidden',
      // Centers the traffic lights in the top bar, and gives the page
      // env(titlebar-area-x): where the lights end.
      titleBarOverlay: { height: TOP_BAR_HEIGHT },
      // 20 px in from the left, like the top bar's content on Windows.
      trafficLightPosition: { x: 20, y: 19 },
    }),
    webPreferences: {
      preload: path.join(__dirname, 'preload.js'),
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: true,
      autoplayPolicy: 'no-user-gesture-required',
    },
  });
  win.webContents.setWindowOpenHandler(() => ({ action: 'deny' }));
  win.webContents.on('will-navigate', (event) => event.preventDefault());
  // A page that crashes or gets killed leaves a blank window with nothing to
  // click. Load it again, but not over and over if it keeps crashing.
  const page = win.webContents;
  let reloadedAt = 0;
  page.on('did-start-loading', () => audioLoopback?.stop());
  page.on('render-process-gone', (_event, { reason }) => {
    audioLoopback?.stop();
    if (reason === 'clean-exit' || page.isDestroyed() || Date.now() - reloadedAt < 30_000) return;
    reloadedAt = Date.now();
    page.reload();
  });
  win.on('focus', () => {
    if (Date.now() - lastUpdateCheck > FOCUS_CHECK_GAP) checkForUpdates();
    // Lectures saved on another computer meanwhile; at most once a minute.
    if (Date.now() - lastLibraryCheck > LIBRARY_CHECK_GAP) {
      lastLibraryCheck = Date.now();
      library?.refresh();
    }
  });
  win.loadFile(path.join(__dirname, 'renderer', 'index.html'));
}

let audioLoopback = null;
let allowDisplayLoopback = false;
let displayLoopbackTimer = null;

function armDisplayLoopback(enabled) {
  clearTimeout(displayLoopbackTimer);
  displayLoopbackTimer = null;
  allowDisplayLoopback = Boolean(enabled);
  if (allowDisplayLoopback) {
    displayLoopbackTimer = setTimeout(() => {
      allowDisplayLoopback = false;
    }, 10_000);
    displayLoopbackTimer.unref?.();
  }
}

app.whenReady().then(() => {
  // The window only needs microphone access (for lecture capture), sanitized
  // clipboard writes (for renderer Copy fallbacks), and display-capture only
  // during our own audio-out loopback start request.
  const allowedPermissions = new Set(['media', 'clipboard-sanitized-write']);
  session.defaultSession.setPermissionRequestHandler((_wc, permission, callback) => {
    if (permission === 'display-capture') return callback(allowDisplayLoopback);
    if (!allowedPermissions.has(permission)) callback(false);
    else if (permission === 'media' && process.platform === 'darwin') {
      systemPreferences.askForMediaAccess('microphone').then(callback, () => callback(false));
    } else callback(true);
  });
  session.defaultSession.setPermissionCheckHandler((_wc, permission) => (
    permission === 'display-capture' ? allowDisplayLoopback : allowedPermissions.has(permission)
  ));
  session.defaultSession.setDisplayMediaRequestHandler(async (_request, callback) => {
    if (!allowDisplayLoopback) return callback(null);
    armDisplayLoopback(false);
    try {
      // (No thumbnails: only the screen's audio is kept.)
      const sources = await desktopCapturer.getSources({ types: ['screen'], thumbnailSize: { width: 0, height: 0 } });
      if (!sources.length) return callback(null);
      callback({ video: sources[0], audio: 'loopback' });
    } catch {
      callback(null);
    }
  });

  audioLoopback = createAudioLoopback({
    onData: (pcm) => send('audio:loopback-data', pcm),
    onError: (message) => send('audio:loopback-error', message),
  });
  ipcMain.handle('audio:outputs', () => audioLoopback.listOutputs());
  ipcMain.handle('audio:start-loopback', async (_event, { deviceId = '' } = {}) => {
    const res = await audioLoopback.start(String(deviceId || ''));
    // (A start that a newer one replaced leaves that one's state alone.)
    if (!res?.cancelled) armDisplayLoopback(res?.ok && res.mode === 'display');
    return res;
  });
  ipcMain.handle('audio:stop-loopback', (_event, { session } = {}) => {
    // Only the capture the page means: a late stop for an older one leaves a newer one running.
    if (audioLoopback.stop(Number.isInteger(session) ? session : undefined)) armDisplayLoopback(false);
    return { ok: true };
  });

  ipcMain.handle('whisper:status', () => status);
  ipcMain.handle('whisper:transcribe', (_event, request) => transcribe(request));
  ipcMain.handle('voice:print', (_event, pcm) => voicePrint(pcm));
  ipcMain.handle('app:startup-file', () => readStartupFile());
  ipcMain.handle('app:copy-text', async (_event, text) => {
    const str = String(text ?? '');
    if (!str) return { ok: false, message: 'Nothing to copy' };
    await Promise.resolve(clipboard.writeText(str));
    return { ok: true };
  });
  ipcMain.handle('update:status', () => updater.status());
  ipcMain.handle('update:check', () => checkForUpdates());
  ipcMain.handle('update:install', () => installUpdate());
  ipcMain.handle('update:branches', () => updater.branches());
  ipcMain.handle('update:switch', (_event, branch) => switchBranch(branch));
  ipcMain.handle('prefs:get', () => prefs);
  ipcMain.handle('prefs:set', (_event, patch) => setPrefs(patch));
  ipcMain.handle('transcript:save', (_event, request) => saveTranscript(request));
  ipcMain.handle('recording:begin-save', (_event, request) => beginRecordingSave(request));
  ipcMain.handle('recording:write', (_event, request) => writeRecording(request));
  ipcMain.handle('recording:finish-save', (_event, id) => finishRecordingSave(id));
  ipcMain.handle('recording:abort-save', (_event, id) => abortRecordingSave(id));
  ipcMain.handle('ai:status', () => ai.status());
  ipcMain.handle('ai:refresh', () => ai.refreshAll());
  ipcMain.handle('ai:sign-in', (_event, id, method) => ai.signIn(id, method));
  ipcMain.handle('ai:cancel-sign-in', (_event, id) => ai.cancelSignIn(id));
  ipcMain.handle('ai:open-sign-in-page', (_event, id) => ai.openSignInPage(id));
  ipcMain.handle('ai:submit-code', (_event, id, code) => ai.submitCode(id, code));
  ipcMain.handle('ai:sign-out', (_event, id) => ai.signOut(id));
  ipcMain.handle('ai:test', (_event, id) => ai.test(id));
  ipcMain.handle('notes:write', (_event, request) => writeNotes(request));
  ipcMain.handle('notes:cancel', (_event, id) => cancelNotes(id));
  ipcMain.handle('notes:save', (_event, request) => saveNotes(request));
  ipcMain.handle('notes:fonts', (_event, files) => noteFonts(files));
  ipcMain.handle('account:status', () => account.status());
  ipcMain.handle('account:google', () => account.signInWithGoogle());
  ipcMain.handle('account:reopen', () => account.reopenGooglePage());
  ipcMain.handle('account:cancel', () => account.cancel());
  ipcMain.handle('account:sign-in', (_event, { email, password } = {}) => account.signIn(email, password));
  ipcMain.handle('account:sign-up', (_event, { email, password } = {}) => account.signUp(email, password));
  ipcMain.handle('account:reset', (_event, email) => account.resetPassword(email));
  ipcMain.handle('account:new-password', (_event, password) => account.setNewPassword(password));
  ipcMain.handle('account:skip-new-password', () => account.skipNewPassword());
  ipcMain.handle('account:sign-out', () => account.signOut());
  ipcMain.handle('devices:status', () => devices.status());
  ipcMain.handle('devices:signal', (_event, message) => devices.signal(message));
  ipcMain.handle('devices:serving', (_event, names) => setServing(names));
  ipcMain.handle('library:status', () => library.status());
  ipcMain.handle('library:refresh', () => library.refresh());
  ipcMain.handle('library:save', (_event, request) => library.save(request));
  ipcMain.handle('library:open', (_event, id) => library.open(id));
  ipcMain.handle('library:adopted', (_event, { id, version } = {}) => library.adopted(id, version));
  ipcMain.handle('library:rename', (_event, { id, title } = {}) => library.rename(id, title));
  ipcMain.handle('library:delete', (_event, id) => library.remove(id));
  ipcMain.handle('library:move', (_event, { ids, classId } = {}) => library.move(ids, classId));
  ipcMain.handle('library:add-class', (_event, info) => library.addClass(info));
  ipcMain.handle('library:change-class', (_event, { id, changes } = {}) => library.changeClass(id, changes));
  ipcMain.handle('library:delete-class', (_event, id) => library.removeClass(id));
  ipcMain.handle('library:share-class', (_event, id) => library.shareClass(id));
  ipcMain.handle('library:class-invite', (_event, id) => library.getClassInvite(id));
  ipcMain.handle('library:join-class', (_event, invite) => library.joinSharedClass(invite));
  ipcMain.handle('library:unlink-class', (_event, id) => library.unlinkSharedClass(id));
  ipcMain.handle('library:set-primary', (_event, { id, siblings } = {}) => library.setPreferredPrimary(id, siblings));
  ipcMain.handle('storage:pick-folder', async () => {
    const res = await dialog.showOpenDialog(win || undefined, {
      title: 'Choose NAS or Long-Term Storage Folder',
      properties: ['openDirectory', 'createDirectory'],
    });
    if (res.canceled || !res.filePaths?.[0]) return { ok: false };
    return { ok: true, path: res.filePaths[0] };
  });
  // --- storage servers --------------------------------------------------------------

  // A certificate that isn't trusted (yet), as the window shows it: the fingerprint
  // to check against the one the server shows, and the address it's for.
  const certProblem = (err, url = '') => (err?.code === 'TNT_UNTRUSTED_CERT' || err?.code === 'TNT_CERT_MISMATCH'
    ? {
      ok: false,
      needsTrust: err.code === 'TNT_UNTRUSTED_CERT',
      mismatch: err.code === 'TNT_CERT_MISMATCH',
      fingerprint: err.fingerprint || '',
      url,
      message: err.message,
    }
    : null);

  ipcMain.handle('storage:test', async (_event, draft) => {
    const merged = draft && typeof draft === 'object' ? mergeStoragePrefs(prefs, cleanPrefs(draft)) : prefs;
    const candidate = { ...merged, storageKey: storageKey(merged), storagePin: pinFor(merged.storageUrl) };
    if (candidate.storageMode === 'none') return { ok: true, mode: 'none', message: 'Account cloud sync only.' };
    try {
      const backend = createStorageBackend(candidate);
      if (!backend) return { ok: false, message: 'Enter a NAS folder path or remote server URL first.' };
      const result = await backend.testConnection();
      if (result.mode === 'remote' && result.role === 'owner') return { ok: true, ...result, ...(await adoptOwnedServer(candidate, result)) };
      return { ok: true, ...result };
    } catch (err) {
      if (err.status === 426) {
        return { ok: false, upgrade: true, message: 'This server only takes secure connections. Use Make it secure, or its https:// address.' };
      }
      return certProblem(err, candidate.storageUrl) || { ok: false, message: err.message || 'Could not connect to storage target.' };
    }
  });

  // The user compared a server's fingerprint with the one the server shows, and
  // they match: that certificate is trusted for that address from now on.
  ipcMain.handle('storage:trust-server', (_event, { url, fingerprint } = {}) => {
    const clean = cleanFingerprint(fingerprint);
    if (!clean || !originOf(url).startsWith('https:')) return { ok: false, message: 'That isn’t a fingerprint for an https address.' };
    trustPin(url, clean);
    library?.refresh();
    return { ok: true };
  });

  // A server you typed the owner key for (another computer's "Host storage server",
  // say) becomes this account's server, so lectures back up there, unless the
  // account already has a different one. Only for a key you gave, never a session
  // from signing in to a friend's server.
  async function adoptOwnedServer(candidate, result) {
    const url = String(candidate.storageUrl || '').replace(/\/+$/, '');
    const key = candidate.storageKey;
    const claimed = account?.claimedServer?.();
    if (!claimed || !url || !key || key.startsWith('tnt-ses:') || prefs.storageUrl !== url || storageKey() !== key) return {};
    // The account's own server at a new address (moved, or a name for it): it follows.
    if (claimed.url && claimed.url !== url && claimed.key !== key) {
      return { note: `Connected as owner. Lectures back up to ${claimed.name || claimed.url}, the server your account claimed.` };
    }
    const pin = pinFor(url);
    if (claimed.url === url && claimed.key === key && claimed.pin === pin) return {};
    const saved = await account.setClaimedServer({ url, name: result.serverName || '', key, pin });
    if (!saved?.ok) return {};
    devices?.update({ claimedServerUrl: ownedServerUrl() });
    library?.refresh();
    publishProfile().catch(() => {});
    syncFriendsToServers({ force: true }).catch(() => {});
    return { note: 'Connected as owner. Your lectures back up here, from all your computers.' };
  }

  ipcMain.handle('storage:host-status', () => storageHostSnapshot());
  ipcMain.handle('storage:regenerate-key', async () => {
    prefs.storageHostKey = crypto.randomBytes(18).toString('base64url');
    writePrefsFile();
    await syncStorageHost();
    return storageHostSnapshot();
  });

  function activeRemoteClient(overrideUrl = '') {
    const url = String(overrideUrl || '').trim().replace(/\/+$/, '')
      || (prefs.storageMode === 'remote' && prefs.storageUrl)
      || (prefs.storageHostEnabled && storageHostState.url)
      || (prefs.friendHostEnabled && friendHostState.url)
      || '';
    if (!url) return null;
    let token = '';
    if (overrideUrl) {
      if (overrideUrl === prefs.storageUrl) token = storageKey();
      else if (prefs.storageHostEnabled && overrideUrl === storageHostState.url) token = prefs.storageHostKey || '';
      else if (prefs.friendHostEnabled && overrideUrl === friendHostState.url) token = prefs.friendHostKey || '';
    } else {
      token = (prefs.storageMode === 'remote' && prefs.storageUrl ? storageKey() : '')
        || (prefs.storageHostEnabled ? prefs.storageHostKey : '')
        || (prefs.friendHostEnabled ? prefs.friendHostKey : '');
    }
    return createRemoteStore(url, { token, pin: pinFor(url) });
  }

  function serverUserId() {
    return currentOwnerId();
  }

  // This account's claimed server is kept in its user_metadata, owner key, name and
  // certificate fingerprint, so its other computers connect without asking the
  // server. The Supabase sign-in token never goes to a storage server.
  function claimedKeyFor(url) {
    const claimed = account?.claimedServer?.();
    return claimed?.key && claimed.url === url ? claimed.key : '';
  }

  async function tryAccountOwnerUnlock(targetUrl) {
    const clean = String(targetUrl || '').trim().replace(/\/+$/, '');
    const key = claimedKeyFor(clean);
    if (!clean || !key) return null;
    try {
      const res = await createRemoteStore(clean, { token: key, pin: pinFor(clean) }).getServerConfig();
      if (res?.role !== 'owner') return null;
      if (prefs.storageMode !== 'remote' || prefs.storageUrl !== clean || storageKey() !== key) {
        await setPrefs({ storageMode: 'remote', storageUrl: clean, storageKey: key }, { bindKey: true });
        send('prefs:updated', prefs);
      }
      return { ok: true, ownerKey: key, config: res.config, storage: res.storage };
    } catch {
      return null; // offline, or the key was changed on the server
    }
  }

  // Keeps the account's record of its claimed server up to date (its name, or the
  // key, for a server claimed before keys were kept there). Only for the URL the
  // account already names: a server saying "you're the owner" isn't proof, and the
  // account's other computers back up everything to the server named here.
  // `config` is what the server said with this computer's key, as its owner.
  async function rememberOwnedServer(config) {
    const claimed = account?.claimedServer?.();
    const key = storageKey();
    if (!claimed || prefs.storageMode !== 'remote' || !prefs.storageUrl || !key) return;
    if (claimed.url !== prefs.storageUrl || (claimed.key && claimed.key !== key)) return;
    const name = config?.serverName || '';
    if (claimed.key === key && (!name || claimed.name === name)) return;
    await account.setClaimedServer({ url: prefs.storageUrl, name, key, pin: pinFor(prefs.storageUrl) });
    devices?.update({ claimedServerUrl: ownedServerUrl() });
  }

  let autoUnlockBusy = false;
  let ownerChecked = ''; // the url|key already checked for rememberOwnedServer()
  async function maybeAutoConnectClaimedServer() {
    if (!prefs || autoUnlockBusy) return;
    const claimed = account?.claimedServer?.();
    if (!claimed) return;
    autoUnlockBusy = true;
    try {
      if (claimed.url && claimed.key) {
        // Never overwrite a user's explicit NAS folder or a different already-configured server.
        // (Or the same server still at its http address, after Make it secure on another computer.)
        const httpTwin = prefs.storageUrl && claimed.url.startsWith('https:') && prefs.storageUrl === claimed.url.replace(/^https:/, 'http:');
        const canAutoAttach = (prefs.storageMode === 'none' && !prefs.storageAutoOff)
          || (prefs.storageMode === 'remote' && (!prefs.storageUrl || httpTwin || (prefs.storageUrl === claimed.url && storageKey() !== claimed.key)));
        if (canAutoAttach) await tryAccountOwnerUnlock(claimed.url);
      }
      // The account names this computer's server but has no key for it yet (claimed
      // before this version): checked once with this computer's key, then saved.
      const mineNow = `${prefs.storageUrl}|${storageKey()}`;
      if (prefs.storageMode === 'remote' && prefs.storageUrl && storageKey() && ownerChecked !== mineNow
        && claimed.url === prefs.storageUrl && !claimed.key) {
        ownerChecked = mineNow;
        const res = await createRemoteStore(prefs.storageUrl, { token: storageKey(), pin: pinFor(prefs.storageUrl) }).getServerConfig().catch(() => null);
        if (res?.role === 'owner') await rememberOwnedServer(res.config);
      }
    } catch {
      // Tried again on the next account change.
    } finally {
      autoUnlockBusy = false;
    }
  }

  ipcMain.handle('storage:server-status', async (_event, url) => {
    const client = activeRemoteClient(url);
    if (!client) return { ok: false, message: 'Enter a remote server URL first.' };
    try {
      return await client.serverStatus();
    } catch (err) {
      return certProblem(err, client.origin) || { ok: false, message: err.message || 'Could not reach storage server.' };
    }
  });

  // Claims a new server: from the claim link it printed (address, code and
  // certificate fingerprint in one), or its address and code, with the fingerprint
  // checked by the user (`trust`) when it's a certificate the server made itself.
  // Never over plain http where others could read the code and the owner key.
  ipcMain.handle('storage:claim-server', async (_event, { url, claimCode, serverName, link, trust } = {}) => {
    const fromLink = decodeClaimLink(link) || decodeClaimLink(claimCode);
    let targetUrl = String(fromLink?.url || url || prefs.storageUrl || '').trim().replace(/\/+$/, '');
    const code = fromLink?.code || String(claimCode || '').trim();
    if (!targetUrl || !code) return { ok: false, message: 'Paste the claim link your server printed, or its address and claim code.' };
    let pin = fromLink?.pin || '';
    if (targetUrl.startsWith('http:')) {
      const secureUrl = targetUrl.replace(/^http:/, 'https:');
      if (await probeCertificate(secureUrl).catch(() => null)) targetUrl = secureUrl;
      else if (!connectionSecurity(targetUrl).encrypted) {
        return { ok: false, message: 'This server doesn’t take secure connections, so claiming it would send its keys where others can read them. Update the server, or use its Tailscale address.' };
      }
    }
    if (targetUrl.startsWith('https:') && !pin) {
      let seen;
      try {
        seen = await probeCertificate(targetUrl);
      } catch (err) {
        return { ok: false, message: `Couldn’t reach the server: ${err.message}` };
      }
      if (!seen.trusted) {
        if (cleanFingerprint(trust) !== seen.fingerprint) return { ok: false, needsTrust: true, fingerprint: seen.fingerprint, url: targetUrl };
        pin = seen.fingerprint;
      }
    }
    try {
      const res = await createRemoteStore(targetUrl, { pin }).claimServer({
        claimCode: code,
        ownerId: serverUserId(),
        ownerName: resolveAuthorName(),
        serverName,
      });
      if (pin) trustPin(targetUrl, pin);
      await setPrefs({ storageMode: 'remote', storageUrl: targetUrl, storageKey: res.ownerKey }, { bindKey: true });
      send('prefs:updated', prefs);
      await account?.setClaimedServer?.({ url: targetUrl, name: res.config?.serverName || serverName || '', key: res.ownerKey, pin });
      devices?.update({ claimedServerUrl: ownedServerUrl() });
      publishProfile().catch(() => {});
      syncFriendsToServers({ force: true }).catch(() => {});
      return { ok: true, url: targetUrl, ...res };
    } catch (err) {
      return certProblem(err, targetUrl) || { ok: false, message: err.message || 'Could not claim server.' };
    }
  });

  ipcMain.handle('storage:account-auth', async (_event, url) => {
    const targetUrl = String(url || prefs.storageUrl || '').trim().replace(/\/+$/, '');
    if (!targetUrl) return { ok: false, message: 'Enter a remote server URL first.' };
    if (!claimedKeyFor(targetUrl)) await account?.refreshUser?.();
    const unlocked = await tryAccountOwnerUnlock(targetUrl);
    if (!unlocked) return { ok: false, message: 'Your account hasn’t claimed this server, or it can’t be reached right now.' };
    return unlocked;
  });

  ipcMain.handle('storage:server-config', async () => {
    const client = activeRemoteClient();
    if (!client) return { ok: false, message: 'No remote server configured.' };
    try {
      const res = await client.getServerConfig();
      if (res?.role === 'owner' && prefs.storageMode === 'remote' && client.origin === prefs.storageUrl) {
        rememberOwnedServer(res.config).catch(() => {});
      } else if (res?.role !== 'owner' && prefs.storageUrl) {
        const unlocked = await tryAccountOwnerUnlock(prefs.storageUrl);
        if (unlocked) return { ok: true, role: 'owner', config: unlocked.config, storage: unlocked.storage };
      }
      return { ok: true, ...res };
    } catch (err) {
      const unlocked = await tryAccountOwnerUnlock(client.origin);
      if (unlocked) return { ok: true, role: 'owner', config: unlocked.config, storage: unlocked.storage };
      return certProblem(err, client.origin) || { ok: false, message: err.message || 'Could not load server settings.' };
    }
  });

  ipcMain.handle('storage:update-server-config', async (_event, patch) => {
    let client = activeRemoteClient();
    if (!client) return { ok: false, message: 'No remote server configured.' };
    try {
      return { ok: true, ...(await client.updateServerConfig(patch || {})) };
    } catch (err) {
      if (err.status === 403 && (await tryAccountOwnerUnlock(client.origin))) {
        client = activeRemoteClient();
        try {
          return { ok: true, ...(await client.updateServerConfig(patch || {})) };
        } catch (again) {
          return { ok: false, message: again.message || 'Could not save server rules.' };
        }
      }
      return certProblem(err, client.origin) || { ok: false, message: err.message || 'Could not save server rules.' };
    }
  });

  // How private the connection to the storage server is, for the warning in
  // Settings: plain http others can read, and whether this Wi-Fi is an open one.
  ipcMain.handle('storage:security', async (_event, url) => {
    const target = String(url || (prefs.storageMode === 'remote' && prefs.storageUrl) || '').trim();
    if (!target) return { ok: true, url: '', encrypted: true };
    const security = connectionSecurity(target);
    const wifi = security.encrypted ? { wifi: false, name: '', open: null } : await openNetworkStatus();
    return { ok: true, url: target, ...security, wifi: wifi.wifi, wifiName: wifi.name, openWifi: wifi.open === true };
  });

  // Moves the storage server from http to https at the same address. A certificate
  // the server made itself is checked against the fingerprint the account already
  // has for it, or the user's (`trust`), before the key goes anywhere.
  ipcMain.handle('storage:make-secure', async (_event, { trust } = {}) => {
    const url = prefs.storageUrl || '';
    if (!url.startsWith('http:')) return { ok: true, url };
    const secureUrl = url.replace(/^http:/, 'https:');
    let seen;
    try {
      seen = await probeCertificate(secureUrl);
    } catch {
      return {
        ok: false,
        unsupported: true,
        message: 'This server doesn’t take secure connections yet. Update it to the newest TNoteTaker server (deploy/install-ubuntu-server.sh), or connect to it over Tailscale.',
      };
    }
    const known = pinFor(secureUrl);
    let pin = '';
    if (!seen.trusted) {
      if (known && known !== seen.fingerprint) {
        return { ok: false, mismatch: true, fingerprint: seen.fingerprint, url: secureUrl, message: 'The certificate at that address isn’t the one your account has for this server. Someone may be in between: don’t switch on this network.' };
      }
      if (!known && cleanFingerprint(trust) !== seen.fingerprint) return { ok: false, needsTrust: true, fingerprint: seen.fingerprint, url: secureUrl };
      pin = seen.fingerprint;
    }
    if (pin) trustPin(secureUrl, pin);
    // The same server, so its key goes along.
    const claimed = account?.claimedServer?.();
    await setPrefs({ storageUrl: secureUrl, storageKey: storageKey() }, { bindKey: true });
    send('prefs:updated', prefs);
    if (claimed?.url === url) await account.setClaimedServer({ url: secureUrl, name: claimed.name, key: claimed.key, pin });
    devices?.update({ claimedServerUrl: ownedServerUrl() });
    publishProfile().catch(() => {});
    library?.refresh();
    return { ok: true, url: secureUrl };
  });

  // --- friends: added by sign-up email, through the account ---------------------
  //
  // The friend list lives in the account (supabase/setup.sql). This computer's own
  // servers let in exactly those friends (syncFriendsToServers), and a friend's
  // computer signs in to them with its own device key (storage.js signIn). Each
  // friend's server address and certificate come from their profile, so nothing a
  // server says can point this app somewhere else.

  const joinStoreFile = () => path.join(app.getPath('userData'), 'friends-peers.json');
  // Classes this computer asked to join ("<server url>|<shareId>"): only those are
  // joined when a server says a request was approved.
  function loadJoinStore() {
    try {
      const parsed = JSON.parse(fs.readFileSync(joinStoreFile(), 'utf8'));
      return { joins: parsed?.joins && typeof parsed.joins === 'object' ? parsed.joins : {} };
    } catch {
      return { joins: {} };
    }
  }
  function saveJoinStore(data) {
    try {
      fs.mkdirSync(path.dirname(joinStoreFile()), { recursive: true });
      fs.writeFileSync(joinStoreFile(), JSON.stringify({ joins: data.joins }, null, 2));
    } catch {}
  }

  // The servers this account runs: the one it claimed, and this computer's own.
  function ownServers() {
    const list = [];
    const owned = ownedServerUrl();
    if (owned) list.push({ url: owned, token: storageKey(), pin: pinFor(owned) });
    if (prefs.storageHostEnabled && storageServer && storageHostState.url) {
      list.push({ url: storageHostState.url, token: prefs.storageHostKey, pin: storageServer.fingerprint() });
    }
    if (prefs.friendHostEnabled && friendServer && friendHostState.url) {
      list.push({ url: friendHostState.url, token: prefs.friendHostKey, pin: friendServer.fingerprint() });
    }
    return list;
  }

  // The server your friends reach you on, in your profile.
  let lastProfile = '';
  // Your name, and the server: the account's claimed server (whichever computer
  // claimed it), else a server this computer runs. A computer with neither keeps
  // the server already in the profile (another computer's), and clears it only if
  // it's the one this computer put there and stopped running.
  // One at a time: a host turned on and off quickly mustn't race its own clear.
  let publishing = Promise.resolve();
  function publishProfile() {
    // (Each gets 30 s, so one that hangs doesn't hold up every later one.)
    const timeLimit = () => new Promise((_, reject) => setTimeout(() => reject(new Error('Profile update took too long.')), 30_000).unref?.());
    publishing = publishing.catch(() => {}).then(() => Promise.race([publishProfileNow(), timeLimit()]));
    return publishing;
  }

  async function publishProfileNow() {
    const user = account?.status()?.user;
    if (!user) return;
    const claimed = account.claimedServer?.();
    const server = claimed?.url && claimed.key
      ? { url: claimed.url, pin: claimed.pin || '' }
      : prefs.storageHostEnabled && storageServer && storageHostState.url
        ? { url: storageHostState.url, pin: storageServer.fingerprint() }
        : prefs.friendHostEnabled && friendServer && friendHostState.url
          ? { url: friendHostState.url, pin: friendServer.fingerprint() }
          : null;
    const name = resolveAuthorName();
    const intent = JSON.stringify([user.id, name, server]);
    if (intent === lastProfile) return;
    let ok;
    if (server) {
      ok = (await account.setProfile({ name, url: server.url, pin: server.pin })).ok;
    } else {
      // Nothing read and written back: the name on its own, and a server cleared
      // only if it's still the one this computer put there (both in one step each).
      ok = (await account.setProfileName(name)).ok;
      const mine = prefs.publishedServer?.[user.id] || '';
      // (As the same account: another may have signed in during the wait.)
      if (ok && mine && account.status()?.user?.id === user.id) ok = (await account.clearProfileServer(mine)).ok;
    }
    if (!ok || account.status()?.user?.id !== user.id) return;
    lastProfile = intent;
    prefs = { ...prefs, publishedServer: { ...(prefs.publishedServer || {}), [user.id]: server ? server.url : '' } };
    writePrefsFile();
  }

  // Tells this account's servers who its friends are (and their computers' keys).
  let lastFriendSync = '';
  let friendsLoadedFor = ''; // the account friendList is for ('' until loaded)
  async function syncFriendsToServers({ force = false } = {}) {
    // Never a list that isn't this account's (not loaded yet, or the last account's):
    // it would lock out its real friends.
    if (!friendsLoadedFor || friendsLoadedFor !== account?.status()?.user?.id) return;
    const entries = friendList.map((f) => ({ userId: f.userId, displayName: f.displayName || f.email, keys: f.keys }));
    const servers = ownServers();
    const signature = JSON.stringify([entries, servers.map((s) => s.url)]);
    if (!servers.length || (!force && signature === lastFriendSync)) return;
    let allOk = true;
    for (const srv of servers) {
      try {
        await createRemoteStore(srv.url, { token: srv.token, pin: srv.pin }).syncFriends(entries);
      } catch {
        allOk = false;
      }
    }
    if (allOk) lastFriendSync = signature;
  }

  // The friend list from the account, with this computer's key listed, the profile
  // up to date, and this account's servers told. Quietly: for sign-in and a timer.
  async function refreshFriends() {
    const forUser = account?.status()?.user?.id;
    const res = await account?.friends?.();
    if (!res?.ok) return res || { ok: false, message: 'Sign in first.' };
    // Signed out, or someone else signed in, while it was asked: not theirs.
    if (!forUser || account.status()?.user?.id !== forUser) return { ok: false, message: 'Signed out.' };
    friendList = res.friends;
    friendsLoadedFor = forUser;
    cleanUpRequests(res).catch(() => {});
    account.deviceKey().catch(() => {});
    publishProfile().catch(() => {});
    syncFriendsToServers().catch(() => {});
    return res;
  }

  // Sessions on friends' servers, from signing in with this computer's key: one per
  // account, server and certificate, kept in memory only and dropped when the
  // account changes (see the account's onChange below). A server is its whole address:
  // two under one host (`/alice`, `/bob`, or `/bob?x=1` beside the root) never get
  // each other's session.
  const friendSessions = new Map();
  const sessionKey = (url, pin) => `${account?.status()?.user?.id || ''}|${urlIdentity(url) || String(url || '').trim().replace(/\/+$/, '')}|${pin}`;

  async function friendStore(friend) {
    const url = String(friend?.serverUrl || '').replace(/\/+$/, '');
    if (!url) throw new Error(`${friend?.displayName || friend?.email || 'This friend'} hasn’t set up a server for sharing classes yet.`);
    const pin = friend.serverPin || pinFor(url);
    const key = sessionKey(url, pin);
    let token = friendSessions.get(key);
    if (!token) {
      const device = await account.deviceKey();
      if (!device) throw new Error('Sign in first.');
      token = await createRemoteStore(url, { pin }).signIn(device);
      // Only for the account that signed in (it may have changed meanwhile).
      if (sessionKey(url, pin) !== key) throw new Error('Signed out.');
      friendSessions.set(key, token);
    }
    return createRemoteStore(url, { token, pin });
  }

  // Runs `fn(store)` on a friend's server, signing in again once if the session ended.
  async function onFriendServer(friend, fn) {
    try {
      return await fn(await friendStore(friend));
    } catch (err) {
      if (err.status !== 401) throw err;
      friendSessions.delete(sessionKey(friend.serverUrl, friend.serverPin || pinFor(friend.serverUrl)));
      return fn(await friendStore(friend));
    }
  }

  // Another account (or none): nothing of the last one's carries over.
  let friendsFor = '';
  function forgetFriendsIfAccountChanged(userId) {
    if ((userId || '') === friendsFor) return;
    friendsFor = userId || '';
    friendSessions.clear();
    friendList = [];
    friendsLoadedFor = '';
    lastProfile = '';
    lastFriendSync = '';
    friendsCheckedAt = 0; // the new account's friends are read at once
  }

  // A request left over between two people who are friends now (both had asked):
  // taken back or declined, so it doesn't show as waiting.
  async function cleanUpRequests(res) {
    const friendEmails = new Set(res.friends.map((f) => f.email.toLowerCase()));
    for (const r of res.outgoing) if (friendEmails.has(r.email.toLowerCase())) await account.cancelFriendRequest(r.id);
    for (const r of res.incoming) if (friendEmails.has(r.email.toLowerCase())) await account.answerFriend(r.id, false);
  }

  // Joins a class a friend's server says this computer was let into, if this
  // computer asked for it. The friend's server address and certificate come from
  // their profile, not the invite, so a server can't send your recordings elsewhere.
  const joinKey = (userId, url, shareId) => `${userId}|${url}|${String(shareId || '').toLowerCase()}`;

  async function joinApproved(store, friend, shareId, invite, forUser) {
    // Only into the library of the account that asked (another may have signed in since).
    if (!forUser || account?.status()?.user?.id !== forUser) return false;
    const key = joinKey(forUser, friend.serverUrl, shareId);
    if (!store.joins[key]) return false;
    const parsed = decodeClassInvite(invite);
    if (!parsed || parsed.shareId !== String(shareId || '').toLowerCase()) return false;
    const res = await library.joinSharedClass({ ...parsed, storageUrl: friend.serverUrl, pin: friend.serverPin || pinFor(friend.serverUrl) }).catch(() => null);
    if (!res?.ok) return false;
    delete store.joins[key];
    saveJoinStore(store);
    return true;
  }

  const hostMeta = () => ({
    friendHostEnabled: Boolean(prefs.friendHostEnabled),
    friendHostUrl: friendHostState.url || '',
    friendHostError: friendHostState.error || '',
    storageHostEnabled: Boolean(prefs.storageHostEnabled),
    hasOwnServer: ownServers().length > 0,
  });

  const publicFriend = (f) => ({ userId: f.userId, email: f.email, displayName: f.displayName, hasServer: Boolean(f.serverUrl) });

  ipcMain.handle('friends:status', async () => {
    const forUser = account?.status()?.user?.id;
    const res = await refreshFriends();
    if (!res?.ok) return { ...res, ...hostMeta() };
    // Class join requests waiting for you, on your servers.
    const joinIncoming = [];
    for (const srv of ownServers()) {
      try {
        const j = await createRemoteStore(srv.url, { token: srv.token, pin: srv.pin }).listJoinRequests();
        for (const r of j?.incoming || []) joinIncoming.push({ ...r, serverUrl: srv.url });
      } catch {
        // That server is off: its requests show next time.
      }
    }
    // Your requests to join friends' classes: joined once approved.
    const store = loadJoinStore();
    const joinOutgoing = [];
    for (const friend of friendList) {
      if (account.status()?.user?.id !== forUser) break;
      if (!friend.serverUrl || !Object.keys(store.joins).some((k) => k.startsWith(`${forUser}|${friend.serverUrl}|`))) continue;
      try {
        const j = await onFriendServer(friend, (c) => c.listJoinRequests());
        for (const r of j?.outgoing || []) {
          if (r.status === 'approved' && r.invite) {
            // Cleared from the server only once joined, so an approval isn't lost.
            if (await joinApproved(store, friend, r.shareId, r.invite, forUser)) await onFriendServer(friend, (c) => c.dismissJoinRequest(r.id)).catch(() => {});
          } else if (r.status === 'pending') {
            joinOutgoing.push({ ...r, friendId: friend.userId });
          }
        }
      } catch {
        // Their server is off: asked again next time.
      }
    }
    if (account.status()?.user?.id !== forUser) return { ok: false, message: 'Signed out.', ...hostMeta() };
    // Friends sign in over https only: a server of yours at an http address can't take them.
    const claimed = account.claimedServer?.();
    const httpServer = claimed?.url?.startsWith('http:') ? claimed.url : '';
    return {
      ok: true,
      httpServer,
      me: { email: account.status()?.user?.email || '', displayName: resolveAuthorName() },
      friends: friendList.map(publicFriend),
      // (Leftovers between people who are friends now go in cleanUpRequests().)
      incoming: res.incoming.filter((r) => !friendList.some((f) => f.email.toLowerCase() === r.email.toLowerCase())),
      outgoing: res.outgoing.filter((r) => !friendList.some((f) => f.email.toLowerCase() === r.email.toLowerCase())),
      joinIncoming,
      joinOutgoing,
      ...hostMeta(),
    };
  });

  ipcMain.handle('friends:request', async (_event, email) => {
    const res = await account.requestFriend(email);
    if (res.ok) await refreshFriends().catch(() => {});
    return res;
  });

  ipcMain.handle('friends:respond', async (_event, { id, accept } = {}) => {
    const res = await account.answerFriend(id, accept);
    if (res.ok) await refreshFriends().catch(() => {});
    return res;
  });

  ipcMain.handle('friends:cancel', async (_event, id) => account.cancelFriendRequest(id));

  ipcMain.handle('friends:remove', async (_event, userId) => {
    const res = await account.removeFriend(userId);
    // Out of this account's servers at once.
    if (res.ok) await refreshFriends().catch(() => {});
    return res;
  });

  ipcMain.handle('friends:classes', async (_event, userId) => {
    const friend = friendList.find((f) => f.userId === userId);
    if (!friend) return { ok: false, classes: [], message: 'That’s not one of your friends.' };
    try {
      const res = await onFriendServer(friend, (c) => c.classDirectory());
      return { ok: true, classes: res?.classes || [] };
    } catch (err) {
      return { ok: false, classes: [], ...(certProblem(err, friend.serverUrl) || {}), message: err.message || 'Could not load friend classes.' };
    }
  });

  ipcMain.handle('friends:request-join', async (_event, { userId, shareId } = {}) => {
    const friend = friendList.find((f) => f.userId === userId);
    if (!friend?.serverUrl) return { ok: false, message: 'That friend has no server to join classes on.' };
    const sid = String(shareId || '').toLowerCase();
    try {
      const store = loadJoinStore();
      const forUser = account.status()?.user?.id;
      store.joins[joinKey(forUser, friend.serverUrl, sid)] = true;
      saveJoinStore(store);
      const res = await onFriendServer(friend, (c) => c.requestJoinClass(sid));
      if (res?.status === 'approved' && res.invite) await joinApproved(loadJoinStore(), friend, sid, res.invite, forUser);
      return { ok: true, ...res };
    } catch (err) {
      return { ok: false, message: err.message || 'Could not request to join class.' };
    }
  });

  ipcMain.handle('friends:respond-join', async (_event, { reqId, action, serverUrl } = {}) => {
    const srv = ownServers().find((s) => s.url === serverUrl);
    if (!srv) return { ok: false, message: 'That request is on a server you don’t run any more.' };
    try {
      const res = await createRemoteStore(srv.url, { token: srv.token, pin: srv.pin }).respondJoinRequest(reqId, action);
      if (action === 'approve' && res?.request?.shareId) {
        await library.ensureClassSharedByShareId(res.request.shareId, { serverUrl: srv.url }).catch(() => {});
      }
      return { ok: true, ...res };
    } catch (err) {
      return { ok: false, message: err.message || 'Could not respond to join request.' };
    }
  });

  afterStorageChange = () => {
    publishProfile().catch(() => {});
    syncFriendsToServers({ force: true }).catch(() => {});
  };

  // The friend list now and then, so this account's servers follow it.
  setInterval(() => {
    if (account?.status()?.state === 'signed-in') refreshFriends().catch(() => {});
  }, 5 * 60_000).unref?.();

  ipcMain.on('library:closing', (event, request) => {
    try {
      for (const id of Array.isArray(request?.remove) ? request.remove : []) library.remove(id);
      for (const id of Array.isArray(request?.removeClasses) ? request.removeClasses : []) library.removeClass(id);
      for (const change of Array.isArray(request?.classChanges) ? request.classChanges : []) library.changeClass(change?.id, change?.changes);
      if (request?.save) library.saveNow(request.save);
    } finally {
      event.returnValue = true;
    }
  });

  prefs = loadPrefs();
  applyTheme();
  const userData = app.getPath('userData');
  devices = createDevices({
    dataDir: userData,
    getClient: () => account?.client,
    onChange: (list) => {
      send('devices:status', list);
      // Another computer claimed a server this one hasn't heard of: read the account again.
      const peerServerUrl = list?.devices?.find((d) => d.claimedServerUrl)?.claimedServerUrl;
      if (peerServerUrl && peerServerUrl !== account?.claimedServer?.()?.url && !askedAbout.has(peerServerUrl)) {
        askedAbout.add(peerServerUrl);
        account?.refreshUser?.();
      }
    },
    onSignal: (message) => send('devices:signal', message),
  });
  const askedAbout = new Set(); // claimed-server urls already looked up in the account
  let friendsCheckedAt = 0;
  devices.update({ sharing: prefs.shareEngine, claimedServerUrl: '' });
  publishSpecs(null, '');
  library = createLibrary({
    dataDir: path.join(userData, 'lectures'),
    getClient: () => account?.client,
    // Where this account's own lectures are backed up: a folder, or the server this
    // account claimed. Never a friend's server, even one that takes backups.
    getStorage: () => {
      const configured = prefs?.storageMode === 'remote' && !ownedServerUrl()
        ? null
        : createStorageBackend({ ...prefs, storageKey: storageKey(), storagePin: pinFor(prefs?.storageUrl) });
      if (configured) return configured;
      if (prefs?.storageHostEnabled && storageServer) {
        return createStorageBackend({ storageMode: 'folder', storageFolder: activeHostRoot() });
      }
      return null;
    },
    getAuthor: () => ({ name: resolveAuthorName() }),
    getWriterKeys: () => account?.writerKeys?.() || [],
    // A shared class's server certificate: one trusted for that address, or its
    // owner's, from their profile (a friend's fingerprint is only for their own server).
    getPinFor: (url, cls) => {
      const own = pinFor(url);
      if (own) return own;
      const owner = cls?.shareOwnerId && friendList.find((f) => f.userId === cls.shareOwnerId);
      return owner?.serverPin && originOf(owner.serverUrl) === originOf(url) ? owner.serverPin : '';
    },
    getHostInfo: () => activeShareHostSnapshot(),
    onChange: (status) => {
      send('library:status', status);
      const allow = status?.classes ? sharedClassAllowList(status.classes) : null;
      if (allow) {
        storageServer?.updateConfig({ allowedShareIds: allow });
        friendServer?.updateConfig({ allowedShareIds: allow });
      }
    },
  });
  syncStorageHost();
  syncFriendHost();
  account = createAccount({
    dataDir: path.join(userData, 'account'),
    configFile: path.join(__dirname, 'account-config.json'),
    safeStorage,
    openExternal: (url) => shell.openExternal(url),
    focusApp: focusWindow,
    onChange: (next) => {
      send('account:status', next);
      forgetFriendsIfAccountChanged(next.state === 'signed-in' || next.state === 'new-password' ? next.user?.id : '');
      // Signed in (even offline): find the account's other computers, and its lectures.
      if (next.state === 'signed-in' || next.state === 'new-password') {
        storageServer?.updateConfig({ ...hostOwner(), claimedBy: next.user.id });
        friendServer?.updateConfig({ ...hostOwner(), claimedBy: next.user.id });
        library.start(next.user.id);
        devices.start(next.user.id);
        maybeAutoConnectClaimedServer();
        devices.update({ claimedServerUrl: ownedServerUrl() });
        // (Account changes come in bursts: once a minute is enough here.)
        if (Date.now() - friendsCheckedAt > 60_000) {
          friendsCheckedAt = Date.now();
          refreshFriends().catch(() => {});
        }
        if (!account.writerKeys().length) account.ensureWriterKey().then((key) => key && library.refresh());
      } else if (next.state !== 'loading') {
        library.stop();
        devices.stop();
      }
    },
  });
  ai = createAi({
    dataDir: path.join(app.getPath('userData'), 'ai'),
    openExternal: (url) => shell.openExternal(url),
    onChange: (accounts) => send('ai:status', accounts),
  });
  createWindow();
  account.init();
  ai.refreshAll();
  startServer().catch((err) => setStatus({ state: 'error', message: err.message }));
  try {
    startVoiceWorker();
  } catch (err) {
    setVoice({ state: 'error', message: `The voice model didn't start: ${err.message}` });
  }
  checkForUpdates();
  setInterval(checkForUpdates, UPDATE_CHECK_EVERY);
});

app.on('window-all-closed', () => app.quit());
app.on('will-quit', () => {
  for (const abort of notesRequests.values()) abort.abort();
  armDisplayLoopback(false);
  audioLoopback?.stop();
  ai?.stopAll();
  account?.stop();
  devices?.stop();
  storageServer?.close();
  friendServer?.close();
  if (server) {
    const { proc } = server;
    server = null;
    proc.kill();
  }
  if (voiceWorker) {
    const { proc } = voiceWorker;
    voiceWorker = null;
    proc.kill();
  }
  // A recording save still in progress leaves no half-written file behind.
  for (const writer of recordingSaves.values()) writer.abortNow();
  recordingSaves.clear();
  // Last, so the new copy only starts once this one has saved and stopped everything.
  if (relaunchArgs) openRestartedCopy(relaunchArgs);
});
