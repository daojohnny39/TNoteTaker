'use strict';

// The audio behind a transcript: every frame the transcriber receives, kept as
// 16-bit PCM in one-minute blocks. Sample i is at i / 16000 seconds on the
// transcript's timeline, so a paragraph's timestamp is also where its words are
// in the recording. That's about 115 MB an hour, held in memory until the
// transcript is cleared or the app closes.
//
// No DOM here, so it also runs under Node for the tests in test/.

(function (root) {
  const SAMPLE_RATE = 16000;
  const BLOCK = SAMPLE_RATE * 60;

  class Recording {
    constructor(blockSize = BLOCK) {
      this.blockSize = blockSize;
      this.blocks = []; // Int16Array(blockSize) each; only the last one is still filling
      this.length = 0; // samples
    }

    get seconds() {
      return this.length / SAMPLE_RATE;
    }

    // Adds float samples (-1 to 1) to the end.
    append(samples) {
      for (let i = 0; i < samples.length; ) {
        if (this.length === this.blocks.length * this.blockSize) this.blocks.push(new Int16Array(this.blockSize));
        const block = this.blocks.at(-1);
        const offset = this.length % this.blockSize;
        const n = Math.min(samples.length - i, this.blockSize - offset);
        for (let j = 0; j < n; j++) block[offset + j] = Math.max(-1, Math.min(1, samples[i + j])) * 0x7fff;
        i += n;
        this.length += n;
      }
    }

    // Samples [from, to) as floats, for playback.
    read(from, to) {
      const start = Math.max(0, Math.min(from, this.length));
      const end = Math.max(start, Math.min(to, this.length));
      const out = new Float32Array(end - start);
      for (let i = start; i < end; ) {
        const block = this.blocks[Math.floor(i / this.blockSize)];
        const offset = i % this.blockSize;
        const n = Math.min(end - i, this.blockSize - offset);
        for (let j = 0; j < n; j++) out[i - start + j] = block[offset + j] / 0x7fff;
        i += n;
      }
      return out;
    }

    // The first `length` samples as 16-bit PCM, one block at a time, for saving.
    // Samples already written never change, so this is safe while recording goes on.
    *pieces(length = this.length) {
      const end = Math.min(length, this.length);
      for (let start = 0; start < end; start += this.blockSize) {
        const block = this.blocks[start / this.blockSize];
        const n = Math.min(this.blockSize, end - start);
        yield n === this.blockSize ? block : block.slice(0, n);
      }
    }
  }

  const api = { Recording, SAMPLE_RATE };
  if (typeof module === 'object' && module.exports) module.exports = api;
  else root.Recordings = api;
})(typeof globalThis !== 'undefined' ? globalThis : this);
