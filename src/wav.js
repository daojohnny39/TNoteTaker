'use strict';

// WAV files of 16 kHz mono 16-bit PCM: the audio chunks sent to whisper-server,
// and saved recordings, which arrive from the window a block at a time.

const fs = require('node:fs');
const path = require('node:path');

const SAMPLE_RATE = 16000;
const HEADER_BYTES = 44;
// The RIFF size field is 32 bits, which allows about 37 hours.
const MAX_SAMPLES = Math.floor((0xffffffff - (HEADER_BYTES - 8)) / 2);

function wavHeader(dataBytes) {
  const header = Buffer.alloc(HEADER_BYTES);
  header.write('RIFF', 0);
  header.writeUInt32LE(HEADER_BYTES - 8 + dataBytes, 4);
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
  header.writeUInt32LE(dataBytes, 40);
  return header;
}

const pcmBytes = (pcm) => Buffer.from(pcm.buffer, pcm.byteOffset, pcm.byteLength);

// One 16-bit PCM chunk → WAV file bytes.
function encodeWav(pcm) {
  return Buffer.concat([wavHeader(pcm.byteLength), pcmBytes(pcm)]);
}

// FileHandle.write() may write less than it was given; keep going until it's all out.
async function writeAll(file, bytes) {
  for (let offset = 0; offset < bytes.length; ) {
    const { bytesWritten } = await file.write(bytes, offset, bytes.length - offset);
    if (!bytesWritten) throw new Error('The disk stopped taking data.');
    offset += bytesWritten;
  }
}

// Writes a WAV of a known length piece by piece. It goes to a temporary file next
// to the target and replaces the target only once every sample is in, so a save
// that fails part-way leaves an existing file as it was.
class WavWriter {
  constructor(filePath, samples, file, tempPath) {
    this.filePath = filePath;
    this.samples = samples;
    this.file = file;
    this.tempPath = tempPath;
    this.written = 0;
    this.writing = false;
    this.done = false;
  }

  static async create(filePath, samples) {
    if (!Number.isSafeInteger(samples) || samples <= 0) throw new Error('There is no audio to save.');
    if (samples > MAX_SAMPLES) throw new Error('The recording is too long for a WAV file.');
    const tempPath = path.join(path.dirname(filePath), `.${path.basename(filePath)}.${process.pid}.part`);
    const file = await fs.promises.open(tempPath, 'w');
    const writer = new WavWriter(filePath, samples, file, tempPath);
    try {
      await writeAll(file, wavHeader(samples * 2));
    } catch (err) {
      await writer.abort();
      throw err;
    }
    return writer;
  }

  // Appends samples. Calls must not overlap.
  async write(pcm) {
    if (this.done) throw new Error('This save already ended.');
    if (this.writing) throw new Error('The previous piece is still being written.');
    if (!(pcm instanceof Int16Array) || this.written + pcm.length > this.samples) {
      throw new Error('Invalid audio for the recording.');
    }
    this.writing = true;
    try {
      await writeAll(this.file, pcmBytes(pcm));
      this.written += pcm.length;
    } finally {
      this.writing = false;
    }
  }

  // Puts the file in place. Fails, and removes the temporary file, unless every
  // sample was written.
  async finish() {
    if (this.done) throw new Error('This save already ended.');
    if (this.writing) throw new Error('The last piece is still being written.');
    if (this.written !== this.samples) {
      await this.abort();
      throw new Error('The recording was cut short.');
    }
    this.done = true;
    try {
      await this.file.close();
      await fs.promises.rename(this.tempPath, this.filePath);
    } catch (err) {
      await fs.promises.rm(this.tempPath, { force: true }).catch(() => {});
      throw err;
    }
  }

  async abort() {
    if (this.done) return;
    this.done = true;
    await this.file.close().catch(() => {});
    await fs.promises.rm(this.tempPath, { force: true }).catch(() => {});
  }

  // For quitting: no waiting, just make sure the temporary file goes away.
  abortNow() {
    if (this.done) return;
    this.done = true;
    try {
      // Works with the file still open: Node opens files with delete sharing on
      // Windows, so it goes away when the process exits.
      fs.rmSync(this.tempPath, { force: true });
    } catch {
      // Best effort; the app is quitting.
    }
  }
}

module.exports = { SAMPLE_RATE, MAX_SAMPLES, wavHeader, encodeWav, WavWriter };
