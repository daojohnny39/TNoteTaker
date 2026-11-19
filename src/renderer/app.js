'use strict';

// Live transcription loop.
//
// Audio arrives in 100 ms frames at 16 kHz. The frames since the last finished
// stretch of speech form the "open utterance". While someone talks, the open
// utterance is re-transcribed about once a second and shown in grey (a preview).
// When the speaker pauses, or the utterance reaches 15 s, it gets a final pass,
// the text turns solid, and that audio is dropped. Whisper never sees more than
// ~15 s at once, so each pass stays fast.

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
const NEW_PARAGRAPH_GAP = 4; // seconds of silence that start a new paragraph
const PARAGRAPH_CHARS = 700; // or the first sentence end past this length

// Runs on the audio thread: collects samples into 100 ms frames.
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
registerProcessor('frame-collector', FrameCollector);
`;

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

function cleanText(text) {
  return text
    .replace(/\[[^\]]*\]/g, ' ') // [BLANK_AUDIO], [Music]
    .replace(/\([^)]*\b(?:music|applause|laugh\w*|silence|noise|inaudible|cough\w*)\b[^)]*\)/gi, ' ')
    .replace(/\s+/g, ' ')
    .trim();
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

  async startMic(deviceId) {
    await this.ensureContext();
    this.stream = await navigator.mediaDevices.getUserMedia({
      audio: {
        deviceId: deviceId ? { exact: deviceId } : undefined,
        channelCount: 1,
        echoCancellation: false,
        noiseSuppression: true,
        autoGainControl: true,
      },
    });
    this.source = this.ctx.createMediaStreamSource(this.stream);
    this.source.connect(this.collector);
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

  stop() {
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
    this.history = ''; // finished text, used as the prompt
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

  // The timeline and prompt context, so an undone Clear picks up where it left off.
  // Only meaningful while idle, when no audio is buffered.
  snapshot() {
    return { droppedFrames: this.droppedFrames, coveredFrames: this.coveredFrames, history: this.history };
  }

  restore({ droppedFrames, coveredFrames, history }) {
    this.reset();
    Object.assign(this, { droppedFrames, coveredFrames, history });
  }

  push(frame) {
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
        if (speechFrames >= MIN_SPEECH_FRAMES) await this.finish(n);
        this.drop(this.frames);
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

      const sincePreview = n - (this.preview ? this.preview.frames : 0);
      if (n >= MIN_PREVIEW_FRAMES && sincePreview >= PREVIEW_EVERY && this.countSpeech(n - sincePreview, n) > 0) {
        const text = await this.transcribe(n, false);
        this.preview = { frames: n, text };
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
    // Reuse the latest preview if it heard every word before the cut and none after it.
    const text = p && p.frames > lastSpeech && this.countSpeech(cut, p.frames) === 0
      ? p.text
      : await this.transcribe(cut, true);
    this.drop(cut);

    const clean = cleanText(text);
    if (clean) {
      this.history = `${this.history} ${clean}`.slice(-1000);
      this.transcript.commit(clean, start, end);
    }
    this.transcript.showPreview('', start);
  }

  async transcribe(frames, final) {
    const audio = this.samples.subarray(0, frames * FRAME);
    const pcm = new Int16Array(audio.length);
    for (let i = 0; i < audio.length; i++) pcm[i] = Math.max(-1, Math.min(1, audio[i])) * 0x7fff;

    let prompt = this.history.slice(-PROMPT_CHARS);
    if (prompt.length === PROMPT_CHARS) prompt = prompt.slice(prompt.indexOf(' ') + 1);

    const { text, ms } = await window.tnt.transcribe(pcm, prompt, final);
    this.coveredFrames = this.droppedFrames + frames;
    this.transcript.passStats(ms, frames / FRAMES_PER_SECOND);
    return text;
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
    let best = n - 2;
    let bestLevel = Infinity;
    for (let i = Math.max(1, n - CUT_SEARCH); i < n - 1; i++) {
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
// Transcript view.

const $ = (id) => document.getElementById(id);
const scroller = $('transcript');
const doc = $('doc');

// Within this distance of the bottom, new text keeps the view scrolled to the end.
const isPinned = () => scroller.scrollHeight - scroller.scrollTop - scroller.clientHeight < 80;

const transcript = {
  paragraphs: [], // { textEl, text, time }
  placedStart: null, // utterance start the current paragraph choice was made for
  lastEnd: -Infinity, // end of the last finished utterance, in seconds
  startedAt: null, // when the first paragraph appeared; names saved files
  source: '', // recording the transcript came from, if any
  previewEl: document.createElement('span'),

  get hasText() {
    return this.paragraphs.some((p) => p.text);
  },

  // Pick the paragraph for the utterance that began at `start` (seconds).
  place(start) {
    if (this.placedStart === start) return;
    this.placedStart = start;
    const current = this.paragraphs.at(-1);
    const longEnough = current && current.text.length >= PARAGRAPH_CHARS && /[.?!]["')]?$/.test(current.text);
    if (!current || start - this.lastEnd >= NEW_PARAGRAPH_GAP || longEnough) this.newParagraph(start);
  },

  newParagraph(start) {
    if (!this.paragraphs.length) {
      this.startedAt = new Date();
      this.source = mode === 'file' ? fileName : '';
    }
    $('empty').hidden = true;
    const row = document.createElement('div');
    row.className = 'para';
    const time = document.createElement('span');
    time.className = 'para-time';
    time.textContent = formatTime(start);
    const textEl = document.createElement('p');
    textEl.className = 'para-text';
    row.append(time, textEl);
    doc.append(row);
    this.previewEl.className = 'partial';
    textEl.append(this.previewEl);
    this.paragraphs.push({ textEl, text: '', time: time.textContent });
  },

  withScroll(update) {
    const pinned = isPinned();
    update();
    if (pinned) scroller.scrollTop = scroller.scrollHeight;
  },

  showPreview(text, start) {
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
    if (!current || current.text) return;
    current.textEl.parentElement.remove();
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

  commit(text, start, end) {
    this.withScroll(() => {
      this.place(start);
      const current = this.paragraphs.at(-1);
      const span = document.createElement('span');
      span.textContent = current.text ? ` ${text}` : text;
      // Fades from preview grey to solid as it's committed.
      span.className = 'fresh';
      span.addEventListener('animationend', () => span.removeAttribute('class'), { once: true });
      current.textEl.insertBefore(span, this.previewEl);
      current.text = current.text ? `${current.text} ${text}` : text;
      this.lastEnd = end;
    });
    renderToolbar();
  },

  // Everything clear() throws away, so Undo can put it back.
  snapshot() {
    const { paragraphs, placedStart, lastEnd, startedAt, source } = this;
    return { rows: [...doc.querySelectorAll('.para')], paragraphs, placedStart, lastEnd, startedAt, source };
  },

  restore({ rows, ...state }) {
    for (const row of doc.querySelectorAll('.para')) row.remove();
    doc.append(...rows);
    Object.assign(this, state);
    // The preview span stays inside the newest paragraph; make sure it's back there.
    if (this.paragraphs.length) this.paragraphs.at(-1).textEl.append(this.previewEl);
    $('empty').hidden = this.paragraphs.length > 0;
    renderToolbar();
    renderEmpty();
  },

  clear() {
    for (const row of doc.querySelectorAll('.para')) row.remove();
    this.paragraphs = [];
    this.placedStart = null;
    this.lastEnd = -Infinity;
    this.startedAt = null;
    this.source = '';
    this.previewEl.textContent = '';
    $('empty').hidden = false;
    renderToolbar();
    renderEmpty();
  },

  plainText() {
    return this.paragraphs.filter((p) => p.text).map((p) => `[${p.time}] ${p.text}`).join('\n\n');
  },

  // A file name for Save: the recording's name, or the date and time the lecture began.
  title() {
    if (this.source) return `${this.source.replace(/\.[^.]+$/, '')} transcript`;
    const d = this.startedAt || new Date();
    const pad = (n) => String(n).padStart(2, '0');
    return `Lecture ${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())} ${pad(d.getHours())}.${pad(d.getMinutes())}`;
  },

  passStats(ms, seconds) {
    lastPass = { ms, seconds };
    renderStats();
  },

  failed(err) {
    showNotice(`Transcription stopped: ${err.message}`);
    stopInput();
  },

  idle() {
    refreshControls();
  },
};

// ---------------------------------------------------------------------------
// Controls.

let status = { state: 'starting', message: 'Loading model…' };
let mode = 'idle'; // 'idle' | 'mic' | 'file'
let startingInput = false; // a mic or recording is opening but mode hasn't changed yet
let changingCode = false; // an update or branch switch was confirmed; the app restarts after it
let fileName = '';
let level = 0;
let startupFile = null;
let lastPass = null; // { ms, seconds } of the latest Whisper pass
let prefs = { theme: 'system', showStats: false, micId: '' };

const transcriber = new Transcriber(transcript);
const audio = new AudioInput((frame) => {
  level = transcriber.push(frame);
});

const recordBtn = $('record-btn');
const micSelect = $('mic-select');
const fileInput = $('file-input');
const fileBtn = $('file-btn');
const copyBtn = $('copy-btn');
const saveBtn = $('save-btn');
const clearBtn = $('clear-btn');
const jumpBtn = $('jump-btn');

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
  const canStart = status.state === 'ready' && !codeLocked() && !startingInput;
  const live = mode !== 'idle';
  document.body.dataset.mode = mode;

  recordBtn.disabled = !live && !canStart;
  $('record-label').textContent = live ? 'Stop' : 'Record';
  recordBtn.title = live ? 'Stop transcribing' : 'Transcribe from the microphone';
  fileBtn.disabled = !canStart;
  $('drop-text').textContent = canStart ? 'Drop to transcribe' : "Can't transcribe yet";

  $('dock-live').hidden = mode !== 'mic';
  $('dock-file').hidden = mode !== 'file';
  if (mode === 'file') $('file-name').textContent = fileName;
  if (!live) resetWave();

  renderDockStatus();
  renderToolbar();
  renderEmpty();
  renderStats();
  renderUpdate();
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

function renderToolbar() {
  const hasText = transcript.hasText;
  const busy = mode !== 'idle' || transcriber.busy;
  copyBtn.disabled = !hasText;
  saveBtn.disabled = !hasText;
  clearBtn.disabled = !hasText || busy;
  clearBtn.title = hasText && busy ? 'Stop transcribing to clear' : 'Clear transcript';
}

// What the page says before there's any text.
function renderEmpty() {
  if (transcript.paragraphs.length) return;
  let state = status.state;
  let title = 'Ready when the lecture starts';
  let text = 'Press Record, or drop a lecture recording into this window.';
  if (mode !== 'idle') {
    state = 'listening';
    title = mode === 'file' ? `Playing ${fileName}` : 'Listening';
    text = 'Text appears here as soon as someone speaks.';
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

function renderStats() {
  const stats = $('stats');
  stats.hidden = !prefs.showStats;
  $('about-model').textContent = status.model || 'Unknown';
  $('about-backend').textContent =
    status.backend || (status.state === 'error' ? 'Not running' : 'Starting…');
  if (!prefs.showStats) return;
  $('stat-engine').textContent = status.backend ? `${status.model} on ${status.backend}` : status.model || '';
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
  if (next.state === 'error' && mode !== 'idle') stopInput();
  refreshControls();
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
  if (codeLocked() || startingInput) return;
  showNotice('');
  try {
    await opening(() => audio.startMic(micSelect.value));
  } catch (err) {
    showNotice(`Couldn't open the microphone: ${err.message}`);
    return;
  }
  forgetUndo();
  mode = 'mic';
  transcriber.start();
  refreshControls();
  refreshMics();
}

