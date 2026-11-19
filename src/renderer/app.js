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

const transcript = {
  paragraphs: [], // { textEl, text }
  placedStart: null, // utterance start the current paragraph choice was made for
  lastEnd: -Infinity, // end of the last finished utterance, in seconds
  previewEl: document.createElement('span'),

  // Pick the paragraph for the utterance that began at `start` (seconds).
  place(start) {
    if (this.placedStart === start) return;
    this.placedStart = start;
    const current = this.paragraphs.at(-1);
    const longEnough = current && current.text.length >= PARAGRAPH_CHARS && /[.?!]["')]?$/.test(current.text);
    if (!current || start - this.lastEnd >= NEW_PARAGRAPH_GAP || longEnough) this.newParagraph(start);
  },

  newParagraph(start) {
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
    const pinned = scroller.scrollHeight - scroller.scrollTop - scroller.clientHeight < 80;
    update();
    if (pinned) scroller.scrollTop = scroller.scrollHeight;
  },

  showPreview(text, start) {
    this.withScroll(() => {
      if (text) this.place(start);
      const current = this.paragraphs.at(-1);
      this.previewEl.textContent = text && current?.text ? ` ${text}` : text;
    });
  },

  commit(text, start, end) {
    this.withScroll(() => {
      this.place(start);
      const current = this.paragraphs.at(-1);
      const span = document.createElement('span');
      span.textContent = current.text ? ` ${text}` : text;
      current.textEl.insertBefore(span, this.previewEl);
      current.text = current.text ? `${current.text} ${text}` : text;
      this.lastEnd = end;
    });
  },

  clear() {
    for (const row of doc.querySelectorAll('.para')) row.remove();
    this.paragraphs = [];
    this.placedStart = null;
    this.lastEnd = -Infinity;
    this.previewEl.textContent = '';
    $('empty').hidden = false;
  },

  plainText() {
    return this.paragraphs.filter((p) => p.text).map((p) => `[${p.time}] ${p.text}`).join('\n\n');
  },

  passStats(ms, seconds) {
    const speed = (seconds * 1000) / Math.max(ms, 1);
    $('stat-pass').textContent = `Last pass ${(ms / 1000).toFixed(2)} s for ${seconds.toFixed(1)} s of audio (${speed.toFixed(1)}× real time)`;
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

let status = { state: 'starting' };
let mode = 'idle'; // 'idle' | 'mic' | 'file'
let startingInput = false; // a mic or recording is opening but mode hasn't changed yet
let changingCode = false; // an update or branch switch was confirmed; the app restarts after it
let fileName = '';
let level = 0;
let startupFile = null;

const transcriber = new Transcriber(transcript);
const audio = new AudioInput((frame) => {
  level = transcriber.push(frame);
});

const startBtn = $('start-btn');
const micSelect = $('mic-select');
const fileInput = $('file-input');
const fileBtn = $('file-btn');

function showNotice(message, kind = 'error') {
  const notice = $('notice');
  notice.textContent = message;
  notice.dataset.kind = kind;
  notice.hidden = !message;
}

// While new code installs, nothing may start transcribing: the restart would lose it.
const codeLocked = () => changingCode || update.state === 'installing' || update.state === 'restarting';

function refreshControls() {
  const canStart = status.state === 'ready' && !codeLocked() && !startingInput;
  startBtn.disabled = mode === 'idle' && !canStart;
  startBtn.textContent = mode === 'idle' ? 'Start microphone' : 'Stop';
  startBtn.classList.toggle('stop', mode !== 'idle');
  fileInput.disabled = !canStart;
  fileBtn.setAttribute('aria-disabled', String(!canStart));
  $('clear-btn').disabled = mode !== 'idle' || transcriber.busy;
  if (mode === 'idle') $('source').textContent = transcriber.busy ? 'Finishing…' : '';
  renderUpdate();
}

function applyStatus(next) {
  status = next;
  $('status').dataset.state = next.state;
  $('status-text').textContent = next.state === 'ready' ? 'Ready' : next.message;
  $('stat-model').textContent = `Model ${next.model}`;
  $('stat-backend').textContent = next.backend ? `on ${next.backend}` : '';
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
  mode = 'mic';
  $('source').textContent = 'Listening';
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
  const selected = micSelect.value;
  micSelect.replaceChildren(
    new Option('Default microphone', ''),
    ...devices.map((d, i) => new Option(d.label || `Microphone ${i + 1}`, d.deviceId)),
  );
  micSelect.value = devices.some((d) => d.deviceId === selected) ? selected : '';
}

function playStartupFile() {
  if (!startupFile || status.state !== 'ready') return;
  const { name, data, muted } = startupFile;
  startupFile = null;
  startFile(name, data.buffer.slice(data.byteOffset, data.byteOffset + data.byteLength), muted);
}

startBtn.addEventListener('click', () => (mode === 'idle' ? startMic() : stopInput()));

micSelect.addEventListener('change', async () => {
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

$('copy-btn').addEventListener('click', async () => {
  await navigator.clipboard.writeText(transcript.plainText());
  $('copy-btn').textContent = 'Copied';
  setTimeout(() => ($('copy-btn').textContent = 'Copy'), 1200);
});

$('clear-btn').addEventListener('click', () => {
  transcript.clear();
  transcriber.reset();
  $('stat-pass').textContent = 'No passes yet';
});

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
let showUpToDateUntil = 0;
let updateNoticeShown = false;

const plural = (n, word) => `${n} ${word}${n === 1 ? '' : 's'}`;
const isTranscribing = () => mode !== 'idle' || transcriber.busy || startingInput;

// A deleted test branch offers a way back to main from the update button.
const offersMain = ({ state, gone, branch }) => state === 'missing' && gone && branch !== DEFAULT_BRANCH;

function renderUpdate() {
  const { state, version, branch, behind, commits = [], message } = update;
  const transcribing = isTranscribing();
  let label = 'Check for updates';
  let title = message || 'Check GitHub for a newer version';
  const from = branch && branch !== DEFAULT_BRANCH ? `the ${branch} branch` : 'GitHub';

  if (state === 'checking') {
    label = 'Checking…';
  } else if (state === 'installing' || state === 'restarting') {
    label = message;
  } else if (state === 'unavailable') {
    label = 'Updates off';
  } else if (state === 'missing') {
    label = offersMain(update) ? `Switch to ${DEFAULT_BRANCH}` : 'Updates off';
    if (offersMain(update)) title = transcribing ? 'Stop transcribing to switch branches.' : `${message}\nClick to switch back to ${DEFAULT_BRANCH}.`;
  } else if (state === 'current') {
    if (Date.now() < showUpToDateUntil) label = 'Up to date';
    title = `Up to date (${version}). Click to check again.`;
  } else if (state === 'available') {
    label = 'Update available';
    title = transcribing
      ? 'Stop transcribing to update.'
      : [
          `${plural(behind, 'new change')} on ${from}:`,
          ...commits.map((c) => `• ${c.subject}`),
          '',
          'Click to install. It asks before restarting.',
        ].join('\n');
  }

  updateBtn.textContent = label;
  updateBtn.title = title;
  updateBtn.classList.toggle('ready', state === 'available' || offersMain(update));
  updateBtn.disabled =
    state === 'checking' ||
    state === 'installing' ||
    state === 'restarting' ||
    ((state === 'available' || offersMain(update)) && transcribing);
  $('stat-version').textContent = version ? `Version ${version}` : '';

  const testing = Boolean(branch) && branch !== DEFAULT_BRANCH;
  branchBadge.hidden = !testing;
  branchBadge.textContent = testing ? branch : '';
  branchBadge.title = testing ? `Updates come from the ${branch} branch, not ${DEFAULT_BRANCH}. Click to change.` : '';
  renderSwitch();
}

function applyUpdateStatus(next) {
  update = next;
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
  transcript.plainText() ? ['Restarting clears the transcript on screen. Copy it first if you still need it.'] : [];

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

updateBtn.addEventListener('click', async () => {
  if (update.state === 'available') {
    installUpdate();
    return;
  }
  if (offersMain(update)) {
    switchBranch(DEFAULT_BRANCH, `The ${update.branch} branch was deleted from GitHub.`);
    return;
  }
  const result = await window.tnt.checkForUpdates();
  if (result.state === 'current') {
    showUpToDateUntil = Date.now() + 2500;
    renderUpdate();
    setTimeout(renderUpdate, 2600);
  } else if (result.state === 'error' || result.state === 'unavailable' || result.state === 'missing') {
    showNotice(result.message);
  }
});

// ---------------------------------------------------------------------------
// Settings: which GitHub branch this copy follows for updates.

const settings = $('settings');
const settingsBtn = $('settings-btn');
const branchList = $('branch-list');
const switchBtn = $('switch-btn');
let branchInfo = null; // { current, branches, message } from the main process, null while loading
let pickedBranch = null;
let branchesRequest = 0;

const settingsOpen = () => !settings.hidden;

function openSettings() {
  if (settingsOpen()) return;
  settings.hidden = false;
  // The controls and transcript stay live underneath but can't be reached.
  $('controls').inert = true;
  $('transcript').inert = true;
  settingsBtn.setAttribute('aria-pressed', 'true');
  settings.focus();
  loadBranches();
}

function closeSettings() {
  if (!settingsOpen()) return;
  settings.hidden = true;
  $('controls').inert = false;
  $('transcript').inert = false;
  settingsBtn.setAttribute('aria-pressed', 'false');
  settingsBtn.focus();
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

settingsBtn.addEventListener('click', () => (settingsOpen() ? closeSettings() : openSettings()));
branchBadge.addEventListener('click', openSettings);
$('settings-done').addEventListener('click', closeSettings);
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

$('notice').addEventListener('click', () => showNotice(''));

// Level meter, file progress and lag, refreshed a few times a second.
setInterval(() => {
  $('meter-fill').style.width = `${Math.min(100, Math.sqrt(level) * 220)}%`;
  level *= 0.6;
  if (mode === 'file') {
    $('source').textContent = `${fileName} · ${formatTime(audio.filePosition)} / ${formatTime(audio.fileDuration)}`;
  }
  const lag = transcriber.lagSeconds();
  $('stat-lag').textContent = mode !== 'idle' || transcriber.busy ? `Text lag ${lag.toFixed(1)} s` : '';
}, 150);

window.tnt.onStatus(applyStatus);
window.tnt.onUpdateStatus(applyUpdateStatus);
(async () => {
  applyUpdateStatus(await window.tnt.getUpdateStatus());
  try {
    startupFile = await window.tnt.getStartupFile();
  } catch (err) {
    showNotice(`Couldn't open the startup file: ${err.message}`);
  }
  applyStatus(await window.tnt.getStatus());
  refreshMics();
})();
