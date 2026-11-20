'use strict';

// Tests for src/specs.js: which computers are fast enough to run Whisper for
// another one, and reading the GPU from whisper.cpp's log.

const test = require('node:test');
const assert = require('node:assert/strict');
const { LINK_VERSION, checkHost, gpuKind, parseGpu } = require('../src/specs.js');

const GB = 1024;

function device({ engine, specs, ...rest } = {}) {
  return {
    link: LINK_VERSION,
    sharing: true,
    engine: { state: 'ready', backend: 'NVIDIA GPU (CUDA)', ...engine },
    specs: { cpu: 'AMD Ryzen 7 7800X3D', ramMB: 32 * GB, appleSilicon: false, gpu: { kind: 'cuda', name: 'NVIDIA GeForce RTX 5070', vramMB: 12199 }, ...specs },
    ...rest,
  };
}

test('a desktop with an RTX 5070 qualifies', () => {
  const result = checkHost(device());
  assert.equal(result.ok, true);
  assert.equal(result.summary, 'NVIDIA GeForce RTX 5070 · 12 GB');
});

test('an Apple silicon Mac with 16 GB qualifies', () => {
  const result = checkHost(
    device({ engine: { backend: 'Apple GPU (Metal)' }, specs: { cpu: 'Apple M1 Pro', ramMB: 16 * GB, appleSilicon: true, gpu: { kind: 'metal', name: 'Apple M1 Pro', vramMB: null } } }),
  );
  assert.equal(result.ok, true);
  assert.equal(result.summary, 'Apple M1 Pro');
});

test('a computer running Whisper on its CPU is too slow', () => {
  const result = checkHost(device({ engine: { backend: 'CPU, 8 threads' }, specs: { gpu: null } }));
  assert.equal(result.ok, false);
  assert.match(result.reason, /No GPU/);
  assert.equal(result.summary, 'AMD Ryzen 7 7800X3D');
});

test('a GPU with less than 4 GB is too small, and 4 GB cards that report a little less pass', () => {
  assert.equal(checkHost(device({ specs: { gpu: { kind: 'cuda', name: 'GTX 1050', vramMB: 2048 } } })).ok, false);
  assert.match(checkHost(device({ specs: { gpu: { kind: 'cuda', name: 'GTX 1050', vramMB: 2048 } } })).reason, /4 GB.*has 2 GB/);
  assert.equal(checkHost(device({ specs: { gpu: { kind: 'cuda', name: 'GTX 1650', vramMB: 3911 } } })).ok, true);
});

test('a GPU whose memory can’t be read is grayed out', () => {
  const vulkan = checkHost(device({ engine: { backend: 'GPU (Vulkan)' }, specs: { gpu: { kind: 'vulkan', name: 'AMD Radeon', vramMB: null } } }));
  assert.equal(vulkan.ok, false);
  assert.match(vulkan.reason, /memory its GPU has/);
  assert.equal(checkHost(device({ specs: { gpu: { kind: 'cuda', name: 'NVIDIA', vramMB: null } } })).ok, false);
});

test('8 GB of RAM is the floor', () => {
  assert.equal(checkHost(device({ specs: { ramMB: 7.7 * GB } })).ok, true);
  const small = checkHost(device({ specs: { ramMB: 4 * GB } }));
  assert.equal(small.ok, false);
  assert.match(small.reason, /8 GB of RAM/);
});

test('Macs need Apple silicon and 8 GB', () => {
  const metal = { kind: 'metal', name: 'AMD Radeon Pro 5500M', vramMB: null };
  assert.match(checkHost(device({ specs: { gpu: metal, appleSilicon: false } })).reason, /Apple silicon/);
  assert.match(checkHost(device({ specs: { gpu: { ...metal, name: 'Apple M1' }, appleSilicon: true, ramMB: 4 * GB } })).reason, /8 GB of memory/);
});

test('a computer that is still loading, stopped, not sharing or on another version is unavailable', () => {
  assert.match(checkHost(device({ engine: { state: 'starting' } })).reason, /loading/);
  assert.match(checkHost(device({ engine: { state: 'error' } })).reason, /isn’t running/);
  assert.match(checkHost(device({ sharing: false })).reason, /Sharing is turned off/);
  assert.match(checkHost(device({ link: LINK_VERSION + 1 })).reason, /Update TNoteTaker/);
  assert.equal(checkHost(null).ok, false);
});

test('Settings’ simple view gets each reason without hardware details', () => {
  assert.equal(checkHost(device()).plain, '');
  const slow = 'Too slow for live lectures';
  assert.equal(checkHost(device({ specs: { gpu: null } })).plain, slow);
  assert.equal(checkHost(device({ specs: { gpu: { kind: 'cuda', name: 'GTX 1050', vramMB: 2048 } } })).plain, slow);
  assert.equal(checkHost(device({ specs: { ramMB: 4 * GB } })).plain, slow);
  assert.equal(checkHost(device({ specs: { gpu: { kind: 'metal', name: 'AMD Radeon Pro 5500M', vramMB: null }, appleSilicon: false } })).plain, slow);
  assert.match(checkHost(device({ specs: { gpu: { kind: 'vulkan', name: 'AMD Radeon', vramMB: null } } })).plain, /Couldn’t tell if it’s fast enough/);
  // Reasons that are plain already stay the same.
  for (const changed of [{ sharing: false }, { link: LINK_VERSION + 1 }, { engine: { state: 'starting' } }]) {
    const result = checkHost(device(changed));
    assert.equal(result.plain, result.reason);
  }
});

test('reads the GPU from whisper.cpp logs', () => {
  const cuda = [
    'ggml_cuda_init: found 1 CUDA devices (Total VRAM: 12199 MiB):\r',
    '  Device 0: NVIDIA GeForce RTX 5070, compute capability 12.0, VMM: yes, VRAM: 12199 MiB\r',
    'load_backend: loaded CUDA backend from ggml-cuda.dll\r',
  ].join('\n');
  assert.deepEqual(parseGpu(cuda), { name: 'NVIDIA GeForce RTX 5070', vramMB: 12199 });

  const olderCuda = 'ggml_cuda_init: found 1 CUDA devices (Total VRAM: 6144 MiB):\n  Device 0: NVIDIA GeForce RTX 2060, compute capability 7.5, VMM: yes\n';
  assert.deepEqual(parseGpu(olderCuda), { name: 'NVIDIA GeForce RTX 2060', vramMB: 6144 });

  assert.deepEqual(parseGpu('ggml_metal_device_init: GPU name:   Apple M1 Pro\n'), { name: 'Apple M1 Pro', vramMB: null });
  assert.deepEqual(parseGpu('ggml_metal_init: found device: Apple M2\n'), { name: 'Apple M2', vramMB: null });
  assert.equal(parseGpu('whisper_model_load: CPU total size = 573.40 MB\n'), null);
});

test('maps backend labels to GPU kinds', () => {
  assert.equal(gpuKind('NVIDIA GPU (CUDA)'), 'cuda');
  assert.equal(gpuKind('Apple GPU (Metal)'), 'metal');
  assert.equal(gpuKind('GPU (Vulkan)'), 'vulkan');
  assert.equal(gpuKind('CPU, 8 threads'), null);
  assert.equal(gpuKind(null), null);
});
