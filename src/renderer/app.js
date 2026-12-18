'use strict';

// Live transcription loop.
//
// Audio arrives in 100 ms frames at 16 kHz. The frames since the last finished
// stretch of speech form the "open utterance". While someone talks, the open
// utterance is re-transcribed about once a second and shown in grey (a preview).
// When the speaker pauses, or the utterance reaches 15 s, it gets a final pass,
// the text turns solid, and that audio is dropped. Whisper never sees more than
// ~15 s at once, so each pass stays fast.
//
// The final pass also takes a voice print of the utterance. voices.js uses those
// to tell speakers apart, keep the instructor and questions about the lecture,
// and fold away side talk. A voice that takes over without a pause also ends the
// utterance, so each one holds a single voice.
//
// Every frame is also kept in a Recording (recording.js) on the same timeline,
// so a paragraph's timestamp plays its words back, and the toolbar saves the
// audio as a WAV file.
//
// Passes go to `engine`: this computer's Whisper, or another of the student's
// computers that's signed in to the same account (remote.js).
//
// The kept transcript also feeds the notes: every few sentences, NotesEngine
// (notes-core.js) asks the AI account for notes on them, and the Board
// (notes.js) draws those on the page to the right of the transcript.

const SAMPLE_RATE = 16000;
const FRAME = 1600; // 100 ms
const FRAMES_PER_SECOND = SAMPLE_RATE / FRAME;
const MIN_PREVIEW_FRAMES = 10; // don't preview less than 1 s of audio
const MIN_SPEECH_FRAMES = 3; // ignore blips shorter than 0.3 s
const PREVIEW_EVERY = 5; // re-transcribe after each 0.5 s of new audio (slow machines just run back to back)
const END_PAUSE = 7; // 0.7 s of quiet ends an utterance
const KEEP_AFTER_SPEECH = 3; // keep 0.3 s of quiet at the end of an utterance
const KEEP_BEFORE_SPEECH = 5; // keep 0.5 s of quiet before speech starts
const MAX_UTTERANCE = 150; // force a cut after 15 s of continuous talk...
const CUT_SEARCH = 40; // ...at the quietest point in its last 4 s
const PROMPT_CHARS = 200; // recent text passed to Whisper as context
const HISTORY_CHARS = 1000; // finished text kept for that context
const NEW_PARAGRAPH_GAP = 4; // seconds of silence that start a new paragraph
const PARAGRAPH_CHARS = 700; // or the first sentence end past this length
const SETTLE_MS = 700; // committed text can be edited once solid; this backs up its 600 ms fade's animationend
const MIN_PRINT_SPEECH = 0.6; // seconds of speech worth taking a voice print of
const CHANGE_WINDOW = 20; // a new voice shows as the last 2 s sounding unlike...
const CHANGE_HEAD = 30; // ...the 3 s before them
const MIN_CHANGE_HEAD = 15; // frames of speech those 3 s need
const CHANGE_EVERY = 5; // frames of new audio between checks
const CHANGE_SIMILARITY = 0.45; // prints less alike than this are different voices
const MAX_CHANGE_SEARCH = 60; // look this far back for where the new voice came in
const CHANGE_CANDIDATES = 8; // quiet points tried as the place where it came in
const VOTE_WINDOW = 10; // 1 s stretches that vote on which voice they sound like...
const VOTE_STEP = 2; // ...every 0.2 s or more...
const MAX_VOTES = 16; // ...but no more than this many
const CHANGE_BUDGET = 1000; // ms to find the cut before settling for the quietest point

// Runs on the audio thread: collects samples into 100 ms frames, and feeds
// optional PCM chunks from the chosen audio output monitor into the mix.
const WORKLET_SOURCE = `
class FrameCollector extends AudioWorkletProcessor {
  constructor() {
    super();
    this.frame = new Float32Array(${FRAME});
    this.filled = 0;
  }
  process(inputs) {
    const channel = inputs[0] && inputs[0][0];
    if (channel) {
      for (let i = 0; i < channel.length; i++) {
        this.frame[this.filled++] = channel[i];
        if (this.filled === ${FRAME}) {
          this.port.postMessage(this.frame, [this.frame.buffer]);
          this.frame = new Float32Array(${FRAME});
          this.filled = 0;
        }
      }
    }
    return true;
  }
}
class PcmStreamSource extends AudioWorkletProcessor {
  constructor() {
    super();
    this.maxBuffered = ${SAMPLE_RATE} * 0.25;
    this.queue = [];
    this.headOffset = 0;
    this.buffered = 0;
    this.port.onmessage = (event) => {
      if (event.data === 'clear') {
        this.queue = [];
        this.headOffset = 0;
        this.buffered = 0;
        return;
      }
      const chunk = event.data;
      if (!chunk || !chunk.length) return;
      this.queue.push(chunk);
      this.buffered += chunk.length;
      while (this.buffered > this.maxBuffered && this.queue.length > 1) {
        const dropped = this.queue.shift();
        this.buffered -= dropped.length - this.headOffset;
        this.headOffset = 0;
      }
    };
  }
  process(_inputs, outputs) {
    const out = outputs[0] && outputs[0][0];
    if (!out) return true;
    let filled = 0;
    while (filled < out.length && this.queue.length) {
      const head = this.queue[0];
      const take = Math.min(out.length - filled, head.length - this.headOffset);
      out.set(head.subarray(this.headOffset, this.headOffset + take), filled);
      filled += take;
      this.headOffset += take;
      this.buffered -= take;
      if (this.headOffset >= head.length) {
        this.queue.shift();
        this.headOffset = 0;
      }
    }
    for (let i = filled; i < out.length; i++) out[i] = 0;
    return true;
  }
}
registerProcessor('frame-collector', FrameCollector);
registerProcessor('pcm-stream-source', PcmStreamSource);
`;

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
let streamCount = 0; // each new transcript timeline gets its own number, for remote.js

function cleanText(text) {
  return text
    .replace(/\[[^\]]*\]/g, ' ') // [BLANK_AUDIO], [Music]
    .replace(/\([^)]*\b(?:music|applause|laugh\w*|silence|noise|inaudible|cough\w*)\b[^)]*\)/gi, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

// Float samples → 16-bit PCM, the format the main process expects.
function toPcm(audio) {
  const pcm = new Int16Array(audio.length);
  for (let i = 0; i < audio.length; i++) pcm[i] = Math.max(-1, Math.min(1, audio[i])) * 0x7fff;
  return pcm;
}

function formatTime(seconds) {
  const s = Math.max(0, Math.floor(seconds));
  const h = Math.floor(s / 3600);
  const m = Math.floor((s % 3600) / 60);
  const pad = (n) => String(n).padStart(2, '0');
  return h ? `${h}:${pad(m)}:${pad(s % 60)}` : `${pad(m)}:${pad(s % 60)}`;
}

// ---------------------------------------------------------------------------
// Audio input: microphone or a recording, resampled to 16 kHz mono.

class AudioInput {
  constructor(onFrame) {
    this.onFrame = onFrame;
    this.ctx = null;
    this.source = null;
    this.stream = null;
    this.limiter = null;
    this.loopbackNode = null;
    this.loopbackSource = null;
    this.loopbackStream = null;
    this.loopbackActive = false;
    this.loopbackSession = null; // the main process's capture, so only this one is stopped
    this.loopbackLost = null; // back to the microphone alone when audio out goes away
    this.micRequest = 0; // bumped by stop() and each open, so a late microphone is let go
  }

  async ensureContext() {
    if (this.ctx) {
      if (this.ctx.state === 'suspended') await this.ctx.resume();
      return;
    }
    // Chromium resamples the mic and decoded files to the context's rate.
    const ctx = new AudioContext({ sampleRate: SAMPLE_RATE });
    const url = URL.createObjectURL(new Blob([WORKLET_SOURCE], { type: 'text/javascript' }));
    try {
      await ctx.audioWorklet.addModule(url);
    } finally {
      URL.revokeObjectURL(url);
    }
    this.collector = new AudioWorkletNode(ctx, 'frame-collector', {
      channelCount: 1,
      channelCountMode: 'explicit',
      channelInterpretation: 'speakers', // mixes stereo down to mono
    });
    this.collector.port.onmessage = (event) => this.onFrame(event.data);
    // The collector has to reach the destination to run; route it through a muted gain.
    const mute = ctx.createGain();
    mute.gain.value = 0;
    this.collector.connect(mute).connect(ctx.destination);
    this.ctx = ctx;
  }

  // Resolves to false if it was stopped (or opened again) while opening:
  // any opened streams are let go at once.
  async startCapture({ micId = '', includeAudioOut = false, audioOutId = '', onLoopbackWarning = null } = {}) {
    const request = ++this.micRequest;
    await this.ensureContext();
    const stream = await navigator.mediaDevices.getUserMedia({
      audio: {
        deviceId: micId ? { exact: micId } : undefined,
        channelCount: 1,
        echoCancellation: false,
        noiseSuppression: true,
        autoGainControl: true,
      },
    });
    if (request !== this.micRequest) {
      for (const track of stream.getTracks()) track.stop();
      return false;
    }
    this.stream = stream;
    this.source = this.ctx.createMediaStreamSource(stream);
    if (!includeAudioOut) {
      this.source.connect(this.collector);
      return true;
    }

    // Mix microphone and audio output through a peak limiter so overlapping speech
    // doesn't clip. (Chromium's compressor adds a little makeup gain, so the mic
    // goes straight to the collector again whenever audio out isn't there.)
    const limiter = this.ctx.createDynamicsCompressor();
    limiter.threshold.value = -3;
    limiter.knee.value = 3;
    limiter.ratio.value = 12;
    limiter.attack.value = 0.002;
    limiter.release.value = 0.05;
    limiter.connect(this.collector);
    this.limiter = limiter;
    this.source.connect(limiter);
    const micOnly = (message) => {
      if (request !== this.micRequest || this.limiter !== limiter) return;
      this.dropLoopback();
      this.source.disconnect();
      this.source.connect(this.collector);
      limiter.disconnect();
      this.limiter = null;
      onLoopbackWarning?.(message);
    };
    this.loopbackLost = micOnly;

    let started = null;
    try {
      started = await window.tnt.startAudioLoopback(audioOutId || '');
      if (request !== this.micRequest) {
        // A newer capture may be running by now: stop only the one this call started.
        if (started?.ok) window.tnt.stopAudioLoopback(started.session).catch(() => {});
        return false;
      }
      if (started?.ok) this.loopbackSession = started.session ?? null;
      if (started?.ok && started.mode === 'display') {
        let displayStream;
        try {
          displayStream = await navigator.mediaDevices.getDisplayMedia({ video: true, audio: true });
        } finally {
          // The main process lets one screen-and-audio request through, and only while
          // this one asks: closed again whatever happened.
          window.tnt.stopAudioLoopback(started.session).catch(() => {});
          if (this.loopbackSession === started.session) this.loopbackSession = null;
        }
        for (const track of displayStream.getVideoTracks()) track.stop();
        if (request !== this.micRequest) {
          for (const track of displayStream.getTracks()) track.stop();
          return false;
        }
        // macOS hands over an audio track that has already ended when it wasn't allowed
        // to record the computer's audio, and says nothing else.
        const audioTracks = displayStream.getAudioTracks().filter((track) => track.readyState === 'live');
        if (!audioTracks.length) {
          for (const track of displayStream.getTracks()) track.stop();
          micOnly('Audio out wasn’t shared, so this records the microphone only.');
          return true;
        }
        this.loopbackStream = displayStream;
        this.loopbackSource = this.ctx.createMediaStreamSource(new MediaStream(audioTracks));
        this.loopbackSource.connect(limiter);
        for (const track of audioTracks) {
          track.addEventListener('ended', () => {
            if (this.loopbackStream === displayStream) micOnly('Audio out stopped, so this records the microphone only.');
          });
        }
        return true;
      }
      if (started?.ok) {
        const node = new AudioWorkletNode(this.ctx, 'pcm-stream-source', {
          numberOfInputs: 0,
          numberOfOutputs: 1,
          outputChannelCount: [1],
        });
        node.connect(limiter);
        this.loopbackNode = node;
        this.loopbackActive = true;
        return true;
      }
      micOnly(started?.error || 'Couldn’t capture audio out, so this records the microphone only.');
    } catch (err) {
      if (request !== this.micRequest) return false;
      micOnly(`Couldn’t capture audio out (${err.message}), so this records the microphone only.`);
    }
    return true;
  }

  // Lets go of audio out (its stream, its worklet, the main process's capture).
  dropLoopback() {
    if (this.loopbackNode) {
      this.loopbackNode.port.postMessage('clear');
      this.loopbackNode.disconnect();
      this.loopbackNode = null;
    }
    if (this.loopbackSource) {
      this.loopbackSource.disconnect();
      this.loopbackSource = null;
    }
    if (this.loopbackStream) {
      for (const track of this.loopbackStream.getTracks()) track.stop();
      this.loopbackStream = null;
    }
    this.loopbackActive = false;
    this.loopbackLost = null;
    if (this.loopbackSession !== null) {
      window.tnt.stopAudioLoopback(this.loopbackSession).catch(() => {});
      this.loopbackSession = null;
    }
  }

  startMic(deviceId) {
    return this.startCapture({ micId: deviceId });
  }

  pushLoopbackPcm(chunk) {
    if (!this.loopbackActive || !this.loopbackNode || !chunk?.byteLength) return;
    const samples = Math.floor(chunk.byteLength / 2);
    if (!samples) return;
    const floats = new Float32Array(samples);
    const view = new DataView(chunk.buffer, chunk.byteOffset, chunk.byteLength);
    for (let i = 0; i < samples; i++) floats[i] = view.getInt16(i * 2, true) / 0x8000;
    this.loopbackNode.port.postMessage(floats, [floats.buffer]);
  }

  async startFile(data, { muted, onEnded }) {
    await this.ensureContext();
    const buffer = await this.ctx.decodeAudioData(data);
    const source = this.ctx.createBufferSource();
    source.buffer = buffer;
    source.connect(this.collector);
    if (!muted) source.connect(this.ctx.destination);
    source.onended = () => {
      if (this.source === source) onEnded();
    };
    this.source = source;
    this.fileDuration = buffer.duration;
    this.fileStartedAt = this.ctx.currentTime;
    source.start();
  }

  get filePosition() {
    return this.ctx ? this.ctx.currentTime - this.fileStartedAt : 0;
  }

  // Pausing a file stops the context's clock, so it carries on from the same
  // sample (and filePosition stays put meanwhile).
  async pauseFile() {
    await this.ctx?.suspend();
  }

  async resumeFile() {
    if (!this.source) throw new Error('it was stopped');
    await this.ctx.resume();
  }

  stop() {
    this.micRequest++;
    const source = this.source;
    this.source = null;
    if (source) {
      source.disconnect();
      if (source.stop) source.stop();
    }
    if (this.stream) {
      for (const track of this.stream.getTracks()) track.stop();
      this.stream = null;
    }
    this.dropLoopback();
    if (this.limiter) {
      this.limiter.disconnect();
      this.limiter = null;
    }
  }
}

// ---------------------------------------------------------------------------
// Buffers audio, decides when to transcribe, and hands text to the transcript.

class Transcriber {
  constructor(transcript) {
    this.transcript = transcript;
    this.running = false;
    this.loopPromise = null;
    this.reset();
  }

  reset() {
    this.samples = new Float32Array(SAMPLE_RATE * 30);
    this.length = 0; // buffered samples, always whole frames
    this.levels = []; // RMS of each buffered frame
    this.speech = []; // whether each buffered frame sounds like speech
    this.noiseFloor = 0.01;
    this.droppedFrames = 0; // frames already finished and removed
    this.coveredFrames = 0; // absolute frame up to which text is on screen
    this.preview = null; // { frames, text } from the latest preview pass
    this.history = ''; // finished text, used as the prompt; the transcript swaps in edits
    this.changeCheckedAt = 0; // frame the last voice-change check ran at
    this.sameVoiceAt = 0; // frame of the last check that heard one voice
    this.changeSuspected = false; // the last check heard a new voice
    this.stream = ++streamCount; // tells this timeline's audio apart from an earlier one's
    // Every frame received since the transcript began. It always holds exactly
    // droppedFrames + frames frames, so its time is the transcript's time.
    this.recording = new Recordings.Recording();
  }

  get frames() {
    return this.length / FRAME;
  }

  get busy() {
    return this.loopPromise !== null;
  }

  // Audio received since the transcript began, which is also where its timestamps are.
  get elapsedSeconds() {
    return (this.droppedFrames + this.frames) / FRAMES_PER_SECOND;
  }

  push(frame) {
    this.recording.append(frame);
    if (this.length + FRAME > this.samples.length) {
      const bigger = new Float32Array(this.samples.length * 2);
      bigger.set(this.samples.subarray(0, this.length));
      this.samples = bigger;
    }
    this.samples.set(frame, this.length);
    this.length += FRAME;

    let sum = 0;
    for (const sample of frame) sum += sample * sample;
    const rms = Math.sqrt(sum / FRAME);
    // Background noise estimate: drops to quiet frames at once, creeps up slowly.
    this.noiseFloor = rms < this.noiseFloor ? rms : Math.min(this.noiseFloor * 1.002, 0.05);
    this.levels.push(rms);
    this.speech.push(rms > Math.max(0.004, this.noiseFloor * 2.5));
    return rms;
  }

  start() {
    this.running = true;
    this.ensureLoop();
  }

  // Stops listening. Speech already buffered still gets transcribed.
  stop() {
    this.running = false;
  }

  ensureLoop() {
    if (this.loopPromise) return;
    this.loopPromise = this.loop()
      .catch((err) => {
        this.running = false;
        this.transcript.failed(err);
      })
      .finally(() => {
        this.loopPromise = null;
        if (this.running) this.ensureLoop();
        else this.transcript.idle();
      });
  }

  async loop() {
    for (;;) {
      const n = this.frames;
      const speechFrames = this.countSpeech(0, n);

      if (!this.running) {
        // Only what was there when it stopped: audio that came in meanwhile
        // (Resume right after Pause) is new speech for the next loop.
        if (speechFrames >= MIN_SPEECH_FRAMES) await this.finish(n);
        else this.drop(n);
        return;
      }

      if (speechFrames < MIN_SPEECH_FRAMES) {
        // Nothing said yet: keep a little lead-in, drop the rest.
        if (n > KEEP_BEFORE_SPEECH * 2) this.drop(n - KEEP_BEFORE_SPEECH);
        await sleep(100);
        continue;
      }

      const lastSpeech = this.lastSpeechBefore(n);
      if (n - 1 - lastSpeech >= END_PAUSE) {
        await this.finish(lastSpeech + 1 + KEEP_AFTER_SPEECH);
        continue;
      }
      if (n >= MAX_UTTERANCE) {
        await this.finish(this.quietestCut(n));
        continue;
      }
      const change = await this.voiceChange(n);
      if (change) {
        await this.finish(change);
        continue;
      }

      const sincePreview = n - (this.preview ? this.preview.frames : 0);
      if (n >= MIN_PREVIEW_FRAMES && sincePreview >= PREVIEW_EVERY && this.countSpeech(n - sincePreview, n) > 0) {
        const { text, looped } = await this.transcribe(n, false);
        this.preview = { frames: n, text, looped };
        this.transcript.showPreview(cleanText(text), this.droppedFrames / FRAMES_PER_SECOND);
        continue;
      }

      await sleep(100);
    }
  }

  // Final pass over frames [0, cut), then drop them.
  async finish(cut) {
    cut = Math.min(cut, this.frames);
    const start = this.droppedFrames / FRAMES_PER_SECOND;
    const end = (this.droppedFrames + cut) / FRAMES_PER_SECOND;
    const lastSpeech = this.lastSpeechBefore(cut);
    const p = this.preview;
    // Reuse the latest preview if it heard every word before the cut and none after
    // it, unless Whisper got stuck in a loop there: the final pass's retries may get past it.
    const reuse = p && !p.looped && p.frames > lastSpeech && this.countSpeech(cut, p.frames) === 0;
    // Both copy their audio before their first await, so drop() can't pull it away.
    const [text, voice] = await Promise.all([
      reuse ? p.text : this.transcribe(cut, true).then((pass) => pass.text),
      this.voicePrint(0, cut),
    ]);
    this.drop(cut);

    const clean = cleanText(text);
    if (clean) {
      this.history = `${this.history} ${clean}`.slice(-HISTORY_CHARS);
      this.transcript.commit(clean, start, end, voice);
    }
    this.transcript.showPreview('', start);
  }

  // Whether another voice took over without a pause: the last 2 s sound unlike
  // the 3 s before them. Once two checks in a row agree, returns the frame to cut
  // at, so what the first voice said is finished on its own. Otherwise 0.
  async voiceChange(n) {
    if (!voicesReady() || n - this.changeCheckedAt < CHANGE_EVERY) return 0;
    this.changeCheckedAt = n;
    const split = n - CHANGE_WINDOW;
    const headFrom = Math.max(0, split - CHANGE_HEAD);
    if (split <= 0 || this.countSpeech(split, n) < CHANGE_WINDOW / 2 || this.countSpeech(headFrom, split) < MIN_CHANGE_HEAD) {
      return 0;
    }
    const [head, tail] = await Promise.all([this.voicePrint(headFrom, split), this.voicePrint(split, n)]);
    if (!head?.embedding || !tail?.embedding) return 0;
    if (Voices.similarity(head.embedding, tail.embedding) >= CHANGE_SIMILARITY) {
      this.changeSuspected = false;
      this.sameVoiceAt = n;
      return 0;
    }
    if (!this.changeSuspected) {
      this.changeSuspected = true;
      return 0;
    }
    this.changeSuspected = false;
    // The new voice came in after the last check that heard one voice.
    const from = Math.max(1, this.sameVoiceAt - CHANGE_WINDOW / 2, n - MAX_CHANGE_SEARCH);
    return this.changePoint(from, Math.max(from + 2, n - VOTE_WINDOW), n, head.embedding, tail.embedding);
  }

  // Where between frames `from` and `to` the new voice came in. Short stretches
  // across that range vote on whether they sound more like the old voice (`was`)
  // or the new one (`now`), and the cut goes at the quiet point that agrees with
  // the most votes. Quietness alone isn't enough: pauses between one speaker's
  // sentences are just as quiet as a hand-over.
  async changePoint(from, to, n, was, now) {
    const candidates = this.quietPoints(from, to, CHANGE_CANDIDATES);
    if (candidates.length < 2) return candidates[0] || this.quietestBetween(from, to);
    const first = Math.max(0, from - VOTE_WINDOW);
    const last = Math.min(n, to + VOTE_WINDOW) - VOTE_WINDOW;
    const step = Math.max(VOTE_STEP, Math.ceil((last - first) / MAX_VOTES));
    const starts = [];
    for (let s = first; s <= last; s += step) starts.push(s);
    const voting = Promise.all(
      starts.map(async (start) => {
        const print = await this.voicePrint(start, start + VOTE_WINDOW);
        // > 0: sounds like the new voice.
        return print?.embedding && { start, lean: Voices.similarity(print.embedding, now) - Voices.similarity(print.embedding, was) };
      }),
    );
    const results = await Promise.race([voting, sleep(CHANGE_BUDGET).then(() => null)]);
    if (!results) return this.quietestBetween(from, to);
    const votes = results.filter(Boolean);
    let best = candidates[0];
    let bestCost = Infinity;
    for (const cut of [...candidates].sort((a, b) => a - b)) {
      // Stretches before the cut that sound new, and after it that sound old.
      let cost = 0;
      for (const { start, lean } of votes) {
        if (start + VOTE_WINDOW <= cut) cost += Math.max(0, lean);
        else if (start >= cut) cost += Math.max(0, -lean);
      }
      if (cost < bestCost) {
        bestCost = cost;
        best = cut;
      }
    }
    return best;
  }

  // Up to `count` cut positions at the quietest dips between frames `from` and
  // `to`, at least 0.3 s apart.
  quietPoints(from, to, count) {
    const dips = [];
    for (let i = Math.max(1, from); i < Math.min(to, this.frames - 1); i++) {
      dips.push({ cut: i + 1, level: this.levels[i - 1] + this.levels[i] + this.levels[i + 1] });
    }
    dips.sort((a, b) => a.level - b.level);
    const picked = [];
    for (const dip of dips) {
      if (picked.length === count) break;
      if (picked.every((cut) => Math.abs(cut - dip.cut) >= 3)) picked.push(dip.cut);
    }
    return picked;
  }

  // A voice print of the speech in frames [from, to), so the transcript can tell
  // who said it: { embedding, seconds }, with a null embedding when there's too
  // little speech for one. null when voices can't be told apart at all (no voice
  // model, or it stopped). The audio is copied before the first await. Never throws.
  async voicePrint(from, to) {
    if (!voicesReady()) return null;
    let first = Math.max(0, from);
    while (first < to && !this.speech[first]) first++;
    const last = this.lastSpeechBefore(to);
    if (first >= to || last < first) return { embedding: null, seconds: 0 };
    const seconds = this.countSpeech(first, last + 1) / FRAMES_PER_SECOND;
    if (seconds < MIN_PRINT_SPEECH) return { embedding: null, seconds };
    const pcm = toPcm(this.samples.subarray(first * FRAME, (last + 1) * FRAME));
    try {
      const embedding = await window.tnt.voicePrint(pcm);
      return embedding ? { embedding, seconds } : null;
    } catch {
      return null;
    }
  }

  // One pass over frames [0, frames). Resolves to { text, looped }; `looped`
  // says Whisper got stuck in a loop there (loops.js).
  async transcribe(frames, final) {
    const pcm = toPcm(this.samples.subarray(0, frames * FRAME));

    let prompt = this.history.slice(-PROMPT_CHARS);
    if (prompt.length === PROMPT_CHARS) prompt = prompt.slice(prompt.indexOf(' ') + 1);
    // The computer that runs the pass keeps loops out, but one on an older
    // version doesn't, so this side checks the prompt and the text too.
    prompt = Loops.collapseLoops(prompt, { every: true });

    // `from` is where the audio starts on the transcript's timeline, in samples.
    const pass = await engine.transcribe({ stream: this.stream, from: this.droppedFrames * FRAME, pcm, prompt, final });
    this.coveredFrames = this.droppedFrames + frames;
    this.transcript.passStats(pass.ms, frames / FRAMES_PER_SECOND, pass.where);
    return { text: Loops.collapseLoops(pass.text), looped: pass.looped === true || Loops.hasLoop(pass.text) };
  }

  drop(n) {
    if (n <= 0) return;
    const cut = n * FRAME;
    this.samples.copyWithin(0, cut, this.length);
    this.length -= cut;
    this.levels.splice(0, n);
    this.speech.splice(0, n);
    this.droppedFrames += n;
    this.preview = null;
    this.changeCheckedAt = Math.max(0, this.changeCheckedAt - n);
    this.sameVoiceAt = Math.max(0, this.sameVoiceAt - n);
    this.changeSuspected = false;
  }

  countSpeech(from, to) {
    let count = 0;
    for (let i = Math.max(0, from); i < to; i++) if (this.speech[i]) count++;
    return count;
  }

  lastSpeechBefore(end) {
    for (let i = end - 1; i >= 0; i--) if (this.speech[i]) return i;
    return -1;
  }

  quietestCut(n) {
    return this.quietestBetween(n - CUT_SEARCH, n - 1);
  }

  // A cut at the quietest point (3-frame average) between frames `from` and `to`.
  quietestBetween(from, to) {
    let best = to - 1;
    let bestLevel = Infinity;
    for (let i = Math.max(1, from); i < Math.min(to, this.frames - 1); i++) {
      const level = this.levels[i - 1] + this.levels[i] + this.levels[i + 1];
      if (level < bestLevel) {
        bestLevel = level;
        best = i;
      }
    }
    return best + 1;
  }

  // Seconds of speech received that aren't on screen yet.
  lagSeconds() {
    const firstSpeech = this.speech.indexOf(true);
    if (firstSpeech === -1 || this.countSpeech(0, this.frames) < MIN_SPEECH_FRAMES) return 0;
    const received = this.droppedFrames + this.frames;
    const from = Math.max(this.coveredFrames, this.droppedFrames + firstSpeech);
    return Math.max(0, received - from) / FRAMES_PER_SECOND;
  }
}

// ---------------------------------------------------------------------------
// Playback of the recording. The audio goes out in 10 s buffers, scheduled back
// to back and kept 30 s ahead of the playhead, so a long lecture never needs one
// huge buffer. Positions are in samples.

const PLAY_CHUNK = SAMPLE_RATE * 10;
const PLAY_AHEAD = SAMPLE_RATE * 30;
const PLAY_LEAD = 0.03; // seconds from scheduling to the first sample

class Player {
  constructor(onEnd) {
    this.onEnd = onEnd;
    this.ctx = null;
    this.recording = null; // what it last played; null until then
    this.playing = false; // playing, or about to once the audio device is up
    this.started = false; // audio is scheduled and startedAt is set
    this.from = 0; // where playback started, or the paused position
    this.end = 0; // the recording's length when playback started
    this.next = 0; // first sample not scheduled yet
    this.startedAt = 0; // context time at which sample `from` plays
    this.sources = new Set();
    this.request = 0; // bumped on every stop, so a play() still starting gives up
  }

  // The playhead: what's coming out of the speakers now.
  get position() {
    if (!this.playing || !this.started) return this.from;
    const latency = this.ctx.outputLatency || this.ctx.baseLatency || 0;
    const elapsed = Math.max(0, this.ctx.currentTime - this.startedAt - latency);
    return Math.min(this.end, this.from + Math.round(elapsed * SAMPLE_RATE));
  }

  // Plays `recording` from sample `at`. Without `at`, it goes on from where it
  // was paused, or starts over once it reached the end. An `at` at the very end
  // (the slider pulled all the way right) just stops there.
  async play(recording, at) {
    this.halt();
    if (!recording.length) return;
    if (at === undefined) at = recording === this.recording && this.from < recording.length ? this.from : 0;
    this.recording = recording;
    this.end = recording.length;
    this.from = Math.max(0, Math.min(this.end, Math.round(at)));
    if (this.from === this.end) return;
    this.playing = true;
    const request = this.request;
    this.ctx ??= new AudioContext({ sampleRate: SAMPLE_RATE });
    try {
      await this.ctx.resume();
    } catch (err) {
      if (request === this.request) this.playing = false;
      throw err;
    }
    if (request !== this.request) return; // paused or moved meanwhile
    this.started = true;
    this.startedAt = this.ctx.currentTime + PLAY_LEAD;
    this.next = this.from;
    this.fill();
  }

  // Schedules buffers until PLAY_AHEAD past the playhead is covered. Each
  // buffer that finishes schedules the next ones.
  fill() {
    if (!this.started) return;
    const limit = Math.min(this.end, this.position + PLAY_AHEAD);
    while (this.next < limit) {
      const to = Math.min(this.end, this.next + PLAY_CHUNK);
      const buffer = this.ctx.createBuffer(1, to - this.next, SAMPLE_RATE);
      buffer.copyToChannel(this.recording.read(this.next, to), 0);
      const source = this.ctx.createBufferSource();
      source.buffer = buffer;
      source.connect(this.ctx.destination);
      source.onended = () => {
        this.sources.delete(source);
        if (!this.sources.size && this.next >= this.end) this.finished();
        else this.fill();
      };
      source.start(this.startedAt + (this.next - this.from) / SAMPLE_RATE);
      this.sources.add(source);
      this.next = to;
    }
  }

  // Moves the playhead; keeps playing if it was.
  async seek(recording, at) {
    if (this.playing) return this.play(recording, at);
    this.halt();
    this.recording = recording;
    this.from = Math.max(0, Math.min(recording.length, Math.round(at)));
  }

  pause() {
    this.halt();
    // Lets the audio device go while nothing plays.
    this.ctx?.suspend().catch(() => {});
  }

  // After Clear: back to the start of whatever plays next.
  reset() {
    this.pause();
    this.recording = null;
    this.from = 0;
  }

  // Stops the audio, remembering where it got to.
  halt() {
    this.request++;
    this.from = this.position;
    this.playing = false;
    this.started = false;
    for (const source of this.sources) {
      source.onended = null;
      source.stop();
    }
    this.sources.clear();
  }

  finished() {
    this.pause();
    this.from = this.end;
    this.onEnd();
  }
}

// ---------------------------------------------------------------------------
// Transcript view.

const $ = (id) => document.getElementById(id);
const scroller = $('transcript');
const doc = $('doc');

// Within this distance of the bottom, new text keeps the view scrolled to the end.
const isPinned = () => scroller.scrollHeight - scroller.scrollTop - scroller.clientHeight < 80;

// Whether the user is editing a paragraph. Nothing scrolls it away meanwhile.
const isEditing = () => Boolean(document.activeElement?.classList.contains('para-words'));

// Who said a paragraph and whether it's kept, for paragraphs by a voice other
// than the instructor's.
const VOICE_NOTES = {
  'kept topic': 'About the lecture',
  'kept answered': 'Answered by the instructor',
  'kept yours': 'Kept by you',
  'kept off': '',
  'pending waiting': 'Checking if it’s about the lecture…',
  'ignored off-topic': 'Side talk, left out',
  'ignored yours': 'Left out by you',
};

// Who said a turn, for screen readers: "the instructor", "Student 2".
const speakerName = (view) => (view.role === 'instructor' ? 'the instructor' : view.label);

const newVoiceFilter = () => new Voices.VoiceFilter({ enabled: prefs.filterVoices !== false });
let voices = null; // created once preferences are known

