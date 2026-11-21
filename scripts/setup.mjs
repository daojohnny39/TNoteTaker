// Downloads whisper-server (whisper.cpp) into bin/, and the Whisper model and the
// voice model (which tells speakers apart) into models/.
//
//   npm run setup              picks the NVIDIA GPU build if an NVIDIA card is found, else CPU
//   npm run setup -- --cpu     force the CPU build (~9 MB, runs on any x64 Windows PC)
//   npm run setup -- --cuda    force the NVIDIA GPU build (~685 MB, ~60x faster passes)
//
// On macOS and Linux it fetches the model and records where whisper-server is;
// install that yourself first (macOS: `brew install whisper-cpp`).

import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { createWriteStream, existsSync } from 'node:fs';
import { mkdir, readdir, rename, rm, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { Readable, Transform } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const BIN_DIR = path.join(ROOT, 'bin');
const MODELS_DIR = path.join(ROOT, 'models');

// whisper.cpp v1.9.5. Checksums come from the GitHub release.
const WHISPER_TAG = 'b5454';
const WINDOWS_BUILDS = {
  cpu: {
    asset: 'whisper-bin-x64.zip',
    sha256: '6ba69e3482d7826214f90a6a9c84ca07782aec1e1d0c6a7c30c994fd5d816ccb',
  },
  cuda: {
    asset: 'whisper-bin-win-cuda-12.4.0-x64.zip',
    sha256: 'afef0b881c500958921c3f5523b50e59ee2ec9b6f5cbd25b324c51ed308a957a',
  },
};

const MODEL = {
  file: 'ggml-large-v3-turbo-q5_0.bin',
  url: 'https://huggingface.co/ggerganov/whisper.cpp/resolve/main/ggml-large-v3-turbo-q5_0.bin',
  sha256: '394221709cd5ad1f40c46e6031ca61bce88931e6e088c188294c6d5a55ffa7e2',
};

// NVIDIA's TitaNet small speaker model (CC BY 4.0), converted to ONNX by sherpa-onnx.
// The release tag's spelling is theirs.
const VOICE_MODEL = {
  file: 'nemo_en_titanet_small.onnx',
  url: 'https://github.com/k2-fsa/sherpa-onnx/releases/download/speaker-recongition-models/nemo_en_titanet_small.onnx',
  sha256: 'ad4a1802485d8b34c722d2a9d04249662f2ece5d28a7a039063ca22f515a789e',
};

async function main() {
  await setupServer(pickBuild());
  await setupModel(MODEL);
  await setupModel(VOICE_MODEL);
  console.log('\nDone. Start the app with: npm start');
  if (process.platform === 'darwin') console.log('Or install it as a Mac app with: npm run mac-app');
}

function pickBuild() {
  if (process.argv.includes('--cpu')) return 'cpu';
  if (process.argv.includes('--cuda')) return 'cuda';
  try {
    const gpus = execFileSync('nvidia-smi', ['-L'], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] });
    if (/GPU \d/.test(gpus)) {
      const name = gpus.trim().split('\n')[0].replace(/^GPU \d+: | \(UUID.*$/g, '');
      console.log(`NVIDIA GPU found (${name}). Using the CUDA build.`);
      return 'cuda';
    }
  } catch {
    // No NVIDIA driver.
  }
  return 'cpu';
}

