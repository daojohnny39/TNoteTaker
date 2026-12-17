'use strict';

// System/output audio loopback capture helpers (Linux PipeWire/PulseAudio +
// desktop loopback on Windows). Kept pure/injectable so all parsing and stream
// alignment logic is covered under Node tests.
//
// Not on macOS yet: there Chromium records the computer's audio only with Screen
// Recording allowed, an NSAudioCaptureUsageDescription in the app's Info.plist
// (scripts/mac-app.mjs adds it), and the System Audio Recording permission, and it
// hands over a dead track when one is missing. Turn it on once it's been tried there.

const { execFile: cpExecFile, spawn: cpSpawn } = require('node:child_process');
const fs = require('node:fs');
const path = require('node:path');

const SAMPLE_RATE = 16000;

/**
 * Parses `pw-dump` JSON output into deduplicated PipeWire sink descriptors.
 */
function parsePwDumpSinks(jsonText) {
  let nodes;
  try {
    nodes = JSON.parse(String(jsonText || ''));
  } catch {
    return [];
  }
  if (!Array.isArray(nodes)) return [];
  const seen = new Set();
  const outputs = [];
  for (const node of nodes) {
    if (node?.type !== 'PipeWire:Interface:Node') continue;
    const props = node?.info?.props;
    if (!props || props['media.class'] !== 'Audio/Sink') continue;
    const id = String(props['node.name'] || '').trim();
    if (!id || seen.has(id)) continue;
    seen.add(id);
    const label = String(props['node.description'] || props['node.nick'] || id).trim();
    outputs.push({ id, label });
  }
  return outputs;
}

/**
 * Parses `pactl list sinks` text output into PulseAudio sink descriptors.
 */
function parsePactlSinks(text) {
  const outputs = [];
  const seen = new Set();
  let current = null;
  for (const rawLine of String(text || '').split(/\r?\n/)) {
    if (/^Sink #\d+/.test(rawLine)) {
      if (current?.id && !seen.has(current.id)) {
        seen.add(current.id);
        outputs.push({ id: current.id, label: current.label || current.id });
      }
      current = { id: '', label: '' };
      continue;
    }
    if (!current) continue;
    const nameMatch = rawLine.match(/^\s*Name:\s*(.+)$/);
    if (nameMatch) {
      current.id = nameMatch[1].trim();
      continue;
    }
    const descMatch = rawLine.match(/^\s*Description:\s*(.+)$/);
    if (descMatch) current.label = descMatch[1].trim();
  }
  if (current?.id && !seen.has(current.id)) {
    seen.add(current.id);
    outputs.push({ id: current.id, label: current.label || current.id });
  }
  return outputs;
}

function commandExists(cmd) {
  const dirs = String(process.env.PATH || '').split(path.delimiter).filter(Boolean);
  for (const dir of dirs) {
    try {
      fs.accessSync(path.join(dir, cmd), fs.constants.X_OK);
      return true;
    } catch {
      // Try next PATH entry.
    }
  }
  return false;
}

function detectLinuxAudioBackend(hasCmd = commandExists) {
  if (hasCmd('pw-record') && hasCmd('pw-dump')) return 'pipewire';
  if (hasCmd('parec') && hasCmd('pactl')) return 'pulseaudio';
  return 'display';
}

function buildLoopbackSpawnSpec(backend, { deviceId = '', defaultSink = '' } = {}) {
  if (backend === 'pipewire') {
    const args = [
      '--raw',
      '--latency=20ms',
      '-P', '{ stream.capture.sink=true }',
      '--rate', String(SAMPLE_RATE),
      '--channels', '1',
      '--format', 's16',
    ];
    if (deviceId) args.push('--target', deviceId);
    args.push('-');
    return { command: 'pw-record', args };
  }
  if (backend === 'pulseaudio') {
    const sink = deviceId || defaultSink;
    const args = [
      '--raw',
      '--latency-msec=20',
      `--rate=${SAMPLE_RATE}`,
      '--channels=1',
      '--format=s16le',
    ];
    if (sink) args.push('--device', `${sink}.monitor`);
    return { command: 'parec', args };
  }
  return null;
}

/**
 * Combines a carry-over byte with a fresh stdout chunk and returns even-length
 * signed 16-bit PCM bytes plus any trailing odd leftover byte.
 */
function alignPcm16Chunk(chunk, leftover = null) {
  const combined = leftover?.length ? Buffer.concat([leftover, chunk]) : Buffer.from(chunk);
  const usable = combined.length - (combined.length % 2);
  return {
    pcm: usable > 0 ? combined.subarray(0, usable) : Buffer.alloc(0),
    leftover: usable < combined.length ? combined.subarray(usable) : null,
  };
}