// A paragraph's text element holds, in order: its words, which the user can
// edit; utterances just committed and still fading from grey to solid
// (`settling`); and, in the newest paragraph only, the grey preview. Only the
// words are editable, so grey text can't be edited and edits can't reach it.
const transcript = {
  // { row, timeEl, textEl, words, settling, voice: { el, name, note, show, action },
  //   text, heard, edited, time, start, parts, turn }
  // `text` is the words and settling text, edits included; `heard` is whether any
  // words were committed; `edited` whether the user changed them. `start` is in
  // seconds; `parts` are its utterances, { el, start, end }.
  paragraphs: [],
  placedStart: null, // utterance start the current paragraph choice was made for
  lastEnd: -Infinity, // end of the last finished utterance, in seconds
  startedAt: null, // when the first paragraph appeared; names saved files
  source: '', // recording the transcript came from, if any
  // Where the recording's 0:00 falls in the transcript: after a saved lecture
  // (or a transcript file), recording on picks up its clock, so new words come
  // after the old ones. Paragraphs before it have no recording.
  offset: 0,
  previewEl: document.createElement('span'),

  get hasText() {
    return this.paragraphs.some((p) => p.text);
  },

  // Text that copy and save include: everything but side talk.
  get hasKeptText() {
    return this.paragraphs.some((p) => p.text && !this.isIgnored(p));
  },

  viewOf(paragraph) {
    return paragraph.turn ? voices.view(paragraph.turn) : null;
  },

  isIgnored(paragraph) {
    return this.viewOf(paragraph)?.status === 'ignored';
  },

  // Pick the paragraph for the utterance that began at `start` (seconds). `turn`
  // is whose words they are; a preview doesn't know yet and passes undefined.
  place(start, turn) {
    const current = this.paragraphs.at(-1);
    if (turn !== undefined) {
      // A paragraph that only holds the preview takes the words' turn.
      if (current && !current.heard) {
        this.placedStart = start;
        if (current.turn !== turn) {
          current.turn = turn;
          this.renderParagraph(current);
        }
        return;
      }
      // Another voice starts its own paragraph.
      if (current && current.turn !== turn) {
        this.placedStart = start;
        this.newParagraph(start, turn);
        return;
      }
    }
    // A paragraph the user edited takes no more words. Ctrl+Z puts deleted words
    // back by position, and words added after the edit would throw that off.
    const edited = Boolean(current?.edited);
    if (this.placedStart === start && !edited) return;
    this.placedStart = start;
    const longEnough = current && current.text.length >= PARAGRAPH_CHARS && /[.?!]["')]?$/.test(current.text);
    // New words would be invisible inside folded-away side talk.
    const folded = current && this.isIgnored(current);
    if (!current || folded || edited || start - this.lastEnd >= NEW_PARAGRAPH_GAP || longEnough) {
      this.newParagraph(start, turn ?? null);
    }
  },

  newParagraph(start, turn) {
    if (!this.paragraphs.length) {
      this.startedAt = new Date();
      this.source = mode === 'file' ? fileName : '';
    }
    $('empty').hidden = true;
    const row = document.createElement('div');
    row.className = 'para';
    // Plays the recording from here.
    const time = document.createElement('button');
    time.type = 'button';
    time.className = 'para-time';
    time.textContent = formatTime(start);
    time.title = `Play from ${time.textContent}`;
    time.setAttribute('aria-label', time.title);
    const body = document.createElement('div');
    body.className = 'para-body';

    // Shown only for voices other than the instructor's.
    const voice = { el: document.createElement('div') };
    voice.el.className = 'para-voice';
    voice.el.hidden = true;
    for (const [key, tag, className] of [
      ['name', 'span', 'voice-name'],
      ['note', 'span', 'voice-note'],
      ['show', 'button', 'voice-btn voice-show'],
      ['action', 'button', 'voice-btn voice-action'],
    ]) {
      voice[key] = document.createElement(tag);
      voice[key].className = className;
      voice.el.append(voice[key]);
    }

    const textEl = document.createElement('p');
    textEl.className = 'para-text';
    // Editable from the first solid words on; see settle().
    const words = document.createElement('span');
    words.className = 'para-words';
    words.spellcheck = false;
    textEl.append(words);
    body.append(voice.el, textEl);
    row.append(time, body);
    doc.append(row);
    this.previewEl.className = 'partial';
    textEl.append(this.previewEl);
    const paragraph = {
      row,
      timeEl: time,
      textEl,
      words,
      settling: [],
      voice,
      text: '',
      heard: false,
      edited: false,
      time: time.textContent,
      start,
      parts: [],
      turn,
    };
    this.paragraphs.push(paragraph);
    this.renderParagraph(paragraph);
  },

  renderParagraph(paragraph) {
    const view = this.viewOf(paragraph);
    const role = view?.role ?? 'unknown';
    const status = view?.status ?? 'kept';
    const { row, voice } = paragraph;
    row.dataset.role = role;
    row.dataset.status = status;
    if (status !== 'ignored') row.classList.remove('open');
    // Folding away side talk the user is editing would pull it out from under the cursor.
    else if (row.contains(document.activeElement)) row.classList.add('open');
    // Other voices, and any turn the user has overruled the filter on, so it can be undone.
    const tagged = role === 'other' || Boolean(view?.overridden);
    voice.el.hidden = !tagged;
    if (!tagged) return;
    voice.name.textContent = view.label;
    voice.note.textContent = VOICE_NOTES[`${status} ${view.reason}`] ?? '';
    voice.show.hidden = status !== 'ignored';
    const open = row.classList.contains('open');
    voice.show.textContent = open ? 'Hide' : 'Show';
    voice.show.setAttribute('aria-expanded', String(open));
    voice.show.setAttribute('aria-label', `${open ? 'Hide' : 'Show'} what ${speakerName(view)} said`);
    const keep = status === 'ignored';
    voice.action.textContent = keep ? 'Keep' : 'Leave out';
    voice.action.title = keep
      ? 'Put these words back in the transcript'
      : 'Leave these words out of the transcript, and out of copied and saved text';
    voice.action.setAttribute('aria-label', `${keep ? 'Keep' : 'Leave out'} what ${speakerName(view)} said`);
  },

  // Redraws the paragraphs of turns whose speaker or status changed.
  renderTurns(turns) {
    if (!turns.length) return;
    const changed = new Set(turns);
    this.withScroll(() => {
      for (const paragraph of this.paragraphs) if (changed.has(paragraph.turn)) this.renderParagraph(paragraph);
    });
    renderToolbar();
    touchLecture();
  },

  withScroll(update) {
    const pinned = isPinned() && !isEditing();
    update();
    if (pinned) scroller.scrollTop = scroller.scrollHeight;
  },

  showPreview(text, start) {
    start += this.offset;
    this.withScroll(() => {
      if (text) this.place(start);
      const current = this.paragraphs.at(-1);
      this.previewEl.textContent = text && current?.text ? ` ${text}` : text;
      if (!text) this.dropEmptyParagraph();
    });
  },

  // A preview whose final pass heard no words leaves no bare timestamp behind.
  dropEmptyParagraph() {
    const current = this.paragraphs.at(-1);
    if (!current || current.heard) return;
    current.row.remove();
    this.paragraphs.pop();
    this.placedStart = null; // the next utterance picks its paragraph again
    const previous = this.paragraphs.at(-1);
    if (previous) {
      previous.textEl.append(this.previewEl);
    } else {
      $('empty').hidden = false;
      renderEmpty();
    }
  },

  // `voice` is the voice print from Transcriber.voicePrint().
  commit(text, start, end, voice) {
    start += this.offset;
    end += this.offset;
    const { turn, changed } = voices.add({
      text,
      start,
      end,
      embedding: voice?.embedding ?? null,
      seconds: voice?.seconds ?? 0,
      voiceless: !voice,
    });
    this.withScroll(() => {
      // Statuses first: a turn that was folded away may be open again.
      this.renderTurns(changed);
      this.place(start, turn);
      const current = this.paragraphs.at(-1);
      const span = document.createElement('span');
      span.textContent = text;
      // Fades from preview grey to solid, then joins the editable words.
      span.className = 'fresh';
      const settle = () => this.settle(current, span);
      span.addEventListener('animationend', settle, { once: true });
      setTimeout(settle, SETTLE_MS); // no animationend while folded away
      // The space stays outside the span, so playback highlights only the words.
      const space = current.text ? document.createTextNode(' ') : null;
      if (space) current.textEl.insertBefore(space, this.previewEl);
      current.textEl.insertBefore(span, this.previewEl);
      current.settling.push({ span, space });
      current.parts.push({ el: span, start, end });
      current.heard = true;
      this.syncText(current);
      this.lastEnd = end;
    });
    renderToolbar();
    notesEngine.poke();
    touchLecture();
  },

  // A transcript from a text file: paragraphs of [{ start, end, text, speaker }],
  // shown at once, solid and editable. Each sentence becomes an utterance with a
  // time spread over its paragraph, so notes can point back at it.
  importText(paragraphs, name) {
    for (const { start, end, text } of paragraphs) {
      this.newParagraph(start, null);
      const paragraph = this.paragraphs.at(-1);
      // Sentences, and text without punctuation (captions, say) in pieces of a
      // few hundred characters, like Whisper's utterances.
      const sentences = (text.match(/[^.?!]+[.?!]+["')\]]*\s*|[^.?!]+$/g) || [text]).flatMap((sentence) => splitLong(sentence, 320));
      let offset = 0;
      for (const sentence of sentences) {
        const clean = sentence.trim();
        const from = start + ((end - start) * offset) / text.length;
        offset += sentence.length;
        if (!clean) continue;
        const span = document.createElement('span');
        span.textContent = clean;
        if (paragraph.words.textContent) paragraph.words.append(' ');
        paragraph.words.append(span);
        paragraph.parts.push({ el: span, start: from, end: start + ((end - start) * offset) / text.length });
      }
      paragraph.heard = true;
      this.settle(paragraph, null);
      this.syncText(paragraph);
      this.lastEnd = end;
    }
    this.source = name;
    this.placedStart = null;
    this.previewEl.textContent = '';
    this.offset = this.clockAfter();
    renderToolbar();
    touchLecture();
  },

  // Where a recording that goes on from here starts: a paragraph's pause after the end.
  clockAfter() {
    return this.paragraphs.length ? Math.ceil(Math.max(0, this.lastEnd) + NEW_PARAGRAPH_GAP) : 0;
  },

  // Moves an utterance that has turned solid into the paragraph's editable words,
  // along with any committed before it, so the words stay in order.
  settle(paragraph, span) {
    const i = span === null ? -1 : paragraph.settling.findIndex((s) => s.span === span);
    if (i === -1 && span !== null) return;
    const { words } = paragraph;
    for (const done of i === -1 ? [] : paragraph.settling.splice(0, i + 1)) {
      done.space?.remove();
      // A space only after other words; the user may have deleted them, or typed one.
      if (/\S$/.test(words.textContent)) words.append(' ');
      done.span.classList.remove('fresh');
      // At the end, so a cursor already in the words stays where it is.
      words.append(done.span);
    }
    if (!words.isContentEditable) {
      words.contentEditable = 'plaintext-only';
      words.setAttribute('role', 'textbox');
      words.setAttribute('aria-label', `Transcript at ${paragraph.time}`);
    }
  },

  // Recomputes a paragraph's text after its words change.
  syncText(paragraph) {
    const parts = [paragraph.words.textContent, ...paragraph.settling.map((s) => s.span.textContent)];
    paragraph.text = parts.join(' ').replace(/\s+/g, ' ').trim();
    // All its words were deleted. It stays in the page, hidden (styles.css), so
    // Ctrl+Z can bring them back where they were.
    paragraph.row.classList.toggle('emptied', paragraph.heard && !paragraph.text);
  },

  // The user changed a paragraph's words. Only the browser's own editing touches
  // them from here on, so its undo history stays valid.
  edited(paragraph) {
    paragraph.edited = true;
    this.syncText(paragraph);
    // Corrections become part of Whisper's prompt, so a fixed name or term is spelled right from then on.
    transcriber.history = this.recentText(HISTORY_CHARS);
    renderToolbar();
    touchLecture();
  },

  // The last `chars` characters of the transcript, edits included.
  recentText(chars) {
    let text = '';
    for (let i = this.paragraphs.length - 1; i >= 0 && text.length < chars; i--) {
      const more = this.paragraphs[i].text;
      if (more) text = text ? `${more} ${text}` : more;
    }
    return text.slice(-chars);
  },

  paragraphOf(node) {
    const words = node?.closest?.('.para-words');
    return (words && this.paragraphs.find((p) => p.words === words)) || null;
  },

  // Input stopped: questions nobody answered are decided now.
  finishVoices() {
    this.renderTurns(voices.finish());
  },

  // The user overrides the filter for one paragraph's turn.
  toggleKept(paragraph) {
    const view = this.viewOf(paragraph);
    if (!view || (view.role !== 'other' && !view.overridden)) return;
    const status = view.status === 'ignored' ? 'kept' : 'ignored';
    this.renderTurns(voices.override(paragraph.turn.id, status));
    announce(`${status === 'kept' ? 'Kept' : 'Left out'} what ${speakerName(view)} said`);
  },

  toggleOpen(paragraph) {
    paragraph.row.classList.toggle('open');
    this.renderParagraph(paragraph);
  },

  // The transcript as plain data, for a saved lecture. Each paragraph's words
  // are its text and its utterances in order: [text, start, end, has notes],
  // with edits kept as they are. `partIndex` gets every utterance's number, for
  // the notes that point back at them.
  toData(partIndex) {
    const round = (x) => Math.round(x * 100) / 100;
    const done = notesEngine.progress();
    const paragraphs = [];
    for (const paragraph of this.paragraphs) {
      if (!paragraph.heard) continue;
      const parts = new Map(paragraph.parts.map((part) => [part.el, part]));
      const words = [];
      const nodes = [...paragraph.words.childNodes, ...paragraph.settling.flatMap((s) => [s.space || document.createTextNode(' '), s.span])];
      for (const node of nodes) {
        const part = parts.get(node);
        if (part) {
          partIndex.set(part, partIndex.size);
          words.push([node.textContent, round(part.start), round(part.end), done.has(part) ? 1 : 0]);
        } else if (node.textContent) {
          // Typed or edited text, and the spaces between utterances.
          if (typeof words.at(-1) === 'string') words[words.length - 1] += node.textContent;
          else words.push(node.textContent);
        }
      }
      paragraphs.push({ start: round(paragraph.start), turn: paragraph.turn?.id ?? null, edited: paragraph.edited, words });
    }
    return {
      startedAt: this.startedAt?.toISOString() || null,
      source: this.source,
      voices: voices.toJSON(),
      paragraphs,
    };
  },

  // Puts a saved transcript back, solid and editable, and returns its
  // utterances by number (see toData()).
  load(saved) {
    const list = (x) => (Array.isArray(x) ? x : []);
    const num = (x) => (typeof x === 'number' && Number.isFinite(x) ? Math.max(0, x) : 0);
    voices = Voices.VoiceFilter.fromJSON(saved?.voices, { enabled: prefs.filterVoices !== false });
    const turns = new Map(voices.turns.map((t) => [t.id, t]));
    const parts = [];
    const done = new WeakSet();
    for (const p of list(saved?.paragraphs)) {
      this.newParagraph(num(p?.start), turns.get(p?.turn) ?? null);
      const paragraph = this.paragraphs.at(-1);
      for (const word of list(p?.words)) {
        if (typeof word === 'string') {
          paragraph.words.append(word);
        } else if (Array.isArray(word) && typeof word[0] === 'string') {
          const span = document.createElement('span');
          span.textContent = word[0];
          paragraph.words.append(span);
          const part = { el: span, start: num(word[1]), end: Math.max(num(word[1]), num(word[2])) };
          paragraph.parts.push(part);
          parts.push(part);
          if (word[3] === 1) done.add(part);
          this.lastEnd = Math.max(this.lastEnd, part.end);
        }
      }
      paragraph.heard = true;
      paragraph.edited = p?.edited === true;
      this.lastEnd = Math.max(this.lastEnd, paragraph.start);
      this.settle(paragraph, null);
      this.syncText(paragraph);
      this.renderParagraph(paragraph);
    }
    const started = Date.parse(saved?.startedAt);
    this.startedAt = Number.isFinite(started) ? new Date(started) : this.paragraphs.length ? new Date() : null;
    this.source = typeof saved?.source === 'string' ? saved.source : '';
    this.placedStart = null;
    this.previewEl.textContent = '';
    this.offset = this.clockAfter();
    transcriber.history = this.recentText(HISTORY_CHARS);
    renderToolbar();
    return { parts, done };
  },

  clear() {
    for (const row of doc.querySelectorAll('.para')) row.remove();
    this.paragraphs = [];
    this.placedStart = null;
    this.lastEnd = -Infinity;
    this.startedAt = null;
    this.source = '';
    this.offset = 0;
    this.previewEl.textContent = '';
    voices = newVoiceFilter();
    $('empty').hidden = false;
    renderToolbar();
    renderEmpty();
  },

  // Side talk is left out; other kept voices are named.
  plainText() {
    return this.paragraphs
      .filter((p) => p.text && !this.isIgnored(p))
      .map((p) => {
        const view = this.viewOf(p);
        return `[${p.time}] ${view?.role === 'other' ? `${view.label}: ` : ''}${p.text}`;
      })
      .join('\n\n');
  },

  // A file name for saving the transcript or the recording ('transcript' or
  // 'recording'): the source file's name, or the date and time the lecture began.
  title(kind = 'transcript') {
    if (this.source) return `${this.source.replace(/\.[^.]+$/, '')} ${kind}`;
    const d = this.startedAt || new Date();
    const pad = (n) => String(n).padStart(2, '0');
    return `Lecture ${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())} ${pad(d.getHours())}.${pad(d.getMinutes())}`;
  },

  // What the top bar calls this lecture: its file's name, or when it began.
  displayName() {
    if (this.source) return this.source.replace(/\.[^.]+$/, '');
    if (!this.startedAt) return '';
    const when = this.startedAt.toLocaleString(undefined, { month: 'short', day: 'numeric', hour: 'numeric', minute: '2-digit' });
    return `Lecture, ${when}`;
  },

  passStats(ms, seconds, where) {
    lastPass = { ms, seconds, where };
    renderStats();
  },

  failed(err) {
    showNotice(`Transcription stopped: ${err.message}`);
    stopInput();
  },

  idle() {
    this.finishVoices();
    refreshControls();
    // Input stopped: the last few sentences get notes too.
    notesEngine.finish();
  },
};

// A paragraph's timestamp (play from here), and the keep / leave out / show
// buttons on other voices' paragraphs.
doc.addEventListener('click', (event) => {
  const button = event.target.closest('.para-time, .voice-btn');
  const paragraph = button && transcript.paragraphs.find((p) => p.row.contains(button));
  if (!paragraph) return;
  if (button.classList.contains('para-time')) playParagraph(paragraph);
  else if (button.classList.contains('voice-show')) transcript.toggleOpen(paragraph);
  else transcript.toggleKept(paragraph);
});

// Editing. Solid text is edited in place, during the lecture or after it.

// Text still fading in turns solid as soon as the user changes its paragraph,
// before the change lands: nothing may be added after an edit (see place()).
function settleBeforeEdit(paragraph) {
  if (paragraph?.settling.length) transcript.settle(paragraph, paragraph.settling.at(-1).span);
}
doc.addEventListener('beforeinput', (event) => {
  // During a composition, compositionstart already did it.
  if (!event.isComposing) settleBeforeEdit(transcript.paragraphOf(event.target));
});
doc.addEventListener('compositionstart', (event) => settleBeforeEdit(transcript.paragraphOf(event.target)));

doc.addEventListener('input', (event) => {
  const paragraph = transcript.paragraphOf(event.target);
  if (paragraph) transcript.edited(paragraph);
});

// A paragraph is one block of text, so Enter finishes editing, like Esc.
doc.addEventListener('keydown', (event) => {
  const paragraph = transcript.paragraphOf(event.target);
  if (!paragraph || event.isComposing || (event.key !== 'Enter' && event.key !== 'Escape')) return;
  event.preventDefault();
  paragraph.words.blur();
});

// Pasted text comes in as plain words, without line breaks.
doc.addEventListener('paste', (event) => {
  const paragraph = transcript.paragraphOf(event.target);
  if (!paragraph) return;
  event.preventDefault();
  const text = event.clipboardData.getData('text/plain').replace(/\s+/g, ' ');
  if (!text) return;
  settleBeforeEdit(paragraph); // execCommand fires no beforeinput
  // execCommand keeps the paste on the undo stack.
  document.execCommand('insertText', false, text);
});

// The window takes every drop as a recording to transcribe, so dragged words would go nowhere.
doc.addEventListener('dragstart', (event) => event.preventDefault());

// A click beside the words (past the end of a line) puts the cursor there too.
doc.addEventListener('click', (event) => {
  const paragraph = event.target.classList.contains('para-text') && transcript.paragraphs.find((p) => p.textEl === event.target);
  const words = paragraph?.words;
  if (!words?.isContentEditable || !getSelection().isCollapsed) return;
  const point = document.caretPositionFromPoint?.(event.clientX, event.clientY);
  words.focus();
  if (point && words.contains(point.offsetNode)) {
    getSelection().collapse(point.offsetNode, point.offset);
  } else {
    getSelection().selectAllChildren(words);
    getSelection().collapseToEnd();
  }
});

// ---------------------------------------------------------------------------
// Controls.

let status = { state: 'starting', message: 'Loading model…' };
let mode = 'idle'; // 'idle' | 'mic' | 'file'
let inputPaused = false; // mic or file, paused: the microphone is let go (or the file waits), and Resume carries on
let tipFor = null; // the pill's button whose word shows over it
let startingInput = false; // a mic or recording is opening but mode hasn't changed yet
let changingCode = false; // an update or branch switch was confirmed; the app restarts after it
let fileName = '';
let level = 0;
let startupFile = null;
let lastPass = null; // { ms, seconds, where } of the latest Whisper pass; where: the other computer's name, or ''
let prefs = {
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
  storageHostEnabled: false,
  storageHostPort: 47832,
  storageHostDir: '',
  storageHostKey: '',
  storageSharePolicy: 'shared-classes',
  starredBranches: [],
};

// Saved lectures (the Lectures section below): the list from the main process,
// which screen is showing, and the lecture on screen. A lecture's `id` stays
// null until there's something worth saving.
let library = { ready: false, lectures: [], classes: [], preferredPrimary: [], used: 0, quota: 50 * 1024 * 1024, sync: { state: 'idle', message: '' } };
let currentView = 'home'; // 'home' | 'lecture'
const newLectureState = () => ({
  id: null,
  title: '', // what the student named it; the automatic name otherwise
  classId: null, // the class it's in (it may be gone: then it's in none)
  from: null, // the home screen's place it was opened from (see backPlace())
  recordWhenReady: false, // Record was pressed on a class before the speech model was ready
  readOnly: false, // opened from another classmate's shared contribution
  authorName: '',
  created: new Date(),
  dirty: false, // changed since the last save that worked
  timer: null,
  saving: Promise.resolve({ ok: true }), // the latest save, resolving to its result
  pending: 0, // saves sent and not yet on disk
  error: '', // why the last save failed
  loading: false, // being put on screen; that isn't a change
  adopting: false, // put on screen, and the main process not yet told (copies aren't followed meanwhile)
  paused: false, // deleted, with Undo still offered: not saved meanwhile
  changedAt: 0, // when the version on screen came from another computer
  stale: false, // another computer changed it since it was opened here
  lastSaved: '', // what the last save sent, so an unchanged lecture isn't saved again
  listed: false, // it has been in the list of saved lectures
});
let lecture = newLectureState();

// Settings start in a simple view: plain words, without the technical details.
// The Advanced settings switch at the bottom shows everything.
const advanced = () => prefs.advancedSettings === true;
// The simple view's wording, or the advanced view's.
const say = (simple, technical) => (advanced() ? technical : simple);
// Performance stats are an advanced setting, so they show only with it on.
const showingStats = () => prefs.showStats && advanced();

const transcriber = new Transcriber(transcript);
const audio = new AudioInput((frame) => {
  level = transcriber.push(frame);
});
const player = new Player(() => renderPlayer());

const recordBtn = $('record-btn');
const micSelect = $('mic-select');
const dockInputs = $('dock-inputs');
const dockMicSelect = $('dock-mic-select');
const dockAudioOutWrap = $('dock-audio-out-wrap');
const dockAudioOutBtn = $('dock-audio-out-btn');
const dockAudioOutSelect = $('dock-audio-out-select');
const audioOutToggle = $('audio-out-toggle');
const audioOutWrap = $('audio-out-wrap');
const audioOutSelect = $('audio-out-select');
const audioOutHelp = $('audio-out-help');
const audioOutRefresh = $('audio-out-refresh');
const fileInput = $('file-input');
const fileBtn = $('file-btn');
const copyBtn = $('copy-btn');
const saveBtn = $('save-btn');
const saveAudioBtn = $('save-audio-btn');
const deleteBtn = $('delete-btn');
const jumpBtn = $('jump-btn');
const playBtn = $('play-btn');
const seekInput = $('play-seek');

function showNotice(message, kind = 'error') {
  const notice = $('notice');
  $('notice-text').textContent = message;
  notice.dataset.kind = kind;
  notice.hidden = !message;
}

// Read out short confirmations (Copied, Saved) to screen readers.
function announce(message) {
  const el = $('announcer');
  el.textContent = '';
  requestAnimationFrame(() => (el.textContent = message));
}

// While new code installs, nothing may start transcribing: the restart would lose it.
const codeLocked = () => changingCode || update.state === 'installing' || update.state === 'restarting';

function refreshControls() {
  const canStart = engineReady() && !codeLocked() && !startingInput;
  const live = mode !== 'idle';
  document.body.dataset.mode = mode;

  recordBtn.disabled = !live && !canStart;
  $('record-label').textContent = live ? 'Stop' : 'Record';
  recordBtn.title = live ? 'Stop transcribing' : 'Transcribe from the microphone';
  fileBtn.disabled = !canStart;
  $('drop-text').textContent = canStart ? 'Drop to transcribe' : "Can't transcribe yet";

  $('dock-live').hidden = mode !== 'mic';
  $('dock-file').hidden = mode !== 'file';
  document.body.classList.toggle('paused', live && inputPaused);
  // Pause and Resume take each other's place, and focus goes along.
  const focused = document.activeElement;
  $('pause-btn').hidden = !live || inputPaused;
  $('resume-btn').hidden = !live || !inputPaused;
  if (focused === $('pause-btn') && inputPaused) $('resume-btn').focus({ preventScroll: true });
  else if (focused === $('resume-btn') && live && !inputPaused) $('pause-btn').focus({ preventScroll: true });
  $('listening').hidden = !live;
  $('listening-text').textContent = inputPaused ? 'Paused' : mode === 'file' ? 'Transcribing…' : 'Listening…';
  if (mode === 'file') $('file-name').textContent = fileName;
  if (!live || inputPaused) resetWave();

  renderDockStatus();
  renderAudioPrefs();
  renderPlayer();
  renderToolbar();
  renderEmpty();
  renderStats();
  renderUpdate();
  renderLoginSettings();
  renderNotesUi();
  renderStartButtons();
  recordIfWaiting();
}

// One line of state next to the record button when it isn't recording.
function renderDockStatus() {
  const el = $('dock-status');
  let text = '';
  let kind = 'busy';
  if (mode !== 'idle') text = '';
  else if (codeLocked()) text = 'Updating, then restarting…';
  else if (startingInput) text = 'Opening…';
  else if (transcriber.busy) text = 'Finishing the last sentence…';
  else if (engineReady()) text = '';
  else if (link?.state === 'connecting') text = `Connecting to ${link.device.name}…`;
  else if (status.state === 'starting') text = 'Loading the speech model…';
  else if (status.state === 'error') {
    text = 'Speech engine unavailable';
    kind = 'error';
  }
  el.hidden = !text;
  el.dataset.kind = kind;
  el.title = kind === 'error' ? status.message : '';
  if (el.textContent === text) return;
  const label = document.createElement('span');
  label.textContent = text;
  if (kind === 'busy' && text) {
    const spinner = document.createElement('i');
    spinner.className = 'spinner';
    el.replaceChildren(spinner, label);
  } else {
    el.replaceChildren(label);
  }
}

let toolbarHasAudio = false; // whether renderToolbar() last saw any recorded audio
let savingRecording = false;
let savedSamples = 0; // how much of the recording was last saved to a file

function renderToolbar() {
  const hasAudio = transcriber.recording.length > 0;
  const busy = mode !== 'idle' || transcriber.busy || startingInput;
  copyBtn.disabled = !transcript.hasKeptText;
  saveBtn.disabled = !transcript.hasKeptText;
  saveAudioBtn.disabled = !hasAudio || savingRecording;
  deleteBtn.disabled = !lecture.id || busy;
  deleteBtn.title = lecture.id && busy ? 'Stop transcribing to delete this lecture' : 'Delete this lecture';
  toolbarHasAudio = hasAudio;
  // Timestamps play the recording only when there is one (a saved lecture or a transcript file has none).
  document.body.classList.toggle('has-audio', hasAudio);
  $('copy-notes-btn').disabled = !board.hasNotes;
  $('save-notes-btn').disabled = !board.hasNotes;
  renderTitle();
}

// What the page says before there's any text.
function renderEmpty() {
  if (transcript.paragraphs.length) return;
  let state = status.state;
  let title = 'Ready when the lecture starts';
  let text = 'Press Record, or drop a lecture recording or a transcript (.txt) into this window.';
  if (mode !== 'idle') {
    state = 'listening';
    title = mode === 'file' ? `Playing ${fileName}` : 'Listening';
    text = 'Text appears here as soon as someone speaks.';
  } else if (engineReady()) {
    state = 'ready';
  } else if (link?.state === 'connecting') {
    state = 'starting';
    title = 'Getting ready';
    text = `Connecting to ${link.device.name}. Record unlocks in a moment.`;
  } else if (status.state === 'starting') {
    title = 'Getting ready';
    text = 'Loading the speech model. Record unlocks in a moment.';
  } else if (status.state === 'error') {
    title = "The speech engine didn't start";
    text = status.message;
  }
  const empty = $('empty');
  empty.dataset.state = state;
  $('empty-title').textContent = title;
  $('empty-text').textContent = text;
}

const voicesReady = () => status.voice?.state === 'ready';

// The Voices section in Settings: whether voice prints are available.
function renderVoices() {
  const voice = status.voice;
  let line = '';
  if (!voice || voice.state === 'starting') line = 'Loading the voice model…';
  else if (voice.state === 'ready') line = say('', `Telling voices apart with ${voice.model}.`);
  else if (voice.state === 'missing')
    line = say(
      'Can’t tell voices apart on this computer, so every voice is kept.',
      'The voice model isn’t installed, so every voice is kept. Run npm run setup to download it (40 MB).',
    );
  else line = say('Can’t tell voices apart right now, so every voice is kept.', `${voice.message} Every voice is kept.`);
  $('voices-status').textContent = line;
  $('voices-status').dataset.kind = voice?.state === 'ready' || voice?.state === 'starting' ? '' : 'warn';
}

function renderStats() {
  renderVoices();
  const stats = $('stats');
  stats.hidden = !showingStats();
  $('about-model').textContent = status.model || 'Unknown';
  $('about-backend').textContent =
    status.backend || (status.state === 'error' ? 'Not running' : 'Starting…');
  if (!showingStats()) return;
  if (lastPass?.where) $('stat-engine').textContent = `${status.model} on ${lastPass.where}`;
  else $('stat-engine').textContent = status.backend ? `${status.model} on ${status.backend}` : status.model || '';
  if (lastPass) {
    const { ms, seconds } = lastPass;
    const speed = (seconds * 1000) / Math.max(ms, 1);
    $('stat-pass').textContent = `Last pass ${(ms / 1000).toFixed(2)} s for ${seconds.toFixed(1)} s of audio (${speed.toFixed(1)}× real time)`;
  } else {
    $('stat-pass').textContent = 'No passes yet';
  }
}

function applyStatus(next) {
  status = next;
  if (next.state === 'error' && mode !== 'idle' && !engineReady()) {
    // (On the home screen nothing else would say so: the pill just goes.)
    const what = mode === 'file' ? `Stopped transcribing ${fileName}` : 'Recording stopped';
    stopInput();
    showNotice(say(`${what}: the speech engine stopped working. What was transcribed so far is saved.`, `${what}: ${next.message || 'the speech engine stopped.'}`));
  }
  refreshControls();
  renderEngine();
  playStartupFile();
}

// Runs `open` with the update button locked, since mode is still 'idle' meanwhile.
async function opening(open) {
  startingInput = true;
  refreshControls();
  try {
    return await open();
  } finally {
    startingInput = false;
    refreshControls();
  }
}

async function startMic() {
  if (codeLocked() || startingInput || !signedIn()) return;
  lecture.recordWhenReady = false;
  // The microphone would hear the speakers and transcribe them.
  player.pause();
  showNotice('');
  let opened;
  try {
    opened = await opening(() => audio.startCapture(currentAudioConfig()));
  } catch (err) {
    showNotice(`Couldn't open the microphone: ${err.message}`);
    return;
  }
  // Stopped while it opened (audio.startMic already let it go).
  if (!opened) return;
  // Signed out while the microphone was opening: the sign-in screen covers Stop.
  if (!signedIn()) {
    audio.stop();
    return;
  }
  mode = 'mic';
  notesEngine.resume();
  transcriber.start();
  refreshControls();
  refreshMics();
}

// A recording is a lecture of its own: the one on screen is saved and put away
// first. It goes in `classId` (null: in none).
async function startFile(name, data, { muted = false, classId = null } = {}) {
  if (codeLocked() || startingInput || !signedIn()) return;
  const from = currentView === 'home' ? homePlace : null;
  try {
    const opened = await opening(async () => {
      if (!(await freshLecture(`transcribe ${name}`))) return false;
      lecture.classId = classId;
      lecture.from = from;
      showView('lecture');
      player.pause();
      showNotice('');
      await audio.startFile(data, { muted, onEnded: fileEnded });
      return true;
    });
    if (!opened) return;
  } catch (err) {
    showNotice(`Couldn't play ${name}: ${err.message || 'unsupported format'}`);
    return;
  }
  if (!signedIn()) {
    audio.stop();
    return;
  }
  mode = 'file';
  fileName = name;
  notesEngine.resume();
  transcriber.start();
  refreshControls();
}

function stopInput() {
  audio.stop();
  transcriber.stop();
  mode = 'idle';
  inputPaused = false;
  dropResumeProblem();
  level = 0;
  refreshControls();
}

// Pause: the microphone is let go (its light goes off), or the file waits
// where it is. What was said so far is finished and gets its notes. Resume
// carries on in the same lecture; the pause isn't counted, so the times stay
// in step with the recording.
let toggledAt = 0; // a second click of a double-click doesn't undo the first
const justToggled = () => performance.now() - toggledAt < 400;
let resumeProblem = ''; // the notice a failed Resume left, cleared once it's moot

function dropResumeProblem() {
  if (resumeProblem && !$('notice').hidden && $('notice-text').textContent === resumeProblem) showNotice('');
  resumeProblem = '';
}

function pauseInput() {
  if (mode === 'idle' || inputPaused || startingInput || justToggled()) return;
  toggledAt = performance.now();
  inputPaused = true;
  if (mode === 'mic') audio.stop();
  else audio.pauseFile().catch(() => {});
  transcriber.stop();
  level = 0;
  refreshControls();
  announce(mode === 'file' ? `Paused transcribing ${fileName}` : 'Recording paused');
}

async function resumeInput() {
  if (mode === 'idle' || !inputPaused || startingInput || justToggled() || !signedIn()) return;
  toggledAt = performance.now();
  const was = mode;
  let opened;
  try {
    opened = await opening(() => (was === 'mic' ? audio.startCapture(currentAudioConfig()) : audio.resumeFile().then(() => true)));
  } catch (err) {
    // Stopped meanwhile: nothing to say about it any more.
    if (mode !== was || !inputPaused) return;
    // It stays paused, with the reason, so it can be tried again.
    resumeProblem = was === 'mic' ? `Couldn't open the microphone: ${err.message}` : `Couldn't go on with ${fileName}: ${err.message}`;
    showNotice(resumeProblem);
    return;
  }
  // Stopped (or signed out) meanwhile: a microphone that opened anyway is let
  // go by audio.startMic (stop() came after it began).
  if (!opened || mode !== was || !inputPaused) return;
  inputPaused = false;
  dropResumeProblem();
  notesEngine.resume();
  transcriber.start();
  refreshControls();
  announce(was === 'file' ? `Transcribing ${fileName} again` : 'Recording again');
}

const togglePause = () => (inputPaused ? resumeInput() : pauseInput());

// A file played to its end. On the home screen, say so, since the pill just goes.
function fileEnded() {
  const name = fileName;
  const shown = lecture;
  stopInput();
  if (currentView !== 'home') return;
  toast(`Finished transcribing ${name}`, {
    action: 'Open',
    duration: 8000,
    onAction: () => {
      if (lecture === shown) showLive();
      return true;
    },
    returnFocus: startButton(),
  });
}

// (Not on macOS yet: see src/audio-loopback.js.)
let audioOutputsState = { supported: !/Mac/.test(navigator.platform), perDevice: false, mode: 'display', outputs: [] };
const audioOutSupported = () => audioOutputsState.supported !== false;
const effectiveAudioOut = () => advanced() && Boolean(prefs.captureAudioOut) && audioOutSupported();

function currentAudioConfig() {
  return {
    // What the select shows: a saved device that isn't plugged in shows (and opens) the default.
    micId: micSelect.value,
    includeAudioOut: effectiveAudioOut(),
    audioOutId: audioOutSelect.value,
    onLoopbackWarning: (msg) => showNotice(msg, 'info'),
  };
}

function syncSelectValue(select, preferred) {
  const opts = [...select.options];
  select.value = opts.some((o) => o.value === preferred) ? preferred : '';
}

function renderAudioPrefs() {
  syncSelectValue(micSelect, prefs.micId || '');
  syncSelectValue(dockMicSelect, prefs.micId || '');
  audioOutToggle.checked = Boolean(prefs.captureAudioOut);
  audioOutToggle.closest('.audio-out-row').hidden = !audioOutSupported();
  audioOutWrap.hidden = !prefs.captureAudioOut || !audioOutSupported();
  syncSelectValue(audioOutSelect, prefs.audioOutId || '');
  syncSelectValue(dockAudioOutSelect, prefs.audioOutId || '');

  const showDock = mode !== 'file';
  dockInputs.hidden = !showDock;
  const adv = advanced();
  dockAudioOutWrap.hidden = !adv || !showDock || !audioOutSupported();
  const on = effectiveAudioOut();
  dockAudioOutBtn.setAttribute('aria-pressed', on ? 'true' : 'false');
  dockAudioOutBtn.title = on
    ? 'Audio out included — click to record microphone only'
    : 'Include audio out (e.g. Zoom or Discord in headphones)';
  dockAudioOutSelect.hidden = !on || !audioOutputsState.perDevice;
}

async function refreshMics() {
  const devices = (await navigator.mediaDevices.enumerateDevices()).filter(
    (d) => d.kind === 'audioinput' && d.deviceId !== 'default' && d.deviceId !== 'communications',
  );
  const buildOptions = () => [
    new Option('Default microphone', ''),
    ...devices.map((d, i) => new Option(d.label || `Microphone ${i + 1}`, d.deviceId)),
  ];
  micSelect.replaceChildren(...buildOptions());
  dockMicSelect.replaceChildren(...buildOptions());
  // The saved choice comes back when that microphone is plugged in again.
  const picked = devices.some((d) => d.deviceId === prefs.micId) ? prefs.micId : '';
  micSelect.value = picked;
  dockMicSelect.value = picked;
}

async function refreshAudioOutputs() {
  const info = await window.tnt.listAudioOutputs().catch(() => null);
  audioOutputsState = { ...audioOutputsState, ...(info || {}) };
  const outputs = Array.isArray(audioOutputsState.outputs) ? audioOutputsState.outputs : [];
  if (audioOutputsState.perDevice) {
    const buildOptions = () => [
      new Option('Default audio output', ''),
      ...outputs.map((d, i) => new Option(d.label || `Audio output ${i + 1}`, d.id)),
    ];
    audioOutSelect.replaceChildren(...buildOptions());
    dockAudioOutSelect.replaceChildren(...buildOptions());
    audioOutSelect.disabled = false;
    dockAudioOutSelect.disabled = false;
    const picked = outputs.some((d) => d.id === prefs.audioOutId) ? prefs.audioOutId : '';
    audioOutSelect.value = picked;
    dockAudioOutSelect.value = picked;
    audioOutHelp.textContent = outputs.length
      ? 'Captures audio playing out of this device (such as headphones in Zoom or Discord) together with your microphone.'
      : 'No audio output devices found right now; using the default audio output.';
  } else {
    const label = 'System audio output (default)';
    audioOutSelect.replaceChildren(new Option(label, ''));
    dockAudioOutSelect.replaceChildren(new Option(label, ''));
    audioOutSelect.value = '';
    dockAudioOutSelect.value = '';
    audioOutSelect.disabled = true;
    dockAudioOutSelect.disabled = true;
    audioOutHelp.textContent = 'Captures audio from your active system playback device (speakers or headphones) alongside your microphone.';
  }
  renderAudioPrefs();
}

async function refreshAudioDevices() {
  await Promise.all([refreshMics(), refreshAudioOutputs()]);
}

async function restartActiveAudio() {
  if (mode !== 'mic' || inputPaused) return;
  audio.stop();
  const request = audio.micRequest + 1; // the one startCapture() is about to make
  try {
    await audio.startCapture(currentAudioConfig());
  } catch (err) {
    // Another source was picked (or it was paused or stopped) meanwhile.
    if (audio.micRequest !== request) return;
    showNotice(`Couldn't open that audio setup: ${err.message}`);
    stopInput();
  }
}

function playStartupFile() {
  if (startupFile?.text !== undefined && signedIn()) {
    const { name, text } = startupFile;
    startupFile = null;
    openTranscript(name, text);
    return;
  }
  if (!startupFile || !engineReady() || !signedIn()) return;
  const { name, data, muted } = startupFile;
  startupFile = null;
  startFile(name, data.buffer.slice(data.byteOffset, data.byteOffset + data.byteLength), { muted });
}

recordBtn.addEventListener('click', () => {
  if (mode !== 'idle') stopInput();
  // A classmate's lecture isn't yours to add to: Record starts your own, in its class.
  else if (lecture.readOnly) newLecture({ classId: lecture.classId, record: true });
  else startMic();
});
// A file picked here opens as a new lecture in `fileClass`: the class the
// student was in when they asked for the picker.
let fileClass = null;
function pickFile(classId) {
  fileClass = classId;
  fileInput.click();
}
fileBtn.addEventListener('click', () => pickFile(classHere()));

async function handleMicChange(nextId) {
  await setPrefs({ micId: nextId });
  await restartActiveAudio();
}

micSelect.addEventListener('change', () => handleMicChange(micSelect.value));
dockMicSelect.addEventListener('change', () => handleMicChange(dockMicSelect.value));

async function handleAudioOutToggle(enabled) {
  await setPrefs({ captureAudioOut: Boolean(enabled) });
  if (enabled) await refreshAudioOutputs();
  await restartActiveAudio();
}

audioOutToggle.addEventListener('change', () => handleAudioOutToggle(audioOutToggle.checked));
dockAudioOutBtn.addEventListener('click', () => handleAudioOutToggle(!effectiveAudioOut()));

async function handleAudioOutSelectChange(nextId) {
  await setPrefs({ audioOutId: nextId });
  await restartActiveAudio();
}

audioOutSelect.addEventListener('change', () => handleAudioOutSelectChange(audioOutSelect.value));
dockAudioOutSelect.addEventListener('change', () => handleAudioOutSelectChange(dockAudioOutSelect.value));
audioOutRefresh.addEventListener('click', () => refreshAudioOutputs());

fileInput.addEventListener('change', async () => {
  const file = fileInput.files[0];
  const classId = fileClass;
  fileInput.value = '';
  if (!file) return;
  if (isTextFile(file)) openTranscript(file.name, await file.text(), { classId });
  else startFile(file.name, await file.arrayBuffer(), { classId });
});

// Splits text longer than `max` at the last space before it.
function splitLong(text, max) {
  const pieces = [];
  let rest = text;
  while (rest.length > max) {
    const cut = rest.lastIndexOf(' ', max);
    const at = cut > max / 2 ? cut + 1 : max;
    pieces.push(rest.slice(0, at));
    rest = rest.slice(at);
  }
  if (rest) pieces.push(rest);
  return pieces;
}

const isTextFile = (file) => /\.(txt|md)$/i.test(file.name) || file.type === 'text/plain';

// A transcript saved by this app ("[mm:ss] text", one paragraph each), or any
// text: paragraphs split at blank lines, with times guessed at 150 words a minute.
function parseTranscript(text) {
  const blocks = String(text).replace(/\r\n?/g, '\n').split(/\n\s*\n/).map((b) => b.trim()).filter(Boolean);
  const paragraphs = [];
  let guess = 0;
  for (const block of blocks) {
    const stamp = /^\[(?:(\d+):)?(\d{1,2}):(\d{2})\]\s*/.exec(block);
    const rest = stamp ? block.slice(stamp[0].length) : block;
    const start = stamp ? Number(stamp[1] || 0) * 3600 + Number(stamp[2]) * 60 + Number(stamp[3]) : guess;
    // This app's own transcripts (the ones with times) name other voices.
    const named = stamp ? Voices.splitLabel(rest) : { label: '', text: rest };
    const body = named.text.replace(/\s+/g, ' ').trim();
    if (!body) continue;
    paragraphs.push({ start, end: start, text: body, speaker: named.label });
    guess = start + (body.split(' ').length / 150) * 60;
  }
  paragraphs.sort((a, b) => a.start - b.start);
  paragraphs.forEach((p, i) => {
    const next = paragraphs[i + 1]?.start;
    p.end = next !== undefined && next > p.start ? next : p.start + Math.max(5, (p.text.split(' ').length / 150) * 60);
  });
  return paragraphs;
}

// Opens a transcript file as a new lecture in `classId`, and takes notes on it.
async function openTranscript(name, text, { classId = null } = {}) {
  if (codeLocked() || startingInput || !signedIn()) return;
  const paragraphs = parseTranscript(text);
  if (!paragraphs.length) {
    showNotice(`${name} has no text in it.`);
    return;
  }
  const from = currentView === 'home' ? homePlace : null;
  if (!(await opening(() => freshLecture(`open ${name}`)))) return;
  lecture.classId = classId;
  lecture.from = from;
  showView('lecture');
  showNotice('');
  transcript.importText(paragraphs, name);
  scroller.scrollTop = 0;
  renderStats();
  renderPlayer();
  refreshControls();
  if (!notesActive()) toast(notesOffReason() || 'Transcript opened');
  // Everything is new, so the notes engine works through it from the start.
  notesEngine.finish();
}

// ---------------------------------------------------------------------------
// Transcript actions: copy, save, clear (with undo).

let copyTimer = null;
function execCommandCopy(str) {
  const active = document.activeElement;
  const ta = document.createElement('textarea');
  ta.value = str;
  ta.setAttribute('readonly', '');
  ta.className = 'sr-only';
  document.body.appendChild(ta);
  ta.select();
  ta.setSelectionRange(0, str.length);
  let ok = false;
  try {
    ok = document.execCommand('copy');
  } finally {
    ta.remove();
    if (active && active.isConnected) active.focus({ preventScroll: true });
  }
  return ok;
}

async function writeClipboard(text) {
  const str = String(text ?? '');
  if (!str) throw new Error('Nothing to copy');
  if (window.tnt?.copyText) {
    try {
      const res = await window.tnt.copyText(str);
      if (res !== false && res?.ok !== false) return;
    } catch {
      // Fall through to web clipboard and selection copy fallbacks.
    }
  }
  try {
    if (navigator.clipboard?.writeText) {
      await navigator.clipboard.writeText(str);
      return;
    }
  } catch {
    // Fall through to legacy selection copy.
  }
  if (!execCommandCopy(str)) {
    throw new Error('Clipboard write failed');
  }
}

copyBtn.addEventListener('click', async () => {
  try {
    await writeClipboard(transcript.plainText());
  } catch (err) {
    showNotice(`Couldn't copy the transcript: ${err.message}`);
    return;
  }
  copyBtn.classList.add('done');
  copyBtn.title = 'Copied';
  announce('Transcript copied');
  clearTimeout(copyTimer);
  copyTimer = setTimeout(() => {
    copyBtn.classList.remove('done');
    copyBtn.title = 'Copy transcript';
  }, 1500);
});

saveBtn.addEventListener('click', async () => {
  let result;
  try {
    result = await window.tnt.saveTranscript(transcript.plainText(), transcript.title());
  } catch (err) {
    result = { ok: false, message: err.message };
  }
  if (result.ok) toast(`Saved ${result.name}`);
  else if (!result.canceled) showNotice(`Couldn't save the transcript: ${result.message}`);
});

// The recording can be hundreds of MB, so it goes to the main process a block at
// a time. It saves what was recorded up to the click, even while recording goes on.
async function saveRecording() {
  const recording = transcriber.recording;
  const samples = recording.length;
  const begun = await window.tnt.beginRecordingSave(transcript.title('recording'), samples);
  if (!begun.ok) return begun;
  try {
    for (const piece of recording.pieces(samples)) await window.tnt.writeRecording(begun.id, piece);
  } catch (err) {
    window.tnt.abortRecordingSave(begun.id).catch(() => {});
    throw err;
  }
  return window.tnt.finishRecordingSave(begun.id);
}

saveAudioBtn.addEventListener('click', async () => {
  if (savingRecording || !transcriber.recording.length) return;
  savingRecording = true;
  renderToolbar();
  const samples = transcriber.recording.length;
  let result;
  try {
    result = await saveRecording();
  } catch (err) {
    result = { ok: false, message: err.message };
  }
  if (result.ok) savedSamples = Math.max(savedSamples, samples);
  savingRecording = false;
  renderToolbar();
  if (result.ok) toast(`Saved ${result.name}`);
  else if (!result.canceled) showNotice(`Couldn't save the recording: ${result.message}`);
});

// ---------------------------------------------------------------------------
// Playback controls: the player in the dock, and each paragraph's timestamp.
// Only while not transcribing, since the microphone would hear the speakers.

const canPlay = () => mode === 'idle' && !startingInput && !codeLocked() && transcriber.recording.length > 0;
let seeking = false; // the position slider is being dragged
let playingParagraph = null;
let playingPart = null;

// Plays from `seconds`, or on from where it paused.
function startPlayback(seconds) {
  if (!canPlay()) return;
  const at = seconds === undefined ? undefined : Math.max(0, Math.round((seconds - transcript.offset) * SAMPLE_RATE));
  player.play(transcriber.recording, at).catch((err) => {
    showNotice(`Couldn't play the recording: ${err.message}`);
    renderPlayer();
  });
  renderPlayer();
}

function playParagraph(paragraph) {
  playFrom(paragraph.start);
}

// Plays the recording from `seconds` in the transcript (a paragraph's time, or
// an announcement's quote on the notes page).
function playFrom(seconds) {
  if (mode !== 'idle' || startingInput) toast('Stop transcribing to play the recording.');
  else if (!transcriber.recording.length || seconds < transcript.offset) toast('There’s no recording of this part. Recordings aren’t saved with lectures.');
  else startPlayback(seconds);
}

function renderPlayer() {
  const recording = transcriber.recording;
  const show = canPlay();
  $('dock-play').hidden = !show;
  const current = show && player.recording === recording;
  const playing = current && player.playing;
  const duration = recording.seconds;
  const seconds = current ? Math.min(player.position / SAMPLE_RATE, duration) : 0;
  highlightPlayback(current ? seconds + transcript.offset : null);
  if (!show) return;

  playBtn.classList.toggle('playing', playing);
  const label = playing ? 'Pause' : 'Play the recording';
  if (playBtn.title !== label) {
    playBtn.title = label;
    playBtn.setAttribute('aria-label', label);
  }
  seekInput.max = String(duration);
  if (!seeking) seekInput.value = String(seconds);
  seekInput.style.setProperty('--fill', `${duration ? ((Number(seekInput.value) / duration) * 100).toFixed(2) : 0}%`);
  seekInput.setAttribute('aria-valuetext', `${formatTime(seconds)} of ${formatTime(duration)}`);
  const time = `${formatTime(seconds)} / ${formatTime(duration)}`;
  if ($('play-time').textContent !== time) $('play-time').textContent = time;
}

// Marks the paragraph, and the utterance in it, at `seconds` in the recording
// (none for null). When the paragraph changes and the old one was on screen, the
// view follows along, unless the user is editing.
function highlightPlayback(seconds) {
  let paragraph = null;
  let part = null;
  if (seconds !== null) {
    // A hair of slack, so a paragraph's own start counts as inside it.
    const at = seconds + 1e-6;
    paragraph = transcript.paragraphs.findLast((p) => p.heard && p.start <= at) ?? null;
    // Its words were deleted: nothing to mark.
    if (paragraph && !paragraph.text) paragraph = null;
    // An edit can delete an utterance's span; then only the paragraph is marked.
    part = paragraph?.parts.find((p) => p.start <= at && at < p.end && p.el.isConnected) ?? null;
  }
  if (part !== playingPart) {
    playingPart?.el.classList.remove('now');
    part?.el.classList.add('now');
    playingPart = part;
  }
  if (paragraph === playingParagraph) return;
  const follow = !isEditing() && (!playingParagraph || inView(playingParagraph.row));
  if (playingParagraph) {
    playingParagraph.row.classList.remove('playing');
    playingParagraph.timeEl.removeAttribute('aria-current');
  }
  playingParagraph = paragraph;
  if (!paragraph) return;
  paragraph.row.classList.add('playing');
  paragraph.timeEl.setAttribute('aria-current', 'true');
  if (follow && !topInView(paragraph.row)) paragraph.row.scrollIntoView({ block: 'center', behavior: scrollBehavior() });
}

function inView(el) {
  const box = el.getBoundingClientRect();
  const view = scroller.getBoundingClientRect();
  return box.bottom > view.top && box.top < view.bottom;
}

// Whether the top of `el` is on screen, clear of the faded edges.
function topInView(el) {
  const top = el.getBoundingClientRect().top;
  const view = scroller.getBoundingClientRect();
  return top >= view.top + 14 && top <= view.bottom - 60;
}

playBtn.addEventListener('click', () => {
  if (player.playing) player.pause();
  else startPlayback();
  renderPlayer();
});

seekInput.addEventListener('pointerdown', () => (seeking = true));
window.addEventListener('pointerup', () => (seeking = false));
window.addEventListener('pointercancel', () => (seeking = false));
seekInput.addEventListener('input', () => {
  if (!canPlay()) return;
  player.seek(transcriber.recording, Number(seekInput.value) * SAMPLE_RATE).catch((err) => {
    showNotice(`Couldn't play the recording: ${err.message}`);
    renderPlayer();
  });
  renderPlayer();
});

// ---------------------------------------------------------------------------
// Toast: a short confirmation above the record button, with an optional action.

const toastEl = $('toast');
const toastAction = $('toast-action');
let toastTimer = null;
let toastLeaveTimer = null;
let toastHandlers = {};
let toastDuration = 0;
let toastReturnFocus = null;
// The toast doesn't time out while it's hovered, has focus, or Settings covers it.
const toastHolds = new Set();

const toastShowing = () => !toastEl.hidden && !toastEl.classList.contains('leaving');

function armToast(ms) {
  clearTimeout(toastTimer);
  if (toastShowing() && !toastHolds.size) toastTimer = setTimeout(hideToast, ms);
}

function holdToast(reason, held) {
  const had = toastHolds.size;
  if (held) toastHolds.add(reason);
  else toastHolds.delete(reason);
  if (held) clearTimeout(toastTimer);
  else if (had && !toastHolds.size) armToast(Math.min(toastDuration, 2500));
}

function toast(message, { action = '', onAction = null, onClose = null, duration = 2800, focus = false, returnFocus = null } = {}) {
  closeToastHandlers();
  clearTimeout(toastLeaveTimer);
  $('toast-text').textContent = message;
  toastAction.textContent = action;
  toastAction.hidden = !action;
  toastHandlers = { onAction, onClose };
  toastDuration = duration;
  toastReturnFocus = returnFocus;
  // Restart the entrance animation even if a toast is already showing.
  toastEl.classList.remove('leaving');
  toastEl.hidden = true;
  void toastEl.offsetWidth;
  toastEl.hidden = false;
  announce(action ? `${message}. ${action} is available.` : message);
  if (focus && action) toastAction.focus();
  armToast(duration);
}

function closeToastHandlers() {
  const { onClose } = toastHandlers;
  toastHandlers = {};
  if (onClose) onClose();
}

function hideToast() {
  clearTimeout(toastTimer);
  closeToastHandlers();
  if (!toastShowing()) return;
  // Hidden elements fire no mouseleave or focusout, so drop those holds here.
  toastHolds.delete('hover');
  toastHolds.delete('focus');
  if (toastEl.contains(document.activeElement)) {
    const back = toastReturnFocus && !toastReturnFocus.disabled ? toastReturnFocus : recordBtn;
    back.focus({ preventScroll: true });
  }
  toastEl.classList.add('leaving');
  toastLeaveTimer = setTimeout(() => {
    toastEl.hidden = true;
    toastEl.classList.remove('leaving');
  }, 160);
}

toastAction.addEventListener('click', () => {
  const { onAction, onClose } = toastHandlers;
  if (onAction && onAction() === false) return;
  toastHandlers = { onClose };
  hideToast();
});
toastEl.addEventListener('mouseenter', () => holdToast('hover', true));
toastEl.addEventListener('mouseleave', () => holdToast('hover', false));
toastEl.addEventListener('focusin', () => holdToast('focus', true));
toastEl.addEventListener('focusout', (event) => {
  if (!toastEl.contains(event.relatedTarget)) holdToast('focus', false);
});

// ---------------------------------------------------------------------------
// Following the live text.

const reducedMotion = matchMedia('(prefers-reduced-motion: reduce)');
const scrollBehavior = () => (reducedMotion.matches ? 'auto' : 'smooth');

jumpBtn.addEventListener('click', () => {
  scroller.scrollTo({ top: scroller.scrollHeight, behavior: scrollBehavior() });
});

function renderJump() {
  jumpBtn.hidden = isPinned() || (mode === 'idle' && !transcriber.busy);
}
scroller.addEventListener('scroll', renderJump, { passive: true });

// ---------------------------------------------------------------------------
// Drag and drop a recording anywhere on the window.

window.addEventListener('dragover', (event) => {
  event.preventDefault();
  if (signedIn()) document.body.classList.add('dragging');
});
window.addEventListener('dragleave', (event) => {
  if (!event.relatedTarget) document.body.classList.remove('dragging');
});
window.addEventListener('drop', async (event) => {
  event.preventDefault();
  document.body.classList.remove('dragging');
  const file = event.dataTransfer.files[0];
  if (!file || !signedIn() || classDialogOpen()) return;
  // Into the class the student is looking at (or the lecture on screen's class).
  const classId = classHere();
  if (isTextFile(file)) {
    closeSettings();
    openTranscript(file.name, await file.text(), { classId });
    return;
  }
  if (!engineReady()) return;
  closeSettings();
  startFile(file.name, await file.arrayBuffer(), { classId });
});

navigator.mediaDevices.addEventListener('devicechange', refreshAudioDevices);

// ---------------------------------------------------------------------------
// Updates from GitHub (src/updater.js does the work in the main process).

const DEFAULT_BRANCH = 'main';
const updateBtn = $('update-btn');
const branchBadge = $('branch-badge');
let update = { state: 'idle' };
let settledUpdate = update; // the latest status that isn't a background 'checking'
let manualCheck = false; // Check now was clicked and hasn't finished
let checkedAt = 0; // when Check now last confirmed it's up to date
let updateNoticeShown = false;

const plural = (n, word) => `${n} ${word}${n === 1 ? '' : /(s|sh|ch|x)$/.test(word) ? 'es' : 's'}`;
// For a reason that goes mid-sentence. Names like TNoteTaker and GPU keep their capitals.
const lowerFirst = (text) => text.charAt(0).toLowerCase() + text.slice(1);
const isTranscribing = () => mode !== 'idle' || transcriber.busy || startingInput;

// A deleted test branch offers a way back to main from the update button.
const offersMain = ({ state, gone, branch }) => state === 'missing' && gone && branch !== DEFAULT_BRANCH;

function renderUpdate() {
  const { state, version, branch, behind, commits = [], message } = update;
  const transcribing = isTranscribing();
  const from = branch && branch !== DEFAULT_BRANCH ? `the ${branch} branch` : 'GitHub';

  // The top-bar button shows up only when there's something to do.
  let pill = null;
  if (state === 'installing' || state === 'restarting') {
    pill = { label: message || 'Updating…', title: message, busy: true };
  } else if (state === 'available') {
    pill = {
      label: 'Update available',
      title: transcribing
        ? 'Stop transcribing to update.'
        : [
            `${plural(behind, 'new change')} on ${from}:`,
            ...commits.map((c) => `• ${c.subject}`),
            '',
            'Click to install. It asks before restarting.',
          ].join('\n'),
    };
  } else if (offersMain(update)) {
    pill = {
      label: `Switch to ${DEFAULT_BRANCH}`,
      title: transcribing ? 'Stop transcribing to switch branches.' : `${message}\nClick to switch back to ${DEFAULT_BRANCH}.`,
    };
  }
  updateBtn.hidden = !pill;
  if (pill) {
    $('update-label').textContent = pill.label;
    updateBtn.title = pill.title || '';
    updateBtn.classList.toggle('busy', Boolean(pill.busy));
    updateBtn.disabled = Boolean(pill.busy) || transcribing;
  }

  const testing = Boolean(branch) && branch !== DEFAULT_BRANCH;
  branchBadge.hidden = !testing;
  branchBadge.textContent = testing ? branch : '';
  branchBadge.title = testing ? `Updates come from the ${branch} branch, not ${DEFAULT_BRANCH}. Click to change.` : '';

  renderUpdateSettings();
  renderSwitch();
}

// The Updates section in Settings: version, last check, Check now.
function renderUpdateSettings() {
  const { version, branch } = update;
  $('version-line').textContent = version
    ? say(`Version ${version}`, `Version ${version}${branch ? ` on ${branch}` : ''}`)
    : 'Version unknown';

  // Background checks run every minute; only a requested check shows "Checking".
  const shown = manualCheck && update.state === 'checking' ? update : settledUpdate;
  const { state, behind, message } = shown;
  let line = '';
  if (state === 'checking') line = say('Checking for updates…', 'Checking GitHub…');
  else if (state === 'current') line = Date.now() - checkedAt < 4000 ? 'Up to date. Checked just now.' : 'Up to date.';
  else if (state === 'available') line = `${plural(behind, 'new change')} ready. Click Update available at the top to install.`;
  else if (state === 'installing') line = say('Updating…', message);
  else if (state === 'restarting') line = message;
  else if (state === 'idle') line = 'Not checked yet.';
  // Git's reasons (uncommitted changes, a deleted branch…) mean little to most people.
  else if (offersMain(shown)) line = say(`Click Switch to ${DEFAULT_BRANCH} at the top to get updates again.`, message);
  else line = say('Can’t get updates right now. Advanced settings shows why.', message);
  $('update-line').textContent = line;

  const checkBtn = $('check-btn');
  checkBtn.textContent = manualCheck ? 'Checking…' : 'Check now';
  checkBtn.disabled = manualCheck || ['checking', 'installing', 'restarting'].includes(update.state) || changingCode;
}

function applyUpdateStatus(next) {
  update = next;
  if (next.state !== 'checking') settledUpdate = next;
  if (next.justUpdated && !updateNoticeShown) {
    updateNoticeShown = true;
    const { to, branch, switched, count, subjects } = next.justUpdated;
    const what = switched ? `Switched to the ${branch} branch (version ${to})` : `Updated to version ${to}`;
    const more = count > subjects.length ? `\n• and ${count - subjects.length} more` : '';
    showNotice(subjects.length ? [`${what}:`, ...subjects.map((s) => `• ${s}`)].join('\n') + more : `${what}.`, 'info');
  }
  renderUpdate();
}

const clearsTranscript = () =>
  transcriber.recording.length
    ? ['The lecture’s transcript and notes are saved, but its recording isn’t kept. Save the recording first if you need it.']
    : [];

// Updates only ever install from the button, and only after this confirmation.
async function installUpdate() {
  if (isTranscribing()) return;
  const { behind, commits = [], branch } = update;
  const from = branch && branch !== DEFAULT_BRANCH ? `the ${branch} branch` : 'GitHub';
  const lines = [
    `Install ${plural(behind, 'new change')} from ${from}?`,
    '',
    ...commits.map((c) => `• ${c.subject}`),
    ...(behind > commits.length ? [`• and ${behind - commits.length} more`] : []),
    '',
    'TNoteTaker will restart.',
    ...clearsTranscript(),
  ];
  if (!window.confirm(lines.join('\n'))) return;
  changeCode(() => window.tnt.installUpdate());
}

// Locks out transcribing from the confirmation on. On success the app restarts,
// so only failures come back here.
async function changeCode(install) {
  if (isTranscribing()) return;
  changingCode = true;
  player.pause();
  showNotice('');
  refreshControls();
  let result;
  try {
    result = await install();
  } catch (err) {
    result = { ok: false, message: err.message };
  }
  if (result.ok) return;
  changingCode = false;
  showNotice(result.message);
  refreshControls();
}

// Branch switches install code too, so they also wait for this confirmation.
async function switchBranch(target, reason = '') {
  if (isTranscribing()) return;
  const lines = [
    ...(reason ? [reason, ''] : []),
    `Switch TNoteTaker to the ${target} branch?`,
    '',
    target === DEFAULT_BRANCH
      ? `It installs the code on ${DEFAULT_BRANCH} and restarts. Updates then come from ${DEFAULT_BRANCH} again.`
      : `It installs the code on ${target} and restarts. Updates then come from ${target} until you switch back to ${DEFAULT_BRANCH} in Settings.`,
    ...clearsTranscript(),
  ];
  if (!window.confirm(lines.join('\n'))) return;
  changeCode(() => window.tnt.switchBranch(target));
}

updateBtn.addEventListener('click', () => {
  if (update.state === 'available') installUpdate();
  else if (offersMain(update)) switchBranch(DEFAULT_BRANCH, `The ${update.branch} branch was deleted from GitHub.`);
});

$('check-btn').addEventListener('click', async () => {
  manualCheck = true;
  renderUpdate();
  let result;
  try {
    result = await window.tnt.checkForUpdates();
    manualCheck = false;
    applyUpdateStatus(result);
  } catch (err) {
    result = { state: 'error', message: `Couldn't check for updates: ${err.message}` };
    settledUpdate = { ...update, ...result };
  }
  manualCheck = false;
  if (result.state === 'current') {
    checkedAt = Date.now();
    setTimeout(renderUpdate, 4100);
  }
  renderUpdate();
});

// ---------------------------------------------------------------------------
// Settings drawer: appearance, microphone, update branch, engine details.

const settings = $('settings');
const settingsBtn = $('settings-btn');
const scrim = $('scrim');
const branchList = $('branch-list');
const switchBtn = $('switch-btn');
let branchInfo = null; // { current, branches, message } from the main process, null while loading
let pickedBranch = null;
let branchesRequest = 0;
let focusBeforeSettings = null;

const settingsOpen = () => settings.classList.contains('open');

function openSettings(section) {
  if (!signedIn()) return;
  if (!settingsOpen()) {
    closeMenus({ focus: false });
    focusBeforeSettings = document.activeElement;
    settings.inert = false;
    settings.classList.add('open');
    scrim.classList.add('open');
    // Recording keeps running underneath, but nothing there can be reached.
    $('app').inert = true;
    holdToast('settings', true);
    settingsBtn.setAttribute('aria-expanded', 'true');
    settings.focus({ preventScroll: true });
    loadBranches();
    refreshAccounts();
    renderLoginSettings();
    renderEngine();
    refreshAudioDevices();
    loadRemoteOwnerRules();
    renderStorageSecurity();
  }
  if (section) $(section).scrollIntoView({ block: 'start', behavior: scrollBehavior() });
}

function closeSettings() {
  if (!settingsOpen()) return;
  settings.classList.remove('open');
  scrim.classList.remove('open');
  settings.inert = true;
  $('app').inert = !signedIn();
  holdToast('settings', false);
  settingsBtn.setAttribute('aria-expanded', 'false');
  // The element that had focus may have been hidden or disabled meanwhile (e.g. a toast).
  const canReturn = focusBeforeSettings?.isConnected && !focusBeforeSettings.disabled && focusBeforeSettings.checkVisibility();
  const back = canReturn ? focusBeforeSettings : settingsBtn;
  back.focus({ preventScroll: true });
}

const CUSTOM_BRANCH_VALUE = '__custom__';
let customBranchMode = false;

function nightlyBranchName(branches = []) {
  if (branches.some((b) => b.name === 'release-nightly')) return 'release-nightly';
  if (branches.some((b) => b.name === 'nightly')) return 'nightly';
  return 'release-nightly';
}

const isBuiltinBranch = (name, nightlyName) => name === DEFAULT_BRANCH || name === nightlyName || name === 'nightly' || name === 'release-nightly';

const starredBranchList = () => (Array.isArray(prefs.starredBranches) ? prefs.starredBranches : []);

function toggleStarBranch(name) {
  const clean = String(name || '').trim();
  const nightly = nightlyBranchName(branchInfo?.branches);
  if (!clean || clean.startsWith('-') || /\s/.test(clean) || isBuiltinBranch(clean, nightly)) return;
  const currentStars = starredBranchList();
  const exists = currentStars.includes(clean);
  const next = exists ? currentStars.filter((b) => b !== clean) : [...currentStars, clean];
  if (!exists) {
    pickedBranch = clean;
    customBranchMode = false;
  }
  setPrefs({ starredBranches: next });
}

async function loadBranches() {
  const request = ++branchesRequest;
  branchInfo = null;
  pickedBranch = null;
  customBranchMode = false;
  renderBranches();
  let info;
  try {
    info = await window.tnt.getBranches();
  } catch (err) {
    info = { current: null, branches: [], message: `Couldn't list branches: ${err.message}` };
  }
  if (request !== branchesRequest) return; // a newer refresh is on its way
  branchInfo = info;
  pickedBranch = info.current;
  renderBranches();
}

function branchRow({ value, label, name, date, subject, local, custom, starred }, current) {
  const row = document.createElement('label');
  row.className = 'branch';
  const input = document.createElement('input');
  input.type = 'radio';
  input.name = 'branch';
  input.value = value;
  input.checked = value === CUSTOM_BRANCH_VALUE ? customBranchMode : !customBranchMode && value === pickedBranch;
  input.disabled = Boolean(local && value !== CUSTOM_BRANCH_VALUE);
  input.addEventListener('change', () => {
    if (value === CUSTOM_BRANCH_VALUE) {
      customBranchMode = true;
      renderCustomBranchBox();
      $('custom-branch-input').focus();
    } else {
      customBranchMode = false;
      pickedBranch = value;
      renderCustomBranchBox();
    }
    renderSwitch();
  });

  const nameEl = document.createElement('span');
  nameEl.className = 'branch-name';
  nameEl.textContent = label || name;
  nameEl.title = name || label;

  const tag = document.createElement('span');
  tag.className = 'branch-tag';
  if (value !== CUSTOM_BRANCH_VALUE && name === current) {
    tag.textContent = 'Current';
    tag.classList.add('current');
  } else if (name === DEFAULT_BRANCH) {
    tag.textContent = 'Default';
  } else if (custom) {
    tag.textContent = starred ? 'Starred' : 'Custom';
  }
  // Only the current branch can be missing from GitHub's list.
  const deleted = local && update.state === 'missing' && update.gone && update.branch === name;
  if (local) {
    tag.textContent = deleted ? 'Current · deleted from GitHub' : 'Current · not on GitHub';
    tag.classList.add('warn');
  }

  const head = document.createElement('span');
  head.className = 'branch-head';
  head.append(nameEl, tag);

  const meta = document.createElement('span');
  meta.className = 'branch-meta';
  if (value === CUSTOM_BRANCH_VALUE) {
    meta.textContent = 'Type or pick a branch, then star it to save here';
  } else if (deleted) {
    meta.textContent = `Deleted on GitHub (usually after merging), so no more updates come. Switch to ${DEFAULT_BRANCH}.`;
  } else if (local) {
    meta.textContent = 'Only on this computer, so there are no updates to get.';
  } else if (subject) {
    meta.textContent = name && label && label !== name ? `${name} · ${subject} · ${date}` : `${subject} · ${date}`;
  } else {
    meta.textContent = name ? `Switch to GitHub branch ${name}` : '';
  }
  meta.title = meta.textContent;

  if (custom && name) {
    const starBtn = document.createElement('button');
    starBtn.type = 'button';
    starBtn.className = 'icon-btn small branch-star';
    starBtn.setAttribute('aria-pressed', String(Boolean(starred)));
    starBtn.setAttribute('aria-label', starred ? `Remove ${name} from starred branches` : `Star ${name} to keep as an option`);
    starBtn.title = starred ? 'Remove from saved branches' : 'Star branch to keep it as an option';
    const svg = document.createElementNS('http://www.w3.org/2000/svg', 'svg');
    svg.setAttribute('class', 'i');
    svg.setAttribute('aria-hidden', 'true');
    const use = document.createElementNS('http://www.w3.org/2000/svg', 'use');
    use.setAttribute('href', '#i-star');
    svg.append(use);
    starBtn.append(svg);
    starBtn.addEventListener('click', (event) => {
      event.preventDefault();
      event.stopPropagation();
      toggleStarBranch(name);
    });
    head.append(starBtn);
  }
  row.append(input, head, meta);
  return row;
}

function renderCustomBranchBox() {
  const box = $('custom-branch-box');
  box.hidden = !customBranchMode;
  const typed = $('custom-branch-input').value.trim();
  const nightly = nightlyBranchName(branchInfo?.branches);
  const canStar = Boolean(typed && !typed.startsWith('-') && !/\s/.test(typed) && !isBuiltinBranch(typed, nightly));
  const starred = canStar && starredBranchList().includes(typed);
  const starBtn = $('custom-branch-star');
  starBtn.disabled = !canStar;
  starBtn.setAttribute('aria-pressed', String(starred));
  starBtn.title = starred ? 'Remove from saved branches' : 'Star this branch to keep it as an option';
}

function renderBranches() {
  const note = $('branch-note');
  if (!branchInfo) {
    branchList.replaceChildren();
    $('custom-branch-box').hidden = true;
    note.textContent = 'Loading branches from GitHub…';
    renderSwitch();
    return;
  }
  const { current, branches, message } = branchInfo;
  const byName = new Map(branches.map((b) => [b.name, b]));
  const nightlyName = nightlyBranchName(branches);
  const rows = [];

  const mainInfo = byName.get(DEFAULT_BRANCH);
  rows.push({ value: DEFAULT_BRANCH, label: 'Main', name: DEFAULT_BRANCH, date: mainInfo?.date || '', subject: mainInfo?.subject || '' });

  const nightlyInfo = byName.get(nightlyName);
  rows.push({ value: nightlyName, label: 'Nightly', name: nightlyName, date: nightlyInfo?.date || '', subject: nightlyInfo?.subject || '' });

  const addedCustom = new Set();
  for (const name of starredBranchList()) {
    if (isBuiltinBranch(name, nightlyName) || addedCustom.has(name)) continue;
    addedCustom.add(name);
    const info = byName.get(name);
    const isCurrentLocalOnly = current === name && !info;
    rows.push({
      value: name,
      label: name,
      name,
      date: info?.date || '',
      subject: info?.subject || '',
      local: isCurrentLocalOnly,
      custom: true,
      starred: true,
    });
  }

  if (current && !isBuiltinBranch(current, nightlyName) && !addedCustom.has(current)) {
    const info = byName.get(current);
    rows.push({
      value: current,
      label: current,
      name: current,
      date: info?.date || '',
      subject: info?.subject || '',
      local: !info,
      custom: true,
      starred: false,
    });
  }

  rows.push({ value: CUSTOM_BRANCH_VALUE, label: 'Custom', name: '' });

  $('known-branches').replaceChildren(
    ...branches.map((b) => {
      const opt = document.createElement('option');
      opt.value = b.name;
      return opt;
    }),
  );

  branchList.replaceChildren(...rows.map((row) => branchRow(row, current)));
  renderCustomBranchBox();

  if (message) note.textContent = message;
  else note.textContent = '';
  renderSwitch();
}

function selectedTargetBranch() {
  if (!customBranchMode) return pickedBranch;
  const typed = $('custom-branch-input').value.trim();
  return typed && !typed.startsWith('-') && !/\s/.test(typed) ? typed : null;
}

function renderSwitch() {
  const chosen = selectedTargetBranch();
  const target = branchInfo && chosen && chosen !== branchInfo.current ? chosen : null;
  const busy = codeLocked();
  switchBtn.textContent = target ? `Switch to ${target}` : 'Switch';
  switchBtn.disabled = !target || busy || isTranscribing();
  switchBtn.title = target && isTranscribing() ? 'Stop transcribing to switch branches.' : '';
  $('refresh-branches').disabled = !branchInfo || busy;
}

const isMac = /Mac/.test(navigator.platform);
// macOS keeps the window's buttons at the top left, so Settings and dialogs can
// cover the top bar there (styles.css, --window-buttons-h).
document.documentElement.classList.toggle('mac', isMac);
// Page zoom changes the top bar's size on screen; on Windows and Linux the
// window's buttons are resized to match (main.js, windowControls).
if (!isMac) {
  let ratio = devicePixelRatio;
  addEventListener('resize', () => {
    if (devicePixelRatio === ratio) return;
    ratio = devicePixelRatio;
    window.tnt.zoomed();
  });
}
settingsBtn.title = `Settings (${isMac ? '⌘,' : 'Ctrl+,'})`;
settingsBtn.addEventListener('click', () => (settingsOpen() ? closeSettings() : openSettings()));
branchBadge.addEventListener('click', () => {
  // The branch list is an advanced setting.
  if (!advanced()) setPrefs({ advancedSettings: true });
  openSettings('updates-group');
});
$('settings-close').addEventListener('click', closeSettings);
scrim.addEventListener('click', closeSettings);
$('refresh-branches').addEventListener('click', loadBranches);
$('custom-branch-input').addEventListener('input', () => {
  renderCustomBranchBox();
  renderSwitch();
});
$('custom-branch-star').addEventListener('click', () => {
  toggleStarBranch($('custom-branch-input').value.trim());
});
switchBtn.addEventListener('click', () => {
  const target = selectedTargetBranch();
  if (target) switchBranch(target);
});

window.addEventListener('keydown', (event) => {
  if (event.key === 'Escape' && settingsOpen()) {
    closeSettings();
  } else if (event.key === ',' && (event.metaKey || event.ctrlKey)) {
    event.preventDefault();
    if (classDialogOpen() || shareDialogOpen() || friendsDialogOpen()) return;
    settingsOpen() ? closeSettings() : openSettings();
  }
});

$('notice-close').addEventListener('click', () => showNotice(''));

// ---------------------------------------------------------------------------
// Preferences (stored by the main process, which also applies the theme).

const themeInputs = [...document.querySelectorAll('input[name="theme"]')];
const noteFontInputs = [...document.querySelectorAll('input[name="note-font"]')];
const NOTE_FONTS = ['playpen', 'shantell', 'inter', 'opendyslexic'];
let themeFadeTimer = null;

// The notes font: set on the root element for notes.css, and the page is drawn
// again in it.
function applyNoteFont() {
  const font = NOTE_FONTS.includes(prefs.noteFont) ? prefs.noteFont : 'playpen';
  for (const input of noteFontInputs) input.checked = input.value === font;
  if (document.documentElement.dataset.noteFont === font) return;
  document.documentElement.dataset.noteFont = font;
  board.restyle();
}
let shownAdvanced = null; // which Settings view is on screen: true for advanced
let storageHostStatus = { enabled: false, running: false, url: '', port: 47832, error: '', ownerKey: '' };

function renderStoragePrefs() {
  const mode = prefs.storageMode || 'none';
  for (const input of document.querySelectorAll('input[name="storage-mode"]')) input.checked = input.value === mode;
  $('storage-folder-box').hidden = mode !== 'folder';
  $('storage-remote-box').hidden = mode !== 'remote';
  if (document.activeElement !== $('display-name-input')) $('display-name-input').value = prefs.displayName || '';
  if (document.activeElement !== $('storage-folder-input')) $('storage-folder-input').value = prefs.storageFolder || '';
  if (document.activeElement !== $('storage-url-input')) $('storage-url-input').value = prefs.storageUrl || '';
  // A key saved for another URL isn't used for this one (main.js), so it isn't shown.
  if (document.activeElement !== $('storage-key-input')) {
    $('storage-key-input').value = prefs.storageKeyUrl === prefs.storageUrl ? prefs.storageKey || '' : '';
  }

  const hostOn = Boolean(prefs.storageHostEnabled);
  $('storage-host-toggle').checked = hostOn;
  $('storage-host-panel').hidden = !hostOn;
  if (document.activeElement !== $('storage-host-dir-input')) $('storage-host-dir-input').value = prefs.storageHostDir || '';
  if (document.activeElement !== $('storage-host-port-input')) $('storage-host-port-input').value = String(prefs.storageHostPort || 47832);
  $('storage-host-key-input').value = storageHostStatus.ownerKey || prefs.storageHostKey || '';
  const policy = prefs.storageSharePolicy || 'shared-classes';
  for (const input of document.querySelectorAll('input[name="storage-policy"]')) input.checked = input.value === policy;
  renderStorageHostStatus(storageHostStatus);
  if (settingsOpen()) renderStorageSecurity();
}

function renderStorageHostStatus(next) {
  if (next) storageHostStatus = next;
  const el = $('storage-host-status');
  if (!el) return;
  if (!prefs.storageHostEnabled) {
    el.textContent = '';
    el.dataset.kind = '';
    return;
  }
  if (storageHostStatus.running && storageHostStatus.url) {
    const policyLabel = {
      'owner-only': 'Only your own devices',
      'shared-classes': 'Your devices + classmates in shared classes',
      'anyone-with-key': 'Anyone invited to shared classes',
    }[prefs.storageSharePolicy || 'shared-classes'] || '';
    el.textContent = `Listening on ${storageHostStatus.url} · ${policyLabel}`;
    el.dataset.kind = 'ok';
  } else if (storageHostStatus.error) {
    el.textContent = `Server couldn’t start: ${storageHostStatus.error}`;
    el.dataset.kind = 'warn';
  } else {
    el.textContent = 'Starting storage server…';
    el.dataset.kind = '';
  }
  if (storageHostStatus.ownerKey && !$('storage-host-key-input').value) {
    $('storage-host-key-input').value = storageHostStatus.ownerKey;
  }
}

function renderPrefs() {
  for (const input of themeInputs) input.checked = input.value === prefs.theme;
  $('stats-toggle').checked = prefs.showStats;
  $('voices-toggle').checked = prefs.filterVoices !== false;
  $('share-toggle').checked = prefs.shareEngine !== false;
  $('prefer-gpu-toggle').checked = Boolean(prefs.preferRemoteGpu);
  $('advanced-toggle').checked = advanced();
  $('notes-toggle').checked = prefs.notesEnabled !== false;
  renderAudioPrefs();
  renderStoragePrefs();
  if (branchInfo) renderBranches();
  applyNoteFont();
  applyTranscriptLayout();
  syncNotes();
  if (voices.enabled !== (prefs.filterVoices !== false)) transcript.renderTurns(voices.setEnabled(prefs.filterVoices !== false));
  // The other view: styles.css shows or hides whole parts; these rewrite their text.
  if (shownAdvanced !== advanced()) {
    shownAdvanced = advanced();
    settings.classList.toggle('advanced', shownAdvanced);
    renderEngine();
    renderUpdateSettings();
  }
  renderStats();
}

async function setPrefs(patch) {
  prefs = { ...prefs, ...patch };
  renderPrefs();
  try {
    prefs = await window.tnt.setPrefs(patch);
  } catch (err) {
    showNotice(`Couldn't save that setting: ${err.message}`);
  }
  renderPrefs();
  if (['storageMode', 'storageUrl', 'storageKey', 'storageHostEnabled'].some((k) => k in patch)) {
    loadRemoteOwnerRules();
  }
}

for (const input of themeInputs) {
  input.addEventListener('change', () => {
    // Cross-fade colors for a moment instead of snapping to the new theme.
    document.documentElement.classList.add('theme-fade');
    clearTimeout(themeFadeTimer);
    themeFadeTimer = setTimeout(() => document.documentElement.classList.remove('theme-fade'), 400);
    setPrefs({ theme: input.value });
  });
}
for (const input of noteFontInputs) input.addEventListener('change', () => setPrefs({ noteFont: input.value }));
$('stats-toggle').addEventListener('change', (event) => setPrefs({ showStats: event.target.checked }));
$('advanced-toggle').addEventListener('change', async (event) => {
  const wasOut = effectiveAudioOut();
  await setPrefs({ advancedSettings: event.target.checked });
  if (wasOut !== effectiveAudioOut()) await restartActiveAudio();
});
$('notes-toggle').addEventListener('change', (event) => setPrefs({ notesEnabled: event.target.checked }));
const notesProviderSeg = $('notes-provider-segmented');
const notesProviderThumb = notesProviderSeg.querySelector('.seg-thumb');
const notesProviderLabels = new Map(
  [...notesProviderSeg.querySelectorAll('label')].map((label) => [label.querySelector('input').value, label]),
);
notesProviderSeg.addEventListener('change', (event) => {
  if (event.target.name === 'notes-provider') setPrefs({ notesProvider: event.target.value });
});
$('voices-toggle').addEventListener('change', (event) => setPrefs({ filterVoices: event.target.checked }));
$('share-toggle').addEventListener('change', (event) => {
  setPrefs({ shareEngine: event.target.checked });
  if (!event.target.checked) host.dropAll('Sharing was turned off on that computer.');
});
$('prefer-gpu-toggle').addEventListener('change', (event) => {
  setPrefs({ preferRemoteGpu: event.target.checked }).then(() => syncLink());
});
$('display-name-input').addEventListener('change', (event) => {
  setPrefs({ displayName: event.target.value.trim() }).then(() => window.tnt.refreshLectures().catch(() => {}));
});
$('storage-mode-segmented').addEventListener('change', (event) => {
  if (event.target.name === 'storage-mode') {
    $('storage-test-note').textContent = '';
    setPrefs({ storageMode: event.target.value });
  }
});
$('storage-folder-input').addEventListener('change', (event) => setPrefs({ storageFolder: event.target.value.trim() }));
$('storage-url-input').addEventListener('change', (event) => {
  // A new server needs its own key: the old one isn't sent to it. A key typed
  // before any URL stays, for this one (main.js ties it).
  if (prefs.storageUrl && event.target.value.trim().replace(/\/+$/, '') !== prefs.storageUrl) $('storage-key-input').value = '';
  setPrefs({ storageUrl: event.target.value.trim() });
});
$('storage-key-input').addEventListener('change', (event) => setPrefs({ storageKey: event.target.value.trim() }));
$('storage-browse-btn').addEventListener('click', async () => {
  const res = await window.tnt.pickStorageFolder();
  if (res?.ok && res.path) setPrefs({ storageMode: 'folder', storageFolder: res.path });
});
// A certificate a server made itself: shown for the user to compare with the
// fingerprint the server shows, before the app trusts it. Resolves true if they match.
let trustAnswer = null;
function askTrust({ fingerprint, mismatch = false, url = '' }) {
  trustAnswer?.(false);
  const box = $('server-trust-box');
  $('server-trust-title').textContent = mismatch ? 'This server’s certificate changed' : 'Check this server’s certificate';
  $('server-trust-help').textContent = mismatch
    ? 'It isn’t the one this app trusted for this server before. That happens if the server got a new certificate, or if someone is in between. Trust it only if it matches what your server shows now.'
    : `${url ? `${url} uses a certificate it made itself. ` : ''}Your server shows its fingerprint when it starts. Trust it only if every group matches.`;
  $('server-trust-fp').textContent = (String(fingerprint).match(/.{1,4}/g) || []).join(' ');
  box.hidden = false;
  $('server-trust-yes').focus({ preventScroll: true });
  box.scrollIntoView({ block: 'nearest', behavior: scrollBehavior() });
  return new Promise((resolve) => {
    trustAnswer = (yes) => {
      trustAnswer = null;
      box.hidden = true;
      resolve(yes);
    };
  });
}
$('server-trust-yes').addEventListener('click', () => trustAnswer?.(true));
$('server-trust-no').addEventListener('click', () => trustAnswer?.(false));

async function testStorageConnection() {
  const note = $('storage-test-note');
  note.textContent = 'Testing connection…';
  note.dataset.kind = '';
  const draft = {
    storageMode: prefs.storageMode,
    storageFolder: $('storage-folder-input').value.trim(),
    storageUrl: $('storage-url-input').value.trim(),
    storageKey: $('storage-key-input').value.trim(),
  };
  await setPrefs(draft);
  let res = await window.tnt.testStorage(draft);
  if (!res.ok && (res.needsTrust || res.mismatch) && res.fingerprint) {
    note.textContent = '';
    if (await askTrust(res)) {
      await window.tnt.trustServer(res.url || draft.storageUrl, res.fingerprint);
      res = await window.tnt.testStorage(draft);
    } else {
      res = { ok: false, message: 'Not connected: the certificate wasn’t trusted.' };
    }
  }
  if (res.ok) {
    note.textContent = res.note || (res.mode === 'remote' ? `Connected to ${res.origin}${res.role ? ` (${res.role})` : ''}.` : `Connected to ${res.root || 'archive folder'}.`);
    note.dataset.kind = 'ok';
  } else {
    note.textContent = res.message || 'Connection failed.';
    note.dataset.kind = 'warn';
  }
  renderStorageSecurity();
}
$('storage-test-folder-btn').addEventListener('click', testStorageConnection);
$('storage-test-remote-btn').addEventListener('click', testStorageConnection);
$('storage-host-toggle').addEventListener('change', (event) => setPrefs({ storageHostEnabled: event.target.checked }));
$('remote-claim-toggle').addEventListener('click', () => {
  $('remote-claim-box').hidden = !$('remote-claim-box').hidden;
  $('remote-claim-note').textContent = '';
  if (!$('remote-claim-box').hidden) $('remote-claim-code-input').focus();
});
$('remote-claim-submit-btn').addEventListener('click', async () => {
  const url = $('storage-url-input').value.trim();
  const claimCode = $('remote-claim-code-input').value.trim();
  const serverName = $('remote-claim-name-input').value.trim();
  const note = $('remote-claim-note');
  // A claim link has the address, code and fingerprint in it; a code needs the address.
  const link = claimCode.startsWith('tnt-claim:') ? claimCode : '';
  if (!link && (!url || !claimCode)) {
    note.textContent = 'Paste the claim link your server printed, or enter its address above and its claim code.';
    note.dataset.kind = 'warn';
    return;
  }
  note.textContent = 'Claiming server…';
  note.dataset.kind = '';
  const claim = (trust = '') => window.tnt.claimRemoteServer({ url, claimCode, serverName, link, trust }).catch((err) => ({ ok: false, message: err.message }));
  let res = await claim();
  if (!res?.ok && res?.needsTrust && res.fingerprint) {
    note.textContent = '';
    res = (await askTrust(res)) ? await claim(res.fingerprint) : { ok: false, message: 'Not claimed: the certificate wasn’t trusted.' };
  }
  if (!res?.ok) {
    note.textContent = res?.message || 'Claim failed.';
    note.dataset.kind = 'warn';
    return;
  }
  prefs.storageMode = 'remote';
  prefs.storageUrl = String(res.url || url).replace(/\/+$/, '');
  prefs.storageKey = res.ownerKey || '';
  prefs.storageKeyUrl = prefs.storageUrl;
  renderStoragePrefs();
  $('remote-claim-box').hidden = true;
  $('remote-claim-code-input').value = '';
  $('storage-test-note').textContent = 'Claimed. This server is yours, on a secure connection.';
  $('storage-test-note').dataset.kind = 'ok';
  loadRemoteOwnerRules();
  renderStorageSecurity();
});

// Plain http to the storage server where others can read it (not Tailscale, not this
// computer): a warning, stronger on an open Wi-Fi, and a button to switch to https.
let securityCheck = 0;
async function renderStorageSecurity() {
  const box = $('storage-security');
  const url = prefs.storageMode === 'remote' ? prefs.storageUrl : '';
  const ask = ++securityCheck;
  if (!url || !/^http:/i.test(url)) {
    box.hidden = true;
    return null;
  }
  const res = await window.tnt.storageSecurity(url).catch(() => null);
  if (ask !== securityCheck) return null;
  if (!res?.ok || res.encrypted) {
    box.hidden = true;
    return res;
  }
  box.hidden = false;
  box.dataset.kind = res.openWifi ? 'danger' : 'warn';
  $('storage-security-title').textContent = res.openWifi
    ? 'Open Wi-Fi, and this server connection isn’t encrypted'
    : 'This server connection isn’t encrypted';
  $('storage-security-text').textContent = res.openWifi
    ? `Anyone near you on ${res.wifiName ? `“${res.wifiName}”` : 'this network'} can read your lectures and your server key as they go by. Make it secure before you sync.`
    : 'Others on this network could read your lectures and your server key. Switch to a secure (https) connection.';
  return res;
}

$('storage-make-secure-btn').addEventListener('click', async () => {
  const button = $('storage-make-secure-btn');
  const note = $('storage-test-note');
  button.disabled = true;
  note.textContent = 'Switching to a secure connection…';
  note.dataset.kind = '';
  try {
    let res = await window.tnt.makeStorageSecure('').catch((err) => ({ ok: false, message: err.message }));
    if (!res?.ok && res?.needsTrust && res.fingerprint) {
      note.textContent = '';
      res = (await askTrust(res)) ? await window.tnt.makeStorageSecure(res.fingerprint) : { ok: false, message: 'Still on the unencrypted connection: the certificate wasn’t trusted.' };
    }
    if (!res?.ok) {
      note.textContent = res?.message || 'Couldn’t switch to a secure connection.';
      note.dataset.kind = 'warn';
      return;
    }
    prefs.storageUrl = res.url;
    prefs.storageKeyUrl = res.url;
    renderStoragePrefs();
    note.textContent = `Secure now: ${res.url}`;
    note.dataset.kind = 'ok';
    loadRemoteOwnerRules();
  } finally {
    button.disabled = false;
    renderStorageSecurity();
  }
});

// Once per session and network, a toast when the server connection is readable on
// an open Wi-Fi, even with Settings closed.
let warnedOpenWifi = '';
async function warnOpenWifi() {
  if (!signedIn() || prefs.storageMode !== 'remote' || !/^http:/i.test(prefs.storageUrl || '')) return;
  const res = await window.tnt.storageSecurity(prefs.storageUrl).catch(() => null);
  if (!res?.ok || res.encrypted || !res.openWifi) return;
  const key = `${res.wifiName}|${prefs.storageUrl}`;
  if (warnedOpenWifi === key) return;
  warnedOpenWifi = key;
  toast('You’re on open Wi-Fi, and your server connection isn’t encrypted. Anyone nearby can read your lectures.', {
    action: 'Make it secure',
    onAction: () => openSettings('storage-group'),
    duration: 15000,
  });
}
window.addEventListener('focus', () => warnOpenWifi());
setInterval(() => warnOpenWifi(), 2 * 60_000);

async function connectWithAccount(urlOverride = '') {
  const url = (urlOverride || $('storage-url-input').value).trim();
  const note = $('storage-test-note');
  if (!url) {
    note.textContent = 'Enter your claimed server URL first.';
    note.dataset.kind = 'warn';
    return;
  }
  note.textContent = 'Verifying server ownership with your account…';
  note.dataset.kind = '';
  const res = await window.tnt.connectOwnedServer(url).catch((err) => ({ ok: false, message: err.message }));
  if (!res?.ok) {
    note.textContent = res?.message || 'Could not verify ownership with this account.';
    note.dataset.kind = 'warn';
    return;
  }
  prefs.storageMode = 'remote';
  prefs.storageUrl = url.replace(/\/+$/, '');
  prefs.storageKey = res.ownerKey || '';
  prefs.storageKeyUrl = prefs.storageUrl;
  renderStoragePrefs();
  note.textContent = `Connected as owner (${res.config?.serverName || url}).`;
  note.dataset.kind = 'ok';
  loadRemoteOwnerRules();
}

$('remote-connect-account-btn').addEventListener('click', () => {
  const url = $('remote-account-discovery').dataset.url || '';
  connectWithAccount(url);
});
$('remote-auth-account-btn').addEventListener('click', () => connectWithAccount());

function formatDriveBytes(bytes) {
  const n = Math.max(0, Number(bytes) || 0);
  if (n >= 1024 ** 4) return `${(n / 1024 ** 4).toFixed(2).replace(/\.?0+$/, '')} TB`;
  if (n >= 1024 ** 3) {
    const gb = n / 1024 ** 3;
    return `${gb >= 100 ? Math.round(gb) : gb.toFixed(1).replace(/\.0$/, '')} GB`;
  }
  return LibraryCore.formatBytes(n);
}

let serverConfigCache = null;
let serverDialogReturn = null;
const serverDialogOpen = () => !$('server-dialog').hidden;

function renderDriveBreakdown() {
  const st = serverConfigCache?.storage || {};
  const total = Math.max(0, Number(st.diskTotalBytes) || 0);
  const used = Math.max(0, Number(st.tntUsedBytes) || 0);
  const diskFree = Math.max(0, Number(st.diskFreeBytes) || 0);
  const other = Math.max(0, Number(st.otherAppsBytes) || 0);

  const rawGb = Math.max(0, Number($('srv-limit-gb').value) || 0);
  const limitBytes = rawGb > 0 ? Math.round(rawGb * (1024 ** 3)) : 0;
  const tntFree = limitBytes > 0
    ? Math.min(Math.max(0, limitBytes - used), diskFree > 0 ? diskFree : Math.max(0, limitBytes - used))
    : diskFree;

  $('srv-drive-path').textContent = st.rootDir || '';
  $('srv-limit-badge').textContent = limitBytes > 0 ? `${formatDriveBytes(limitBytes)} cap` : 'Unlimited';
  $('srv-stat-disk-total').textContent = total ? formatDriveBytes(total) : 'Unavailable';
  $('srv-stat-other').textContent = total ? formatDriveBytes(other) : 'Unavailable';
  $('srv-stat-tnt-used').textContent = formatDriveBytes(used);
  $('srv-stat-tnt-free').textContent = (limitBytes === 0 && !total) ? 'Unlimited' : formatDriveBytes(tntFree);
  $('srv-stat-disk-free').textContent = total ? formatDriveBytes(diskFree) : 'Unavailable';

  const maxGb = total ? Math.max(10, Math.ceil((used + diskFree) / (1024 ** 3))) : 500;
  const slider = $('srv-limit-slider');
  slider.max = String(maxGb);
  slider.value = String(Math.min(maxGb, Math.round(rawGb)));

  const denom = total || Math.max(1, used + tntFree + other);
  const tntPct = Math.min(100, (used / denom) * 100);
  const otherPct = Math.min(100 - tntPct, (other / denom) * 100);
  const allocPct = Math.min(100 - tntPct - otherPct, (tntFree / denom) * 100);
  $('srv-seg-tnt').style.width = `${tntPct.toFixed(2)}%`;
  $('srv-seg-other').style.width = `${otherPct.toFixed(2)}%`;
  $('srv-seg-alloc').style.width = `${allocPct.toFixed(2)}%`;

  for (const btn of document.querySelectorAll('#srv-limit-presets .drive-preset-btn')) {
    const presetGb = Number(btn.dataset.gb || 0);
    btn.classList.toggle('is-active', rawGb === 0 ? presetGb === 0 : presetGb > 0 && Math.abs(rawGb - presetGb) < 0.05);
  }
}

function populateServerDialog(res) {
  if (!res?.ok || !res.config) return;
  serverConfigCache = res;
  const cfg = res.config;
  const st = res.storage || {};
  $('server-dialog-badge').textContent = res.claimed ? 'Claimed · Owner' : 'Owner';
  $('remote-cfg-name').value = cfg.serverName || '';
  for (const input of document.querySelectorAll('input[name="remote-cfg-policy"]')) {
    input.checked = input.value === cfg.sharePolicy;
  }
  $('remote-cfg-shared').checked = cfg.allowFriendSharedClasses !== false;
  $('remote-cfg-personal').checked = Boolean(cfg.allowFriendPersonalBackups);
  $('remote-cfg-join-approval').checked = cfg.requireJoinApproval !== false;
  $('remote-cfg-quota-mb').value = String(cfg.maxStoragePerFriendBytes ? Math.round(cfg.maxStoragePerFriendBytes / (1024 * 1024)) : 0);
  const limitGb = cfg.maxServerStorageBytes ? +(cfg.maxServerStorageBytes / (1024 ** 3)).toFixed(2) : 0;
  $('srv-limit-gb').value = String(limitGb);
  $('remote-cfg-note').textContent = `${res.stats?.users || 1} member(s) · ${res.stats?.friendships || 0} friendship(s) · ${res.stats?.classes || 0} class(es)`;
  $('remote-cfg-note').dataset.kind = '';
  renderDriveBreakdown();
  if ($('remote-summary-title')) {
    $('remote-summary-title').textContent = cfg.serverName || 'Remote server owner';
    const policyLabel = { 'owner-only': 'Only me', 'shared-classes': 'Shared classes only', 'anyone-with-key': 'Anyone invited' }[cfg.sharePolicy] || cfg.sharePolicy;
    const usedText = formatDriveBytes(st.tntUsedBytes || 0);
    const capText = cfg.maxServerStorageBytes ? ` / ${formatDriveBytes(cfg.maxServerStorageBytes)}` : '';
    const freeText = st.diskTotalBytes ? ` · ${formatDriveBytes(st.diskFreeBytes || 0)} drive free` : '';
    $('remote-summary-meta').textContent = `${policyLabel} · ${usedText}${capText} used${freeText}`;
  }
  renderStorage();
}

async function openServerDialog(opener) {
  if (!signedIn() || serverDialogOpen()) return;
  closeMenus({ focus: false });
  serverDialogReturn = opener || null;
  $('server-dialog-scrim').hidden = false;
  $('server-dialog').hidden = false;
  $('app').inert = true;
  if (settingsOpen()) $('settings').inert = true;
  holdToast('server-dialog', true);
  $('remote-cfg-note').textContent = 'Loading server stats…';
  const res = await window.tnt.getRemoteServerConfig().catch((err) => ({ ok: false, message: err.message }));
  if (res?.ok && res.role === 'owner') {
    populateServerDialog(res);
  } else {
    $('remote-cfg-note').textContent = res?.message || 'Could not load remote server settings.';
    $('remote-cfg-note').dataset.kind = 'warn';
  }
  $('server-dialog-close').focus();
}

function closeServerDialog() {
  if (!serverDialogOpen()) return;
  $('server-dialog').hidden = true;
  $('server-dialog-scrim').hidden = true;
  $('settings').inert = false;
  $('app').inert = !signedIn() || settingsOpen();
  holdToast('server-dialog', false);
  const back = serverDialogReturn;
  serverDialogReturn = null;
  if (back?.isConnected && back.checkVisibility()) back.focus({ preventScroll: true });
}

let lastServerRefreshAt = 0;
async function loadRemoteOwnerRules() {
  const discBox = $('remote-account-discovery');
  const acctClaimUrl = login?.user?.claimedServerUrl || '';
  const acctClaimName = login?.user?.claimedServerName || '';
  const peerServer = devices?.devices?.find((d) => d.claimedServerUrl && d.claimedServerUrl !== prefs.storageUrl);
  const discoveredUrl = (acctClaimUrl && acctClaimUrl !== prefs.storageUrl ? acctClaimUrl : '') || peerServer?.claimedServerUrl || '';
  const discoveredLabel = (acctClaimUrl && acctClaimUrl === discoveredUrl ? (acctClaimName || 'TNoteTaker Account') : peerServer?.name) || 'Account';
  if (discBox) {
    if (discoveredUrl) {
      discBox.hidden = false;
      discBox.dataset.url = discoveredUrl;
      $('remote-discovered-url').textContent = `${discoveredLabel}: ${discoveredUrl}`;
    } else {
      discBox.hidden = true;
    }
  }
  const box = $('remote-owner-rules');
  const homeBtn = $('home-server-btn');
  const activeUrl = (prefs.storageMode === 'remote' && prefs.storageUrl) || (prefs.storageHostEnabled && storageHostStatus.url);
  if (!activeUrl) {
    serverConfigCache = null;
    if (box) box.hidden = true;
    if (homeBtn) homeBtn.hidden = true;
    renderStorage();
    return;
  }
  const res = await window.tnt.getRemoteServerConfig().catch(() => null);
  lastServerRefreshAt = Date.now();
  if (!res?.ok) {
    serverConfigCache = null;
    if (box) box.hidden = true;
    if (homeBtn) homeBtn.hidden = true;
    renderStorage();
    return;
  }
  serverConfigCache = res;
  const isOwner = res.role === 'owner' && Boolean(res.config);
  if (box) box.hidden = !isOwner;
  if (homeBtn) homeBtn.hidden = !isOwner;
  if (isOwner) {
    populateServerDialog(res);
  } else {
    renderStorage();
  }
}

$('open-server-dialog-btn').addEventListener('click', (e) => openServerDialog(e.currentTarget));
$('home-server-btn').addEventListener('click', (e) => openServerDialog(e.currentTarget));
$('server-dialog-close').addEventListener('click', closeServerDialog);
$('server-dialog-cancel').addEventListener('click', closeServerDialog);
$('server-dialog-scrim').addEventListener('click', closeServerDialog);
$('server-dialog-refresh').addEventListener('click', async () => {
  $('remote-cfg-note').textContent = 'Refreshing drive metrics…';
  $('remote-cfg-note').dataset.kind = '';
  const res = await window.tnt.getRemoteServerConfig().catch((err) => ({ ok: false, message: err.message }));
  if (res?.ok && res.role === 'owner') populateServerDialog(res);
  else {
    $('remote-cfg-note').textContent = res?.message || 'Could not refresh server metrics.';
    $('remote-cfg-note').dataset.kind = 'warn';
  }
});
$('srv-limit-slider').addEventListener('input', () => {
  $('srv-limit-gb').value = $('srv-limit-slider').value;
  renderDriveBreakdown();
});
$('srv-limit-gb').addEventListener('input', () => {
  renderDriveBreakdown();
});
$('srv-limit-presets').addEventListener('click', (event) => {
  const btn = event.target.closest('.drive-preset-btn');
  if (!btn) return;
  $('srv-limit-gb').value = btn.dataset.gb || '0';
  renderDriveBreakdown();
});

$('remote-cfg-save-btn').addEventListener('click', async () => {
  const note = $('remote-cfg-note');
  note.textContent = 'Saving server settings…';
  note.dataset.kind = '';
  const policy = document.querySelector('input[name="remote-cfg-policy"]:checked')?.value || 'shared-classes';
  const mb = Math.max(0, Number($('remote-cfg-quota-mb').value) || 0);
  const limitGb = Math.max(0, Number($('srv-limit-gb').value) || 0);
  const res = await window.tnt.updateRemoteServerConfig({
    serverName: $('remote-cfg-name').value.trim(),
    sharePolicy: policy,
    allowFriendSharedClasses: $('remote-cfg-shared').checked,
    allowFriendPersonalBackups: $('remote-cfg-personal').checked,
    requireJoinApproval: $('remote-cfg-join-approval').checked,
    maxStoragePerFriendBytes: Math.round(mb * 1024 * 1024),
    maxServerStorageBytes: limitGb > 0 ? Math.round(limitGb * (1024 ** 3)) : 0,
  }).catch((err) => ({ ok: false, message: err.message }));
  if (res?.ok) {
    if (res.config) {
      populateServerDialog({
        ...(serverConfigCache || {}),
        ok: true,
        role: 'owner',
        config: res.config,
        storage: res.storage || serverConfigCache?.storage,
      });
    }
    note.textContent = 'Saved remote server settings.';
    note.dataset.kind = 'ok';
    toast('Saved remote server settings');
  } else {
    note.textContent = res?.message || 'Could not save server rules.';
    note.dataset.kind = 'warn';
  }
});
$('storage-host-dir-input').addEventListener('change', (event) => setPrefs({ storageHostDir: event.target.value.trim() }));
$('storage-host-browse-btn').addEventListener('click', async () => {
  const res = await window.tnt.pickStorageFolder();
  if (res?.ok && res.path) setPrefs({ storageHostDir: res.path });
});
$('storage-host-port-input').addEventListener('change', (event) => {
  const port = Number(event.target.value);
  if (Number.isFinite(port) && port >= 1024 && port <= 65535) setPrefs({ storageHostPort: port });
});
$('storage-regen-key-btn').addEventListener('click', async () => {
  const snap = await window.tnt.regenerateStorageKey();
  prefs.storageHostKey = snap.ownerKey || '';
  renderStorageHostStatus(snap);
});
$('storage-policy-segmented').addEventListener('change', (event) => {
  if (event.target.name === 'storage-policy') setPrefs({ storageSharePolicy: event.target.value });
});

// ---------------------------------------------------------------------------
// AI accounts in Settings: the Claude, ChatGPT, or Antigravity plan that will
// write notes. The main process (ai.js) runs the sign-in and the test; this only shows them.

const ACCOUNT_IDS = ['claude', 'openai', 'antigravity'];
const accountCards = {};

function accountCard({ id, otherSignIns }) {
  const el = $('account-template').content.firstElementChild.cloneNode(true);
  const find = (selector) => el.querySelector(selector);
  const card = {
    el,
    name: find('.account-name'),
    line: find('.account-line'),
    test: find('.account-test'),
    main: find('.account-main'),
    page: find('.account-page'),
    open: find('.account-open'),
    form: find('.code-form'),
    input: find('.code-input'),
    note: find('.account-note'),
    other: find('.account-other'),
    account: null,
  };
  // "Or sign in with …": the program's other sign-in methods (Claude's Console and SSO).
  if (otherSignIns.length) {
    const links = otherSignIns.map(({ method, label }) => {
      const link = document.createElement('button');
      link.type = 'button';
      link.className = 'link-btn';
      link.textContent = label;
      link.addEventListener('click', () => accountAction(() => window.tnt.signIn(id, method)));
      return link;
    });
    card.other.append('Or sign in with ', ...links.flatMap((link, i) => (i ? [i === links.length - 1 ? ' or ' : ', ', link] : [link])), '.');
  }
  const inputId = `code-${id}`;
  card.input.id = inputId;
  find('.code-label').htmlFor = inputId;

  card.main.addEventListener('click', () => {
    const { state } = card.account || {};
    if (state === 'signed-out' || downloadsAtSignIn(card.account)) accountAction(() => window.tnt.signIn(id));
    else if (state === 'signing-in' || state === 'downloading') accountAction(() => window.tnt.cancelSignIn(id));
    else if (state === 'signed-in') accountAction(() => window.tnt.signOut(id));
    else if (state === 'error') accountAction(() => window.tnt.refreshAi());
  });
  card.test.addEventListener('click', () => accountAction(() => window.tnt.testAi(id)));
  card.open.addEventListener('click', async () => {
    const result = await accountAction(() => window.tnt.openSignInPage(id));
    if (result?.ok && id === 'claude') card.input.focus();
  });
  card.form.addEventListener('submit', async (event) => {
    event.preventDefault();
    const result = await accountAction(() => window.tnt.submitSignInCode(id, card.input.value));
    if (result?.ok) card.input.value = '';
    card.note.textContent = result?.ok ? 'Code sent. Finishing sign-in…' : result?.message || '';
    card.note.dataset.kind = result?.ok ? '' : 'warn';
  });
  return card;
}

// Runs a request to the main process; state changes come back through onAiStatus.
async function accountAction(request) {
  try {
    return await request();
  } catch (err) {
    showNotice(`AI accounts: ${err.message}`);
    return null;
  }
}

// Antigravity's program isn't on this computer yet: Sign in downloads it first (ai.js).
const downloadsAtSignIn = (account) => account?.state === 'missing' && account.downloadSize > 0;

function accountLine(account) {
  const { state, modelName } = account;
  if (state === 'checking') return 'Checking…';
  if (state === 'signed-out' || downloadsAtSignIn(account)) return `Not signed in. Notes would use ${modelName}.`;
  if (state === 'downloading') {
    const { received, total } = account.download || {};
    const size = total ? ` ${LibraryCore.formatBytes(received)} of ${LibraryCore.formatBytes(total)}` : '';
    return `Downloading the ${account.name} CLI…${size}`;
  }
  if (state === 'signing-in') return 'Finish signing in on the page that opened in your browser.';
  if (state === 'signing-out') return 'Signing out…';
  if (state === 'signed-in') {
    if (account.via) return `Signed in with ${account.via}`;
    const who = [account.account, account.plan].filter(Boolean).join(' · ');
    return who || `Signed in with ${account.name}`;
  }
  return '';
}

// The note under a card: why something failed, or the latest test.
function accountNote(account) {
  const { message, test, modelName } = account;
  if (message) return { text: message, kind: 'warn' };
  if (downloadsAtSignIn(account)) {
    return { text: `Signing in downloads Google’s ${account.name} CLI first (about ${LibraryCore.formatBytes(account.downloadSize)}).`, kind: '' };
  }
  if (test.state === 'running') return { text: `Asking ${modelName}…`, kind: '' };
  if (test.state === 'ok') return { text: `${modelName} answered in ${(test.ms / 1000).toFixed(1)} s: “${test.text}”`, kind: 'ok' };
  if (test.state === 'error') return { text: `Test failed: ${test.message}`, kind: 'warn' };
  return { text: '', kind: '' };
}

const MAIN_BUTTON = {
  'signed-out': { label: 'Sign in', primary: true },
  downloading: { label: 'Cancel' },
  'signing-in': { label: 'Cancel' },
  'signed-in': { label: 'Sign out' },
  error: { label: 'Try again' },
};

function renderAccount(account) {
  const card = (accountCards[account.id] ??= accountCard(account));
  if (!card.el.isConnected) $('accounts').append(card.el);
  const before = card.account;
  card.account = account;
  card.el.dataset.state = account.state;
  card.name.textContent = account.name;
  card.line.textContent = accountLine(account);

  const main = MAIN_BUTTON[downloadsAtSignIn(account) ? 'signed-out' : account.state];
  card.main.hidden = !main;
  if (main) {
    card.main.textContent = main.label;
    card.main.classList.toggle('primary', Boolean(main.primary));
  }
  card.other.hidden = account.state !== 'signed-out' || !account.otherSignIns.length;
  card.test.hidden = account.state !== 'signed-in';
  card.test.disabled = account.test.state === 'running';

  const signingIn = account.state === 'signing-in';
  card.page.hidden = !signingIn || !account.canOpenPage;
  card.form.hidden = !signingIn || !account.needsCode;
  if (card.form.hidden) card.input.value = '';

  // A code that was just sent keeps its "Finishing sign-in…" until something changes.
  const note = accountNote(account);
  const unchanged = before && before.state === account.state && before.message === account.message && before.test.state === account.test.state;
  if (!(unchanged && signingIn && account.needsCode)) {
    card.note.textContent = note.text;
    card.note.dataset.kind = note.kind;
  }
}

function applyAccounts(accounts) {
  if (accounts) aiAccounts = accounts;
  for (const id of ACCOUNT_IDS) if (accounts?.[id]) renderAccount(accounts[id]);
  syncNotes();
}

function refreshAccounts() {
  accountAction(() => window.tnt.refreshAi());
}

// ---------------------------------------------------------------------------
// The TNoteTaker account. Everyone signs in the first time the app opens
// (src/account.js does the work); the sign-in screen covers the app until then.

const gate = $('gate');
let login = { state: 'loading', user: null, busy: null, message: '', notice: '', waiting: null };
let gateMode = 'sign-in'; // 'sign-in' | 'sign-up' | 'reset'
let gateProblem = ''; // a mistake in the form, caught before anything was sent
let gateFocus = ''; // the step that last got focus, so a re-render doesn't steal it

const signedIn = () => login.state === 'signed-in';

const GATE_MODES = {
  'sign-in': {
    title: 'Sign in to TNoteTaker',
    sub: 'Link all your notes and devices in one place',
    submit: 'Sign in',
    other: 'Create an account',
    password: 'current-password',
  },
  'sign-up': {
    title: 'Create your account',
    sub: 'Use at least 8 characters for your password.',
    submit: 'Create account',
    other: 'I already have an account',
    password: 'new-password',
  },
  reset: {
    title: 'Reset your password',
    sub: 'We’ll email you a link to choose a new one.',
    submit: 'Send the link',
    other: 'Back to sign in',
    password: null,
  },
};

const BUSY_TEXT = {
  google: 'Opening Google in your browser…',
  finishing: 'Finishing sign-in…',
  'sign-in': 'Signing in…',
  'sign-up': 'Creating your account…',
  reset: 'Sending the link…',
  'new-password': 'Saving your password…',
  'sign-out': 'Signing out…',
};

// What the sign-in screen shows while the browser or an email link is open.
function waitingText({ kind, email }) {
  if (kind === 'google') return { title: 'Continue in your browser', sub: 'Finish signing in on the Google page that opened. This screen moves on by itself.' };
  if (kind === 'confirm') {
    return { title: 'Check your email', sub: `We sent a link to ${email}. Open it on this computer to finish creating your account.` };
  }
  return { title: 'Check your email', sub: `We sent a link to ${email}. Open it on this computer to choose a new password.` };
}

function setGateNote(text, kind = '') {
  const note = $('gate-note');
  note.dataset.kind = kind;
  if (kind === 'busy' && text) {
    const spinner = document.createElement('i');
    spinner.className = 'spinner';
    const label = document.createElement('span');
    label.textContent = text;
    note.replaceChildren(spinner, label);
  } else {
    note.textContent = text;
  }
}

function renderGate() {
  const { state, busy, waiting } = login;
  document.body.dataset.account = state;
  const show = state !== 'signed-in' && state !== 'loading';
  const wasShown = !gate.hidden;
  gate.hidden = !show;
  // Nothing in the app can be reached until the account is signed in.
  $('app').inert = !signedIn() || settingsOpen();
  renderLoginSettings();
  if (!show) {
    gateFocus = '';
    if (wasShown) recordBtn.disabled ? settingsBtn.focus({ preventScroll: true }) : recordBtn.focus({ preventScroll: true });
    return;
  }
  if (settingsOpen()) closeSettings();

  let step = 'choose';
  let title = GATE_MODES[gateMode].title;
  let sub = GATE_MODES[gateMode].sub;
  if (state === 'unavailable') {
    step = '';
    title = 'Accounts aren’t set up';
    sub = login.message;
  } else if (state === 'new-password') {
    step = 'new-password';
    title = 'Choose a new password';
    sub = login.user?.email ? `For ${login.user.email}. Use at least 8 characters.` : 'Use at least 8 characters.';
  } else if (waiting) {
    step = 'wait';
    ({ title, sub } = waitingText(waiting));
  }
  $('gate-title').textContent = title;
  $('gate-sub').textContent = sub;
  $('step-choose').hidden = step !== 'choose';
  $('step-wait').hidden = step !== 'wait';
  $('step-new-password').hidden = step !== 'new-password';

  const mode = GATE_MODES[gateMode];
  $('password-field').hidden = !mode.password;
  $('gate-password').autocomplete = mode.password || 'off';
  $('email-submit').textContent = mode.submit;
  $('gate-switch').textContent = mode.other;
  $('gate-forgot').hidden = gateMode !== 'sign-in';
  $('gate-reopen').hidden = waiting?.kind !== 'google';
  $('gate-cancel').textContent = waiting?.kind === 'google' ? 'Cancel' : 'Back to sign in';

  for (const control of gate.querySelectorAll('button, input')) control.disabled = Boolean(busy);

  if (busy) setGateNote(BUSY_TEXT[busy] || 'Working…', 'busy');
  else if (gateProblem) setGateNote(gateProblem, 'warn');
  else if (login.message && state !== 'unavailable') setGateNote(login.message, 'warn');
  else if (login.notice) setGateNote(login.notice, 'ok');
  else setGateNote('');

  // Focus the first field when a step appears, not on every update.
  const focusKey = `${step}:${gateMode}`;
  if (!busy && focusKey !== gateFocus) {
    gateFocus = focusKey;
    const first = step === 'choose' ? ($('gate-email').value ? ($('password-field').hidden ? $('email-submit') : $('gate-password')) : $('google-btn'))
      : step === 'wait' ? $('gate-cancel')
      : step === 'new-password' ? $('gate-new-password')
      : null;
    first?.focus({ preventScroll: true });
  }
}

// Runs a request to the main process. A mistake it catches before sending comes
// back as { ok: false, message } without a status change, so it's shown here.
async function loginAction(request) {
  gateProblem = '';
  let result;
  try {
    result = await request();
  } catch (err) {
    result = { ok: false, message: err.message };
  }
  if (!result?.ok && result?.message && result.message !== login.message) gateProblem = result.message;
  renderGate();
  return result;
}

function applyLogin(next) {
  const wasSignedIn = signedIn();
  login = next;
  // Signed out mid-lecture (the session was revoked elsewhere): the sign-in screen
  // covers Stop, so stop here. The transcript and recording stay.
  if (wasSignedIn && !signedIn() && login.state !== 'loading' && (mode !== 'idle' || startingInput)) {
    stopInput();
    showNotice('Transcription stopped because this computer was signed out. The transcript and recording are still here.', 'info');
  }
  if (next.busy) gateProblem = '';
  if (signedIn() && !wasSignedIn) {
    $('gate-password').value = '';
    $('gate-new-password').value = '';
    gateMode = 'sign-in';
  }
  renderGate();
  syncLibraryUser();
  syncLink();
  syncNotes();
  playStartupFile();
}

function setGateMode(next) {
  gateMode = next;
  gateProblem = '';
  renderGate();
}

$('google-btn').addEventListener('click', () => loginAction(() => window.tnt.continueWithGoogle()));
$('gate-reopen').addEventListener('click', () => loginAction(() => window.tnt.reopenGooglePage()));
$('gate-cancel').addEventListener('click', () => loginAction(() => window.tnt.cancelAccountWait()));
$('gate-switch').addEventListener('click', () => setGateMode(gateMode === 'sign-in' ? 'sign-up' : 'sign-in'));
$('gate-forgot').addEventListener('click', () => setGateMode('reset'));
$('gate-skip').addEventListener('click', () => loginAction(() => window.tnt.skipNewPassword()));
for (const input of gate.querySelectorAll('input')) {
  input.addEventListener('input', () => {
    if (!gateProblem) return;
    gateProblem = '';
    renderGate();
  });
}

$('email-form').addEventListener('submit', (event) => {
  event.preventDefault();
  const email = $('gate-email').value;
  const password = $('gate-password').value;
  if (gateMode === 'sign-in') loginAction(() => window.tnt.signInWithEmail(email, password));
  else if (gateMode === 'sign-up') loginAction(() => window.tnt.createAccount(email, password));
  else loginAction(() => window.tnt.resetPassword(email));
});

$('step-new-password').addEventListener('submit', (event) => {
  event.preventDefault();
  loginAction(() => window.tnt.setNewPassword($('gate-new-password').value));
});

// The Account section in Settings.
function renderLoginSettings() {
  const user = login.user;
  $('login-email').textContent = user?.email || 'Signed in';
  $('login-line').textContent = user?.provider === 'google' ? 'Signed in with Google' : 'Signed in with email and password';
  const button = $('sign-out-btn');
  const busy = isTranscribing();
  button.disabled = busy || login.busy === 'sign-out';
  button.title = busy ? 'Stop transcribing to sign out.' : '';
}

$('sign-out-btn').addEventListener('click', async () => {
  if (isTranscribing()) return;
  // Saved to this account's lectures before it signs out; if that fails, it
  // stays signed in. A delete with Undo still offered goes through first.
  if (deleting.size) hideToast();
  commitEdits();
  const saved = await saveLecture();
  if (!saved.ok && (worthSaving() || lecture.id)) {
    showNotice(`Didn’t sign out: “${lectureTitle()}” couldn’t be saved. ${saved.message || ''}`.trim());
    return;
  }
  const result = await loginAction(() => window.tnt.signOutAccount());
  if (result && !result.ok && result.message) showNotice(`Couldn’t sign out: ${result.message}`);
});

// ---------------------------------------------------------------------------
// Where Whisper runs: this computer, or another computer signed in to the same
// account (remote.js links the two). The pick is a preference. Each pass goes
// to the other computer while the link is up, and to this one otherwise, so a
// dropped link never stops a lecture as long as this computer can transcribe.

let devices = { self: null, state: 'offline', message: '', devices: [] };
let link = null; // RemoteLink to the picked computer, while it's connecting or connected
let linkWasUp = false; // `link` got connected at some point
let linkRetry = null; // timer for the next try after a link failed
let linkFailures = 0;
let linkMessage = ''; // why the last link failed
let lostDuringLecture = false; // a link dropped while transcribing; say so when it's back
const LINK_RETRY = [2000, 5000, 10_000, 30_000];

// This computer's side: other computers on the account can send it audio.
const host = new Remote.RemoteHost({
  signal: (message) => window.tnt.sendSignal(message),
  transcribe: (pcm, prompt, final) => window.tnt.transcribe(pcm, prompt, final),
  refusal: () => {
    if (prefs.shareEngine === false) return 'Sharing is turned off on that computer.';
    if (status.state !== 'ready') return 'Its speech model isn’t ready.';
    return '';
  },
  onChange: () => {
    window.tnt.setServing(host.serving()).catch(() => {});
    renderEngine();
  },
});

function pickedDevice() {
  if (prefs.engineDevice) {
    const manual = devices.devices.find((d) => d.id === prefs.engineDevice);
    if (manual?.check?.ok || !prefs.preferRemoteGpu) return manual || null;
  }
  if (!prefs.preferRemoteGpu) return null;
  const usable = devices.devices.filter((d) => d.check?.ok && !d.serving?.length);
  usable.sort((a, b) => {
    const aGpu = !/^CPU\b/i.test(a.check?.summary || '');
    const bGpu = !/^CPU\b/i.test(b.check?.summary || '');
    if (aGpu !== bGpu) return bGpu ? 1 : -1;
    return (b.check?.speed || 0) - (a.check?.speed || 0);
  });
  return usable[0] || null;
}

// Whether a pass can run now, here or on the other computer.
const engineReady = () => status.state === 'ready' || link?.state === 'connected';

// Picks the engine for one pass. Resolves to { text, ms, where }, where `where`
// names the other computer ('' for this one).
const engine = {
  async transcribe(request) {
    const remote = link?.state === 'connected' ? link : null;
    if (remote) {
      try {
        return { ...(await remote.transcribe(request)), where: remote.device.name };
      } catch (err) {
        // A broken link has already failed and retries by itself; this pass runs here.
        if (status.state !== 'ready') throw new Error(`${err.message} This computer’s speech engine isn’t running either.`);
      }
    }
    if (status.state !== 'ready') throw new Error(status.message || 'The speech engine isn’t ready.');
    return { ...(await window.tnt.transcribe(request.pcm, request.prompt, request.final)), where: '' };
  },
};

// Opens or closes the link so it matches the pick and the other computer's state.
function syncLink() {
  // While the account channel reconnects, the other computers can't be seen, but
  // a direct link that's already up doesn't need the channel: keep it. It ends
  // by itself if the other computer really went away.
  if (signedIn() && devices.state === 'connecting' && link && link.device.id === prefs.engineDevice) {
    refreshControls();
    renderEngine();
    return;
  }
  const target = signedIn() && devices.state === 'online' ? pickedDevice() : null;
  const usable = Boolean(target?.check?.ok);
  if (link && (!usable || link.device.id !== target.id)) {
    const old = link;
    const wasUp = old.state === 'connected';
    link = null;
    old.end();
    // The other computer closed TNoteTaker, or can't run Whisper anymore, mid-lecture.
    if (wasUp && mode !== 'idle' && (!target || target.id === old.device.id)) {
      lostDuringLecture = true;
      const why = target ? `${old.device.name} can’t run Whisper right now (${lowerFirst(target.check.reason)}).` : `${old.device.name} went offline.`;
      if (status.state === 'ready') showNotice(`${why} Transcribing on this computer until it’s back.`, 'info');
    }
  }
  if (!usable) {
    clearTimeout(linkRetry);
    linkRetry = null;
    linkFailures = 0;
  } else if (!link && !linkRetry) {
    openLink(target);
  }
  refreshControls();
  renderEngine();
}

function openLink(target) {
  linkWasUp = false;
  link = new Remote.RemoteLink({
    device: { id: target.id, name: target.name },
    signal: (message) => window.tnt.sendSignal(message),
    onState: onLinkState,
  });
  link.connect();
}

function onLinkState(changed) {
  if (changed !== link) return;
  const name = changed.device.name;
  if (changed.state === 'connected') {
    linkWasUp = true;
    linkFailures = 0;
    linkMessage = '';
    if (lostDuringLecture) {
      lostDuringLecture = false;
      showNotice('');
      if (mode !== 'idle') toast(`Transcribing on ${name} again`);
    }
    // A recording given on the command line waits for an engine; this one will do.
    playStartupFile();
  } else if (changed.state === 'failed' || changed.state === 'closed') {
    link = null;
    linkMessage = changed.message;
    // Without this computer's engine, the next pass stops transcription and says why.
    if (linkWasUp && mode !== 'idle' && status.state === 'ready') {
      lostDuringLecture = true;
      showNotice(`${changed.message} Transcribing on this computer until it’s back.`, 'info');
    }
    const delay = LINK_RETRY[Math.min(linkFailures, LINK_RETRY.length - 1)];
    linkFailures++;
    clearTimeout(linkRetry);
    linkRetry = setTimeout(() => {
      linkRetry = null;
      syncLink();
    }, delay);
  }
  refreshControls();
  renderEngine();
}

function applyDevices(next) {
  devices = next;
  if (devices.state === 'offline') host.dropAll('That computer signed out.');
  // A server claimed on another computer connects in the main process (prefs:updated).
  syncLink();
}

// A WebRTC message from another of the account's computers.
function applySignal(message) {
  if (link && message.sid === link.sid && message.from === link.device.id) link.handleSignal(message);
  else host.handleSignal(message);
}

function deviceRow({ id, name, tag, tagKind, meta, usable }) {
  const row = document.createElement('label');
  row.className = 'device';
  row.dataset.usable = String(usable);
  const input = document.createElement('input');
  input.type = 'radio';
  input.name = 'engine-device';
  input.value = id;
  input.checked = id === (prefs.engineDevice || '');
  input.disabled = !usable && !input.checked;
  input.addEventListener('change', () => {
    const device = devices.devices.find((d) => d.id === id);
    setPrefs({ engineDevice: id, engineDeviceName: device?.name || '' });
    linkFailures = 0;
    clearTimeout(linkRetry);
    linkRetry = null;
    syncLink();
  });

  const nameEl = document.createElement('span');
  nameEl.className = 'device-name';
  nameEl.textContent = name;
  nameEl.title = name;
  const tagEl = document.createElement('span');
  tagEl.className = `device-tag${tagKind ? ` ${tagKind}` : ''}`;
  tagEl.textContent = tag || '';
  const metaEl = document.createElement('span');
  metaEl.className = 'device-meta';
  metaEl.textContent = meta;
  row.append(input, nameEl, tagEl, metaEl);
  return row;
}

// The Speech engine section in Settings: which computer runs Whisper.
function renderEngine() {
  const autoTarget = pickedDevice();
  const picked = prefs.engineDevice || autoTarget?.id || '';
  const remoteUp = link?.state === 'connected';
  const rows = [];

  // This computer, which also takes over whenever the other one can't.
  let localMeta = status.backend || 'Starting…';
  if (status.state === 'starting') localMeta = 'Loading the speech model…';
  else if (status.state === 'error') localMeta = say('Can’t transcribe right now. Advanced settings shows why.', status.message || 'The speech model isn’t running.');
  // The simple view says what the hardware means for the lecture, not what it is.
  else if (status.backend && !advanced()) localMeta = /^CPU\b/.test(status.backend) ? 'Ready, but slow: text may run several seconds behind.' : 'Ready';
  const localInUse = !remoteUp && status.state === 'ready';
  rows.push(
    deviceRow({
      id: '',
      name: 'This computer',
      tag: localInUse ? (picked ? 'In use for now' : 'In use') : '',
      tagKind: localInUse ? (picked ? 'warn' : 'on') : '',
      meta: localMeta,
      usable: true,
    }),
  );

  for (const device of devices.devices) {
    const { ok, reason, plain, summary } = device.check;
    const isPicked = device.id === picked;
    let tag = '';
    let tagKind = '';
    if (isPicked && remoteUp) {
      tag = 'In use';
      tagKind = 'on';
    } else if (isPicked && link?.state === 'connecting') {
      tag = 'Connecting…';
    } else if (isPicked && !ok) {
      tag = 'Unavailable';
      tagKind = 'warn';
    } else if (device.serving.length && !isPicked) {
      tag = 'Busy';
    }
    const meta = say(ok ? 'Ready' : plain, ok ? summary : [reason, summary].filter(Boolean).join(' · '));
    rows.push(deviceRow({ id: device.id, name: device.name, tag, tagKind, meta, usable: ok }));
  }

  // The picked computer while it's not in the list: offline, or still linked
  // while the account channel reconnects.
  if (picked && !devices.devices.some((d) => d.id === picked)) {
    const up = remoteUp && link.device.id === picked;
    rows.push(
      deviceRow({
        id: picked,
        name: (up ? link.device.name : prefs.engineDeviceName) || 'Your other computer',
        tag: up ? 'In use' : 'Offline',
        tagKind: up ? 'on' : 'warn',
        meta: up ? 'Connected directly.' : 'TNoteTaker isn’t open there, or it’s signed out.',
        usable: up,
      }),
    );
  }
  const list = $('device-list');
  list.replaceChildren(...rows);
  list.setAttribute('aria-label', say('Transcribe on', 'Run Whisper on'));

  // The line under the list: what's happening with the pick.
  const pickedName = pickedDevice()?.name || prefs.engineDeviceName || 'your other computer';
  const fallback = status.state === 'ready' ? say(' This computer transcribes until then.', ' Whisper runs on this computer until then.') : '';
  const runsThere = say(`${pickedName} is transcribing.`, `Whisper runs on ${pickedName}.`);
  let note = '';
  let kind = '';
  if (signedIn() && devices.state !== 'online') {
    const trouble = devices.message && say('Can’t reach your other computers right now.', devices.message);
    note = remoteUp ? `${runsThere} Reconnecting to your account…` : trouble || 'Looking for your other computers…';
    kind = remoteUp ? 'ok' : devices.message ? 'warn' : '';
  } else if (!picked && !devices.devices.length) {
    note = 'Open TNoteTaker on another computer and sign in with this account, and it shows up here.';
  } else if (picked && remoteUp) {
    note = `${runsThere} This computer only records.`;
    kind = 'ok';
  } else if (picked && link?.state === 'connecting') {
    note = `Connecting to ${pickedName}…`;
  } else if (picked && !pickedDevice()) {
    note = `${pickedName} is offline.${fallback}`;
    kind = 'warn';
  } else if (picked && !pickedDevice().check.ok) {
    const { reason, plain } = pickedDevice().check;
    note = say(`${pickedName} can’t transcribe right now: ${lowerFirst(plain)}.`, `${pickedName} can’t run Whisper right now: ${lowerFirst(reason)}.`) + fallback;
    kind = 'warn';
  } else if (picked && linkMessage) {
    note = `${say(`Couldn’t connect to ${pickedName}.`, linkMessage)} Trying again shortly.${fallback}`;
    kind = 'warn';
  }
  const noteEl = $('device-note');
  noteEl.textContent = note;
  noteEl.dataset.kind = kind;

  const serving = host.serving();
  $('share-help').textContent = serving.length
    ? `Transcribing for ${serving.join(' and ')} right now. TNoteTaker keeps this computer awake meanwhile.`
    : 'While TNoteTaker is open here, your other computers can send it audio to transcribe. Only computers signed in to your account can.';
}

// ---------------------------------------------------------------------------
// Notes. NotesEngine (notes-core.js) decides when there's enough new transcript
// to ask the AI account for notes, and the Board (notes.js) draws what comes
// back. Requests go through the main process (ai.js), which streams the answer
// back as it's written.

let aiAccounts = null; // the AI accounts' latest status, from the main process
let notesRequests = 0;
const notesStreams = new Map(); // request id → onText
window.tnt.onNotesText(({ id, text }) => notesStreams.get(id)?.(text));

const cleanRemoteError = (err) => String(err?.message || err).replace(/^Error invoking remote method '[^']+': (Error: )?/, '');

async function askNotesModel({ prompt, onText, signal }) {
  const id = ++notesRequests;
  notesStreams.set(id, onText);
  const stop = () => window.tnt.cancelNotes(id).catch(() => {});
  signal?.addEventListener('abort', stop, { once: true });
  try {
    return (await window.tnt.writeNotes(id, prompt)).text;
  } catch (err) {
    throw new Error(cleanRemoteError(err));
  } finally {
    notesStreams.delete(id);
    signal?.removeEventListener('abort', stop);
  }
}

// Every stretch of the transcript that's kept, oldest first, edits included.
function notesItems() {
  const items = [];
  for (const paragraph of transcript.paragraphs) {
    if (!paragraph.text || transcript.isIgnored(paragraph)) continue;
    const view = transcript.viewOf(paragraph);
    const speaker = view?.role === 'other' ? view.label : '';
    for (const part of paragraph.parts) {
      if (!part.el.isConnected) continue;
      const text = part.el.textContent.replace(/\s+/g, ' ').trim();
      // `ref` tells the engine which utterance this is, whatever its time.
      if (text) items.push({ start: part.start, end: part.end, text, speaker, ref: part });
    }
  }
  return items;
}

// The day the lecture was given, so the notes can turn "Friday" into a date.
// Recorded here: the day it was recorded. From a file (a transcript, or a
// recording transcribed later): the day its name gives (lecture-2026-12-07….txt,
// or a voice memo's "20261207 111241"), or else none, since the day it's
// opened may be weeks later (the model then leaves dates out).
function lectureDay() {
  if (!transcript.source) return transcript.startedAt || lecture.created || new Date();
  const [, y, m, d] = /(?:^|\D)(20\d\d)-?(\d\d)-?(\d\d)(?!\d)/.exec(transcript.source) || [];
  return y ? NotesCore.parseDay(`${y}-${m}-${d}`) : '';
}

// Which AI account writes the notes: the one picked in Settings if it's signed
// in, or else whichever is (the main process decides the same way).
function notesAccount() {
  const ready = ACCOUNT_IDS.filter((id) => aiAccounts?.[id]?.state === 'signed-in');
  return ready.includes(prefs.notesProvider) ? prefs.notesProvider : ready[0] || null;
}
const notesActive = () => prefs.notesEnabled !== false && signedIn() && Boolean(notesAccount());
function notesOffReason() {
  if (prefs.notesEnabled === false) return 'Notes are turned off in Settings.';
  if (aiAccounts && !notesAccount()) return 'Sign in to Claude, ChatGPT, or Antigravity in Settings to have notes drawn.';
  return '';
}

const board = new Notes.Board({
  scroller: $('notes-scroll'),
  page: $('page'),
  layer: $('notes-pane'),
  onChange: () => {
    renderNotesUi();
    renderToolbar();
    renderFollow();
    showNotesTip();
    touchLecture();
  },
  onShowSource: (note) => showSource(note),
  onHoverSource: (note) => markSource(note),
  onPlayAt: (seconds) => playFrom(seconds),
  getDay: () => lectureDay(),
  requestEdit: (request) => {
    if (!notesAccount()) return Promise.reject(new Error('sign in to Claude, ChatGPT, or Antigravity in Settings first.'));
    return askNotesModel(request);
  },
  toast: (message, options) => toast(message, { duration: 6000, ...options }),
  announce: (message) => announce(message),
  onFollowChange: () => renderFollow(),
});

const notesEngine = new NotesCore.NotesEngine({
  request: askNotesModel,
  getItems: notesItems,
  getOutline: () => board.outline(),
  getDate: lectureDay,
  onBlock: (block, source) => board.addBlock(block, source),
  timers: window,
});
// Set after it exists: the engine reports its first state while it's being made.
notesEngine.onState = () => {
  renderNotesUi();
  renderFollow();
};

function syncNotes() {
  notesEngine.setEnabled(notesActive());
  renderNotesProvider();
  renderNotesUi();
}

// "Notes by Claude / ChatGPT / Antigravity" in Settings, when 2 or more are signed in.
function renderNotesProvider() {
  const ready = ACCOUNT_IDS.filter((id) => aiAccounts?.[id]?.state === 'signed-in');
  $('notes-provider-row').hidden = ready.length < 2;
  if (ready.length < 2) return;
  notesProviderSeg.classList.toggle('two', ready.length === 2);
  notesProviderSeg.replaceChildren(notesProviderThumb, ...ready.map((id) => notesProviderLabels.get(id)).filter(Boolean));
  const current = notesAccount();
  for (const input of notesProviderSeg.querySelectorAll('input[name="notes-provider"]')) input.checked = input.value === current;
}

// The line next to the Notes heading, and what the page says while empty.
function renderNotesUi() {
  const status = $('notes-status');
  const text = $('notes-status-text');
  const account = notesAccount();
  const model = account ? aiAccounts[account].modelName : '';
  const { state, message } = notesEngine;
  let line = '';
  let kind = state;
  if (!notesActive()) {
    line = prefs.notesEnabled === false ? 'Off' : '';
    kind = 'off';
  } else if (state === 'writing') {
    line = 'Writing notes';
  } else if (state === 'error') {
    line = say(`Couldn’t reach ${aiAccounts[account].name}. Trying again shortly.`, `${cleanRemoteError(message)} Trying again shortly.`);
  } else if (mode !== 'idle') {
    line = inputPaused ? 'Paused' : 'Listening';
  }
  status.dataset.state = kind;
  status.title = model && notesActive() ? `Notes by ${model}${state === 'error' ? `\n${cleanRemoteError(message)}` : ''}` : '';
  if (text.textContent !== line) text.textContent = line;
  $('notes-retry').hidden = !(notesActive() && state === 'error');
  // aria-disabled, not disabled: a click on an arrow that's off still mustn't
  // take the cursor out of an open note (a disabled button gets no mousedown).
  const history = board.historyLabels();
  $('notes-undo').setAttribute('aria-disabled', String(!history.undo));
  $('notes-redo').setAttribute('aria-disabled', String(!history.redo));
  $('notes-undo').title = history.undo ? `Undo: ${history.undo} (${isMac ? '⌘Z' : 'Ctrl+Z'})` : 'Undo';
  $('notes-redo').title = history.redo ? `Redo: ${history.redo} (${isMac ? '⇧⌘Z' : 'Ctrl+Shift+Z'})` : 'Redo';

  const empty = $('notes-empty');
  const hasPage = board.hasNotes || board.sections.length > 0;
  empty.hidden = hasPage;
  if (hasPage) return;
  const button = $('notes-empty-btn');
  let title = 'Your notes go here';
  let body = 'Press Record, or drop in a recording or a transcript. Notes are drawn here as the lecture goes.';
  let action = '';
  if (prefs.notesEnabled === false) {
    body = 'Notes are turned off. The transcript still works.';
    action = 'Turn on notes';
  } else if (aiAccounts && !account) {
    body = 'Sign in to Claude, ChatGPT, or Antigravity, on your own plan, and notes are drawn here as the lecture goes.';
    action = 'Sign in';
  } else if (mode !== 'idle' || transcript.hasText) {
    title = 'Listening…';
    body = 'The first notes appear after the first few sentences.';
  }
  $('notes-empty-title').textContent = title;
  $('notes-empty-text').textContent = body;
  button.hidden = !action;
  button.textContent = action;
}

$('notes-empty-btn').addEventListener('click', () => {
  if (prefs.notesEnabled === false) setPrefs({ notesEnabled: true });
  else openSettings('ai-group');
});
$('notes-retry').addEventListener('click', () => notesEngine.retry());
// After a click, the keyboard shortcuts keep working: focus goes back to the
// page, or stays in the note that's open.
for (const [id, step] of [['notes-undo', () => board.undo()], ['notes-redo', () => board.redo()]]) {
  $(id).addEventListener('mousedown', (e) => {
    if (board.editing) e.preventDefault(); // keeps the cursor in the note
  });
  $(id).addEventListener('click', () => {
    if ($(id).getAttribute('aria-disabled') === 'true') return;
    step();
    if (!board.editing) board.scroller.focus({ preventScroll: true });
  });
}

// The first time notes show up, a short tip on what you can do with them.
// Remembered in this window's storage only; if that's unavailable it shows once per launch.
let notesTipShown = false;
function showNotesTip() {
  if (notesTipShown || !board.hasNotes) return;
  notesTipShown = true;
  try {
    if (localStorage.getItem('tnt-notes-tip')) return;
    localStorage.setItem('tnt-notes-tip', '1');
  } catch {
    // Show it anyway, this once.
  }
  toast('Tip: click a note to rewrite it or ask about it, double-click to edit, or drag it anywhere.', { duration: 9000 });
}
$('add-note-btn').addEventListener('click', () => board.addOwnNote());

// "Follow the notes": the page stopped following the pen because the student scrolled away.
function renderFollow() {
  // Only while notes are being written: otherwise there's nothing to follow.
  const writing = notesEngine.state === 'writing' || board.pen.busy;
  $('follow-btn').hidden = board.following || !board.hasNotes || !writing;
}
$('follow-btn').addEventListener('click', () => board.jumpToLatest());

// The transcript a note came from: marked while the note is hovered, and
// scrolled to (with a flash) from the note's time button.
let sourceMarked = [];
const paragraphEnd = (paragraph) => paragraph.parts.at(-1)?.end ?? paragraph.start;
function sourceParagraphs(note) {
  if (!note?.source) return [];
  const { start, end, parts } = note.source;
  // Exactly the utterances it was written from, when they're known.
  if (parts?.length) {
    const wanted = new Set(parts);
    return transcript.paragraphs.filter((p) => p.text && p.parts.some((part) => wanted.has(part) && part.el.isConnected));
  }
  return transcript.paragraphs.filter((p) => p.text && p.start < end - 0.01 && paragraphEnd(p) > start + 0.01);
}

function markSource(note) {
  for (const p of sourceMarked) p.row.classList.remove('source');
  sourceMarked = sourceParagraphs(note);
  for (const p of sourceMarked) p.row.classList.add('source');
}

function showSource(note) {
  const paragraphs = sourceParagraphs(note);
  if (!paragraphs.length) {
    toast('That part of the transcript isn’t here anymore.');
    return;
  }
  if (!transcriptOpen()) setTranscriptOpen(true);
  paragraphs[0].row.scrollIntoView({ block: 'center', behavior: scrollBehavior() });
  for (const p of paragraphs) {
    p.row.classList.remove('flash');
    void p.row.offsetWidth;
    p.row.classList.add('flash');
    setTimeout(() => p.row.classList.remove('flash'), 1700);
  }
}

// Copying and saving the notes.
let copyNotesTimer = null;
$('copy-notes-btn').addEventListener('click', async () => {
  const button = $('copy-notes-btn');
  try {
    await writeClipboard(board.plainText());
  } catch (err) {
    showNotice(`Couldn't copy the notes: ${err.message}`);
    return;
  }
  button.classList.add('done');
  announce('Notes copied');
  clearTimeout(copyNotesTimer);
  copyNotesTimer = setTimeout(() => button.classList.remove('done'), 1500);
});

// The @font-face rules a saved page needs, with each font file in them, so it
// looks the same on any computer: the notes font, Inter for the labels over
// the notes (its basic letters will do), and the code font if there's code.
async function savedFontFaces(noteFont) {
  const families = new Set([
    { shantell: 'TNT Shantell', inter: 'TNT Inter', opendyslexic: 'TNT OpenDyslexic' }[noteFont] || 'TNT Playpen',
    'TNT Inter',
  ]);
  // (With Inter, code is in the system's own monospace font.)
  if (noteFont !== 'inter' && board.page.querySelector('code, .code-box')) families.add('TNT Mono');
  const labelsOnly = noteFont !== 'inter';
  const faces = [];
  for (const sheet of document.styleSheets) {
    let rules = [];
    try {
      rules = [...sheet.cssRules];
    } catch {
      continue;
    }
    for (const rule of rules) {
      if (!(rule instanceof CSSFontFaceRule)) continue;
      const family = rule.style.getPropertyValue('font-family').replace(/["']/g, '').trim();
      const file = /url\(["']?(?:[^"')]*\/)?([^"')/]+)["']?\)/.exec(rule.style.getPropertyValue('src'))?.[1];
      if (family === 'TNT Inter' && labelsOnly && file !== 'Inter-latin.woff2') continue;
      if (families.has(family) && file && !faces.some((f) => f.file === file && f.family === family)) faces.push({ family, file, rule });
    }
  }
  const data = await window.tnt.getNoteFonts([...new Set(faces.map((f) => f.file))]);
  return faces
    .filter((f) => data[f.file])
    .map(({ family, file, rule }) => {
      const woff2 = file.endsWith('.woff2');
      const range = rule.style.getPropertyValue('unicode-range');
      const weight = rule.style.getPropertyValue('font-weight');
      const style = rule.style.getPropertyValue('font-style');
      return `@font-face{font-family:"${family}";src:url(data:font/${woff2 ? 'woff2' : 'ttf'};base64,${data[file]}) format("${woff2 ? 'woff2' : 'truetype'}");${weight ? `font-weight:${weight};` : ''}${style ? `font-style:${style};` : ''}${range ? `unicode-range:${range};` : ''}}`;
    })
    .join('\n');
}

// The notes styles, so a saved page looks like the app's.
function notesCss() {
  const sheet = [...document.styleSheets].find((s) => /notes\.css$/.test(s.href || ''));
  try {
    return [...(sheet?.cssRules || [])].map((rule) => rule.cssText).filter((text) => !text.startsWith('@font-face')).join('\n');
  } catch {
    return '';
  }
}

$('save-notes-btn').addEventListener('click', async () => {
  let result;
  try {
    const noteFont = document.documentElement.dataset.noteFont || 'playpen';
    const faces = await savedFontFaces(noteFont);
    const html = board.toHTML({ title: transcript.title('notes'), css: notesCss(), faces, noteFont });
    result = await window.tnt.saveNotes(html, transcript.title('notes'));
  } catch (err) {
    result = { ok: false, message: cleanRemoteError(err) };
  }
  if (result.ok) toast(`Saved ${result.name}`);
  else if (!result.canceled) showNotice(`Couldn't save the notes: ${result.message}`);
});

// The transcript column: shown or hidden (the button at the top left), and how
// wide (drag its edge). In a narrow window it slides over the notes instead, and
// starts hidden.
const workspace = $('workspace');
const narrowWindow = matchMedia('(max-width: 820px)');
let narrowOpen = false;
const transcriptOpen = () => (narrowWindow.matches ? narrowOpen : prefs.transcriptOpen !== false);

function setTranscriptOpen(open) {
  if (narrowWindow.matches) {
    narrowOpen = open;
    applyTranscriptLayout();
  } else {
    setPrefs({ transcriptOpen: open });
  }
}

function applyTranscriptLayout(width = prefs.transcriptWidth || 380) {
  document.documentElement.style.setProperty('--transcript-w', `${width}px`);
  const open = transcriptOpen();
  document.body.classList.toggle('transcript-closed', !open);
  const toggle = $('transcript-toggle');
  toggle.setAttribute('aria-expanded', String(open));
  toggle.title = open ? 'Hide the transcript' : 'Show the transcript';
  $('transcript-pane').inert = !open;
  $('splitter').setAttribute('aria-valuenow', String(width));
}

$('transcript-toggle').addEventListener('click', () => setTranscriptOpen(!transcriptOpen()));
narrowWindow.addEventListener('change', () => {
  narrowOpen = false;
  applyTranscriptLayout();
});

const widthLimits = () => [240, Math.max(240, Math.min(640, workspace.clientWidth - 380))];
let dragWidth = null;
$('splitter').addEventListener('pointerdown', (event) => {
  if (event.button !== 0) return;
  event.preventDefault();
  const splitter = $('splitter');
  splitter.setPointerCapture(event.pointerId);
  workspace.classList.add('resizing');
  const left = workspace.getBoundingClientRect().left;
  const move = (e) => {
    const [min, max] = widthLimits();
    dragWidth = Math.round(Math.min(max, Math.max(min, e.clientX - left)));
    applyTranscriptLayout(dragWidth);
  };
  const up = () => {
    splitter.removeEventListener('pointermove', move);
    splitter.removeEventListener('pointerup', up);
    splitter.removeEventListener('pointercancel', up);
    workspace.classList.remove('resizing');
    if (dragWidth !== null) setPrefs({ transcriptWidth: dragWidth });
    dragWidth = null;
  };
  splitter.addEventListener('pointermove', move);
  splitter.addEventListener('pointerup', up);
  splitter.addEventListener('pointercancel', up);
});
$('splitter').addEventListener('keydown', (event) => {
  if (event.key !== 'ArrowLeft' && event.key !== 'ArrowRight') return;
  event.preventDefault();
  const [min, max] = widthLimits();
  const width = Math.min(max, Math.max(min, (prefs.transcriptWidth || 380) + (event.key === 'ArrowRight' ? 20 : -20)));
  setPrefs({ transcriptWidth: width });
});

// ---------------------------------------------------------------------------
// Lectures. The home screen lists every lecture saved to the account, its
// classes and how much room is left; a class's tile opens that class, which
// lists its lectures. New lecture, Record on a class, or a card opens the
// lecture screen, and the back button goes up one level: to the lecture's
// class, or to the list. The lecture on screen saves itself a few seconds
// after each change. src/library.js keeps the lectures and classes, on this
// computer and in the account; this part turns the screen into data and back,
// and draws the list.

const SAVE_DELAY = 3000; // a change is saved within this long
const RETRY_SAVE = 15_000; // after a save fails
const LECTURE_VERSION = 1; // of what lectureData() writes; newer ones need an update to open
const deleting = new Map(); // id → title, while the toast still offers Undo
const cardEls = new Map(); // id → its card on the home screen
let searchText = '';
let listSignature = ''; // which cards are where, to redraw only when that changes
let cardsEntered = false; // the cards' entrance plays once per launch
let openingId = null; // a card whose lecture is loading
let renaming = null; // { id, input } while a card's name is being changed
let signedInUser = null; // whose lectures are showing
const NO_CLASS = 'none';
// What the home screen shows: null, the list of every lecture and the classes;
// NO_CLASS, the lectures in no class; or a class's id, that class.
let homePlace = null;
const deletingClasses = new Map(); // id → the class, while the toast still offers Undo
// Lectures being moved: id → the class (or null) they're going to, until the
// main process has it, so the list doesn't flick back meanwhile.
const movingTo = new Map();
const tileEls = new Map(); // class id (or NO_CLASS) → its tile on the home screen
let tileSignature = '';
let showAllClasses = false; // past SHOWN_CLASSES, the rest are shown too
const SHOWN_CLASSES = 6;
let renamingClass = null; // the class id whose name is being changed

const worthSaving = () => transcript.hasText || board.hasNotes;
const lectureTitle = () => lecture.title || transcript.displayName() || 'New lecture';
const lectureLength = () => transcript.paragraphs.reduce((longest, p) => Math.max(longest, paragraphEnd(p)), 0);
const canAnimate = () => !reducedMotion.matches && typeof document.startViewTransition === 'function';

// The account's classes, without one being deleted (Undo still offered).
const classList = () => (library.classes || []).filter((c) => !deletingClasses.has(c.id));
const classById = (id) => (id ? classList().find((c) => c.id === id) || null : null);
// A lecture's class id as the screen should show it (a move may be on its way).
const classIdOf = (meta) => (movingTo.has(meta.id) ? movingTo.get(meta.id) : meta.classId) || null;
// The class a lecture is in, or null: in none, or its class is gone.
const classOf = (meta) => classById(classIdOf(meta));
const lectureClass = () => classById(lecture.classId);
// The class a new lecture goes in from where the student is: the class on
// screen, or the class of the lecture on screen. None from the list.
function classHere() {
  if (currentView === 'lecture') return lectureClass()?.id || null;
  return homePlace && homePlace !== NO_CLASS ? classById(homePlace)?.id || null : null;
}

// What the card says under the title: the notes' section headings, or else
// how the lecture begins.
function lecturePreview() {
  const topics = board.sections.map((s) => s.title).filter((title) => title && title !== 'Notes');
  if (topics.length) return topics.join(' · ');
  return transcript.paragraphs.find((p) => p.text && !transcript.isIgnored(p))?.text || '';
}

function lectureWordCount() {
  let words = 0;
  for (const p of transcript.paragraphs) {
    if (p.kept === false) continue;
    const text = (p.textEl?.textContent || '').trim();
    if (text) words += text.split(/\s+/).length;
  }
  return words;
}

function lectureMeta() {
  return {
    id: lecture.id,
    // Only a lecture's first save sets its class; moves go through moveLectures().
    classId: lecture.classId || null,
    title: lectureTitle(),
    startedAt: (transcript.startedAt || lecture.created).toISOString(),
    duration: lectureLength(),
    preview: lecturePreview(),
    noteCount: board.notes.length,
    wordCount: lectureWordCount(),
  };
}

function lectureData() {
  const partIndex = new Map(); // the transcript numbers its utterances; notes point at them
  const data = transcript.toData(partIndex);
  return { version: LECTURE_VERSION, ...data, notes: board.toData(partIndex) };
}

// Called after every change to the lecture on screen.
function touchLecture() {
  if (lecture.loading) return;
  if (lecture.readOnly) {
    // Nothing here is saved; said once per lecture, so an edit isn't lost unknowingly.
    if (!lecture.toldReadOnly) {
      lecture.toldReadOnly = true;
      toast(`This is ${lecture.authorName || 'a classmate'}’s lecture, so changes to it aren’t saved.`, { duration: 6000 });
    }
    return;
  }
  lecture.dirty = true;
  if (lecture.paused || !signedIn()) return;
  // Not pushed back by more changes, so a lecture in progress saves every few seconds.
  if (!lecture.timer) lecture.timer = setTimeout(saveLecture, SAVE_DELAY);
}

// Saves the lecture on screen now if it changed. Resolves to the result once
// it's saved on this computer (or failed); the upload to the account follows.
function saveLecture() {
  const target = lecture;
  clearTimeout(target.timer);
  target.timer = null;
  if (target.readOnly || !target.dirty || target.paused || !signedIn()) return target.saving;
  target.dirty = false;
  // A new lecture with nothing in it isn't saved; a saved one emptied out is.
  if (!worthSaving() && !target.id) return target.saving;
  const first = !target.id;
  if (first) target.id = crypto.randomUUID();
  const request = { meta: lectureMeta(), data: lectureData() };
  // Opening a note and closing it unchanged, say: nothing to save or upload.
  const snapshot = JSON.stringify(request);
  if (snapshot === target.lastSaved) return target.saving;
  target.lastSaved = snapshot;
  target.pending++;
  target.saving = target.saving.then(async () => {
    let result;
    try {
      result = await window.tnt.saveLecture(request);
    } catch (err) {
      result = { ok: false, message: cleanRemoteError(err) };
    }
    target.pending--;
    if (result.gone) return { ok: true };
    target.error = result.ok ? '' : result.message || 'Couldn’t save this lecture.';
    // Saved to this computer's copy of it (another computer changed the original).
    if (result.ok && result.id && result.id !== target.id) followCopy(target, result.id);
    if (!result.ok) {
      target.lastSaved = '';
      // Still to be saved: tried again shortly, and on the way out.
      target.dirty = true;
      if (target === lecture && !target.timer) target.timer = setTimeout(saveLecture, RETRY_SAVE);
    }
    if (target === lecture) renderTitle();
    return result;
  });
  if (first) renderToolbar(); // Delete needs a saved lecture
  return target.saving;
}

// Edits still open (a note, a name) go into the lecture before it's saved and put away.
function commitEdits() {
  finishTitleEdit(true);
  finishCardRename(true);
  board.finishInline(true);
  board.finishEdit();
}

// Empties the lecture screen for another lecture. The one that was there must
// already be saved (or deleted).
function resetWorkspace() {
  clearTimeout(lecture.timer);
  finishTitleEdit(false);
  lecture = newLectureState();
  savedSamples = 0;
  player.reset();
  transcript.clear();
  transcriber.reset();
  board.clear();
  notesEngine.reset();
  lastPass = null;
  showNotice('');
  scroller.scrollTop = 0;
  renderStats();
  renderPlayer();
  refreshControls();
}

// Puts the lecture on screen away, saved, so another can start, unless there's
// nothing in it. `action` says what comes next ("start a new lecture"), for
// the question asked when that stops a recording or leaves its audio behind.
// Resolves to false if it stays: the student said no, or it couldn't be saved.
async function freshLecture(action) {
  commitEdits();
  if (!worthSaving() && !transcriber.recording.length && !lecture.id && mode === 'idle') return true;
  if (!confirmLeave(action)) return false;
  if (mode !== 'idle') stopInput();
  while (transcriber.busy) await transcriber.loopPromise?.catch(() => {});
  const result = await saveLecture();
  if (!result.ok && (worthSaving() || lecture.id)) {
    showNotice(`“${lectureTitle()}” couldn’t be saved, so it’s still open. ${result.message || ''}`.trim());
    return false;
  }
  resetWorkspace();
  return true;
}

// Before a lecture is put away: stopping a recording, or leaving behind audio
// that isn't saved (it isn't kept with the lecture), is asked about first.
// From the home screen (the lecture recording there isn't on screen), it says
// which lecture it means.
function confirmLeave(action) {
  const live = mode !== 'idle';
  const audio = transcriber.recording.length > savedSamples;
  if (!live && !audio) return true;
  const away = currentView !== 'lecture';
  const name = away ? ` “${lectureTitle()}”` : '';
  const what =
    mode === 'file'
      ? `Stop transcribing ${fileName}`
      : inputPaused
        ? `Stop the paused recording${away ? ` of${name}` : ''}`
        : `Stop recording${name}`;
  const question = live ? `${what} and ${action}?` : `${action.charAt(0).toUpperCase()}${action.slice(1)}?`;
  const detail = audio
    ? away
      ? `The transcript and notes of${name} are saved, but its recording isn’t kept with the lecture. To keep it, press Cancel, open that lecture and save the recording with the audio button above the transcript.`
      : 'The transcript and notes are saved, but the recording isn’t kept with the lecture. To keep it, press Cancel and save it with the audio button above the transcript.'
    : 'Everything so far is saved.';
  return window.confirm(`${question}\n\n${detail}`);
}

// --- Moving between the two screens -------------------------------------------

// Shows the home screen or the lecture screen; `place` says which part of the
// home screen (see homePlace), and it stays as it was if left out. A card's
// title and the top bar's title are one thing moving between them (View
// Transitions), and New lecture grows into the record controls. Resolves once
// the new screen is in the page.
function showView(next, { card = null, place } = {}) {
  const moving = next === 'home' && place !== undefined && place !== homePlace;
  const animate = canAnimate() && (currentView !== next || moving) && document.visibilityState === 'visible';
  // Back up a level: from a lecture, or from a class to the list.
  const up = next === 'home' && (currentView === 'lecture' || (moving && place === null));
  const update = () => {
    const changed = currentView !== next;
    if (changed) closeMenus({ focus: false });
    currentView = next;
    if (next === 'home' && place !== undefined) setPlace(place);
    document.body.dataset.view = next;
    // Under the home screen it's still laid out (home.css), but out of reach.
    $('workspace').inert = next !== 'lecture';
    if (next === 'lecture') hideLiveTip();
    if (next === 'home') {
      renderHome();
      if (card && animate) nameForTransition(card);
    } else {
      renderTitle();
    }
    refreshControls();
    if (changed && next === 'home') window.tnt.refreshLectures().catch(() => {});
  };
  if (!animate) {
    update();
    return Promise.resolve();
  }
  if (next === 'lecture' && card) nameForTransition(card);
  document.documentElement.classList.toggle('to-home', up);
  document.documentElement.classList.add('moving');
  const transition = document.startViewTransition(update);
  transition.finished.finally(() => {
    document.documentElement.classList.remove('to-home', 'moving');
    for (const el of document.querySelectorAll('.card-title')) el.style.viewTransitionName = '';
  });
  return transition.updateCallbackDone.catch(() => {});
}

function nameForTransition(id) {
  const title = cardEls.get(id)?.querySelector('.card-title');
  if (title && title.isConnected) title.style.viewTransitionName = 'lecture-title';
}

// The home screen's place changes: the search and scroll start over.
function setPlace(place) {
  if (place === homePlace) return;
  closeMenus({ focus: false });
  // A class's name being changed: the change goes (leaving keeps it, since the input's blur saves first).
  renamingClass = null;
  $('class-title-input').hidden = true;
  $('class-title').hidden = false;
  homePlace = place;
  document.body.dataset.place = place === null ? 'main' : place === NO_CLASS ? 'none' : 'class';
  searchText = '';
  $('search').value = '';
  listSignature = '';
  $('home-scroll').scrollTop = 0;
}

// Opens a class (or Not in a class, or the list: null), from the home screen.
async function openPlace(place) {
  if (currentView === 'home' && place === homePlace) return;
  await showView('home', { place });
  const heading = place === null ? $('home-title') : $('class-title');
  heading.focus({ preventScroll: true });
  announce(place === null ? 'Your lectures' : place === NO_CLASS ? 'Not in a class' : `Class: ${classById(place)?.name || ''}`);
}

// A new lecture in `classId` (where it was started from), and with `record`
// its recording starts at once (if the speech engine is ready).
async function newLecture({ classId = classHere(), record = false } = {}) {
  if (codeLocked() || startingInput || !signedIn()) return;
  const from = currentView === 'home' ? homePlace : null;
  if (!(await opening(() => freshLecture('start a new lecture')))) return;
  lecture.classId = classById(classId)?.id || null;
  lecture.from = from;
  // (An empty lecture on screen is reused, so an earlier Record's wait is undone.)
  lecture.recordWhenReady = false;
  await showView('lecture');
  recordBtn.focus({ preventScroll: true });
  const where = lectureClass();
  announce(where ? `New lecture in ${where.name}` : 'New lecture');
  if (!record || mode !== 'idle') return;
  if (engineReady() && !codeLocked()) {
    startMic();
  } else if (status.state === 'error' && !link) {
    toast('The speech engine isn’t working, so this lecture can’t record. Settings → Speech engine says why.', { duration: 8000 });
  } else {
    // Right after launch the speech model is still loading: it records once it's ready.
    lecture.recordWhenReady = true;
    toast('Recording starts as soon as the speech model is ready.', { duration: 6000 });
  }
}

// Record was pressed on a class while the speech model loaded: now it can record.
function recordIfWaiting() {
  if (!lecture.recordWhenReady || currentView !== 'lecture' || mode !== 'idle' || startingInput || codeLocked() || !engineReady() || !signedIn()) return;
  lecture.recordWhenReady = false;
  // Something else was put in it meanwhile (a file, typed notes): that's the student's call.
  if (transcript.paragraphs.length || board.hasNotes) return;
  setTimeout(() => {
    if (currentView === 'lecture' && mode === 'idle') startMic();
  }, 0);
}

// Where back goes from the lecture on screen: its class; Not in a class, for a
// lecture in none that was opened from there; or the list.
function backPlace() {
  const where = lectureClass();
  if (where) return where.id;
  return lecture.from === NO_CLASS && classList().length ? NO_CLASS : null;
}

// The back button: up one level. From a lecture to its class (or to the list
// if it's in none), and from a class to the list. A recording goes on: the
// pill at the bottom of the home screen shows it and gets back to it.
async function goHome() {
  if (currentView === 'home') {
    const from = homePlace;
    if (from === null) return;
    await showView('home', { place: null });
    const tile = tileEls.get(from)?.querySelector('.tile-open');
    (tile?.isConnected ? tile : $('home-title')).focus({ preventScroll: true });
    return;
  }
  // A note still open for editing keeps what was typed.
  commitEdits();
  closeMenus({ focus: false });
  lecture.recordWhenReady = false;
  player.pause();
  saveLecture();
  const id = lecture.id && library.lectures.some((l) => l.id === lecture.id) ? lecture.id : null;
  await showView('home', { card: id, place: backPlace() });
  const back = (id && cardEls.get(id)?.querySelector('.card-open')) || (homePlace ? $('class-title') : $('new-btn'));
  if (back.isConnected) back.focus({ preventScroll: true });
}

// --- The pill: a lecture recording while the home screen shows --------------------
//
// It shows how long it's been recording (or how far a file has got), and on
// hover or focus opens Pause or Resume, Stop and Open. Its card on the home
// screen says Recording, Paused or Transcribing. Only one lecture is on the
// lecture screen at a time, so starting or opening another one still asks to
// stop this one first (confirmLeave() names it).

// What the pill and the recording lecture's card say. Runs with refreshControls().
function renderLive() {
  const pill = $('live');
  const live = mode !== 'idle';
  if (!live) {
    pill.classList.remove('dismissed');
    hideLiveTip();
  }
  const state = inputPaused ? 'Paused' : mode === 'file' ? `Transcribing ${fileName}` : 'Recording';
  const label = `${state}: “${lectureTitle()}”. Click to open it.`;
  const status = $('live-status');
  if (status.title !== label) {
    status.title = label;
    status.setAttribute('aria-label', label);
  }
  const toggle = $('live-toggle');
  const word = inputPaused ? 'Resume' : 'Pause';
  toggle.dataset.tip = word;
  toggle.setAttribute('aria-label', word);
  // Not disabled while the microphone reopens (a focused button would lose focus).
  toggle.setAttribute('aria-disabled', String(startingInput));
  $('resume-btn').setAttribute('aria-disabled', String(startingInput));
  if (tipFor === toggle) showLiveTip(toggle);
  renderLiveCards();
}

// The recording lecture's card, and one that just stopped, on the home screen.
function renderLiveCards() {
  if (currentView !== 'home') return; // renderHome() fills every card on the way back
  for (const [id, card] of cardEls) {
    if (!card.isConnected) continue;
    const kind = card.querySelector('.card-badge').dataset.kind;
    if (id !== lecture.id && !['live', 'paused', 'file'].includes(kind)) continue;
    const meta = library.lectures.find((l) => l.id === id);
    if (meta) fillCard(card, meta);
  }
}

// Back to the lecture screen with the lecture in the workspace: the one that's
// recording, or the one a toast on the home screen is about.
async function showLive() {
  if (currentView === 'lecture') return;
  commitEdits();
  closeMenus({ focus: false });
  hideLiveTip();
  const card = lecture.id && cardEls.get(lecture.id)?.isConnected ? lecture.id : null;
  await showView('lecture', { card });
  board.scroller.focus({ preventScroll: true });
  announce(`Opened ${lectureTitle()}`);
}

// Where focus goes from a toast on the home screen when it closes.
const startButton = () => (homePlace && homePlace !== NO_CLASS ? $('class-record') : $('new-btn'));

// Stop, from the pill. Nothing is lost, and the toast's Resume carries on
// recording the same lecture. A file can't carry on, so that asks first.
function stopFromPill(event) {
  if (mode === 'idle') return;
  if (mode === 'file') {
    const name = fileName;
    if (!window.confirm(`Stop transcribing ${name}?\n\nThe rest of the file won’t be transcribed. What’s transcribed so far stays in the lecture.`)) return;
    if (mode !== 'file' || fileName !== name) return;
    stopInput();
    startButton().focus({ preventScroll: true });
    toast(`Stopped transcribing ${name}`, { returnFocus: startButton() });
    return;
  }
  const shown = lecture;
  const keyboard = event?.detail === 0;
  stopInput();
  // The button that had focus is gone with the pill.
  if (!keyboard) startButton().focus({ preventScroll: true });
  toast('Recording stopped', {
    action: 'Resume',
    duration: 8000,
    focus: keyboard,
    returnFocus: startButton(),
    onAction: () => {
      if (lecture !== shown || mode !== 'idle') return true;
      if (!engineReady()) {
        toast('The speech engine isn’t ready, so it can’t record right now.', { duration: 6000 });
        return true;
      }
      // Focus goes to the pill that comes back (the start buttons are off while the microphone opens).
      startMic().then(() => {
        const lost = document.activeElement === document.body || toastEl.contains(document.activeElement);
        if (currentView === 'home' && mode !== 'idle' && lost) $('live-status').focus({ preventScroll: true });
      });
      return true;
    },
  });
}

// The word over a pill button, the moment it's hovered or focused. The button
// columns clip while they open, so the word lives on the pill and goes here.
function showLiveTip(button) {
  const tip = $('live-tip');
  if (!tip.offsetParent) return hideLiveTip(); // the pill isn't showing
  tipFor = button;
  if (tip.textContent !== button.dataset.tip) tip.textContent = button.dataset.tip;
  // Centered over the button, measured from the buttons' own start, which stays
  // put while they open.
  const from = tip.offsetParent.getBoundingClientRect();
  const box = button.getBoundingClientRect();
  tip.style.left = `${Math.round(box.left - from.left + (box.width - tip.offsetWidth) / 2)}px`;
  tip.classList.add('shown');
}

function hideLiveTip() {
  tipFor = null;
  $('live-tip').classList.remove('shown');
}

{
  const pill = $('live');
  pill.addEventListener('pointerover', (event) => {
    const button = event.target.closest('.live-btn');
    if (button) showLiveTip(button);
    else if (!tipFor?.matches(':focus-visible')) hideLiveTip();
  });
  pill.addEventListener('pointerleave', () => {
    if (!tipFor?.matches(':focus-visible')) hideLiveTip();
    // A clicked button keeps focus, but its column folds away now: focus goes
    // to the status, which stays (and, focused from here, doesn't open it).
    const focused = document.activeElement;
    // (While the microphone reopens it's about to fold too.)
    const stays = focused === $('live-toggle') && inputPaused && !startingInput;
    if (focused?.matches('.live-btn') && !focused.matches(':focus-visible') && !stays) $('live-status').focus({ preventScroll: true });
  });
  pill.addEventListener('pointerenter', () => pill.classList.remove('dismissed'));
  pill.addEventListener('focusin', (event) => {
    const button = event.target.closest('.live-btn');
    if (button?.matches(':focus-visible')) showLiveTip(button);
    else hideLiveTip();
  });
  pill.addEventListener('focusout', (event) => {
    if (pill.contains(event.relatedTarget)) return;
    hideLiveTip();
    pill.classList.remove('dismissed');
  });
  // Esc folds the buttons away until the pointer or focus comes back.
  pill.addEventListener('keydown', (event) => {
    if (event.key !== 'Escape' || pill.classList.contains('dismissed')) return;
    event.preventDefault();
    event.stopPropagation();
    pill.classList.add('dismissed');
    hideLiveTip();
    $('live-status').focus({ preventScroll: true });
  });
}
$('live-status').addEventListener('click', showLive);
$('live-open').addEventListener('click', showLive);
$('live-toggle').addEventListener('click', togglePause);
$('live-stop').addEventListener('click', stopFromPill);
$('pause-btn').addEventListener('click', pauseInput);
$('resume-btn').addEventListener('click', resumeInput);

// `quiet`: the same lecture reloading with another computer's changes, so the
// view stays where it was and focus isn't moved.
async function openLecture(id, { quiet = false } = {}) {
  if (openingId || codeLocked() || startingInput) return;
  const scrolled = quiet ? { transcript: scroller.scrollTop, notes: board.scroller.scrollTop } : null;
  // Still on the lecture screen behind this one, recording and all, unless
  // another computer has changed it since and nothing here is unsaved.
  const from = currentView === 'home' ? homePlace : lecture.from ?? null;
  if (id === lecture.id) {
    commitEdits();
    // (One that's recording is never swapped for the account's version.)
    if (!lecture.stale || lecture.dirty || lecture.pending || isTranscribing()) {
      lecture.stale = false;
      lecture.from = from;
      await showView('lecture', { card: id });
      if (!quiet) board.scroller.focus({ preventScroll: true });
      return;
    }
  }
  openingId = id;
  renderHome();
  let result;
  try {
    result = await window.tnt.openLecture(id);
  } catch (err) {
    result = { ok: false, message: cleanRemoteError(err) };
  }
  openingId = null;
  const version = result.data?.version;
  if (result.ok && typeof version === 'number' && version > LECTURE_VERSION) {
    result = { ok: false, message: 'This lecture was saved by a newer TNoteTaker. Update this one (Settings → Updates) to open it.' };
  } else if (result.ok && !(typeof version === 'number' && version >= 1)) {
    result = { ok: false, message: 'This lecture couldn’t be read. It may be damaged.' };
  }
  if (!result.ok || !signedIn() || deleting.has(id)) {
    renderHome();
    if (result.message) toast(result.message, { duration: 6000 });
    return;
  }
  const title = result.meta?.title || 'this lecture';
  if (!(await opening(() => freshLecture(`open “${title}”`)))) {
    renderHome();
    return;
  }
  lecture.id = id;
  lecture.title = result.meta?.title || '';
  lecture.classId = movingTo.has(id) ? movingTo.get(id) : result.meta?.classId || null;
  lecture.from = from;
  lecture.readOnly = Boolean(result.meta?.readOnly);
  lecture.authorName = result.meta?.authorName || '';
  lecture.changedAt = result.meta?.changedAt || 0;
  lecture.loading = true;
  lecture.adopting = true;
  try {
    const { parts, done } = transcript.load(result.data);
    notesEngine.restoreProgress(done);
    await showView('lecture', { card: id });
    await board.load(result.data?.notes, parts);
  } catch (err) {
    // Half on screen: nothing of it may be saved over the lecture.
    resetWorkspace();
    await showView('home');
    toast(`Couldn’t open “${title}”: ${err.message}`, { duration: 8000 });
    return;
  } finally {
    lecture.loading = false;
  }
  // As saved: unchanged, it isn't saved again.
  lecture.lastSaved = JSON.stringify({ meta: lectureMeta(), data: lectureData() });
  lecture.listed = true;
  // On screen as the account has it: its saves go to it again (not to a copy).
  // Before any save here, which the main process takes in order.
  const shown = lecture;
  await window.tnt.adoptedLecture(id, result.version).catch(() => {});
  shown.adopting = false;
  if (shown !== lecture) return;
  refreshControls();
  if (scrolled) {
    scroller.scrollTop = scrolled.transcript;
    board.scroller.scrollTop = scrolled.notes;
  }
  // What the list said while it loaded (a newer version, say) is looked at
  // now; that may reload it again, and then this version is done with.
  applyLibrary(library);
  if (shown !== lecture) return;
  if (!scrolled) {
    board.scroller.focus({ preventScroll: true });
    announce(`Opened ${lectureTitle()}`);
  }
  // A lecture with notes whose end has none (the app closed mid-lecture) gets
  // the rest now. One recorded with notes off stays as it is, and so does one
  // that's about to be reloaded with a newer version.
  if (board.hasNotes && !lecture.stale) notesEngine.finish();
}

// Deleting asks nothing: the card goes, and the toast offers Undo until it
// closes. `keyboard`: Delete was pressed from the keyboard, so focus moves to
// Undo instead of getting lost with the card.
function deleteLecture(id, { keyboard = false } = {}) {
  const meta = library.lectures.find((l) => l.id === id) || (id === lecture.id ? { title: lectureTitle() } : null);
  if (!meta || deleting.has(id)) return;
  if (id === lecture.id) {
    if (isTranscribing()) return;
    // Saved as it is now, in case of Undo; changes meanwhile wait.
    commitEdits();
    saveLecture();
    lecture.paused = true;
  }
  if (renaming?.id === id) finishCardRename(false);
  deleting.set(id, meta.title);
  const card = cardEls.get(id);
  if (card?.isConnected && currentView === 'home' && !reducedMotion.matches) {
    card.classList.add('leaving');
    // After its exit animation; the timer covers a window that isn't painting.
    card.addEventListener('animationend', () => renderHome(), { once: true });
    setTimeout(() => renderHome(), 260);
  } else {
    renderHome();
  }
  toast(`Deleted “${meta.title}”`, {
    action: 'Undo',
    duration: 8000,
    focus: keyboard,
    onAction: () => {
      deleting.delete(id);
      cardEls.get(id)?.classList.remove('leaving');
      if (id === lecture.id) {
        lecture.paused = false;
        if (lecture.dirty) {
          clearTimeout(lecture.timer);
          lecture.timer = null;
          touchLecture();
        }
      }
      renderHome({ added: id });
      announce('Lecture restored');
      return true;
    },
    onClose: () => {
      if (!deleting.delete(id)) return;
      window.tnt.deleteLecture(id).catch(() => {});
      cardEls.delete(id);
      if (id === lecture.id && !isTranscribing()) resetWorkspace();
    },
    returnFocus: (currentView === 'lecture' ? lectureClass() : classById(homePlace)) ? $('class-record') : $('new-btn'),
  });
}

// --- The top bar's title ---------------------------------------------------------

function renderTitle() {
  const name = lectureTitle();
  const button = $('session-name');
  if (button.textContent !== name) button.textContent = name;
  button.setAttribute('aria-label', `${name}. Rename`);
  renderSaveState();
  renderBack();
  renderAltButton();
  renderClassButton();
  renderLive();
}

function renderAltButton() {
  const button = $('alt-btn');
  if (!button) return;
  const session = lecture.id ? sessionByAnyId.get(lecture.id) : null;
  const count = session?.others?.length || 0;
  button.hidden = !count;
  if (!count) return;
  $('alt-btn-label').textContent = `Other transcriptions (${count})`;
  button.title = 'See other people’s transcriptions for this class session';
}

// The back button names where it goes: the lecture's class, or Lectures.
function renderBack() {
  const place = currentView === 'lecture' ? backPlace() : null;
  const where = classById(place);
  const button = $('home-btn');
  const label = where ? where.name : place === NO_CLASS ? 'Not in a class' : 'Lectures';
  if ($('back-label').textContent !== label) $('back-label').textContent = label;
  $('back-dot').hidden = !where;
  if (where) button.dataset.color = where.color;
  else delete button.dataset.color;
  const tip = where ? `Back to ${where.name}` : place === NO_CLASS ? 'Back to the lectures that aren’t in a class' : 'Back to your lectures';
  button.title = tip;
  button.setAttribute('aria-label', tip);
}

// In a lecture's top bar: Change class, or Add to a class if it's in none.
// Not shown before the account has any class: there's nothing to add to.
function renderClassButton() {
  const button = $('class-btn');
  const where = lectureClass();
  button.hidden = !classList().length || lecture.readOnly;
  button.dataset.kind = where ? 'change' : 'add';
  $('class-btn-icon').setAttribute('href', where ? '#i-notebook' : '#i-plus');
  $('class-btn-label').textContent = where ? 'Change class' : 'Add to a class';
  button.title = where ? `In ${where.name}. Move this lecture to another class` : 'Put this lecture in a class';
  button.setAttribute('aria-label', where ? `Change class. In ${where.name}` : 'Add to a class');
}

// Next to the title: saved to the account, or only on this computer and why.
function renderSaveState() {
  const el = $('save-state');
  el.hidden = !lecture.id;
  if (!lecture.id) return;
  if (lecture.readOnly) {
    el.dataset.kind = '';
    el.title = `Added by ${lecture.authorName || 'a classmate'} via linked class sharing.`;
    $('save-icon').setAttribute('href', '#i-users');
    $('save-text').textContent = `Added by ${lecture.authorName || 'Classmate'}`;
    return;
  }
  const meta = library.lectures.find((l) => l.id === lecture.id);
  const { state, message } = library.sync;
  let text = 'Saved';
  let icon = 'i-cloud-check';
  let kind = '';
  let tip = 'Saved to your account. It’s on every computer you sign in to.';
  if (!meta || meta.local) {
    // On this computer, and on its way to the account.
    [text, icon, tip] = ['Saving…', 'i-cloud-up', 'Saved on this computer. Uploading to your account…'];
  }
  if (lecture.error) {
    [text, icon, kind, tip] = ['Not saved', 'i-alert', 'error', lecture.error];
  } else if (meta?.full) {
    [text, icon, kind, tip] = ['Saved on this computer', 'i-cloud-off', 'warn', 'Your account is full, so this lecture is only on this computer. Delete lectures you don’t need to make room.'];
  } else if (state === 'offline') {
    [text, icon, tip] = ['Saved on this computer', 'i-cloud-off', 'You’re offline. It goes to your account when you’re back online.'];
  } else if (state === 'unavailable') {
    [text, icon, tip] = ['Saved on this computer', 'i-cloud-off', 'Saving to your account isn’t set up yet, so it’s only on this computer.'];
  } else if (state === 'error') {
    [text, icon, tip] = ['Saved on this computer', 'i-cloud-off', `Couldn’t reach your account (${message}). It tries again shortly.`];
  }
  el.dataset.kind = kind;
  el.title = tip;
  $('save-icon').setAttribute('href', `#${icon}`);
  $('save-text').textContent = text;
}

function startTitleEdit() {
  const input = $('session-input');
  input.value = lectureTitle();
  $('session-name').hidden = true;
  input.hidden = false;
  input.focus();
  input.select();
}

function finishTitleEdit(save) {
  const input = $('session-input');
  if (input.hidden) return;
  const hadFocus = document.activeElement === input;
  input.hidden = true;
  $('session-name').hidden = false;
  const name = input.value.replace(/\s+/g, ' ').trim().slice(0, 200);
  if (save && name && name !== lectureTitle()) {
    lecture.title = name;
    // A lecture with nothing in it yet keeps the name for when it's first saved.
    if (lecture.id || worthSaving()) {
      lecture.dirty = true;
      saveLecture();
    }
    announce(`Renamed to ${name}`);
  }
  renderTitle();
  if (hadFocus) $('session-name').focus({ preventScroll: true });
}

$('session-name').addEventListener('click', startTitleEdit);
$('session-input').addEventListener('keydown', (event) => {
  if (event.isComposing) return;
  if (event.key === 'Enter') finishTitleEdit(true);
  else if (event.key === 'Escape') finishTitleEdit(false);
});
$('session-input').addEventListener('blur', () => finishTitleEdit(true));
$('home-btn').addEventListener('click', goHome);
$('new-btn').addEventListener('click', () => newLecture());
deleteBtn.addEventListener('click', async (event) => {
  const id = lecture.id;
  if (!id || deleteBtn.disabled) return;
  if (!library.lectures.some((l) => l.id === id)) await saveLecture();
  const place = backPlace();
  deleteLecture(id, { keyboard: event.detail === 0 });
  await showView('home', { place });
});

// --- The home screen -------------------------------------------------------------

function svgIcon(name) {
  const svg = document.createElementNS('http://www.w3.org/2000/svg', 'svg');
  svg.setAttribute('class', 'i');
  svg.setAttribute('aria-hidden', 'true');
  const use = document.createElementNS('http://www.w3.org/2000/svg', 'use');
  use.setAttribute('href', `#${name}`);
  svg.append(use);
  return svg;
}

function el(tag, className, text = '') {
  const node = document.createElement(tag);
  node.className = className;
  if (text) node.textContent = text;
  return node;
}

let sessionByPrimary = new Map(); // primary lecture id -> { primary, best, others }
let sessionByAnyId = new Map(); // any lecture id -> session group

function buildCard(id) {
  const card = el('li', 'card');
  card.dataset.id = id;
  const open = el('button', 'card-open');
  open.type = 'button';
  open.append(el('span', 'card-title'), el('span', 'card-meta'), el('span', 'card-author'), el('span', 'card-preview'));
  const altBtn = el('button', 'card-alt-btn');
  altBtn.type = 'button';
  altBtn.dataset.action = 'alternatives';
  altBtn.hidden = true;
  altBtn.append(svgIcon('i-users'), el('span', 'card-alt-label'));
  const foot = el('div', 'card-foot');
  foot.append(el('span', 'card-size'), el('span', 'card-badge'));
  const actions = el('div', 'card-actions');
  for (const [kind, iconName] of [['rename', 'i-pen'], ['move', 'i-notebook'], ['delete', 'i-trash']]) {
    const button = el('button', `icon-btn small card-${kind}-btn`);
    button.type = 'button';
    button.dataset.action = kind;
    button.append(svgIcon(iconName));
    actions.append(button);
  }
  card.append(el('div', 'card-class'), open, altBtn, foot, actions);
  return card;
}

// Above a card's title: its class, or a link to put it in one. Not on a
// class's own screen (they're all in it), and not before the account has a
// class (there's nothing to put it in).
function fillCardClass(card, meta) {
  const where = classOf(meta);
  const any = classList().length > 0;
  const kind = homePlace !== null && homePlace !== NO_CLASS ? '' : where ? 'class' : any ? 'add' : '';
  const line = card.querySelector('.card-class');
  const key = `${kind}:${where?.id || ''}:${where?.name || ''}:${where?.color || ''}`;
  card.classList.toggle('with-class', Boolean(kind));
  // Change class is on cards in a class; the others have the link.
  card.classList.toggle('can-move', Boolean(where));
  card.querySelector('.card-move-btn').hidden = !where;
  if (line.dataset.key === key) return;
  line.dataset.key = key;
  if (kind === 'class') {
    const dot = el('span', 'class-dot');
    dot.dataset.color = where.color;
    const name = el('span', 'card-class-name', where.name);
    name.title = where.name;
    line.replaceChildren(dot, name);
  } else if (kind === 'add') {
    const add = el('button', 'card-add');
    add.type = 'button';
    add.dataset.action = 'move';
    add.append(svgIcon('i-plus'), el('span', '', 'Add to a class'));
    line.replaceChildren(add);
  } else {
    line.replaceChildren();
  }
}

function fillCard(card, meta) {
  const [title, metaLine, authorLine, preview] = card.querySelector('.card-open').children;
  if (title.textContent !== meta.title) title.textContent = meta.title;
  const when = LibraryCore.cardMeta(meta);
  if (metaLine.textContent !== when) metaLine.textContent = when;
  if (preview.textContent !== meta.preview) preview.textContent = meta.preview;
  const where = classOf(meta);
  const isShared = Boolean(where?.shareId || meta.shared || meta.readOnly);
  const whoText = isShared ? `Added by ${LibraryCore.authorLabel(meta, login.user?.id || '')}` : '';
  if (authorLine.textContent !== whoText) {
    authorLine.replaceChildren(...(whoText ? [svgIcon('i-users'), el('span', '', whoText)] : []));
  }
  authorLine.hidden = !whoText;
  card.classList.toggle('is-readonly', Boolean(meta.readOnly));

  const session = sessionByPrimary.get(meta.id);
  const altCount = session?.others?.length || 0;
  const altBtn = card.querySelector('.card-alt-btn');
  altBtn.hidden = !altCount;
  if (altCount) {
    altBtn.querySelector('.card-alt-label').textContent = `See other people’s transcriptions (${altCount})`;
  }
  // The lecture that's recording (or paused) right now.
  const live = meta.id === lecture.id && mode !== 'idle' ? (inputPaused ? 'paused' : mode === 'file' ? 'file' : 'live') : '';
  const liveWord = { live: 'Recording', paused: 'Paused', file: 'Transcribing' }[live] || '';
  card.classList.toggle('live-card', live === 'live');
  card.querySelector('.card-open').setAttribute(
    'aria-label',
    `${meta.title}, ${liveWord ? `${liveWord.toLowerCase()} now, ` : ''}${whoText ? `${whoText}, ` : ''}${where && homePlace !== where.id ? `${where.name}, ` : ''}${when}`,
  );
  card.querySelector('.card-size').textContent = LibraryCore.formatBytes(meta.size);
  fillCardClass(card, meta);
  const [rename, move, remove] = card.querySelectorAll('.card-actions button');
  rename.title = 'Rename';
  rename.setAttribute('aria-label', `Rename ${meta.title}`);
  move.title = 'Change class';
  move.setAttribute('aria-label', `Change class of ${meta.title}`);
  move.setAttribute('aria-haspopup', 'dialog');
  remove.title = meta.readOnly ? 'Remove from your list' : 'Delete';
  remove.setAttribute('aria-label', `Delete ${meta.title}`);
  remove.disabled = meta.id === lecture.id && isTranscribing();
  // Only what needs saying: loading, or not on the account.
  const badge = card.querySelector('.card-badge');
  const offline = ['offline', 'unavailable', 'error'].includes(library.sync.state);
  let parts = null;
  badge.dataset.kind = '';
  if (openingId === meta.id) {
    const spinner = el('i', 'spinner');
    parts = [spinner, el('span', '', 'Opening…')];
    badge.dataset.kind = '';
    badge.title = '';
  } else if (live) {
    const mark = el('span', { live: 'live-dot', paused: 'idle-dot', file: 'file-dot' }[live]);
    mark.setAttribute('aria-hidden', 'true');
    parts = [mark, el('span', '', liveWord)];
    badge.dataset.kind = live;
    badge.title = '';
  } else if (meta.readOnly) {
    parts = [svgIcon('i-users'), el('span', '', 'Shared')];
    badge.dataset.kind = '';
    badge.title = `Shared from a classmate in ${where?.name || 'this class'}.`;
  } else if (meta.full) {
    parts = [svgIcon('i-cloud-off'), el('span', '', 'Not on your account')];
    badge.dataset.kind = 'warn';
    badge.title = 'Your account is full, so this lecture is only on this computer.';
  } else if (meta.local && offline) {
    parts = [svgIcon('i-cloud-off'), el('span', '', 'This computer only')];
    badge.dataset.kind = '';
    badge.title = 'It goes to your account when it can be reached.';
  }
  const key = parts ? badge.title + parts.map((p) => p.textContent).join() : '';
  if (badge.dataset.key !== key) {
    badge.dataset.key = key;
    badge.replaceChildren(...(parts || []));
  }
}

function renderHome({ added = null } = {}) {
  renderStorage();
  renderStartButtons();
  if (currentView !== 'home') return;
  // The class on screen was deleted (here, or on another computer): back to the list.
  if (homePlace && homePlace !== NO_CLASS && !classById(homePlace)) {
    // (Signing out empties the list too; that isn't a delete.)
    if (library.ready && signedIn() && !deletingClasses.has(homePlace)) {
      toast('That class was deleted on another computer. Its lectures are in Not in a class.', { duration: 8000 });
    }
    setPlace(null);
  }
  const classes = classList();
  const all = library.lectures.filter((l) => !deleting.has(l.id));
  const inPlace = (l) => homePlace === null || (classOf(l)?.id || NO_CLASS) === homePlace;
  const here = all.filter(inPlace);
  const shown = here.filter((l) => LibraryCore.matches(l, searchText, classOf(l)?.name));

  if (homePlace === null) {
    const counts = [all.length ? plural(all.length, 'lecture') : '', classes.length ? plural(classes.length, 'class') : ''];
    $('home-count').textContent = counts.filter(Boolean).join(' · ');
    renderClasses(classes, all);
  } else {
    renderClassHead(here);
  }
  const searchBox = $('search-box');
  searchBox.hidden = here.length < 5 && !searchText;
  const placeholder = homePlace === null ? 'Search all lectures' : homePlace === NO_CLASS ? 'Search these lectures' : 'Search this class';
  $('search').placeholder = placeholder;
  $('search').setAttribute('aria-label', placeholder);
  // While searching the list, the results come straight under the box. While
  // it loads, the Classes row stays hidden until the account's classes are
  // known (a computer new to the account would show it empty).
  const loading = !library.ready || (['idle', 'syncing'].includes(library.sync.state) && !all.length && !classes.length);
  $('classes').hidden = Boolean(searchText) || loading;
  $('all-heading').hidden = !shown.length;

  const sharedClassIds = new Set(classes.filter((c) => c.shareId).map((c) => c.id));
  const sessions = LibraryCore.groupSharedSessions(shown, {
    preferredIds: library.preferredPrimary || [],
    // The lecture on screen while it records stays a card of its own.
    pinnedIds: lecture.id && mode !== 'idle' ? [lecture.id] : [],
    selfId: login.user?.id || '',
    sharedClassIds,
  });
  sessionByPrimary = new Map(sessions.map((s) => [s.primary.id, s]));
  sessionByAnyId = new Map();
  for (const s of sessions) {
    sessionByAnyId.set(s.primary.id, s);
    for (const o of s.others) sessionByAnyId.set(o.id, s);
  }
  const primaries = sessions.map((s) => s.primary);
  const groups = LibraryCore.groupLectures(primaries);
  const signature = `${homePlace}|` + groups.map((g) => `${g.label}:${g.lectures.map((l) => l.id).join(',')}`).join('|');
  const list = $('lecture-groups');
  if (signature !== listSignature) {
    listSignature = signature;
    const sections = groups.map((group, g) => {
      const section = el('section', 'lecture-group');
      const label = el(homePlace === null ? 'h3' : 'h2', 'group-label', group.label);
      label.id = `group-${g}`;
      const cards = el('ul', 'cards');
      cards.setAttribute('aria-labelledby', label.id);
      group.lectures.forEach((meta, i) => {
        let card = cardEls.get(meta.id);
        if (!card) {
          card = buildCard(meta.id);
          cardEls.set(meta.id, card);
          if (cardsEntered) card.classList.add('added');
        }
        card.classList.remove('leaving');
        card.style.setProperty('--i', String(i));
        cards.append(card);
      });
      if (!cardsEntered && !reducedMotion.matches) cards.classList.add('entering');
      section.append(label, cards);
      return section;
    });
    list.replaceChildren(...sections);
    if (primaries.length) cardsEntered = true;
  }
  for (const meta of primaries) fillCard(cardEls.get(meta.id), meta);
  if (added) cardEls.get(added)?.classList.add('added');
  // Drop cards of lectures that are gone for good.
  for (const id of cardEls.keys()) if (!all.some((l) => l.id === id) && !deleting.has(id)) cardEls.delete(id);

  const empty = $('home-empty');
  empty.hidden = shown.length > 0;
  if (!empty.hidden) {
    let state = 'empty';
    let title = 'No lectures yet';
    let text = 'Press New lecture to record your first lecture. You can also drop a recording or a transcript (.txt) here.';
    if (searchText && here.length) {
      state = 'search';
      title = 'No matches';
      text = `No lecture ${homePlace === null ? '' : homePlace === NO_CLASS ? 'here ' : 'in this class '}matches “${searchText}”.`;
    } else if (!library.ready || (['idle', 'syncing'].includes(library.sync.state) && !all.length)) {
      state = 'loading';
      title = 'Looking for your lectures…';
      text = '';
    } else if (homePlace === NO_CLASS && !all.length) {
      text = 'New lecture starts one here.';
    } else if (homePlace === NO_CLASS) {
      title = 'Nothing here';
      text = 'Every lecture is in a class. New lecture starts one here.';
    } else if (homePlace !== null) {
      text = 'Press Record when class starts, or add a recording or a transcript.';
    }
    empty.dataset.state = state;
    $('home-empty-title').textContent = title;
    $('home-empty-text').textContent = text;
  }
}

// What can start a lecture is off while the app is updating or a lecture is opening.
function renderStartButtons() {
  const off = codeLocked() || startingInput;
  for (const button of [$('new-btn'), $('class-record'), $('class-upload'), ...document.querySelectorAll('.tile-record')]) button.disabled = off;
  const any = classList().length > 0;
  $('new-btn-sub').hidden = !any;
  $('new-btn').title = any ? 'Start a new lecture that isn’t in a class (Ctrl+N)' : 'Start a new lecture (Ctrl+N)';
}

// The list's Classes row: a tile per class, newest lecture first, then Not in
// a class. Before the first class, just the heading and New class.
function renderClasses(classes, all) {
  const { stats, none } = LibraryCore.classStats(classes, all, (l) => classOf(l)?.id || null);
  const sorted = LibraryCore.sortClasses(classes, stats);
  const any = sorted.length > 0;
  const more = sorted.length > SHOWN_CLASSES;
  const visible = more && !showAllClasses ? sorted.slice(0, SHOWN_CLASSES) : sorted;
  const show = $('show-classes');
  show.hidden = !more;
  show.textContent = showAllClasses ? 'Show fewer classes' : `Show all ${sorted.length} classes`;
  show.setAttribute('aria-expanded', String(showAllClasses));

  const ids = any ? [...visible.map((c) => c.id), NO_CLASS] : [];
  const signature = ids.join(',');
  if (signature !== tileSignature) {
    const fresh = tileSignature !== '';
    tileSignature = signature;
    $('class-tiles').replaceChildren(
      ...ids.map((id) => {
        let tile = tileEls.get(id);
        if (!tile) {
          tile = buildTile(id);
          tileEls.set(id, tile);
          if (fresh && id !== NO_CLASS) tile.classList.add('added');
        }
        return tile;
      }),
    );
    for (const id of tileEls.keys()) if (!ids.includes(id)) tileEls.delete(id);
  }
  for (const info of visible) fillTile(tileEls.get(info.id), info, stats.get(info.id));
  if (any) fillTile(tileEls.get(NO_CLASS), null, none);
  // The account's database hasn't got classes yet (setup.sql): they're kept here meanwhile.
  $('classes-note').hidden = !any || library.classesSynced !== false;
}

function buildTile(id) {
  const tile = el('li', 'class-tile');
  tile.dataset.id = id;
  const open = el('button', 'tile-open');
  open.type = 'button';
  const mark = el('span', `class-mark${id === NO_CLASS ? ' none' : ''}`);
  mark.setAttribute('aria-hidden', 'true');
  mark.append(svgIcon(id === NO_CLASS ? 'i-inbox' : 'i-notebook'));
  const text = el('span', 'tile-text');
  text.append(el('span', 'tile-name'), el('span', 'tile-meta'));
  open.append(mark, text);
  tile.append(open);
  if (id === NO_CLASS) {
    tile.classList.add('none');
    tile.append(el('p', 'tile-help', 'Lectures that aren’t in a class. New lecture starts one here.'));
  } else {
    const record = el('button', 'tile-record');
    record.type = 'button';
    const dot = el('span', 'record-dot');
    dot.setAttribute('aria-hidden', 'true');
    record.append(dot, el('span', '', 'Record'));
    tile.append(record);
  }
  return tile;
}

function fillTile(tile, info, stat) {
  const name = info ? info.name : 'Not in a class';
  const meta = info ? LibraryCore.tileMeta(stat) : stat.count ? plural(stat.count, 'lecture') : 'No lectures';
  const [nameEl, metaEl] = tile.querySelector('.tile-text').children;
  if (info?.shareId || info?.hidden) {
    const badge = info.hidden ? 'Hidden' : 'Shared';
    nameEl.replaceChildren(el('span', 'tile-name-text', name), el('span', 'tile-shared', badge));
  } else if (nameEl.textContent !== name || nameEl.querySelector('.tile-shared')) {
    nameEl.textContent = name;
  }
  if (metaEl.textContent !== meta) metaEl.textContent = meta;
  const open = tile.querySelector('.tile-open');
  open.setAttribute('aria-label', `${name}${info?.shareId ? ', shared class' : ''}, ${meta}`);
  open.title = info ? `Open ${name}` : 'Open the lectures that aren’t in a class';
  if (!info) return;
  tile.dataset.color = info.color;
  const record = tile.querySelector('.tile-record');
  record.title = `Start recording a new lecture in ${name}`;
  record.setAttribute('aria-label', `Record a new lecture in ${name}`);
  record.disabled = codeLocked() || startingInput;
}

// A class's screen (or Not in a class): its mark, name and how much is in it.
function renderClassHead(here) {
  const info = homePlace === NO_CLASS ? null : classById(homePlace);
  const mark = $('class-mark');
  mark.classList.toggle('none', !info);
  $('class-mark-icon').setAttribute('href', info ? '#i-notebook' : '#i-inbox');
  if (info) mark.dataset.color = info.color;
  else delete mark.dataset.color;
  const name = info ? info.name : 'Not in a class';
  const title = $('class-title');
  if (title.textContent !== name) title.textContent = name;
  title.title = name;
  const stat = { count: here.length, duration: here.reduce((sum, l) => sum + (Number(l.duration) || 0), 0) };
  $('class-count').textContent = info || stat.count ? LibraryCore.classMeta(stat) : 'No lectures';
  const sharedPill = $('class-shared-pill');
  if (info?.shareNeedsInvite) {
    // Its server moved to https, and its certificate couldn't be checked from here.
    sharedPill.hidden = false;
    $('class-shared-text').textContent = `Not syncing · Ask ${info.shareOwnerName || 'its owner'} for a new invite (their server is secure-only now)`;
  } else if (info?.hidden) {
    sharedPill.hidden = false;
    $('class-shared-text').textContent = info.shareId
      ? 'Hidden class · Invite code only'
      : 'Hidden from friends’ class list';
  } else if (info?.shareId) {
    sharedPill.hidden = false;
    $('class-shared-text').textContent = info.shareOwnerName && info.shareOwnerId !== (login.user?.id || '')
      ? `Linked class · Shared by ${info.shareOwnerName}`
      : 'Shared class · Synced with classmates';
  } else if (info?.sharedOnServer) {
    // Shared on a storage server from another of this account's computers, which
    // is where it's shared or unlinked from.
    sharedPill.hidden = false;
    $('class-shared-text').textContent = 'Shared on a storage server from another of your computers';
  } else {
    sharedPill.hidden = true;
  }
  if (!info) return;
  $('class-record').title = `Start recording a new lecture in ${name}`;
  $('class-upload').title = `Transcribe a recording, or open a transcript (.txt), as a lecture in ${name}`;
}

// The storage bar, on the home screen and in Settings → Account.
function applyMeterState(prefix, { text, left, percent, level, fraction, used }) {
  const meter = $(`${prefix}-meter`);
  meter.dataset.level = level;
  meter.setAttribute('aria-valuenow', String(percent));
  meter.setAttribute('aria-valuetext', `${text}. ${left}.`);
  $(`${prefix}-text`).textContent = text;
  $(`${prefix}-left`).textContent = left;
  // From empty the first time it shows, so the bar fills up.
  const width = used > 0 ? `max(4px, ${(Math.min(1, Math.max(0, fraction)) * 100).toFixed(2)}%)` : '0px';
  const fill = $(`${prefix}-fill`);
  requestAnimationFrame(() => requestAnimationFrame(() => (fill.style.width = width)));
}

// This account's lectures, without classmates' ones (they don't use its storage).
const ownLectures = () => library.lectures.filter((l) => !l.readOnly);

function remoteHomeStorageSummary() {
  const activeRemote = (prefs.storageMode === 'remote' && prefs.storageUrl) || (prefs.storageHostEnabled && storageHostStatus.url);
  const st = serverConfigCache?.storage;
  const cfg = serverConfigCache?.config;
  if (!activeRemote || !st) return null;
  const serverName = cfg?.serverName || 'remote server';
  const isOwner = serverConfigCache.role === 'owner';
  const used = Math.max(0, Number(st.tntUsedBytes) || 0);
  const free = Math.max(0, Number(st.tntFreeBytes) || 0);
  if (!isOwner && !cfg?.allowFriendPersonalBackups) {
    const cap = used + free;
    const est = LibraryCore.storage({ used, quota: cap || 1, lectures: ownLectures() });
    const fraction = cap > 0 ? Math.min(1, used / cap) : 0;
    const percent = Math.round(fraction * 100);
    return {
      used,
      fraction,
      percent,
      level: percent >= 95 ? 'full' : percent >= 80 ? 'warn' : 'ok',
      text: `${formatDriveBytes(used)} stored on ${serverName}`,
      left: cap > 0 ? est.left : `Connected to ${serverName} (shared classes)`,
    };
  }
  const cap = st.maxServerStorageBytes > 0
    ? Math.min(st.maxServerStorageBytes, used + Math.max(0, Number(st.diskFreeBytes) || free))
    : (st.diskTotalBytes > 0 ? used + free : 0);
  const est = LibraryCore.storage({ used, quota: cap || 1, lectures: ownLectures() });
  const fraction = cap > 0 ? Math.min(1, used / cap) : 0;
  const percent = Math.round(fraction * 100);
  return {
    used,
    fraction,
    percent,
    level: percent >= 95 ? 'full' : percent >= 80 ? 'warn' : 'ok',
    text: cap > 0 ? `${formatDriveBytes(used)} of ${formatDriveBytes(cap)} used` : `${formatDriveBytes(used)} used`,
    left: cap > 0 ? est.left : `Connected to ${serverName}`,
  };
}

function renderStorage() {
  const used = library.lectures.filter((l) => !deleting.has(l.id)).reduce((sum, l) => sum + l.size, 0);
  const info = LibraryCore.storage({ used, quota: library.quota, lectures: ownLectures() });
  applyMeterState('settings-storage', { ...info, used });
  const homeInfo = remoteHomeStorageSummary() || { ...info, used };
  applyMeterState('storage', homeInfo);
  $('storage').dataset.level = homeInfo.level;

  const line = $('sync-line');
  const { state, message } = library.sync;
  const lines = {
    offline: ['', 'You’re offline. Lectures save on this computer and go to your account when you’re back.'],
    unavailable: ['', 'Saving to your account isn’t set up yet, so lectures stay on this computer.'],
    full: ['error', 'Your account is full. Delete lectures you don’t need to keep saving to it.'],
    error: ['warn', 'Couldn’t reach your account. Lectures save on this computer for now.'],
  };
  line.hidden = !lines[state];
  if (lines[state]) {
    line.dataset.kind = lines[state][0];
    line.title = state === 'error' ? message : '';
    $('sync-text').textContent = lines[state][1];
  }
}

function applyLibrary(next) {
  library = next;
  const meta = lecture.id && library.lectures.find((l) => l.id === lecture.id);
  // The class is the list's (a move made on another computer shows here too).
  if (meta && !movingTo.has(meta.id)) lecture.classId = meta.classId || null;
  // While a lecture is being put on screen, the list may still describe the
  // version it replaces (a copy made on the way): nothing is followed then.
  const settled = !lecture.loading && !lecture.adopting;
  if (meta?.copiedTo) {
    if (settled) followCopy(lecture, meta.copiedTo);
  } else if (meta) {
    lecture.listed = true;
  } else if (settled && lecture.id && lecture.listed && library.ready && !deleting.has(lecture.id) && !lecture.dirty && !lecture.pending) {
    deletedElsewhere();
  }
  renderHome();
  renderTitle();
  if (((prefs.storageMode === 'remote' && prefs.storageUrl) || (prefs.storageHostEnabled && storageHostStatus.url))
      && Date.now() - lastServerRefreshAt > 15_000) {
    loadRemoteOwnerRules();
  }
  if (settled && meta && !meta.copiedTo && meta.changedAt > lecture.changedAt) changedElsewhere(meta);
}

// This computer's version was saved as a copy, since another computer changed
// the lecture meanwhile; what's on screen is that copy from now on.
function followCopy(target, copyId) {
  if (target.id === copyId) return;
  const before = target.title || lectureTitle();
  target.id = copyId;
  target.title = library.lectures.find((l) => l.id === copyId)?.title || `${before} (this computer’s copy)`;
  target.lastSaved = '';
  if (target !== lecture) return;
  renderTitle();
  toast(`“${before}” was changed on another computer too, so this one is saved as “${lecture.title}”.`, { duration: 10_000 });
}

// Deleted on another computer while it was open here: it stays on screen, and
// saves again (as a new lecture) if it's changed.
function deletedElsewhere() {
  const title = lectureTitle();
  lecture.id = null;
  lecture.title = title;
  lecture.listed = false;
  lecture.lastSaved = '';
  renderToolbar();
  if (currentView === 'lecture') toast(`“${title}” was deleted on another computer. It stays open here; change anything to save it again.`, { duration: 10_000 });
}

// Changed on another computer since it was opened here. With nothing unsaved
// or open for editing here, the new version is shown; otherwise the next save
// here becomes a copy (library.js), so neither version is lost.
function changedElsewhere(meta) {
  lecture.changedAt = meta.changedAt;
  const busy = lecture.dirty || lecture.pending || isTranscribing() || startingInput;
  const editing = board.editing || board.inlineEditing || !$('session-input').hidden || isEditing();
  if (busy || editing) return;
  lecture.stale = true;
  if (currentView !== 'lecture') return; // it's shown as it is now when it's opened
  if (transcriber.recording.length > 0) {
    // Showing it means letting the recording on screen go, so that's the student's call.
    const id = lecture.id;
    toast('This lecture was changed on another computer.', {
      action: 'Show changes',
      duration: 12_000,
      onAction: () => {
        if (lecture.id === id && lecture.stale) openLecture(id);
        return true;
      },
    });
    return;
  }
  openLecture(lecture.id, { quiet: true }).then(() => {
    if (!lecture.stale) toast('Updated with changes from another computer.');
  });
}

function startCardRename(id) {
  finishCardRename(true);
  const card = cardEls.get(id);
  const meta = library.lectures.find((l) => l.id === id);
  if (!card || !meta) return;
  const input = el('input', 'card-rename');
  input.type = 'text';
  input.maxLength = 200;
  input.spellcheck = false;
  input.value = meta.title;
  input.setAttribute('aria-label', 'Lecture name');
  card.classList.add('renaming');
  card.prepend(input);
  renaming = { id, input };
  input.focus();
  input.select();
  input.addEventListener('keydown', (event) => {
    if (event.isComposing) return;
    if (event.key === 'Enter') finishCardRename(true, { focus: true });
    else if (event.key === 'Escape') finishCardRename(false, { focus: true });
  });
  input.addEventListener('blur', () => finishCardRename(true));
}

function finishCardRename(save, { focus = false } = {}) {
  if (!renaming) return;
  const { id, input } = renaming;
  renaming = null;
  const card = cardEls.get(id);
  card?.classList.remove('renaming');
  input.remove();
  const meta = library.lectures.find((l) => l.id === id);
  const name = input.value.replace(/\s+/g, ' ').trim().slice(0, 200);
  if (save && meta && name && name !== meta.title) {
    meta.title = name; // shown at once; the main process confirms
    if (id === lecture.id) {
      lecture.title = name;
      lecture.dirty = true;
      saveLecture();
    } else {
      window.tnt.renameLecture(id, name).catch(() => {});
    }
    renderHome();
    announce(`Renamed to ${name}`);
  }
  if (focus) card?.querySelector('.card-open')?.focus({ preventScroll: true });
}

$('lecture-groups').addEventListener('click', (event) => {
  const card = event.target.closest('.card');
  if (!card || event.target.closest('.card-rename')) return;
  const button = event.target.closest('[data-action]');
  const action = button?.dataset.action;
  if (action === 'rename') startCardRename(card.dataset.id);
  else if (action === 'move') moveFor?.anchor === button ? closeMenus() : openMoveMenu(card.dataset.id, button);
  else if (action === 'delete') deleteLecture(card.dataset.id, { keyboard: event.detail === 0 });
  else if (action === 'alternatives') altAnchor === button ? closeMenus() : openAltMenu(card.dataset.id, button);
  else if (event.target.closest('.card-open')) openLecture(card.dataset.id);
});

$('class-tiles').addEventListener('click', (event) => {
  const tile = event.target.closest('.class-tile');
  if (!tile) return;
  const id = tile.dataset.id;
  if (event.target.closest('.tile-record')) newLecture({ classId: id, record: true });
  else if (event.target.closest('.tile-open')) openPlace(id);
});
$('show-classes').addEventListener('click', () => {
  showAllClasses = !showAllClasses;
  renderHome();
});
$('class-record').addEventListener('click', () => newLecture({ classId: homePlace, record: true }));
$('class-upload').addEventListener('click', () => pickFile(classById(homePlace)?.id || null));
$('class-btn').addEventListener('click', () => {
  if (!$('move-menu').hidden && moveFor?.anchor === $('class-btn')) closeMenus();
  else openMoveMenu(lecture.id, $('class-btn'), { onScreen: true });
});
$('new-class-btn').addEventListener('click', (event) => openClassDialog(event.currentTarget));
$('friends-btn').addEventListener('click', (event) => openFriendsDialog(event.currentTarget));
$('join-class-btn').addEventListener('click', (event) => openJoinClassDialog(event.currentTarget));
$('alt-btn').addEventListener('click', () => {
  if (!$('alt-menu').hidden && altAnchor === $('alt-btn')) closeMenus();
  else openAltMenu(lecture.id, $('alt-btn'));
});
$('class-more').addEventListener('click', () => ($('class-menu').hidden ? openClassMenu() : closeMenus()));

// --- Moving lectures between classes ----------------------------------------------

// Puts lectures in a class (null: in none). The list shows it at once; the
// main process confirms. With `undo`, the toast offers to put them back.
async function moveLectures(ids, classId, { undo = true, keyboard = false, returnFocus = null } = {}) {
  const target = classId ? classById(classId) : null;
  if (classId && !target) return 0;
  const before = new Map(ids.map((id) => {
    const meta = library.lectures.find((l) => l.id === id);
    return [id, meta ? classIdOf(meta) : id === lecture.id ? lecture.classId : null];
  }));
  const changed = ids.filter((id) => (classById(before.get(id))?.id || null) !== (target?.id || null));
  if (!changed.length) return 0;
  // The lecture on screen: its class goes with its first save, if it has none yet.
  if (changed.includes(lecture.id)) lecture.classId = target?.id || null;
  const saved = changed.filter((id) => id);
  for (const id of saved) movingTo.set(id, target?.id || null);
  renderHome();
  renderTitle();
  if (((prefs.storageMode === 'remote' && prefs.storageUrl) || (prefs.storageHostEnabled && storageHostStatus.url))
      && Date.now() - lastServerRefreshAt > 15_000) {
    loadRemoteOwnerRules();
  }
  if (saved.length) {
    let result;
    try {
      result = await window.tnt.moveLectures(saved, target?.id || null);
    } catch {
      result = { ok: false };
    }
    for (const id of saved) if (movingTo.get(id) === (target?.id || null)) movingTo.delete(id);
    if (!result.ok) {
      toast(changed.length === 1 ? 'Couldn’t move that lecture. Try again.' : 'Couldn’t move those lectures. Try again.', { duration: 6000 });
      renderHome();
      renderTitle();
      return 0;
    }
    applyLibrary(library);
  }
  if (!undo) return changed.length;
  // Where they went first: a long name may not fit on the line.
  const what = changed.length === 1 ? '' : ` ${plural(changed.length, 'lecture')}`;
  toast(`Moved${what} to ${target ? target.name : 'Not in a class'}`, {
    action: 'Undo',
    duration: 8000,
    focus: keyboard,
    // (A function: the card it goes back to is the one on screen once the toast shows.)
    returnFocus: typeof returnFocus === 'function' ? returnFocus() : returnFocus,
    onAction: () => {
      // Back where each one was (a class deleted since: in none).
      const groups = new Map();
      for (const id of changed) {
        const back = classById(before.get(id))?.id || null;
        groups.set(back, [...(groups.get(back) || []), id]);
      }
      for (const [back, group] of groups) moveLectures(group, back, { undo: false });
      announce('Moved back');
      return true;
    },
  });
  return changed.length;
}

const titleOf = (id) => library.lectures.find((l) => l.id === id)?.title || (id === lecture.id ? lectureTitle() : 'this lecture');

// Makes a class. Resolves to its id, or null (the toast says why).
async function createClass(name, color, hidden = false) {
  const info = { id: crypto.randomUUID(), name, color, hidden: Boolean(hidden), createdAt: new Date().toISOString() };
  let result;
  try {
    result = await window.tnt.addClass(info);
  } catch (err) {
    result = { ok: false, message: cleanRemoteError(err) };
  }
  if (!result.ok) {
    toast(result.message || 'Couldn’t make the class.', { duration: 8000 });
    return null;
  }
  // The list with it in normally arrives first; if not, it's added here so
  // the lectures can go in it now. The next list from the main process replaces this.
  if (!(library.classes || []).some((c) => c.id === result.id)) {
    library = { ...library, classes: [...(library.classes || []), { ...info, local: true }] };
  }
  return result.id;
}

// --- Menus: which class a lecture is in, and a class's own menu -------------------

let moveFor = null; // { id, anchor, onScreen } while the move menu is open
let altAnchor = null; // anchor button while #alt-menu is open
let menuReturn = null; // where focus goes when a menu closes

function placePopover(popover, anchor) {
  popover.style.left = '0px';
  popover.style.top = '0px';
  const box = anchor.getBoundingClientRect();
  // Its layout size: the opening animation scales it, which a bounding box would include.
  const width = popover.offsetWidth;
  const height = popover.offsetHeight;
  const margin = 8;
  // Under the button, lined up with its nearer edge of the window: a card's
  // link on the left hangs right from it, the top bar's buttons hang left.
  const fits = (x) => x >= margin && x + width <= window.innerWidth - margin;
  const [first, second] = box.left + box.width / 2 < window.innerWidth / 2 ? [box.left, box.right - width] : [box.right - width, box.left];
  let left = fits(first) ? first : fits(second) ? second : window.innerWidth - width - margin;
  // Never up under the window's own buttons (Windows and Linux: see --window-buttons-h).
  const wco = navigator.windowControlsOverlay;
  const minTop = margin + (!isMac && wco?.visible ? wco.getTitlebarAreaRect().height : 0);
  let top = box.bottom + 6;
  if (top + height > window.innerHeight - margin && box.top - 6 - height >= minTop) top = box.top - 6 - height;
  popover.style.left = `${Math.max(margin, left)}px`;
  popover.style.top = `${Math.max(minTop, Math.min(top, window.innerHeight - height - margin))}px`;
}

function closeMenus({ focus = true } = {}) {
  const open = !$('move-menu').hidden || !$('class-menu').hidden || !$('alt-menu').hidden;
  $('move-menu').hidden = true;
  $('class-menu').hidden = true;
  $('alt-menu').hidden = true;
  $('class-swatches').hidden = true;
  $('class-recolor').setAttribute('aria-expanded', 'false');
  $('class-btn').setAttribute('aria-expanded', 'false');
  $('alt-btn').setAttribute('aria-expanded', 'false');
  $('class-more').setAttribute('aria-expanded', 'false');
  for (const button of document.querySelectorAll('.card [aria-expanded="true"]')) button.setAttribute('aria-expanded', 'false');
  moveFor = null;
  altAnchor = null;
  const back = menuReturn;
  menuReturn = null;
  if (open && focus && back?.isConnected && back.checkVisibility()) back.focus({ preventScroll: true });
}

function openAltMenu(lectureId, anchor) {
  const session = sessionByAnyId.get(lectureId) || sessionByPrimary.get(lectureId);
  if (!session) return;
  closeMenus({ focus: false });
  altAnchor = anchor;
  menuReturn = anchor;
  const allVersions = [session.primary, ...session.others];
  const selfId = login.user?.id || '';
  const allIds = allVersions.map((v) => v.id);

  const items = allVersions.map((entry) => {
    const row = el('div', `alt-item${entry.id === session.primary.id ? ' is-primary' : ''}`);
    const head = el('div', 'alt-head');
    head.append(el('span', 'alt-author', LibraryCore.authorLabel(entry, selfId)));
    const tagText = entry.id === session.best?.id ? 'Best match' : entry.id === lecture.id ? 'Open now' : '';
    if (tagText) head.append(el('span', 'alt-tag', tagText));
    const stats = [
      LibraryCore.formatDuration(entry.duration) || '',
      entry.wordCount ? `${entry.wordCount.toLocaleString()} words` : '',
      entry.noteCount ? plural(entry.noteCount, 'note') : '',
    ].filter(Boolean).join(' · ') || entry.title;
    const actions = el('div', 'alt-actions');
    const openBtn = el('button', 'btn', 'Open');
    openBtn.type = 'button';
    openBtn.addEventListener('click', () => {
      closeMenus({ focus: false });
      openLecture(entry.id);
    });
    actions.append(openBtn);
    if (entry.id !== session.primary.id) {
      const pinBtn = el('button', 'btn primary', 'Use as main');
      pinBtn.type = 'button';
      pinBtn.addEventListener('click', async () => {
        closeMenus({ focus: false });
        await window.tnt.setPrimaryTranscription(entry.id, allIds).catch(() => {});
        toast(`Now showing ${LibraryCore.authorLabel(entry, selfId)}’s transcription first`);
      });
      actions.append(pinBtn);
    }
    row.append(head, el('div', 'alt-meta', stats), actions);
    return row;
  });

  $('alt-items').replaceChildren(...items);
  const menu = $('alt-menu');
  menu.hidden = false;
  anchor.setAttribute('aria-expanded', 'true');
  placePopover(menu, anchor);
}

// The move menu, for lecture `id` (null: the lecture on screen, not saved yet),
// under `anchor`.
function openMoveMenu(id, anchor, { onScreen = false } = {}) {
  closeMenus({ focus: false });
  const meta = id ? library.lectures.find((l) => l.id === id) : null;
  const current = onScreen ? lectureClass()?.id || null : meta ? classOf(meta)?.id || null : null;
  moveFor = { id, anchor, onScreen };
  menuReturn = anchor;
  const items = [...[...classList()].sort((a, b) => a.name.localeCompare(b.name)), { id: null, name: 'Not in a class' }];
  $('move-items').replaceChildren(
    ...items.map((item) => {
      const button = el('button', 'menu-item');
      button.type = 'button';
      button.dataset.classId = item.id || '';
      const here = item.id === current;
      if (here) button.setAttribute('aria-current', 'true');
      let mark;
      if (item.id) {
        mark = el('span', 'class-dot');
        mark.dataset.color = item.color;
      } else {
        mark = el('span', 'menu-ring');
      }
      mark.setAttribute('aria-hidden', 'true');
      const name = el('span', 'menu-item-name', item.name);
      name.title = item.name;
      button.append(mark, name);
      if (here) {
        const check = svgIcon('i-check');
        check.classList.add('menu-check');
        button.append(check);
      }
      return button;
    }),
  );
  $('move-new-name').value = '';
  renderMoveNew();
  const menu = $('move-menu');
  menu.hidden = false;
  anchor.setAttribute('aria-expanded', 'true');
  placePopover(menu, anchor);
  (menu.querySelector('[aria-current="true"]') || menu.querySelector('.menu-item')).focus({ preventScroll: true });
}

function renderMoveNew() {
  const name = $('move-new-name').value.replace(/\s+/g, ' ').trim();
  const create = $('move-new-create');
  create.disabled = !name;
  create.title = name ? '' : 'Type a name first';
}

// Where the move menu's lecture goes: a class, or none.
function moveTo(classId, { keyboard = false } = {}) {
  const target = moveFor;
  if (!target) return;
  closeMenus();
  const id = target.onScreen ? lecture.id : target.id;
  if (target.onScreen && !id) {
    // Not saved yet: its class goes with its first save.
    lecture.classId = classId;
    renderTitle();
    const where = classById(classId);
    announce(where ? `This lecture goes in ${where.name}` : 'This lecture is in no class');
    return;
  }
  const card = () => {
    const open = cardEls.get(id)?.querySelector('.card-open');
    return open?.isConnected && open.checkVisibility() ? open : null;
  };
  const back = () => (target.onScreen ? $('class-btn') : card() || (homePlace === null ? $('home-title') : $('class-title')));
  moveLectures([id], classId, { keyboard, returnFocus: back });
  // Its card's link became its class, or the card left the list on screen:
  // focus goes to the card, or else stays on the screen.
  if (!document.activeElement || document.activeElement === document.body) {
    const open = card();
    if (open) open.focus({ preventScroll: true });
    else focusHere();
  }
}

// The heading of the screen showing (a class's, or the list's), or Record on a lecture.
function focusHere() {
  const target = currentView === 'lecture' ? recordBtn : homePlace === null ? $('home-title') : $('class-title');
  target.focus({ preventScroll: true });
}

$('move-items').addEventListener('click', (event) => {
  const item = event.target.closest('.menu-item');
  if (item) moveTo(item.dataset.classId || null, { keyboard: event.detail === 0 });
});
$('move-new-name').addEventListener('input', renderMoveNew);
$('move-new').addEventListener('submit', async (event) => {
  event.preventDefault();
  const name = $('move-new-name').value.replace(/\s+/g, ' ').trim().slice(0, LibraryCore.MAX_CLASS_NAME);
  if (!name || !moveFor) return;
  // A class with that name already: the lecture goes in it.
  const existing = LibraryCore.sameName(classList(), name);
  if (existing) {
    moveTo(existing.id);
    return;
  }
  const target = moveFor;
  $('move-new-create').disabled = true;
  const id = await createClass(name, LibraryCore.nextColor(classList()));
  if (!id || moveFor !== target) {
    renderMoveNew();
    return;
  }
  moveTo(id);
});

// A class's menu: Rename, Change color, Delete class.
function openClassMenu() {
  const info = classById(homePlace);
  if (!info) return;
  closeMenus({ focus: false });
  menuReturn = $('class-more');
  $('class-menu-dot').dataset.color = info.color;
  const count = library.lectures.filter((l) => !deleting.has(l.id) && classOf(l)?.id === info.id).length;
  $('class-delete-help').textContent = !count
    ? 'It has no lectures.'
    : count === 1
      ? 'Its lecture is kept. It goes to Not in a class.'
      : `Its ${count} lectures are kept. They go to Not in a class.`;
  $('class-swatches').replaceChildren(
    ...LibraryCore.CLASS_COLORS.map((color) => {
      const swatch = el('button', 'swatch');
      swatch.type = 'button';
      swatch.dataset.color = color.id;
      swatch.setAttribute('role', 'menuitemradio');
      swatch.setAttribute('aria-checked', String(color.id === info.color));
      swatch.setAttribute('aria-label', color.name);
      swatch.title = color.name;
      swatch.append(svgIcon('i-check'));
      return swatch;
    }),
  );
  // Through the account, only a class's owner hands out its code.
  const yours = !info.shareOwnerId || info.shareOwnerId === (login.user?.id || '');
  // (A class on a storage server from another computer shares from there.)
  $('class-share').hidden = (info.shareVia === 'account' && !yours) || (info.sharedOnServer && !info.shareId);
  $('class-share').querySelector('span').textContent = info.shareId ? 'Share invite code' : 'Share with classmates';
  $('class-toggle-hidden').querySelector('span').textContent = info.hidden ? 'Show in friends’ class list' : 'Hide from friends';
  $('class-unlink').hidden = !info.shareId && !info.sharedOnServer;
  $('class-unlink').querySelector('span').textContent = !info.shareId
    ? 'Forget storage server share'
    : info.shareVia !== 'account'
      ? 'Unlink shared class'
      : yours ? 'Stop sharing class' : 'Leave shared class';
  const menu = $('class-menu');
  menu.hidden = false;
  $('class-more').setAttribute('aria-expanded', 'true');
  placePopover(menu, $('class-more'));
  menu.querySelector('.menu-item:not([hidden])')?.focus({ preventScroll: true });
}

$('class-share').addEventListener('click', async () => {
  const id = homePlace;
  closeMenus({ focus: false });
  if (!id || id === NO_CLASS) return;
  const res = await window.tnt.shareClass(id).catch((err) => ({ ok: false, message: err.message }));
  if (!res?.ok) {
    toast(res?.message || 'Couldn’t create a class share invite.', { duration: 6000 });
    return;
  }
  openShareInviteDialog(res.invite, $('class-more'));
});
$('class-toggle-hidden').addEventListener('click', async () => {
  const info = classById(homePlace);
  closeMenus({ focus: false });
  if (!info) return;
  const nextHidden = !info.hidden;
  await window.tnt.changeClass(info.id, { hidden: nextHidden }).catch(() => {});
  toast(
    nextHidden
      ? `${info.name} is now hidden from friends’ class lists (invite code required).`
      : `${info.name} can now appear in your friends’ class list.`,
    { duration: 6000 },
  );
});
$('class-unlink').addEventListener('click', async () => {
  const info = classById(homePlace);
  closeMenus({ focus: false });
  if (!info) return;
  const yours = !info.shareOwnerId || info.shareOwnerId === (login.user?.id || '');
  if (!info.shareId) {
    // On a server from another of your computers, which is where it's unlinked.
    const sure = window.confirm(`Forget that ${info.name} is shared on a storage server?\n\nOnly do this if the computer you shared it from is gone or no longer has it. If that computer still has it, it says so again the next time it syncs.`);
    if (!sure) return;
    const res = await window.tnt.unlinkClass(info.id, true).catch((err) => ({ ok: false, message: err.message }));
    toast(res?.ok ? `${info.name} can be shared through your account now.` : res?.message || 'Couldn’t do that.', { duration: 6000 });
    return;
  }
  await window.tnt.unlinkClass(info.id).catch(() => {});
  toast(info.shareVia !== 'account'
    ? `Unlinked ${info.name}. Your own lectures stay saved here.`
    : yours
      ? `${info.name} isn’t shared any more. Everyone else is out of it; your lectures stay.`
      : `You left ${info.name}. Your own lectures in it stay yours.`, { duration: 6000 });
});
$('class-rename').addEventListener('click', () => {
  closeMenus({ focus: false });
  startClassRename();
});
$('class-recolor').addEventListener('click', () => {
  const swatches = $('class-swatches');
  swatches.hidden = !swatches.hidden;
  $('class-recolor').setAttribute('aria-expanded', String(!swatches.hidden));
  placePopover($('class-menu'), $('class-more'));
  if (!swatches.hidden) (swatches.querySelector('[aria-checked="true"]') || swatches.firstElementChild).focus({ preventScroll: true });
});
$('class-swatches').addEventListener('click', (event) => {
  const swatch = event.target.closest('.swatch');
  const info = classById(homePlace);
  if (!swatch || !info) return;
  closeMenus();
  if (swatch.dataset.color === info.color) return;
  window.tnt.changeClass(info.id, { color: swatch.dataset.color }).catch(() => {});
  const name = LibraryCore.CLASS_COLORS.find((c) => c.id === swatch.dataset.color)?.name || '';
  announce(`${info.name} is ${name.toLowerCase()} now`);
});
$('class-delete').addEventListener('click', (event) => {
  const keyboard = event.detail === 0;
  closeMenus({ focus: false });
  deleteClass(homePlace, { keyboard });
});

// Arrow keys move through a menu's items; Escape closes it; Tab out of the
// move menu closes it too.
for (const menu of [$('move-menu'), $('class-menu')]) {
  menu.addEventListener('keydown', (event) => {
    if (event.key === 'Escape') {
      event.preventDefault();
      event.stopPropagation();
      closeMenus();
      return;
    }
    if (event.key === 'Tab') {
      // Tabbing out of either end closes it, back on its button (the menu sits
      // at the end of the page, so focus would go somewhere unrelated).
      const stops = [...menu.querySelectorAll('button:not(:disabled), input')].filter((item) => item.checkVisibility());
      const edge = event.shiftKey ? stops[0] : stops.at(-1);
      if (document.activeElement === edge || !menu.contains(document.activeElement)) {
        event.preventDefault();
        closeMenus();
      }
      return;
    }
    if (!['ArrowDown', 'ArrowUp', 'Home', 'End'].includes(event.key) || event.target.matches('input')) return;
    const items = [...menu.querySelectorAll('.menu-item, .swatch')].filter((item) => item.checkVisibility());
    const at = items.indexOf(document.activeElement);
    let next = at;
    if (event.key === 'ArrowDown') next = at + 1 >= items.length ? 0 : at + 1;
    else if (event.key === 'ArrowUp') next = at <= 0 ? items.length - 1 : at - 1;
    else next = event.key === 'Home' ? 0 : items.length - 1;
    event.preventDefault();
    items[next]?.focus({ preventScroll: true });
  });
  menu.addEventListener('focusout', (event) => {
    if (menu.hidden || menu.contains(event.relatedTarget) || event.relatedTarget === null) return;
    closeMenus({ focus: false });
  });
}
// Escape also works when focus fell to the page (a click on a menu's or the
// dialog's blank part).
window.addEventListener('keydown', (event) => {
  if (event.key !== 'Escape' || event.defaultPrevented) return;
  if (serverDialogOpen()) {
    event.preventDefault();
    closeServerDialog();
  } else if (friendsDialogOpen()) {
    event.preventDefault();
    closeFriendsDialog();
  } else if (shareDialogOpen()) {
    event.preventDefault();
    closeShareDialog();
  } else if (classDialogOpen()) {
    event.preventDefault();
    closeClassDialog();
  } else if (!$('move-menu').hidden || !$('class-menu').hidden || !$('alt-menu').hidden) {
    event.preventDefault();
    closeMenus();
  }
});
// A click anywhere else closes a menu; so does scrolling or resizing the window.
document.addEventListener('pointerdown', (event) => {
  const menu = [$('move-menu'), $('class-menu'), $('alt-menu')].find((m) => !m.hidden);
  if (!menu || menu.contains(event.target)) return;
  if (menuReturn?.contains(event.target)) return; // its button toggles it
  closeMenus({ focus: false });
}, true);
window.addEventListener('resize', () => closeMenus({ focus: false }));
$('home-scroll').addEventListener('scroll', () => {
  if (!$('move-menu').hidden || !$('class-menu').hidden || !$('alt-menu').hidden) closeMenus({ focus: false });
}, { passive: true });

// --- A class's name, color and deletion ------------------------------------------

function startClassRename() {
  const info = classById(homePlace);
  if (!info) return;
  renamingClass = info.id;
  const input = $('class-title-input');
  input.value = info.name;
  $('class-title').hidden = true;
  input.hidden = false;
  input.focus();
  input.select();
}

// What the class name input holds, if it's a change to save: { id, name }.
function classRenameValue() {
  const input = $('class-title-input');
  const info = input.hidden ? null : classById(renamingClass);
  const name = input.value.replace(/\s+/g, ' ').trim().slice(0, LibraryCore.MAX_CLASS_NAME);
  if (!info || !name || name === info.name) return null;
  if (LibraryCore.sameName(classList().filter((c) => c.id !== info.id), name)) return null;
  return { id: info.id, name };
}

function finishClassRename(save) {
  const input = $('class-title-input');
  if (input.hidden) return;
  const id = renamingClass;
  renamingClass = null;
  const hadFocus = document.activeElement === input;
  input.hidden = true;
  $('class-title').hidden = false;
  const info = classById(id);
  const name = input.value.replace(/\s+/g, ' ').trim().slice(0, LibraryCore.MAX_CLASS_NAME);
  if (save && info && name && name !== info.name) {
    const other = LibraryCore.sameName(classList().filter((c) => c.id !== id), name);
    if (other) {
      toast(`You already have a class called “${other.name}”.`, { duration: 6000 });
    } else {
      info.name = name; // shown at once; the main process confirms
      window.tnt.changeClass(id, { name }).catch(() => {});
      announce(`Renamed to ${name}`);
    }
  }
  renderHome();
  if (hadFocus) $('class-title').focus({ preventScroll: true });
}

$('class-title-input').addEventListener('keydown', (event) => {
  if (event.isComposing) return;
  if (event.key === 'Enter') finishClassRename(true);
  else if (event.key === 'Escape') {
    event.stopPropagation();
    finishClassRename(false);
  }
});
$('class-title-input').addEventListener('blur', () => finishClassRename(true));

// Deleting a class asks nothing, like a lecture: it goes from the list, its
// lectures go to Not in a class, and the toast offers Undo until it closes.
function deleteClass(id, { keyboard = false } = {}) {
  const info = classById(id);
  if (!info) return;
  const count = library.lectures.filter((l) => !deleting.has(l.id) && classOf(l)?.id === id).length;
  deletingClasses.set(id, info);
  if (currentView === 'home' && homePlace === id) {
    // From the keyboard, focus is on the toast's Undo (below), and stays there.
    showView('home', { place: null }).then(() => keyboard || $('home-title').focus({ preventScroll: true }));
  } else {
    renderHome();
  }
  renderTitle();
  // The fact first: a long name could push it off the line.
  const kept = !count ? '' : count === 1 ? ' Its lecture is kept.' : ` Its ${count} lectures are kept.`;
  toast(`Class deleted.${kept}`, {
    action: 'Undo',
    duration: 8000,
    focus: keyboard,
    onAction: () => {
      deletingClasses.delete(id);
      tileSignature = '';
      renderHome();
      renderTitle();
      announce('Class restored');
      return true;
    },
    onClose: () => {
      // Undone, or another account signed in meanwhile.
      if (deletingClasses.get(id) !== info) return;
      // Hidden until the main process has deleted it, so it doesn't flick back.
      window.tnt
        .deleteClass(id)
        .catch(() => {})
        .finally(() => {
          if (deletingClasses.get(id) === info) deletingClasses.delete(id);
        });
    },
    returnFocus: $('new-class-btn'),
  });
}

$('search').addEventListener('input', () => {
  searchText = $('search').value.trim();
  renderHome();
});
$('search').addEventListener('keydown', (event) => {
  if (event.key !== 'Escape' || !$('search').value) return;
  event.stopPropagation();
  $('search').value = '';
  searchText = '';
  renderHome();
});

let shareDialogReturn = null;
const shareDialogOpen = () => !$('share-dialog').hidden;

function openShareInviteDialog(invite, opener) {
  shareDialogReturn = opener || null;
  $('share-dialog-title').textContent = 'Share class';
  $('share-mode-invite').hidden = false;
  $('share-mode-join').hidden = true;
  $('share-invite-code').value = invite || '';
  const info = classById(homePlace);
  const hasRemoteDrive = (prefs.storageHostEnabled && prefs.storageSharePolicy !== 'owner-only') || (prefs.storageMode === 'remote' && prefs.storageUrl);
  $('share-drive-note').textContent = info?.shareVia === 'account'
    ? `Anyone with this code can join from their TNoteTaker account, friend or not. Everyone in the class sees its lectures.${info.hidden ? ' It’s hidden from friends’ class lists, so the code is the only way in.' : ''}`
    : info?.hidden
      ? 'Hidden class: never appears in friends’ class lists. Only classmates with this invite code can join (without needing to be friends).'
      : hasRemoteDrive
        ? 'Includes your shared remote storage server so anyone with this code can join and contribute even without adding you as a friend.'
        : 'Tip: To let classmates sync through a shared server without manual setup, configure a Remote Server in Settings → Storage.';
  $('share-dialog-scrim').hidden = false;
  $('share-dialog').hidden = false;
  $('app').inert = true;
  holdToast('share-dialog', true);
  $('share-copy-btn').focus();
}

function openJoinClassDialog(opener) {
  if (!signedIn() || shareDialogOpen()) return;
  shareDialogReturn = opener || null;
  $('share-dialog-title').textContent = 'Join a shared class';
  $('share-mode-invite').hidden = true;
  $('share-mode-join').hidden = false;
  $('join-invite-input').value = '';
  $('join-problem').textContent = '';
  $('join-submit-btn').disabled = true;
  $('share-dialog-scrim').hidden = false;
  $('share-dialog').hidden = false;
  $('app').inert = true;
  holdToast('share-dialog', true);
  $('join-invite-input').focus();
}

function closeShareDialog() {
  if (!shareDialogOpen()) return;
  $('share-dialog').hidden = true;
  $('share-dialog-scrim').hidden = true;
  $('app').inert = !signedIn() || settingsOpen();
  holdToast('share-dialog', false);
  const back = shareDialogReturn;
  shareDialogReturn = null;
  if (back?.isConnected && back.checkVisibility()) back.focus({ preventScroll: true });
}

$('share-dialog-close').addEventListener('click', closeShareDialog);
$('share-dialog-scrim').addEventListener('click', closeShareDialog);
$('share-done-btn').addEventListener('click', closeShareDialog);
$('join-cancel-btn').addEventListener('click', closeShareDialog);
$('share-copy-btn').addEventListener('click', async () => {
  const code = $('share-invite-code').value;
  if (!code) return;
  try {
    await writeClipboard(code);
    toast('Copied class invite to clipboard');
  } catch (err) {
    toast(`Couldn’t copy class invite: ${err.message}`, { duration: 6000 });
  }
});
$('join-invite-input').addEventListener('input', () => {
  $('join-problem').textContent = '';
  $('join-submit-btn').disabled = !$('join-invite-input').value.trim();
});
$('share-mode-join').addEventListener('submit', async (event) => {
  event.preventDefault();
  const raw = $('join-invite-input').value.trim();
  if (!raw) return;
  $('join-submit-btn').disabled = true;
  const res = await window.tnt.joinClass(raw).catch((err) => ({ ok: false, message: err.message }));
  if (!res?.ok) {
    $('join-problem').textContent = res?.message || 'Couldn’t join that shared class.';
    $('join-submit-btn').disabled = false;
    return;
  }
  closeShareDialog();
  await openPlace(res.id);
  toast(res.added ? `Joined ${res.name} (${res.added} shared ${res.added === 1 ? 'lecture' : 'lectures'} added)` : `Linked ${res.name}`, { duration: 6000 });
});

let friendsDialogReturn = null;
let selectedFriend = null;
const friendsDialogOpen = () => !$('friends-dialog').hidden;

async function openFriendsDialog(opener) {
  if (!signedIn() || friendsDialogOpen()) return;
  closeMenus({ focus: false });
  friendsDialogReturn = opener || null;
  selectedFriend = null;
  $('friend-classes-wrap').hidden = true;
  $('friends-problem').textContent = '';
  $('friend-add-input').value = '';
  $('friends-dialog-scrim').hidden = false;
  $('friends-dialog').hidden = false;
  $('app').inert = true;
  holdToast('friends-dialog', true);
  $('friend-add-input').focus();
  await refreshFriendsDialog();
}

function closeFriendsDialog() {
  if (!friendsDialogOpen()) return;
  $('friends-dialog').hidden = true;
  $('friends-dialog-scrim').hidden = true;
  $('app').inert = !signedIn() || settingsOpen();
  holdToast('friends-dialog', false);
  const back = friendsDialogReturn;
  friendsDialogReturn = null;
  if (back?.isConnected && back.checkVisibility()) back.focus({ preventScroll: true });
}

function friendButton(label, kind, onClick) {
  const button = el('button', `btn ${kind}`.trim(), label);
  button.type = 'button';
  button.addEventListener('click', async () => {
    button.disabled = true;
    try {
      await onClick();
    } finally {
      button.disabled = false;
    }
  });
  return button;
}

function friendRow(name, sub, actions) {
  const li = el('li', 'friend-row');
  const main = el('div', 'friend-main');
  main.append(el('span', 'friend-name', name));
  if (sub && sub !== name) {
    // An email under the name, so a long one doesn't squeeze the name out.
    main.classList.add('stacked');
    main.append(el('span', 'friend-sub', sub));
  }
  const box = el('div', 'friend-actions');
  box.append(...actions);
  li.append(main, box);
  return li;
}

async function friendAction(call, failure) {
  const res = await call().catch((err) => ({ ok: false, message: err.message }));
  if (!res?.ok) $('friends-problem').textContent = res?.message || failure;
  else $('friends-problem').textContent = '';
  await refreshFriendsDialog();
  return res;
}

async function refreshFriendsDialog() {
  const statusMsg = $('friends-status-msg');
  const content = $('friends-content');
  statusMsg.textContent = 'Loading your friends…';
  const res = await window.tnt.friendsStatus().catch((err) => ({ ok: false, message: err.message }));
  if (!res?.ok) {
    statusMsg.textContent = res?.message || 'Couldn’t load your friends.';
    content.hidden = true;
    return;
  }
  content.hidden = false;
  $('my-friend-email').textContent = res.me?.email || '—';
  $('friend-show-toggle').checked = Boolean(res.me?.showClasses);
  statusMsg.textContent = res.me?.showClasses
    ? 'Friends can see your classes and ask to join them.'
    : res.me?.hadOldSwitch
      ? '“Share classes from this computer” is now “Show your classes to friends”, through your account. Turn it on so friends can see your classes again.'
      : 'Add friends by email. Turn on “Show your classes to friends” so they can ask to join yours.';

  const incoming = res.incoming || [];
  $('friends-incoming-wrap').hidden = !incoming.length;
  $('friends-incoming-list').replaceChildren(
    ...incoming.map((req) => friendRow(req.displayName || req.email, req.email, [
      friendButton('Accept', 'primary', () => friendAction(() => window.tnt.respondFriend(req.id, true), 'Couldn’t accept.')),
      friendButton('Decline', '', () => friendAction(() => window.tnt.respondFriend(req.id, false), 'Couldn’t decline.')),
    ])),
  );

  const outgoing = res.outgoing || [];
  $('friends-outgoing-wrap').hidden = !outgoing.length;
  $('friends-outgoing-list').replaceChildren(
    ...outgoing.map((req) => friendRow(req.email, 'Waiting for them to accept', [
      friendButton('Cancel', 'ghost', () => friendAction(() => window.tnt.cancelFriendRequest(req.id), 'Couldn’t cancel.')),
    ])),
  );

  const joinIncoming = res.joinIncoming || [];
  $('join-incoming-wrap').hidden = !joinIncoming.length;
  $('join-incoming-list').replaceChildren(
    ...joinIncoming.map((req) => friendRow(`${req.fromName} → ${req.className}`, req.fromEmail, [
      friendButton('Approve', 'primary', () => friendAction(() => window.tnt.respondJoinFriendClass(req.id, 'approve'), 'Couldn’t approve.')),
      friendButton('Decline', '', () => friendAction(() => window.tnt.respondJoinFriendClass(req.id, 'decline'), 'Couldn’t decline.')),
    ])),
  );

  const friends = res.friends || [];
  $('friends-empty-help').hidden = friends.length > 0;
  $('friends-list').replaceChildren(
    ...friends.map((f) => {
      const view = friendButton('View classes', '', () => loadFriendClasses(f));
      if (!f.showsClasses) {
        view.disabled = true;
        view.title = `${f.displayName || f.email} doesn’t show their classes to friends.`;
      }
      return friendRow(f.displayName || f.email, f.email, [
        view,
        friendButton('Remove', 'ghost', async () => {
          if (selectedFriend?.userId === f.userId) $('friend-classes-wrap').hidden = true;
          await friendAction(() => window.tnt.removeFriend(f.userId), 'Couldn’t remove.');
        }),
      ]);
    }),
  );
  if (selectedFriend && friends.some((f) => f.userId === selectedFriend.userId)) {
    await loadFriendClasses(selectedFriend, { quiet: true });
  }
}

// `quiet`: the list is being refreshed, so their classes stay up while they reload,
// and the dialog doesn't scroll.
async function loadFriendClasses(friend, { quiet = false } = {}) {
  selectedFriend = friend;
  $('friends-problem').textContent = '';
  const wrap = $('friend-classes-wrap');
  wrap.hidden = false;
  $('friend-classes-heading').textContent = `${friend.displayName || friend.email}’s classes`;
  const list = $('friend-classes-list');
  if (!quiet) {
    const loadingRow = el('li', 'friend-row');
    loadingRow.append(el('span', 'friend-sub', 'Loading classes…'));
    list.replaceChildren(loadingRow);
    wrap.scrollIntoView?.({ behavior: 'smooth', block: 'nearest' });
  }
  const res = await window.tnt.friendClasses(friend.userId).catch((err) => ({ ok: false, classes: [], message: err.message }));
  if (selectedFriend?.userId !== friend.userId) return;
  if (!res?.ok) {
    const msg = res?.message || 'Couldn’t load their classes.';
    $('friends-problem').textContent = msg;
    const errRow = el('li', 'friend-row');
    errRow.append(el('span', 'friend-sub', msg));
    list.replaceChildren(errRow);
    return;
  }
  const classes = res.classes || [];
  if (!classes.length) {
    const empty = el('li', 'friend-row');
    empty.append(el('span', 'friend-sub', 'No classes to show yet.'));
    list.replaceChildren(empty);
    return;
  }
  list.replaceChildren(
    ...classes.map((c) => {
      const li = el('li', 'friend-row');
      const main = el('div', 'friend-main');
      const dot = el('span', 'class-dot');
      dot.dataset.color = c.color || 'clay';
      main.append(dot, el('span', 'friend-name', c.name));
      const actions = el('div', 'friend-actions');
      const btn = el('button', `btn ${c.status ? '' : 'primary'}`);
      btn.type = 'button';
      if (c.status === 'member') {
        btn.textContent = 'Joined';
        btn.disabled = true;
      } else if (c.status === 'requested') {
        // Waiting for them; the request can be taken back.
        btn.textContent = 'Cancel request';
        btn.title = `You asked to join ${c.name}`;
        btn.addEventListener('click', async () => {
          btn.disabled = true;
          const r = await window.tnt.cancelJoinFriendClass(c.classId).catch((err) => ({ ok: false, message: err.message }));
          if (!r?.ok) {
            $('friends-problem').textContent = r?.message || 'Couldn’t cancel.';
            btn.disabled = false;
            return;
          }
          $('friends-problem').textContent = '';
          await loadFriendClasses(friend, { quiet: true });
        });
      } else {
        btn.textContent = 'Ask to join';
        btn.addEventListener('click', async () => {
          btn.disabled = true;
          const r = await window.tnt.requestJoinFriendClass(c.classId).catch((err) => ({ ok: false, message: err.message }));
          if (!r?.ok) {
            $('friends-problem').textContent = r?.message || 'Request failed.';
            btn.disabled = false;
            return;
          }
          $('friends-problem').textContent = '';
          await loadFriendClasses(friend, { quiet: true });
          toast(r.status === 'member'
            ? `You’re in ${c.name} already`
            : `Asked to join ${c.name}. It shows up in your classes once ${friend.displayName || friend.email} lets you in.`, { duration: 6000 });
        });
      }
      actions.append(btn);
      li.append(main, actions);
      return li;
    }),
  );
}

$('friends-dialog-close').addEventListener('click', closeFriendsDialog);
$('friends-dialog-scrim').addEventListener('click', closeFriendsDialog);
$('friend-show-toggle').addEventListener('change', async () => {
  const toggle = $('friend-show-toggle');
  const next = toggle.checked;
  toggle.disabled = true;
  try {
    const res = await window.tnt.setShowClasses(next).catch((err) => ({ ok: false, message: err.message }));
    if (!res?.ok) {
      toggle.checked = !next;
      $('friends-problem').textContent = res?.message || 'Couldn’t change that.';
      return;
    }
    $('friends-problem').textContent = '';
    await refreshFriendsDialog();
  } finally {
    toggle.disabled = false;
  }
});
$('friend-classes-close').addEventListener('click', () => {
  selectedFriend = null;
  $('friend-classes-wrap').hidden = true;
});
$('friend-add-form').addEventListener('submit', async (event) => {
  event.preventDefault();
  const email = $('friend-add-input').value.trim();
  if (!email) return;
  $('friends-problem').textContent = '';
  const res = await window.tnt.requestFriend(email).catch((err) => ({ ok: false, message: err.message }));
  if (!res?.ok) {
    $('friends-problem').textContent = res?.message || 'Couldn’t send the request.';
    return;
  }
  $('friend-add-input').value = '';
  // The same answer whether or not that email has an account.
  toast(`Request sent to ${email}. They’ll see it when they sign in with that email.`, { duration: 6000 });
  await refreshFriendsDialog();
});

// --- New class ----------------------------------------------------------------------

let classDialogReturn = null; // the button that opened the dialog
const classDialogOpen = () => !$('class-dialog').hidden;

function openClassDialog(opener) {
  if (!signedIn() || classDialogOpen()) return;
  closeMenus({ focus: false });
  if (classList().length >= 100) {
    toast('You can have up to 100 classes. Delete one you don’t need first.', { duration: 6000 });
    return;
  }
  classDialogReturn = opener || null;
  $('class-name').value = '';
  $('class-name-problem').textContent = '';
  $('class-hidden-toggle').checked = false;
  const picked = LibraryCore.nextColor(classList());
  $('class-colors').replaceChildren(
    ...LibraryCore.CLASS_COLORS.map((color) => {
      const swatch = el('label', 'swatch');
      swatch.dataset.color = color.id;
      swatch.title = color.name;
      const input = el('input', '');
      input.type = 'radio';
      input.name = 'class-color';
      input.value = color.id;
      input.checked = color.id === picked;
      input.setAttribute('aria-label', color.name);
      swatch.append(input, svgIcon('i-check'));
      return swatch;
    }),
  );
  // The lectures in no class, newest first, none ticked.
  const loose = library.lectures
    .filter((l) => !deleting.has(l.id) && !classOf(l))
    .sort((a, b) => Date.parse(b.startedAt) - Date.parse(a.startedAt));
  $('class-pick').hidden = !loose.length;
  $('pick-list').replaceChildren(
    ...loose.map((meta) => {
      const row = el('li', 'pick-row');
      const label = el('label', '');
      const box = el('input', '');
      box.type = 'checkbox';
      box.value = meta.id;
      const title = el('span', 'pick-title', meta.title);
      title.title = meta.title;
      label.append(box, title, el('span', 'pick-date', LibraryCore.shortDate(Date.parse(meta.startedAt) || 0)));
      row.append(label);
      return row;
    }),
  );
  $('pick-list').scrollTop = 0;
  renderClassDialog();
  $('class-dialog-scrim').hidden = false;
  $('class-dialog').hidden = false;
  $('app').inert = true;
  holdToast('class-dialog', true);
  $('class-name').focus();
}

function closeClassDialog() {
  if (!classDialogOpen()) return;
  $('class-dialog').hidden = true;
  $('class-dialog-scrim').hidden = true;
  $('app').inert = !signedIn() || settingsOpen();
  holdToast('class-dialog', false);
  const back = classDialogReturn;
  classDialogReturn = null;
  if (back?.isConnected && back.checkVisibility()) back.focus({ preventScroll: true });
}

// The count beside Create class, and whether it can be pressed.
function renderClassDialog() {
  const name = $('class-name').value.replace(/\s+/g, ' ').trim();
  const other = LibraryCore.sameName(classList(), name);
  $('class-name-problem').textContent = other ? `You already have a class called “${other.name}”.` : '';
  $('class-name').setAttribute('aria-invalid', String(Boolean(other)));
  $('class-create').disabled = !name || Boolean(other);
  const boxes = [...$('pick-list').querySelectorAll('input')];
  const ticked = boxes.filter((b) => b.checked).length;
  $('pick-count').textContent = boxes.length ? `${ticked} of ${plural(boxes.length, 'lecture')} ticked` : '';
}

$('class-name').addEventListener('input', renderClassDialog);
$('pick-list').addEventListener('change', renderClassDialog);
$('class-dialog-close').addEventListener('click', closeClassDialog);
$('class-cancel').addEventListener('click', closeClassDialog);
$('class-dialog-scrim').addEventListener('click', closeClassDialog);
$('class-dialog').addEventListener('keydown', (event) => {
  if (event.key !== 'Escape') return;
  event.preventDefault();
  event.stopPropagation();
  closeClassDialog();
});
$('class-form').addEventListener('submit', async (event) => {
  event.preventDefault();
  if ($('class-create').disabled) return;
  const name = $('class-name').value.replace(/\s+/g, ' ').trim().slice(0, LibraryCore.MAX_CLASS_NAME);
  const color = $('class-colors').querySelector('input:checked')?.value || LibraryCore.nextColor(classList());
  const hidden = $('class-hidden-toggle').checked;
  const ticked = [...$('pick-list').querySelectorAll('input:checked')].map((b) => b.value);
  $('class-create').disabled = true;
  const id = await createClass(name, color, hidden);
  if (!id) {
    renderClassDialog();
    return;
  }
  closeClassDialog();
  const moved = ticked.length ? await moveLectures(ticked, id, { undo: false }) : 0;
  tileEls.get(id)?.classList.add('added');
  toast(moved ? `Made “${name}”, with ${plural(moved, 'lecture')} in it` : `Made “${name}”. Press Record on it when class starts.`);
});

// A new account on this computer (or the first sign-in): its own lectures, from the home screen.
function syncLibraryUser() {
  // Signed out: nothing stays open under the sign-in screen.
  if (!signedIn()) {
    closeClassDialog();
    closeMenus({ focus: false });
  }
  const id = signedIn() ? login.user?.id || null : signedInUser;
  if (id === signedInUser) {
    // Signed back in: what changed meanwhile is saved now.
    if (signedIn() && lecture.dirty && !lecture.timer) touchLecture();
    return;
  }
  const switching = signedInUser !== null;
  signedInUser = id;
  closeClassDialog();
  closeMenus({ focus: false });
  if (!switching) return;
  resetWorkspace();
  deleting.clear();
  deletingClasses.clear();
  movingTo.clear();
  cardEls.clear();
  tileEls.clear();
  listSignature = '';
  tileSignature = '';
  showAllClasses = false;
  showView('home', { place: null });
}

// Ctrl/Cmd+N starts a new lecture from either screen.
window.addEventListener('keydown', (event) => {
  if (event.key.toLowerCase() !== 'n' || !(event.metaKey || event.ctrlKey) || event.shiftKey || event.altKey) return;
  if (!signedIn() || settingsOpen() || classDialogOpen()) return;
  event.preventDefault();
  newLecture();
});

// The window is closing: whatever changed since the last save is saved now,
// and lectures and classes deleted with Undo still offered are deleted.
window.addEventListener('beforeunload', () => {
  commitEdits();
  clearTimeout(lecture.timer);
  const request = { remove: [...deleting.keys()], removeClasses: [...deletingClasses.keys()], classChanges: [], save: null };
  // A class's name still being typed: saved with the rest, since an invoke
  // sent now might not arrive.
  const renamed = classRenameValue();
  if (renamed) request.classChanges.push({ id: renamed.id, changes: { name: renamed.name } });
  // Also when a save is still on its way: this one lands first and wins.
  if ((lecture.dirty || lecture.pending) && !lecture.paused && signedIn() && (worthSaving() || lecture.id)) {
    if (!lecture.id) lecture.id = crypto.randomUUID();
    const save = { meta: lectureMeta(), data: lectureData() };
    if (lecture.pending || JSON.stringify(save) !== lecture.lastSaved) request.save = save;
  }
  if (request.save || request.remove.length || request.removeClasses.length || request.classChanges.length) window.tnt.closingLectures(request);
});

// ---------------------------------------------------------------------------
// Live readouts: level bars, timer, file progress, lag and playback, a few times a second.

const WAVE_BARS = 4;
const waveBars = Array.from({ length: WAVE_BARS }, () => document.createElement('span'));
$('wave').append(...waveBars);
const waveLevels = new Array(WAVE_BARS).fill(0);

// The pill's level bars (on the home screen) show the same levels.
const liveBars = Array.from({ length: WAVE_BARS }, () => document.createElement('span'));
$('live-level').append(...liveBars);
const RING = 2 * Math.PI * 6.5; // the pill's progress ring for a file

function resetWave() {
  waveLevels.fill(0);
  for (const bar of [...waveBars, ...liveBars]) bar.style.transform = '';
}

// The pill's time: recorded time, or for a file how far it's got of how long.
function setLiveTime(time, of = '') {
  for (const el of document.querySelectorAll('.live-time')) if (el.textContent !== time) el.textContent = time;
  // Paused, a file shows only where it is.
  const total = of && !inputPaused ? `/ ${of}` : '';
  if ($('live-of').textContent !== total) $('live-of').textContent = total;
}

setInterval(() => {
  const shown = Math.min(1, Math.sqrt(level) * 2.2);
  level *= 0.6;
  if (mode !== 'idle' && !inputPaused) {
    waveLevels.push(shown);
    waveLevels.shift();
    waveLevels.forEach((v, i) => {
      const scale = `scaleY(${(0.2 + v * 0.8).toFixed(3)})`;
      waveBars[i].style.transform = scale;
      liveBars[i].style.transform = scale;
    });
  }
  if (mode === 'mic') {
    const time = formatTime(transcript.offset + transcriber.elapsedSeconds);
    $('timer').textContent = time;
    setLiveTime(time);
  } else if (mode === 'file') {
    const position = Math.min(audio.filePosition, audio.fileDuration || 0);
    const fraction = audio.fileDuration ? position / audio.fileDuration : 0;
    $('progress-fill').style.transform = `scaleX(${fraction.toFixed(4)})`;
    $('file-time').textContent = `${formatTime(position)} / ${formatTime(audio.fileDuration)}`;
    setLiveTime(formatTime(position), formatTime(audio.fileDuration));
    for (const ring of document.querySelectorAll('.live-ring .done')) ring.style.strokeDashoffset = (RING * (1 - fraction)).toFixed(2);
  }
  if (showingStats()) {
    const lag = transcriber.lagSeconds();
    $('stat-lag').textContent = mode !== 'idle' || transcriber.busy ? `Text lag ${lag.toFixed(1)} s` : '';
  }
  // Save recording turns on with the first audio, which no other event marks.
  if ((transcriber.recording.length > 0) !== toolbarHasAudio) renderToolbar();
  renderPlayer();
  renderJump();
  renderFollow();
}, 150);

window.tnt.onStatus(applyStatus);
window.tnt.onUpdateStatus(applyUpdateStatus);
window.tnt.onAiStatus(applyAccounts);
window.tnt.onAccount(applyLogin);
window.tnt.onDevices(applyDevices);
window.tnt.onSignal(applySignal);
window.tnt.onLibrary(applyLibrary);
window.tnt.onStorageHostStatus(renderStorageHostStatus);
window.tnt.onAudioLoopbackData((chunk) => audio.pushLoopbackPcm(chunk));
// The capture process stopped (Linux): the microphone goes on alone.
window.tnt.onAudioLoopbackError((msg) => {
  if (mode === 'mic' && !inputPaused && msg && audio.loopbackActive) audio.loopbackLost?.(`${msg} Recording microphone only.`);
});
window.tnt.onPrefs?.((next) => {
  if (!next || typeof next !== 'object') return;
  prefs = { ...prefs, ...next };
  renderPrefs();
  loadRemoteOwnerRules();
  if (friendsDialogOpen()) refreshFriendsDialog();
});
voices = newVoiceFilter();
(async () => {
  try {
    prefs = await window.tnt.getPrefs();
  } catch {
    // Defaults are fine.
  }
  renderPrefs();
  applyLogin(await window.tnt.getAccount());
  applyLibrary(await window.tnt.getLibrary());
  applyDevices(await window.tnt.getDevices());
  applyUpdateStatus(await window.tnt.getUpdateStatus());
  applyAccounts(await window.tnt.getAiStatus());
  renderStorageHostStatus(await window.tnt.storageHostStatus().catch(() => storageHostStatus));
  loadRemoteOwnerRules();
  try {
    startupFile = await window.tnt.getStartupFile();
  } catch (err) {
    showNotice(`Couldn't open the startup file: ${err.message}`);
  }
  applyStatus(await window.tnt.getStatus());
  refreshAudioDevices();
})();
