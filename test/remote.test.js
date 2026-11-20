'use strict';

// Tests for the audio side of src/renderer/remote.js: each pass sends only the
// audio the other computer doesn't have yet, and the other computer always
// transcribes exactly the samples the pass asked for.

const test = require('node:test');
const assert = require('node:assert/strict');
const { HostAudio, Uplink, checkRequest, packAudio, unpackAudio, CHUNK_SAMPLES } = require('../src/renderer/remote.js');

const FRAME = 1600;

// A timeline whose sample at position i is i (mod 2^15), so any slice can be checked.
const timeline = (from, to) => Int16Array.from({ length: to - from }, (_, i) => (from + i) % 32768);

// Runs one pass through Uplink → packed audio → HostAudio, as RemoteLink and
// RemoteHost do. Returns the samples sent and what the host transcribes.
function pass(uplink, host, stream, from, to) {
  const pcm = timeline(from, to);
  let sent = 0;
  for (let attempt = 0; attempt < 2; attempt++) {
    const { at, offset } = uplink.plan(stream, from, pcm.length);
    for (let i = offset; i < pcm.length; i += CHUNK_SAMPLES) {
      const chunk = unpackAudio(packAudio(stream, at + (i - offset), pcm.subarray(i, Math.min(i + CHUNK_SAMPLES, pcm.length))));
      host.append(chunk.stream, chunk.at, chunk.pcm);
      sent += chunk.pcm.length;
    }
    uplink.sent(stream, from, to);
    const got = host.take(stream, from, to);
    if (got) return { sent, got };
    uplink.reset();
  }
  throw new Error('the host never got the audio');
}

test('previews of a growing utterance send each sample once', () => {
  const uplink = new Uplink();
  const host = new HostAudio();
  let total = 0;
  for (let frames = 10; frames <= 150; frames += 5) {
    const { sent, got } = pass(uplink, host, 1, 0, frames * FRAME);
    assert.deepEqual(got, timeline(0, frames * FRAME));
    total += sent;
  }
  assert.equal(total, 150 * FRAME);
});

test('a final pass over less than the last preview sends nothing new, and the next utterance carries on', () => {
  const uplink = new Uplink();
  const host = new HostAudio();
  pass(uplink, host, 1, 0, 60 * FRAME);
  const final = pass(uplink, host, 1, 0, 52 * FRAME);
  assert.equal(final.sent, 0);
  assert.deepEqual(final.got, timeline(0, 52 * FRAME));
  // The next utterance starts where the cut was: only audio past what the host has goes out.
  const next = pass(uplink, host, 1, 52 * FRAME, 70 * FRAME);
  assert.equal(next.sent, 10 * FRAME);
  assert.deepEqual(next.got, timeline(52 * FRAME, 70 * FRAME));
});

test('a gap in the timeline, a new stream, or a host that lost audio all send the whole pass again', () => {
  const uplink = new Uplink();
  const host = new HostAudio();
  pass(uplink, host, 1, 0, 20 * FRAME);
  // Silence was dropped between utterances, past the end of what was sent.
  const gap = pass(uplink, host, 1, 40 * FRAME, 50 * FRAME);
  assert.equal(gap.sent, 10 * FRAME);
  assert.deepEqual(gap.got, timeline(40 * FRAME, 50 * FRAME));
  // Clear starts a new stream at 0.
  const cleared = pass(uplink, host, 2, 0, 10 * FRAME);
  assert.equal(cleared.sent, 10 * FRAME);
  // The host restarted its copy (a new link): the first try comes back empty and the retry sends everything.
  const fresh = new HostAudio();
  const again = pass(uplink, fresh, 2, 0, 15 * FRAME);
  assert.equal(again.sent, 5 * FRAME + 15 * FRAME);
  assert.deepEqual(again.got, timeline(0, 15 * FRAME));
});

test('long passes go out in chunks that fit a data channel message', () => {
  const pcm = timeline(0, CHUNK_SAMPLES * 2 + 123);
  const uplink = new Uplink();
  const host = new HostAudio();
  const { at, offset } = uplink.plan(1, 0, pcm.length);
  const sizes = [];
  for (let i = offset; i < pcm.length; i += CHUNK_SAMPLES) {
    const packed = packAudio(1, at + i, pcm.subarray(i, Math.min(i + CHUNK_SAMPLES, pcm.length)));
    sizes.push(packed.byteLength);
    const chunk = unpackAudio(packed);
    host.append(chunk.stream, chunk.at, chunk.pcm);
  }
  assert.ok(sizes.every((size) => size <= 8 + CHUNK_SAMPLES * 2));
  assert.deepEqual(host.take(1, 0, pcm.length), pcm);
});

test('the host keeps a bounded amount of audio', () => {
  const host = new HostAudio(10 * FRAME);
  host.append(1, 0, timeline(0, 25 * FRAME));
  assert.equal(host.start, 15 * FRAME);
  assert.equal(host.take(1, 0, 20 * FRAME), null);
  assert.deepEqual(host.take(1, 15 * FRAME, 25 * FRAME), timeline(15 * FRAME, 25 * FRAME));
});

test('malformed audio messages and requests are refused', () => {
  assert.equal(unpackAudio(new ArrayBuffer(4)), null);
  assert.equal(unpackAudio(new ArrayBuffer(9)), null);
  assert.equal(unpackAudio(new ArrayBuffer(8 + CHUNK_SAMPLES * 2 + 2)), null);
  assert.equal(unpackAudio('text'), null);
  const ok = { id: 1, stream: 1, from: 0, to: 16000, prompt: '', final: false };
  assert.equal(checkRequest(ok), '');
  assert.notEqual(checkRequest({ ...ok, to: 0 }), '');
  assert.notEqual(checkRequest({ ...ok, to: 16000 * 61 }), '');
  assert.notEqual(checkRequest({ ...ok, prompt: 'x'.repeat(3000) }), '');
  assert.notEqual(checkRequest({ ...ok, from: -1 }), '');
  assert.notEqual(checkRequest({ ...ok, id: 'a' }), '');
});