async function startFile(name, data, muted = false) {
  if (codeLocked() || startingInput) return;
  if (mode !== 'idle') stopInput();
  showNotice('');
  try {
    await opening(() => audio.startFile(data, { muted, onEnded: stopInput }));
  } catch (err) {
    showNotice(`Couldn't play ${name}: ${err.message || 'unsupported format'}`);
    return;
  }
  forgetUndo();
  mode = 'file';
  fileName = name;
  transcriber.start();
  refreshControls();
}

function stopInput() {
  audio.stop();
  transcriber.stop();
  mode = 'idle';
  level = 0;
  refreshControls();
}

async function refreshMics() {
  const devices = (await navigator.mediaDevices.enumerateDevices()).filter(
    (d) => d.kind === 'audioinput' && d.deviceId !== 'default' && d.deviceId !== 'communications',
  );
  micSelect.replaceChildren(
    new Option('Default microphone', ''),
    ...devices.map((d, i) => new Option(d.label || `Microphone ${i + 1}`, d.deviceId)),
  );
  // The saved choice comes back when that microphone is plugged in again.
  micSelect.value = devices.some((d) => d.deviceId === prefs.micId) ? prefs.micId : '';
}

function playStartupFile() {
  if (!startupFile || status.state !== 'ready') return;
  const { name, data, muted } = startupFile;
  startupFile = null;
  startFile(name, data.buffer.slice(data.byteOffset, data.byteOffset + data.byteLength), muted);
}