function execText(execFileFn, cmd, args) {
  return new Promise((resolve, reject) => {
    execFileFn(cmd, args, { timeout: 3000, maxBuffer: 4 * 1024 * 1024 }, (err, stdout) => {
      if (err) reject(err);
      else resolve(String(stdout || ''));
    });
  });
}

/**
 * Creates a controller managing output device discovery and loopback audio capture.
 */
function createAudioLoopback({
  platform = process.platform,
  hasCommand = commandExists,
  execFile = cpExecFile,
  spawn = cpSpawn,
  onData = () => {},
  onError = () => {},
} = {}) {
  let proc = null;
  let runId = 0;

  // Stops the capture `session` (from start()), or whatever runs when none is given.
  // Returns false, doing nothing, when that capture was already replaced.
  function stop(session) {
    if (session !== undefined && session !== runId) return false;
    runId++;
    const current = proc;
    proc = null;
    if (!current) return true;
    try {
      current.kill('SIGTERM');
    } catch {
      // Ignore already-exited process.
    }
    const timer = setTimeout(() => {
      try {
        current.kill('SIGKILL');
      } catch {
        // Ignore.
      }
    }, 500);
    timer.unref?.();
    return true;
  }

  function backendMode() {
    if (platform === 'linux') return detectLinuxAudioBackend(hasCommand);
    if (platform === 'darwin') return 'unsupported';
    return 'display';
  }

  async function listOutputs() {
    const mode = backendMode();
    if (mode === 'unsupported') return { ok: true, supported: false, perDevice: false, mode, outputs: [] };
    if (mode === 'pipewire') {
      try {
        const raw = await execText(execFile, 'pw-dump', []);
        return { ok: true, supported: true, perDevice: true, mode, outputs: parsePwDumpSinks(raw) };
      } catch (err) {
        return { ok: false, supported: true, perDevice: false, mode: 'display', outputs: [], error: err.message };
      }
    }
    if (mode === 'pulseaudio') {
      try {
        const raw = await execText(execFile, 'pactl', ['list', 'sinks']);
        return { ok: true, supported: true, perDevice: true, mode, outputs: parsePactlSinks(raw) };
      } catch (err) {
        return { ok: false, supported: true, perDevice: false, mode: 'display', outputs: [], error: err.message };
      }
    }
    return { ok: true, supported: true, perDevice: false, mode: 'display', outputs: [] };
  }

  async function start(deviceId = '') {
    stop();
    const myRun = ++runId;
    const mode = backendMode();
    if (mode === 'unsupported') return { ok: false, mode, error: 'This computer can’t record audio out yet, so this records the microphone only.' };
    if (mode === 'display') return { ok: true, mode: 'display', session: myRun };

    let defaultSink = '';
    if (mode === 'pulseaudio' && !deviceId) {
      defaultSink = (await execText(execFile, 'pactl', ['get-default-sink']).catch(() => '')).trim();
    }
    if (myRun !== runId) return { ok: false, cancelled: true };

    const spec = buildLoopbackSpawnSpec(mode, { deviceId: String(deviceId || '').trim(), defaultSink });
    if (!spec) return { ok: true, mode: 'display', session: myRun };

    const child = spawn(spec.command, spec.args, { stdio: ['ignore', 'pipe', 'pipe'] });
    proc = child;
    let leftover = null;
    let stderr = '';
    let gotAudio = false;

    child.stdout.on('data', (chunk) => {
      if (myRun !== runId) return;
      gotAudio = true;
      const aligned = alignPcm16Chunk(chunk, leftover);
      leftover = aligned.leftover;
      if (aligned.pcm.length > 0) onData(aligned.pcm);
    });
    child.stderr.on('data', (chunk) => {
      if (stderr.length < 1000) stderr += chunk.toString('utf8');
    });
    child.on('error', (err) => {
      if (myRun !== runId) return;
      proc = null;
      onError(`Couldn’t capture audio output: ${err.message}`);
    });
    child.on('close', (code) => {
      if (myRun !== runId) return;
      proc = null;
      if (code && code !== 0) {
        const detail = stderr.trim();
        onError(detail ? `Audio output capture stopped: ${detail}` : 'Audio output capture stopped.');
      } else if (!gotAudio) {
        onError('Audio output capture closed without audio.');
      }
    });

    return { ok: true, mode, session: myRun };
  }

  return { listOutputs, start, stop };
}

module.exports = {
  SAMPLE_RATE,
  parsePwDumpSinks,
  parsePactlSinks,
  detectLinuxAudioBackend,
  buildLoopbackSpawnSpec,
  alignPcm16Chunk,
  createAudioLoopback,
};
