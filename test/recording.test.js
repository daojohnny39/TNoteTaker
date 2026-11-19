'use strict';

// Tests for src/renderer/recording.js (the audio kept behind a transcript) and
// src/wav.js (how a saved recording is written).

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { Recording, SAMPLE_RATE } = require('../src/renderer/recording.js');
const { WavWriter, wavHeader, encodeWav } = require('../src/wav.js');

// A ramp from -1 to 1, so every sample is different.
const ramp = (n, offset = 0) => Float32Array.from({ length: n }, (_, i) => ((i + offset) % 200) / 100 - 1);
const toInt16 = (x) => Math.trunc(Math.max(-1, Math.min(1, x)) * 0x7fff);

function concat(pieces) {
  const out = new Int16Array(pieces.reduce((n, p) => n + p.length, 0));
  let at = 0;
  for (const piece of pieces) {
    out.set(piece, at);
    at += piece.length;
  }
  return out;
}

test('appends across block boundaries and reads back any range', () => {
  const recording = new Recording(7); // tiny blocks, so frames straddle them
  const frames = [ramp(5), ramp(5, 5), ramp(9, 10), ramp(1, 19)];
  for (const frame of frames) recording.append(frame);
  assert.equal(recording.length, 20);
  assert.equal(recording.blocks.length, 3);

  const all = Float32Array.from(frames.flatMap((f) => [...f]));
  for (const [from, to] of [[0, 20], [3, 15], [6, 8], [7, 14], [19, 20], [0, 0]]) {
    const got = recording.read(from, to);
    assert.equal(got.length, to - from);
    got.forEach((x, i) => assert.equal(Math.round(x * 0x7fff), toInt16(all[from + i]), `sample ${from + i}`));
  }
});

test('reads clamp to the recording', () => {
  const recording = new Recording(4);
  recording.append(ramp(6));
  assert.equal(recording.read(-5, 3).length, 3);
  assert.equal(recording.read(4, 100).length, 2);
  assert.equal(recording.read(10, 20).length, 0);
  assert.equal(recording.read(5, 2).length, 0);
});

test('clips out-of-range samples instead of wrapping', () => {
  const recording = new Recording(4);
  recording.append(Float32Array.of(2, -2, 0.5, NaN));
  assert.deepEqual([...recording.blocks[0]], [0x7fff, -0x7fff, toInt16(0.5), 0]);
});

test('pieces cover exactly the requested samples, a block at a time', () => {
  const recording = new Recording(8);
  recording.append(ramp(21));
  const pieces = [...recording.pieces()];
  assert.deepEqual(pieces.map((p) => p.length), [8, 8, 5]);
  assert.deepEqual([...concat(pieces)], [...ramp(21)].map(toInt16));
  // A save started earlier stops where it started, even after more audio came in.
  const earlier = [...recording.pieces(16)];
  assert.deepEqual(earlier.map((p) => p.length), [8, 8]);
  assert.deepEqual([...recording.pieces(100)].map((p) => p.length), [8, 8, 5]);
  assert.deepEqual([...new Recording().pieces()], []);
});

test('seconds follow the 16 kHz timeline', () => {
  const recording = new Recording();
  for (let i = 0; i < 25; i++) recording.append(new Float32Array(1600)); // 25 frames of 100 ms
  assert.equal(recording.seconds, 2.5);
  assert.equal(SAMPLE_RATE, 16000);
});

const tempDir = () => fs.mkdtempSync(path.join(os.tmpdir(), 'tnt-wav-'));

function parseWav(bytes) {
  assert.equal(bytes.toString('latin1', 0, 4), 'RIFF');
  assert.equal(bytes.readUInt32LE(4), bytes.length - 8);
  assert.equal(bytes.toString('latin1', 8, 16), 'WAVEfmt ');
  assert.equal(bytes.readUInt16LE(20), 1); // PCM
  assert.equal(bytes.readUInt16LE(22), 1); // mono
  assert.equal(bytes.readUInt32LE(24), 16000);
  assert.equal(bytes.readUInt16LE(34), 16);
  assert.equal(bytes.toString('latin1', 36, 40), 'data');
  const dataBytes = bytes.readUInt32LE(40);
  assert.equal(dataBytes, bytes.length - 44);
  return new Int16Array(bytes.buffer.slice(bytes.byteOffset + 44, bytes.byteOffset + 44 + dataBytes));
}

