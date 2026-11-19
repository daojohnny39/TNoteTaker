'use strict';

// Electron main process: runs whisper-server (whisper.cpp) in the background and
// forwards audio chunks from the window to it.

const { app, BrowserWindow, ipcMain, nativeTheme, session, systemPreferences } = require('electron');
const { spawn } = require('node:child_process');
const fs = require('node:fs');
const net = require('node:net');
const os = require('node:os');
const path = require('node:path');
const { createUpdater } = require('./updater');

const ROOT = path.join(__dirname, '..');
const MODEL_FILE = 'ggml-large-v3-turbo-q5_0.bin';
const MODEL_LABEL = 'large-v3-turbo (q5_0)';
const LANGUAGE = 'en';
const SAMPLE_RATE = 16000;
const MAX_CHUNK_SECONDS = 60;
// whisper.cpp runs best on physical cores; most CPUs expose 2 threads per core.
const THREADS = Math.max(1, Math.min(8, Math.floor(os.availableParallelism() / 2)));
const UPDATE_CHECK_EVERY = 60_000;
// Switching back to the window checks again, at most this often.
const FOCUS_CHECK_GAP = 15_000;

// `npm start -- --file lecture.mp3 [--mute]` transcribes a recording as if it were live.
const startupFile = argValue('--file');
const startupMuted = process.argv.includes('--mute');
// Set by the app itself when it restarts after an update or a branch switch.
const updatedFrom = argValue('--updated-from');
const switched = process.argv.includes('--switched');

let win = null;
let server = null; // { proc, port }
let status = {
  state: 'starting',
  message: 'Loading model…',
  model: MODEL_LABEL,
  backend: null,
  threads: THREADS,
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
}

const updater = createUpdater({ root: ROOT, updatedFrom, switched, onChange: (update) => send('update:status', update) });
let lastUpdateCheck = 0;

function checkForUpdates() {
  lastUpdateCheck = Date.now();
  return updater.check();
}

// Restarts with the same command line, minus the flags that only make sense once.
function restartAfterUpdate(from, { switchedBranch = false } = {}) {
  const args = [];
  const argv = process.argv.slice(1);
  for (let i = 0; i < argv.length; i++) {
    if (argv[i] === '--file' || argv[i] === '--updated-from') i++;
    else if (argv[i] !== '--mute' && argv[i] !== '--switched') args.push(argv[i]);
  }
  app.relaunch({ args: [...args, '--updated-from', from, ...(switchedBranch ? ['--switched'] : [])] });
  app.quit();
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
  const args = [
    '-m', modelPath,
    '--host', '127.0.0.1',
    '--port', String(port),
    '-t', String(THREADS),
    '-l', LANGUAGE,
    '-fa',
  ];
  const proc = spawn(bin.binPath, args, { cwd: path.dirname(bin.binPath), windowsHide: true });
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
        setStatus({ state: 'ready', message: 'Ready', backend: detectBackend(log) });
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

// 16 kHz mono 16-bit PCM → WAV file bytes.
function encodeWav(pcm) {
  const data = Buffer.from(pcm.buffer, pcm.byteOffset, pcm.byteLength);
  const header = Buffer.alloc(44);
  header.write('RIFF', 0);
  header.writeUInt32LE(36 + data.length, 4);
  header.write('WAVE', 8);
  header.write('fmt ', 12);
  header.writeUInt32LE(16, 16); // fmt chunk size
  header.writeUInt16LE(1, 20); // PCM
  header.writeUInt16LE(1, 22); // mono
  header.writeUInt32LE(SAMPLE_RATE, 24);
  header.writeUInt32LE(SAMPLE_RATE * 2, 28); // byte rate
  header.writeUInt16LE(2, 32); // block align
  header.writeUInt16LE(16, 34); // bits per sample
  header.write('data', 36);
  header.writeUInt32LE(data.length, 40);
  return Buffer.concat([header, data]);
}

async function transcribe({ pcm, prompt, final }) {
  if (!server || status.state !== 'ready') throw new Error('whisper-server is not ready.');
  if (!(pcm instanceof Int16Array) || pcm.length === 0 || pcm.length > SAMPLE_RATE * MAX_CHUNK_SECONDS) {
    throw new Error('Invalid audio chunk.');
  }

  const form = new FormData();
  form.append('file', new Blob([encodeWav(pcm)], { type: 'audio/wav' }), 'chunk.wav');
  form.append('response_format', 'json');
  form.append('language', LANGUAGE);
  form.append('prompt', typeof prompt === 'string' ? prompt : '');
  form.append('temperature', '0');
  // Retrying at higher temperatures fixes garbled output but costs time. Only the
  // final pass over an utterance gets retries; live previews stay fast.
  form.append('temperature_inc', final ? '0.2' : '0');
  form.append('suppress_non_speech', 'true');

  const started = performance.now();
  const res = await fetch(`http://127.0.0.1:${server.port}/inference`, { method: 'POST', body: form });
  const body = await res.text();
  if (!res.ok) throw new Error(`whisper-server error ${res.status}: ${body.slice(0, 200)}`);
  return { text: JSON.parse(body).text ?? '', ms: Math.round(performance.now() - started) };
}

async function readStartupFile() {
  if (!startupFile) return null;
  const filePath = path.resolve(startupFile);
  return { name: path.basename(filePath), data: await fs.promises.readFile(filePath), muted: startupMuted };
}

function createWindow() {
  win = new BrowserWindow({
    width: 1040,
    height: 760,
    minWidth: 560,
    minHeight: 420,
    title: 'TNoteTaker',
    backgroundColor: nativeTheme.shouldUseDarkColors ? '#141517' : '#fbfaf8',
    autoHideMenuBar: true,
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
  win.on('focus', () => {
    if (Date.now() - lastUpdateCheck > FOCUS_CHECK_GAP) checkForUpdates();
  });
  win.loadFile(path.join(__dirname, 'renderer', 'index.html'));
}

app.whenReady().then(() => {
  // The only permission the window gets is the microphone. macOS also asks the
  // user once, the first time the app opens the mic.
  session.defaultSession.setPermissionRequestHandler((_wc, permission, callback) => {
    if (permission !== 'media') callback(false);
    else if (process.platform === 'darwin') systemPreferences.askForMediaAccess('microphone').then(callback, () => callback(false));
    else callback(true);
  });
  session.defaultSession.setPermissionCheckHandler((_wc, permission) => permission === 'media');

  ipcMain.handle('whisper:status', () => status);
  ipcMain.handle('whisper:transcribe', (_event, request) => transcribe(request));
  ipcMain.handle('app:startup-file', () => readStartupFile());
  ipcMain.handle('update:status', () => updater.status());
  ipcMain.handle('update:check', () => checkForUpdates());
  ipcMain.handle('update:install', () => installUpdate());
  ipcMain.handle('update:branches', () => updater.branches());
  ipcMain.handle('update:switch', (_event, branch) => switchBranch(branch));

  createWindow();
  startServer().catch((err) => setStatus({ state: 'error', message: err.message }));
  checkForUpdates();
  setInterval(checkForUpdates, UPDATE_CHECK_EVERY);
});

app.on('window-all-closed', () => app.quit());
app.on('will-quit', () => {
  if (server) {
    const { proc } = server;
    server = null;
    proc.kill();
  }
});