recordBtn.addEventListener('click', () => (mode === 'idle' ? startMic() : stopInput()));
fileBtn.addEventListener('click', () => fileInput.click());

micSelect.addEventListener('change', async () => {
  setPrefs({ micId: micSelect.value });
  if (mode !== 'mic') return;
  audio.stop();
  try {
    await audio.startMic(micSelect.value);
  } catch (err) {
    showNotice(`Couldn't open that microphone: ${err.message}`);
    stopInput();
  }
});

fileInput.addEventListener('change', async () => {
  const file = fileInput.files[0];
  fileInput.value = '';
  if (file) startFile(file.name, await file.arrayBuffer());
});

// ---------------------------------------------------------------------------
// Transcript actions: copy, save, clear (with undo).

let copyTimer = null;
copyBtn.addEventListener('click', async () => {
  try {
    await navigator.clipboard.writeText(transcript.plainText());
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

let undoClear = null; // what Clear removed, while its Undo is still offered

clearBtn.addEventListener('click', (event) => {
  if (clearBtn.disabled) return;
  const saved = { transcript: transcript.snapshot(), transcriber: transcriber.snapshot(), lastPass };
  transcript.clear();
  transcriber.reset();
  lastPass = null;
  renderStats();
  undoClear = saved;
  toast('Transcript cleared', {
    action: 'Undo',
    duration: 8000,
    onAction: () => {
      // Not while a microphone or recording is opening; the toast stays so it can be tried again.
      if (undoClear !== saved || mode !== 'idle' || transcriber.busy || startingInput) return false;
      undoClear = null;
      transcriber.restore(saved.transcriber);
      transcript.restore(saved.transcript);
      lastPass = saved.lastPass;
      renderStats();
      announce('Transcript restored');
      return true;
    },
    onClose: () => {
      if (undoClear === saved) undoClear = null;
    },
    // Clear is now disabled, so a keyboard user's focus moves to Undo instead of getting lost.
    focus: event.detail === 0,
    returnFocus: clearBtn,
  });
});

// New text would land in the restored transcript out of order, so once recording
// has started, Undo is no longer offered.
function forgetUndo() {
  if (undoClear) hideToast();
  undoClear = null;
}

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
  document.body.classList.add('dragging');
});
window.addEventListener('dragleave', (event) => {
  if (!event.relatedTarget) document.body.classList.remove('dragging');
});
window.addEventListener('drop', async (event) => {
  event.preventDefault();
  document.body.classList.remove('dragging');
  const file = event.dataTransfer.files[0];
  if (!file || status.state !== 'ready') return;
  closeSettings();
  startFile(file.name, await file.arrayBuffer());
});

navigator.mediaDevices.addEventListener('devicechange', refreshMics);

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

const plural = (n, word) => `${n} ${word}${n === 1 ? '' : 's'}`;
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
    ? `Version ${version}${branch ? ` on ${branch}` : ''}`
    : 'Version unknown';

  // Background checks run every minute; only a requested check shows "Checking".
  const shown = manualCheck && update.state === 'checking' ? update : settledUpdate;
  const { state, behind, message } = shown;
  let line = '';
  if (state === 'checking') line = 'Checking GitHub…';
  else if (state === 'current') line = Date.now() - checkedAt < 4000 ? 'Up to date. Checked just now.' : 'Up to date.';
  else if (state === 'available') line = `${plural(behind, 'new change')} ready. Click Update available at the top to install.`;
  else if (state === 'installing' || state === 'restarting') line = message;
  else if (state === 'idle') line = 'Not checked yet.';
  else line = message;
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
  transcript.plainText() ? ['Restarting clears the transcript on screen. Save or copy it first if you still need it.'] : [];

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
  if (!settingsOpen()) {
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
  }
  if (section) $(section).scrollIntoView({ block: 'start', behavior: scrollBehavior() });
}

