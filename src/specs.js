'use strict';

// Whether a computer is fast enough to run the speech model for another of the
// user's computers, and the hardware facts that check needs.
//
// The bar, for Whisper large-v3-turbo (q5_0) through whisper.cpp keeping up with
// a live lecture:
//   - It runs on a GPU. On a CPU even a fast desktop chip (Ryzen 7 7800X3D, 8
//     threads) takes ~6 s a pass and falls 7–14 s behind; an RTX 5070 takes
//     ~0.1 s and an Apple M1 Pro ~1.1 s (README, "Measured speed").
//   - A PC's GPU has at least 4 GB of memory. The model and its buffers took
//     ~0.9 GB on an RTX 5070 (measured 2026-11-20), and published figures for
//     turbo run 1.1–2.7 GB depending on precision. 4 GB leaves room for the
//     display and other apps, and rules out the oldest, slowest cards.
//   - A Mac has Apple silicon and at least 8 GB of memory, which its GPU shares.
//   - At least 8 GB of RAM.
//   - The speech model is loaded and ready there.
//
// Memory sizes come in a little under the number on the box (8 GB of RAM shows
// as ~7.7 GiB, a 4 GB card as ~3.9 GiB), so the cut-offs leave some slack.

const { execFile } = require('node:child_process');
const os = require('node:os');

const MIB = 1024 * 1024;
const MIN_RAM_MB = 7 * 1024; // "8 GB"
const MIN_VRAM_MB = 3.5 * 1024; // "4 GB"
const MIN_APPLE_MEMORY_MB = 7 * 1024; // "8 GB"

// The version of the link between two copies of the app (renderer/remote.js).
// Copies that disagree can't use each other.
const LINK_VERSION = 1;

const gb = (mb) => `${Math.round(mb / 1024)} GB`;

// Which kind of GPU whisper.cpp loaded, from the backend label main.js shows.
function gpuKind(backend) {
  if (/CUDA/.test(backend || '')) return 'cuda';
  if (/Metal/.test(backend || '')) return 'metal';
  if (/Vulkan/.test(backend || '')) return 'vulkan';
  return null;
}

// The GPU whisper.cpp found, from its startup log: { name, vramMB }, or null.
function parseGpu(log) {
  const text = String(log || '');
  const cuda = /Device \d+: ([^,\r\n]+), compute capability[^\r\n]*?(?:VRAM: (\d+) MiB)?\r?$/m.exec(text);
  if (cuda) {
    const total = /Total VRAM: (\d+) MiB/.exec(text);
    const vram = Number(cuda[2] || total?.[1]) || null;
    return { name: cuda[1].trim(), vramMB: vram };
  }
  const metal = /GPU name:\s+([^\r\n]+)/.exec(text) || /found device: ([^\r\n]+)/.exec(text);
  if (metal) return { name: metal[1].trim(), vramMB: null };
  const vulkan = /ggml_vulkan: \d+ = ([^|(\r\n]+)/.exec(text);
  if (vulkan) return { name: vulkan[1].trim(), vramMB: null };
  return null;
}

// NVIDIA's own tool, for when whisper.cpp's log doesn't name the card. It comes
// with the driver on Windows and Linux.
function nvidiaSmi() {
  return new Promise((resolve) => {
    execFile(
      'nvidia-smi',
      ['--query-gpu=name,memory.total', '--format=csv,noheader,nounits'],
      { timeout: 5000, windowsHide: true },
      (err, stdout) => {
        const [name, mb] = err ? [] : String(stdout).split(/\r?\n/)[0].split(',').map((s) => s.trim());
        resolve(name ? { name, vramMB: Number(mb) || null } : null);
      },
    );
  });
}

const cpuName = () => os.cpus()[0]?.model?.replace(/\s+/g, ' ').trim() || '';

// Apple silicon, including an Intel copy of the app running under Rosetta.
const appleSilicon = () => process.platform === 'darwin' && (process.arch === 'arm64' || /^Apple M/.test(cpuName()));

// This computer's hardware, once whisper.cpp has started (its log names the GPU).
async function collectSpecs({ backend, log }) {
  const kind = gpuKind(backend);
  let gpu = parseGpu(log);
  // NVIDIA's own tool fills in what the log left out (Vulkan builds don't log memory).
  if ((kind === 'cuda' || (kind === 'vulkan' && /nvidia/i.test(gpu?.name || ''))) && !gpu?.vramMB) gpu = (await nvidiaSmi()) || gpu;
  if (kind === 'metal' && !gpu) gpu = { name: cpuName(), vramMB: null };
  return {
    platform: process.platform,
    cpu: cpuName(),
    ramMB: Math.round(os.totalmem() / MIB),
    appleSilicon: appleSilicon(),
    gpu: kind ? { kind, name: gpu?.name || '', vramMB: gpu?.vramMB || null } : null,
  };
}

// Whether `device` (as another copy of the app describes itself) can run the
// speech model for this one: { ok, reason, plain, summary }. `reason` says why
// not; `plain` says it without hardware details, for Settings' simple view;
// `summary` names the hardware.
function checkHost(device) {
  const engine = device?.engine || {};
  const specs = device?.specs || {};
  const gpu = specs.gpu;
  const summary = gpu
    ? [gpu.name || 'GPU', gpu.kind !== 'metal' && gpu.vramMB ? gb(gpu.vramMB) : ''].filter(Boolean).join(' · ')
    : specs.cpu || '';
  const no = (reason, plain = reason) => ({ ok: false, reason, plain, summary });
  const slow = (reason) => no(reason, 'Too slow for live lectures');

  if (device?.link !== LINK_VERSION) return no('Update TNoteTaker on that computer to use it');
  if (!device.sharing) return no('Sharing is turned off on that computer');
  if (engine.state === 'starting') return no('Still loading its speech model');
  if (engine.state !== 'ready') return no('Its speech model isn’t running');
  if (!gpu) return slow('No GPU, so it’s too slow for live lectures');
  if (gpu.kind === 'metal') {
    if (!specs.appleSilicon) return slow('Needs a Mac with Apple silicon');
    if (specs.ramMB && specs.ramMB < MIN_APPLE_MEMORY_MB) return slow(`Needs 8 GB of memory (has ${gb(specs.ramMB)})`);
  } else if (!gpu.vramMB) {
    return no('Couldn’t tell how much memory its GPU has', 'Couldn’t tell if it’s fast enough for live lectures');
  } else if (gpu.vramMB < MIN_VRAM_MB) {
    return slow(`Needs a GPU with 4 GB of memory (has ${gb(gpu.vramMB)})`);
  }
  if (specs.ramMB && specs.ramMB < MIN_RAM_MB) return slow(`Needs 8 GB of RAM (has ${gb(specs.ramMB)})`);
  return { ok: true, reason: '', plain: '', summary };
}

module.exports = { LINK_VERSION, checkHost, collectSpecs, gpuKind, parseGpu };