test('encodeWav wraps one chunk', () => {
  const pcm = Int16Array.of(1, -2, 3, 32767, -32768);
  assert.deepEqual([...parseWav(encodeWav(pcm))], [...pcm]);
  assert.equal(wavHeader(10).length, 44);
});

test('WavWriter writes a recording piece by piece and replaces the target only at the end', async () => {
  const dir = tempDir();
  const target = path.join(dir, 'lecture.wav');
  fs.writeFileSync(target, 'old file');
  const recording = new Recording(8);
  recording.append(ramp(21));

  const writer = await WavWriter.create(target, recording.length);
  for (const piece of recording.pieces()) await writer.write(piece);
  assert.equal(fs.readFileSync(target, 'utf8'), 'old file'); // untouched until finish
  await writer.finish();

  assert.deepEqual([...parseWav(fs.readFileSync(target))], [...ramp(21)].map(toInt16));
  assert.deepEqual(fs.readdirSync(dir), ['lecture.wav']);
});

test('WavWriter refuses short or overlong saves and leaves no temporary file', async () => {
  const dir = tempDir();
  const target = path.join(dir, 'lecture.wav');
  fs.writeFileSync(target, 'old file');

  const short = await WavWriter.create(target, 10);
  await short.write(new Int16Array(6));
  await assert.rejects(short.finish(), /cut short/);
  assert.deepEqual(fs.readdirSync(dir), ['lecture.wav']);
  assert.equal(fs.readFileSync(target, 'utf8'), 'old file');

  const long = await WavWriter.create(target, 4);
  await assert.rejects(long.write(new Int16Array(5)), /Invalid audio/);
  await assert.rejects(long.write(new Float32Array(2)), /Invalid audio/);
  await long.abort();
  await assert.rejects(long.write(new Int16Array(1)), /already ended/);
  assert.deepEqual(fs.readdirSync(dir), ['lecture.wav']);

  const quitting = await WavWriter.create(target, 4);
  quitting.abortNow();
  await quitting.file.close(); // what exiting does; Windows lists a deleted open file until then
  assert.deepEqual(fs.readdirSync(dir), ['lecture.wav']);

  await assert.rejects(WavWriter.create(target, 0), /no audio/);
  await assert.rejects(WavWriter.create(target, 2 ** 31), /too long/);
});

test('WavWriter finishes short writes and fails when the disk takes nothing', async () => {
  // A file handle that takes at most 3 bytes per call.
  const taken = [];
  const trickle = {
    write: async (bytes, offset, length) => {
      const n = Math.min(3, length);
      taken.push(...bytes.subarray(offset, offset + n));
      return { bytesWritten: n };
    },
    close: async () => {},
  };
  const dir = tempDir();
  const writer = new WavWriter(path.join(dir, 'a.wav'), 4, trickle, path.join(dir, 'a.part'));
  const pcm = Int16Array.of(1, -2, 300, -32768);
  await writer.write(pcm);
  assert.equal(writer.written, 4);
  assert.deepEqual(taken, [...Buffer.from(pcm.buffer)]);

  const stuck = { write: async () => ({ bytesWritten: 0 }), close: async () => {} };
  const stuckWriter = new WavWriter(path.join(dir, 'b.wav'), 4, stuck, path.join(dir, 'b.part'));
  await assert.rejects(stuckWriter.write(pcm), /stopped taking data/);
  assert.equal(stuckWriter.written, 0);
});

test('WavWriter rejects overlapping writes', async () => {
  const dir = tempDir();
  const writer = await WavWriter.create(path.join(dir, 'a.wav'), 4);
  const first = writer.write(new Int16Array(2));
  await assert.rejects(writer.write(new Int16Array(2)), /still being written/);
  await first;
  await writer.write(new Int16Array(2));
  await writer.finish();
  assert.equal(parseWav(fs.readFileSync(path.join(dir, 'a.wav'))).length, 4);
});