function closeSettings() {
  if (!settingsOpen()) return;
  settings.classList.remove('open');
  scrim.classList.remove('open');
  settings.inert = true;
  $('app').inert = false;
  holdToast('settings', false);
  settingsBtn.setAttribute('aria-expanded', 'false');
  // The element that had focus may have been hidden or disabled meanwhile (e.g. a toast).
  const canReturn = focusBeforeSettings?.isConnected && !focusBeforeSettings.disabled && focusBeforeSettings.checkVisibility();
  const back = canReturn ? focusBeforeSettings : settingsBtn;
  back.focus({ preventScroll: true });
}

async function loadBranches() {
  const request = ++branchesRequest;
  branchInfo = null;
  pickedBranch = null;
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

function branchRow({ name, date, subject, local }, current) {
  const row = document.createElement('label');
  row.className = 'branch';
  const input = document.createElement('input');
  input.type = 'radio';
  input.name = 'branch';
  input.value = name;
  input.checked = name === pickedBranch;
  input.disabled = Boolean(local);
  input.addEventListener('change', () => {
    pickedBranch = name;
    renderSwitch();
  });

  const nameEl = document.createElement('span');
  nameEl.className = 'branch-name';
  nameEl.textContent = name;
  nameEl.title = name;

  const tag = document.createElement('span');
  tag.className = 'branch-tag';
  if (name === current) {
    tag.textContent = 'Current';
    tag.classList.add('current');
  } else if (name === DEFAULT_BRANCH) {
    tag.textContent = 'Default';
  }
  // Only the current branch can be missing from GitHub's list.
  const deleted = local && update.state === 'missing' && update.gone && update.branch === name;
  if (local) {
    tag.textContent = deleted ? 'Current · deleted from GitHub' : 'Current · not on GitHub';
    tag.classList.add('warn');
  }

  const meta = document.createElement('span');
  meta.className = 'branch-meta';
  if (deleted) meta.textContent = `Deleted on GitHub (usually after merging), so no more updates come. Switch to ${DEFAULT_BRANCH}.`;
  else if (local) meta.textContent = 'Only on this computer, so there are no updates to get.';
  else meta.textContent = `${subject} · ${date}`;
  meta.title = meta.textContent;

  row.append(input, nameEl, tag, meta);
  return row;
}

function renderBranches() {
  const note = $('branch-note');
  if (!branchInfo) {
    branchList.replaceChildren();
    note.textContent = 'Loading branches from GitHub…';
    renderSwitch();
    return;
  }
  const { current, branches, message } = branchInfo;
  const rows = [...branches];
  // A branch that was never pushed, or was deleted from GitHub, still shows as current.
  if (current && !rows.some((b) => b.name === current)) rows.unshift({ name: current, local: true });
  branchList.replaceChildren(...rows.map((row) => branchRow(row, current)));

  if (message) note.textContent = message;
  else if (branches.length <= 1) note.textContent = `Only ${DEFAULT_BRANCH} is on GitHub. Push a branch and it shows up here.`;
  else note.textContent = '';
  renderSwitch();
}

function renderSwitch() {
  const target = branchInfo && pickedBranch && pickedBranch !== branchInfo.current ? pickedBranch : null;
  const busy = codeLocked();
  switchBtn.textContent = target ? `Switch to ${target}` : 'Switch';
  switchBtn.disabled = !target || busy || isTranscribing();
  switchBtn.title = target && isTranscribing() ? 'Stop transcribing to switch branches.' : '';
  $('refresh-branches').disabled = !branchInfo || busy;
}

const isMac = /Mac/.test(navigator.platform);
// The macOS window has no title bar; styles.css makes the top bar drag the window.
document.documentElement.classList.toggle('mac', isMac);
settingsBtn.title = `Settings (${isMac ? '⌘,' : 'Ctrl+,'})`;
settingsBtn.addEventListener('click', () => (settingsOpen() ? closeSettings() : openSettings()));
branchBadge.addEventListener('click', () => openSettings('updates-group'));
$('settings-close').addEventListener('click', closeSettings);
scrim.addEventListener('click', closeSettings);
$('refresh-branches').addEventListener('click', loadBranches);
switchBtn.addEventListener('click', () => {
  if (pickedBranch) switchBranch(pickedBranch);
});

window.addEventListener('keydown', (event) => {
  if (event.key === 'Escape' && settingsOpen()) {
    closeSettings();
  } else if (event.key === ',' && (event.metaKey || event.ctrlKey)) {
    event.preventDefault();
    settingsOpen() ? closeSettings() : openSettings();
  }
});

$('notice-close').addEventListener('click', () => showNotice(''));

// ---------------------------------------------------------------------------
// Preferences (stored by the main process, which also applies the theme).

const themeInputs = [...document.querySelectorAll('input[name="theme"]')];
let themeFadeTimer = null;

function renderPrefs() {
  for (const input of themeInputs) input.checked = input.value === prefs.theme;
  $('stats-toggle').checked = prefs.showStats;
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
$('stats-toggle').addEventListener('change', (event) => setPrefs({ showStats: event.target.checked }));

// ---------------------------------------------------------------------------
// Live readouts: level bars, timer, file progress and lag, a few times a second.

const WAVE_BARS = 24;
const waveBars = Array.from({ length: WAVE_BARS }, () => document.createElement('span'));
$('wave').append(...waveBars);
const waveLevels = new Array(WAVE_BARS).fill(0);

function resetWave() {
  waveLevels.fill(0);
  for (const bar of waveBars) bar.style.transform = '';
}

setInterval(() => {
  const shown = Math.min(1, Math.sqrt(level) * 2.2);
  level *= 0.6;
  if (mode === 'mic') {
    waveLevels.push(shown);
    waveLevels.shift();
    waveLevels.forEach((v, i) => (waveBars[i].style.transform = `scaleY(${(0.1 + v * 0.9).toFixed(3)})`));
    $('timer').textContent = formatTime(transcriber.elapsedSeconds);
  } else if (mode === 'file') {
    const position = Math.min(audio.filePosition, audio.fileDuration || 0);
    $('progress-fill').style.transform = `scaleX(${audio.fileDuration ? (position / audio.fileDuration).toFixed(4) : 0})`;
    $('file-time').textContent = `${formatTime(position)} / ${formatTime(audio.fileDuration)}`;
  }
  if (prefs.showStats) {
    const lag = transcriber.lagSeconds();
    $('stat-lag').textContent = mode !== 'idle' || transcriber.busy ? `Text lag ${lag.toFixed(1)} s` : '';
  }
  renderJump();
}, 150);

window.tnt.onStatus(applyStatus);
window.tnt.onUpdateStatus(applyUpdateStatus);
(async () => {
  try {
    prefs = await window.tnt.getPrefs();
  } catch {
    // Defaults are fine.
  }
  renderPrefs();
  applyUpdateStatus(await window.tnt.getUpdateStatus());
  try {
    startupFile = await window.tnt.getStartupFile();
  } catch (err) {
    showNotice(`Couldn't open the startup file: ${err.message}`);
  }
  applyStatus(await window.tnt.getStatus());
  refreshMics();
})();
