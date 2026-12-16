'use strict';

// Running the speech model on another of the user's computers.
//
// Two copies of TNoteTaker on one account connect directly over WebRTC: the
// handshake goes through the account's Realtime channel (src/devices.js), and
// then audio and text go over an encrypted data channel between the two
// windows, never through a server. RemoteLink is the side that records (it
// sends audio and gets text back); RemoteHost is the side that runs Whisper.
//
// Each pass covers the open utterance, which grows by 0.5 s between previews.
// Sending all of it every time would cost 5–15× the audio itself, so the host
// keeps the utterance and each pass sends only the audio the host doesn't have
// yet: about 32 KB/s while someone talks.
//
// Wire format, on one ordered, reliable channel:
//   audio (binary): Uint32 stream, Uint32 first sample, then 16-bit PCM
//   to the host (JSON): { t: 'hello', v } and
//     { t: 'transcribe', id, stream, from, to, prompt, final } (samples [from, to))
//   back (JSON): { t: 'hello', v }, { t: 'result', id, text, ms, looped } or
//     { t: 'error', id, message, missing } (missing: send the whole utterance again)
//
// Uplink and HostAudio need no DOM or WebRTC, so test/remote.test.js runs them under Node.

(function (root) {
  const SAMPLE_RATE = 16000;
  const LINK_VERSION = 1; // keep in sync with src/specs.js
  const CHUNK_SAMPLES = SAMPLE_RATE * 2; // 64 KB per audio message
  const MAX_HELD = SAMPLE_RATE * 120; // audio a host keeps per link
  const MAX_PASS = SAMPLE_RATE * 60; // matches MAX_CHUNK_SECONDS in main.js
  const MAX_PROMPT = 2000;
  const MAX_TEXT_MESSAGE = 16 * 1024;
  const HEADER_BYTES = 8;
  const CONNECT_TIMEOUT = 20_000;
  // A pass takes 0.1–2 s on a computer that passes the spec check. Much longer
  // means the link is gone.
  const PASS_TIMEOUT = 20_000;
  // How long a dropped connection gets to come back by itself.
  const DISCONNECT_GRACE = 6000;
  const BUFFER_HIGH = 1024 * 1024;
  const ICE_SERVERS = [{ urls: ['stun:stun.l.google.com:19302', 'stun:stun.cloudflare.com:3478'] }];

  // What the host holds of the stream being transcribed, as the recording side
  // sees it, so each pass sends only what's missing.
  class Uplink {
    constructor() {
      this.reset();
    }

    reset() {
      this.stream = null;
      this.start = 0; // first sample the host keeps
      this.end = 0; // sample after the last one it has
    }

    // For a pass over samples [from, from + length) of `stream`: { at, offset },
    // where `offset` is how far into the pass's audio the unsent part begins
    // (length: nothing to send) and `at` is that part's first sample.
    plan(stream, from, length) {
      const to = from + length;
      if (stream !== this.stream || from < this.start || from > this.end) return { at: from, offset: 0 };
      const at = Math.min(this.end, to);
      return { at, offset: at - from };
    }

    // Records that the host now has samples [from, to).
    sent(stream, from, to) {
      if (stream !== this.stream || from < this.start || from > this.end) this.end = to;
      else this.end = Math.max(this.end, to);
      this.stream = stream;
      this.start = from;
    }
  }

  // The host's copy of one link's open utterance.
  class HostAudio {
    constructor(maxHeld = MAX_HELD) {
      this.maxHeld = maxHeld;
      this.stream = null;
      this.start = 0;
      this.length = 0;
      this.data = new Int16Array(SAMPLE_RATE * 20);
    }

    get end() {
      return this.start + this.length;
    }

    // Audio that doesn't follow on from what's held starts over from `at`.
    append(stream, at, pcm) {
      if (stream !== this.stream || at !== this.end) {
        this.stream = stream;
        this.start = at;
        this.length = 0;
      }
      if (this.length + pcm.length > this.data.length) {
        const bigger = new Int16Array(Math.max(this.data.length * 2, this.length + pcm.length));
        bigger.set(this.data.subarray(0, this.length));
        this.data = bigger;
      }
      this.data.set(pcm, this.length);
      this.length += pcm.length;
      if (this.length > this.maxHeld) this.dropTo(this.end - this.maxHeld);
    }

    // Samples [from, to) of `stream`, or null when some of them aren't here.
    // Everything before `from` is dropped: passes only move forward.
    take(stream, from, to) {
      if (stream !== this.stream || from < this.start || to > this.end || to <= from) return null;
      this.dropTo(from);
      return this.data.slice(0, to - from);
    }

    dropTo(sample) {
      const n = sample - this.start;
      if (n <= 0) return;
      this.data.copyWithin(0, n, this.length);
      this.length -= n;
      this.start = sample;
    }
  }

  // One audio message: header, then the samples.
  function packAudio(stream, at, pcm) {
    const buffer = new ArrayBuffer(HEADER_BYTES + pcm.length * 2);
    const view = new DataView(buffer);
    view.setUint32(0, stream, true);
    view.setUint32(4, at, true);
    new Int16Array(buffer, HEADER_BYTES).set(pcm);
    return buffer;
  }

  function unpackAudio(buffer) {
    if (!(buffer instanceof ArrayBuffer) || buffer.byteLength < HEADER_BYTES || (buffer.byteLength - HEADER_BYTES) % 2) return null;
    if (buffer.byteLength > HEADER_BYTES + CHUNK_SAMPLES * 2) return null;
    const view = new DataView(buffer);
    return { stream: view.getUint32(0, true), at: view.getUint32(4, true), pcm: new Int16Array(buffer, HEADER_BYTES) };
  }

  const isCount = (n) => Number.isSafeInteger(n) && n >= 0 && n <= 0xffffffff;

  // Checks a transcribe request from the other side; returns an error or ''.
  function checkRequest(msg) {
    if (!Number.isSafeInteger(msg.id) || !isCount(msg.stream) || !isCount(msg.from) || !isCount(msg.to)) return 'Invalid request.';
    if (msg.to <= msg.from || msg.to - msg.from > MAX_PASS) return 'Invalid audio range.';
    if (typeof msg.prompt !== 'string' || msg.prompt.length > MAX_PROMPT) return 'Invalid prompt.';
    return '';
  }

  const randomId = () => {
    const bytes = crypto.getRandomValues(new Uint8Array(12));
    return Array.from(bytes, (b) => b.toString(16).padStart(2, '0')).join('');
  };

  function parse(text) {
    if (typeof text !== 'string' || text.length > MAX_TEXT_MESSAGE) return null;
    try {
      const msg = JSON.parse(text);
      return msg && typeof msg === 'object' ? msg : null;
    } catch {
      return null;
    }
  }

  // Adds ICE candidates once the other side's description is in, keeping any
  // that arrive before it.
  class Candidates {
    constructor(pc) {
      this.pc = pc;
      this.waiting = [];
    }

    add(candidate) {
      if (!candidate || typeof candidate !== 'object') return;
      if (this.pc.remoteDescription) this.pc.addIceCandidate(candidate).catch(() => {});
      else this.waiting.push(candidate);
    }

    flush() {
      for (const candidate of this.waiting.splice(0)) this.pc.addIceCandidate(candidate).catch(() => {});
    }
  }

  // Waits until the data channel's send buffer drains below BUFFER_HIGH.
  function drained(dc) {
    if (dc.bufferedAmount <= BUFFER_HIGH) return Promise.resolve();
    dc.bufferedAmountLowThreshold = BUFFER_HIGH / 4;
    return new Promise((resolve, reject) => {
      const done = () => {
        dc.removeEventListener('bufferedamountlow', done);
        dc.removeEventListener('close', done);
        dc.readyState === 'open' ? resolve() : reject(new Error('The connection closed.'));
      };
      dc.addEventListener('bufferedamountlow', done);
      dc.addEventListener('close', done);
    });
  }

  // ---------------------------------------------------------------------------
  // The recording side: one link to the computer that runs Whisper.
  // state: 'connecting' → 'connected' → 'closed'; or 'failed', with `message`.

  class RemoteLink {
    // `device` is { id, name }. `signal(kind, data)` reaches the other computer
    // through the account channel. `onState(link)` hears about every change.
    constructor({ device, signal, onState }) {
      this.device = device;
      this.sid = randomId();
      this.signal = (kind, data) => signal({ to: device.id, sid: this.sid, kind, data });
      this.onState = onState;
      this.state = 'connecting';
      this.message = '';
      this.pending = new Map(); // id → { resolve, reject, timer }
      this.nextId = 1;
      this.uplink = new Uplink();
      this.queue = Promise.resolve();
      this.pc = null;
      this.dc = null;
      this.connectTimer = null;
      this.graceTimer = null;
    }

    async connect() {
      const pc = (this.pc = new RTCPeerConnection({ iceServers: ICE_SERVERS }));
      this.candidates = new Candidates(pc);
      const dc = (this.dc = pc.createDataChannel('whisper', { ordered: true }));
      dc.binaryType = 'arraybuffer';
      pc.onicecandidate = ({ candidate }) => {
        if (candidate) this.signal('ice', candidate.toJSON()).catch(() => {});
      };
      pc.onconnectionstatechange = () => this.watchConnection();
      dc.onopen = () => dc.send(JSON.stringify({ t: 'hello', v: LINK_VERSION }));
      dc.onmessage = (event) => this.receive(event.data);
      dc.onclose = () => this.fail(`The connection to ${this.device.name} closed.`);
      this.connectTimer = setTimeout(() => this.fail(`${this.device.name} didn’t answer.`), CONNECT_TIMEOUT);
      try {
        const offer = await pc.createOffer();
        await pc.setLocalDescription(offer);
        await this.signal('offer', { type: offer.type, sdp: offer.sdp });
      } catch (err) {
        this.fail(`Couldn’t reach ${this.device.name}: ${err.message}`);
      }
    }

    watchConnection() {
      const state = this.pc?.connectionState;
      if (state === 'failed') this.fail(`Lost the connection to ${this.device.name}.`);
      else if (state === 'disconnected') {
        clearTimeout(this.graceTimer);
        this.graceTimer = setTimeout(() => {
          if (this.pc?.connectionState === 'disconnected') this.fail(`Lost the connection to ${this.device.name}.`);
        }, DISCONNECT_GRACE);
      }
    }

    // A message from the other computer through the account channel.
    async handleSignal({ kind, data }) {
      if (this.state === 'closed' || this.state === 'failed') return;
      if (kind === 'answer') {
        if (this.pc.signalingState !== 'have-local-offer' || data?.type !== 'answer' || typeof data.sdp !== 'string') return;
        try {
          await this.pc.setRemoteDescription({ type: 'answer', sdp: data.sdp });
          this.candidates.flush();
        } catch (err) {
          this.fail(`Couldn’t connect to ${this.device.name}: ${err.message}`);
        }
      } else if (kind === 'ice') {
        this.candidates.add(data);
      } else if (kind === 'bye') {
        const reason = typeof data?.reason === 'string' ? data.reason.slice(0, 200) : '';
        this.fail(reason ? `${this.device.name}: ${reason}` : `${this.device.name} closed the connection.`, { quiet: true });
      }
    }

    receive(data) {
      const msg = parse(data);
      if (!msg) return;
      if (msg.t === 'hello') {
        if (msg.v !== LINK_VERSION) {
          this.fail(`Update TNoteTaker on ${this.device.name} (or here) so both run the same version.`);
          return;
        }
        clearTimeout(this.connectTimer);
        this.setState('connected');
      } else if ((msg.t === 'result' || msg.t === 'error') && this.pending.has(msg.id)) {
        const request = this.pending.get(msg.id);
        this.pending.delete(msg.id);
        clearTimeout(request.timer);
        request.resolve(msg);
      }
    }

    // One pass over `pcm`, samples [from, from + pcm.length) of `stream`.
    // Passes run one at a time, in order. Resolves to { text, ms, looped } (see loops.js).
    transcribe(request) {
      const run = this.queue.then(() => this.pass(request));
      this.queue = run.catch(() => {});
      return run;
    }

    async pass({ stream, from, pcm, prompt, final }) {
      const started = performance.now();
      for (let attempt = 0; ; attempt++) {
        if (this.state !== 'connected') throw new Error(this.message || `Not connected to ${this.device.name}.`);
        const to = from + pcm.length;
        const { at, offset } = this.uplink.plan(stream, from, pcm.length);
        for (let i = offset; i < pcm.length; i += CHUNK_SAMPLES) {
          await drained(this.dc);
          this.dc.send(packAudio(stream, at + (i - offset), pcm.subarray(i, Math.min(i + CHUNK_SAMPLES, pcm.length))));
        }
        this.uplink.sent(stream, from, to);
        const reply = await this.ask({ t: 'transcribe', stream, from, to, prompt, final: Boolean(final) });
        if (reply.t === 'result') {
          return { text: typeof reply.text === 'string' ? reply.text : '', ms: Math.round(performance.now() - started), looped: reply.looped === true };
        }
        // The host lost the start of the utterance: send all of it again, once.
        if (reply.missing && attempt === 0) {
          this.uplink.reset();
          continue;
        }
        const error = new Error(typeof reply.message === 'string' ? reply.message : 'The other computer couldn’t transcribe that.');
        error.remote = true;
        throw error;
      }
    }

    ask(message) {
      const id = this.nextId++;
      return new Promise((resolve, reject) => {
        const timer = setTimeout(() => {
          this.pending.delete(id);
          reject(new Error(`${this.device.name} stopped answering.`));
          this.fail(`${this.device.name} stopped answering.`);
        }, PASS_TIMEOUT);
        this.pending.set(id, { resolve, reject, timer });
        try {
          this.dc.send(JSON.stringify({ ...message, id }));
        } catch (err) {
          clearTimeout(timer);
          this.pending.delete(id);
          reject(err);
        }
      });
    }

    setState(state) {
      if (this.state === state) return;
      this.state = state;
      this.onState(this);
    }

    // Ends the link and tells the other computer, unless it's the one that ended it.
    close({ quiet = false } = {}) {
      if (this.state === 'closed' || this.state === 'failed') return;
      clearTimeout(this.connectTimer);
      clearTimeout(this.graceTimer);
      for (const request of this.pending.values()) {
        clearTimeout(request.timer);
        request.reject(new Error(this.message || `Disconnected from ${this.device.name}.`));
      }
      this.pending.clear();
      if (!quiet) this.signal('bye', null).catch(() => {});
      if (this.pc) {
        this.pc.onconnectionstatechange = null;
        if (this.dc) this.dc.onclose = null;
        this.pc.close();
      }
    }

    fail(message, options) {
      if (this.state === 'closed' || this.state === 'failed') return;
      this.message = message;
      this.close(options);
      this.setState('failed');
    }

    end() {
      if (this.state === 'closed' || this.state === 'failed') return;
      this.close();
      this.setState('closed');
    }
  }

  // ---------------------------------------------------------------------------
  // The Whisper side: answers links from the account's other computers.

  class RemoteHost {
    // `signal(message)` answers through the account channel. `transcribe(pcm,
    // prompt, final)` runs a pass on this computer. `refusal()` says why this
    // computer can't take passes right now ('' when it can). `onChange()` hears
    // when a link opens or closes.
    constructor({ signal, transcribe, refusal, onChange }) {
      this.signal = signal;
      this.transcribe = transcribe;
      this.refusal = refusal;
      this.onChange = onChange;
      this.peers = new Map(); // `${from}:${sid}` → peer
      this.early = new Map(); // candidates that came before their offer
    }

    // Names of the computers using this one right now.
    serving() {
      return [...new Set([...this.peers.values()].filter((p) => p.open).map((p) => p.name))];
    }

    async handleSignal({ from, fromName, sid, kind, data }) {
      const key = `${from}:${sid}`;
      const reply = (replyKind, replyData) => this.signal({ to: from, sid, kind: replyKind, data: replyData }).catch(() => {});
      if (kind === 'offer') {
        if (this.peers.has(key) || data?.type !== 'offer' || typeof data.sdp !== 'string') return;
        const refusal = this.refusal();
        if (refusal) {
          reply('bye', { reason: refusal });
          return;
        }
        // A computer that reconnects replaces its old link.
        for (const [other, peer] of this.peers) if (peer.from === from) this.drop(other);
        const pc = new RTCPeerConnection({ iceServers: ICE_SERVERS });
        const peer = { key, from, name: fromName || 'Another computer', pc, candidates: new Candidates(pc), audio: new HostAudio(), chain: Promise.resolve(), open: false };
        this.peers.set(key, peer);
        pc.onicecandidate = ({ candidate }) => {
          if (candidate) reply('ice', candidate.toJSON());
        };
        pc.onconnectionstatechange = () => {
          if (pc.connectionState === 'failed' || pc.connectionState === 'closed') this.drop(key);
        };
        pc.ondatachannel = ({ channel }) => this.attach(peer, channel);
        try {
          await pc.setRemoteDescription({ type: 'offer', sdp: data.sdp });
          // Candidates that came while the offer was being applied, or before it.
          peer.candidates.flush();
          for (const candidate of this.early.get(key) || []) peer.candidates.add(candidate);
          this.early.delete(key);
          const answer = await pc.createAnswer();
          await pc.setLocalDescription(answer);
          await reply('answer', { type: answer.type, sdp: answer.sdp });
        } catch {
          this.drop(key);
          reply('bye', { reason: 'Couldn’t set up the connection.' });
        }
      } else if (kind === 'ice') {
        const peer = this.peers.get(key);
        if (peer) peer.candidates.add(data);
        else {
          // The offer may still be on its way. Keep a few, briefly.
          const list = this.early.get(key) || [];
          if (!list.length) setTimeout(() => this.early.delete(key), CONNECT_TIMEOUT);
          if (list.length < 30) list.push(data);
          this.early.set(key, list);
        }
      } else if (kind === 'bye') {
        this.drop(key);
      }
    }

    attach(peer, dc) {
      if (dc.label !== 'whisper' || peer.dc) {
        dc.close();
        return;
      }
      peer.dc = dc;
      dc.binaryType = 'arraybuffer';
      dc.onmessage = (event) => (typeof event.data === 'string' ? this.command(peer, event.data) : this.audio(peer, event.data));
      dc.onclose = () => this.drop(peer.key);
    }

    audio(peer, buffer) {
      const chunk = unpackAudio(buffer);
      if (chunk) peer.audio.append(chunk.stream, chunk.at, chunk.pcm);
    }

    command(peer, text) {
      const msg = parse(text);
      if (!msg) return;
      if (msg.t === 'hello') {
        this.send(peer, { t: 'hello', v: LINK_VERSION });
        if (msg.v === LINK_VERSION && !peer.open) {
          peer.open = true;
          this.onChange();
        }
      } else if (msg.t === 'transcribe' && peer.open) {
        peer.chain = peer.chain.then(() => this.pass(peer, msg));
      }
    }

    async pass(peer, msg) {
      const problem = checkRequest(msg);
      if (problem) {
        if (Number.isSafeInteger(msg.id)) this.send(peer, { t: 'error', id: msg.id, message: problem });
        return;
      }
      const pcm = peer.audio.take(msg.stream, msg.from, msg.to);
      if (!pcm) {
        this.send(peer, { t: 'error', id: msg.id, missing: true, message: 'Part of the audio didn’t arrive.' });
        return;
      }
      const refusal = this.refusal();
      if (refusal) {
        this.send(peer, { t: 'error', id: msg.id, message: refusal });
        return;
      }
      try {
        const { text, ms, looped } = await this.transcribe(pcm, msg.prompt, msg.final === true);
        this.send(peer, { t: 'result', id: msg.id, text, ms, looped: looped === true });
      } catch (err) {
        this.send(peer, { t: 'error', id: msg.id, message: err.message || 'Whisper failed.' });
      }
    }

    send(peer, message) {
      if (peer.dc?.readyState === 'open') peer.dc.send(JSON.stringify(message));
    }

    drop(key) {
      const peer = this.peers.get(key);
      if (!peer) return;
      this.peers.delete(key);
      peer.pc.onconnectionstatechange = null;
      if (peer.dc) peer.dc.onclose = null;
      peer.pc.close();
      if (peer.open) this.onChange();
    }

    // Ends every link, telling each computer why.
    dropAll(reason) {
      for (const [key, peer] of this.peers) {
        this.signal({ to: peer.from, sid: key.slice(peer.from.length + 1), kind: 'bye', data: { reason } }).catch(() => {});
        this.drop(key);
      }
    }
  }

  const api = { RemoteLink, RemoteHost, Uplink, HostAudio, packAudio, unpackAudio, checkRequest, LINK_VERSION, CHUNK_SAMPLES };
  if (typeof module === 'object' && module.exports) module.exports = api;
  else root.Remote = api;
})(typeof globalThis !== 'undefined' ? globalThis : this);