async function setupServer(build) {
  if (process.platform !== 'win32' || process.arch !== 'x64') {
    const exe = findOnPath('whisper-server');
    if (exe) {
      // An absolute path, so the app finds it even when opened from the Dock without this PATH.
      await writeManifest(exe, 'system');
      console.log(`Using whisper-server from PATH: ${exe}`);
    } else if (process.platform === 'darwin') {
      console.log('whisper-server not found. Install it with: brew install whisper-cpp');
    } else {
      console.log('whisper-server not found. Build whisper.cpp (https://github.com/ggml-org/whisper.cpp) and put whisper-server on PATH.');
    }
    return;
  }

  const { asset, sha256 } = WINDOWS_BUILDS[build];
  const dir = path.join(BIN_DIR, `whisper-${WHISPER_TAG}-${build}`);
  let exe = existsSync(dir) ? await findFile(dir, 'whisper-server.exe') : null;

  if (!exe) {
    // A fresh clone has no bin/ (it's not in git).
    await mkdir(BIN_DIR, { recursive: true });
    const zip = path.join(BIN_DIR, asset);
    await download(`https://github.com/ggml-org/whisper.cpp/releases/download/${WHISPER_TAG}/${asset}`, zip, sha256);
    // Unpacked under another name, then renamed, so a run stopped part-way never leaves a
    // half-unpacked build that looks finished.
    const part = `${dir}.part`;
    await rm(part, { recursive: true, force: true });
    await mkdir(part, { recursive: true });
    // Windows' own tar (bsdtar) reads zip files. Use it by full path so Git's GNU tar isn't
    // picked up. It runs in bin/ and gets bare names: it can't open a path with letters
    // outside the Windows code page, such as C:\Users\Đào\TNoteTaker.
    const tar = path.join(process.env.SystemRoot || 'C:\\Windows', 'System32', 'tar.exe');
    execFileSync(tar, ['-xf', asset, '-C', path.basename(part)], { cwd: BIN_DIR, stdio: 'inherit' });
    await rm(dir, { recursive: true, force: true });
    await renameWithRetries(part, dir);
    await rm(zip);
    exe = await findFile(dir, 'whisper-server.exe');
    if (!exe) throw new Error(`whisper-server.exe not found in ${asset}`);
  }

  await writeManifest(path.relative(BIN_DIR, exe), build);
  console.log(`whisper-server (${build} build): ${path.relative(ROOT, exe)}`);
}

// Antivirus may still be reading a file it just saw unpacked, which makes renaming its
// folder fail for a moment on Windows.
async function renameWithRetries(from, to) {
  for (let attempt = 1; ; attempt++) {
    try {
      return await rename(from, to);
    } catch (err) {
      if (attempt === 10 || !['EPERM', 'EBUSY', 'EACCES'].includes(err.code)) throw err;
      await new Promise((resolve) => setTimeout(resolve, 1000));
    }
  }
}

// The app reads bin/whisper.json to find the server binary.
async function writeManifest(server, build) {
  await mkdir(BIN_DIR, { recursive: true });
  await writeFile(path.join(BIN_DIR, 'whisper.json'), JSON.stringify({ server, build }, null, 2));
}

async function setupModel({ file, url, sha256 }) {
  const dest = path.join(MODELS_DIR, file);
  if (existsSync(dest)) {
    console.log(`Model already downloaded: models/${file}`);
    return;
  }
  await mkdir(MODELS_DIR, { recursive: true });
  await download(url, dest, sha256);
  console.log(`Model: models/${file}`);
}

async function download(url, dest, sha256) {
  const name = path.basename(dest);
  const res = await fetch(url);
  if (!res.ok) throw new Error(`Download failed (${res.status}): ${url}`);

  const total = Number(res.headers.get('content-length')) || 0;
  const hash = createHash('sha256');
  let received = 0;
  let lastPrint = 0;
  const meter = new Transform({
    transform(chunk, _encoding, callback) {
      hash.update(chunk);
      received += chunk.length;
      if (Date.now() - lastPrint > 500) {
        lastPrint = Date.now();
        printProgress(name, received, total);
      }
      callback(null, chunk);
    },
  });

  const partial = `${dest}.part`;
  await pipeline(Readable.fromWeb(res.body), meter, createWriteStream(partial));
  printProgress(name, received, total);
  process.stdout.write('\n');

  if (hash.digest('hex') !== sha256) {
    await rm(partial, { force: true });
    throw new Error(`Checksum mismatch for ${name}. Try running setup again.`);
  }
  await rename(partial, dest);
}

function printProgress(name, received, total) {
  const mb = (n) => (n / 1e6).toFixed(0);
  const pct = total ? ` (${Math.floor((received / total) * 100)}%)` : '';
  process.stdout.write(`\r  ${name}: ${mb(received)}${total ? ` / ${mb(total)}` : ''} MB${pct}   `);
}

async function findFile(dir, fileName) {
  for (const entry of await readdir(dir, { withFileTypes: true, recursive: true })) {
    if (entry.isFile() && entry.name === fileName) return path.join(entry.parentPath, entry.name);
  }
  return null;
}

function findOnPath(command) {
  for (const dir of (process.env.PATH || '').split(path.delimiter)) {
    if (dir && existsSync(path.join(dir, command))) return path.join(dir, command);
  }
  return null;
}

main().catch((err) => {
  console.error(`\nSetup failed: ${err.message}`);
  process.exit(1);
});
