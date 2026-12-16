'use strict';

// The copies of TNoteTaker signed in to one account find each other here, so one
// computer can run the speech model for another.
//
// Each copy joins the account's private Realtime channel (devices:<user id>;
// supabase/setup.sql lets only that account in), says through Presence that it's
// open, whether it shares its speech engine and what hardware it has, and passes
// along the few messages that set up a direct WebRTC connection between two
// copies (renderer/remote.js). The audio itself never goes through Supabase.

const crypto = require('node:crypto');
const { spawnSync } = require('node:child_process');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { LINK_VERSION, checkHost } = require('./specs');

const SIGNAL_KINDS = new Set(['offer', 'answer', 'ice', 'bye']);
const MAX_SIGNAL_CHARS = 32 * 1024;
const ID = /^[0-9a-f-]{36}$/;
const SESSION_ID = /^[A-Za-z0-9_-]{8,64}$/;
// A presence update waits this long, so a burst of changes goes out once.
const TRACK_DELAY = 300;
const REJOIN_DELAY = 5000;
// After joining, the list counts once the first Presence snapshot is in, or after this long.
const FIRST_SYNC_WAIT = 5000;

// This computer's id among the account's devices, made once and kept.
function loadDeviceId(dataDir) {
  const file = path.join(dataDir, 'device.json');
  try {
    const { id } = JSON.parse(fs.readFileSync(file, 'utf8'));
    if (ID.test(id)) return id;
  } catch {
    // First run.
  }
  const id = crypto.randomUUID();
  try {
    fs.mkdirSync(dataDir, { recursive: true });
    fs.writeFileSync(file, JSON.stringify({ id }, null, 2));
  } catch (err) {
    console.error(`Couldn't save this computer's id: ${err.message}`);
  }
  return id;
}

// The name people know the computer by ("MacBook Pro", "johnnypc").
function deviceName() {
  if (process.platform === 'darwin') {
    const name = spawnSync('scutil', ['--get', 'ComputerName'], { encoding: 'utf8', timeout: 3000 }).stdout?.trim();
    if (name) return name.slice(0, 80);
  }
  return os.hostname().replace(/\.local$/, '').slice(0, 80) || 'Computer';
}

const text = (value, max) => (typeof value === 'string' ? value.slice(0, max) : '');
const number = (value) => (Number.isFinite(value) && value >= 0 ? value : null);

// Another copy's presence, cleaned up, with whether it can run the model for this one.
function describe(meta) {
  const specs = meta.specs && typeof meta.specs === 'object' ? meta.specs : {};
  const gpu = specs.gpu && typeof specs.gpu === 'object' ? specs.gpu : null;
  const device = {
    id: meta.id,
    name: text(meta.name, 80) || 'Computer',
    platform: text(meta.platform, 20),
    link: meta.link,
    sharing: meta.sharing === true,
    serving: Array.isArray(meta.serving) ? meta.serving.map((name) => text(name, 80)).slice(0, 8) : [],
    claimedServerUrl: text(meta.claimedServerUrl, 300),
    claimedServerName: text(meta.claimedServerName, 80),
    engine: { state: text(meta.engine?.state, 20), backend: text(meta.engine?.backend, 80) },
    specs: {
      cpu: text(specs.cpu, 120),
      ramMB: number(specs.ramMB),
      appleSilicon: specs.appleSilicon === true,
      gpu: gpu && { kind: text(gpu.kind, 20), name: text(gpu.name, 120), vramMB: number(gpu.vramMB) },
    },
  };
  return { ...device, check: checkHost(device) };
}

// `getClient()` is the signed-in Supabase client. `onChange(status)` hears about
// the device list; `onSignal(message)` gets WebRTC messages meant for this computer.
function createDevices({ dataDir, getClient, onChange, onSignal }) {
  const self = { id: loadDeviceId(dataDir), name: deviceName(), platform: process.platform };
  let mine = { sharing: true, engine: { state: 'starting', backend: '' }, specs: null, serving: [] };
  let userId = null;
  let channel = null;
  let joined = false;
  let state = 'offline'; // 'offline' (signed out) | 'connecting' | 'online'
  let message = '';
  let others = [];
  let trackTimer = null;
  let rejoinTimer = null;
  let syncTimer = null;

  const status = () => ({ self: { id: self.id, name: self.name }, state, message, devices: others });
  const emit = () => onChange(status());

  const payload = () => ({ id: self.id, name: self.name, platform: self.platform, link: LINK_VERSION, ...mine, at: Date.now() });

  function readOthers() {
    const latest = new Map();
    for (const metas of Object.values(channel?.presenceState() || {})) {
      for (const meta of metas) {
        if (!ID.test(meta?.id) || meta.id === self.id) continue;
        if ((latest.get(meta.id)?.at || 0) <= (meta.at || 0)) latest.set(meta.id, meta);
      }
    }
    others = [...latest.values()].map(describe).sort((a, b) => a.name.localeCompare(b.name));
  }

  function track() {
    clearTimeout(trackTimer);
    trackTimer = null;
    if (!joined || !channel) return;
    channel.track(payload()).catch((err) => console.error(`Couldn't update this computer's status: ${err.message}`));
  }

  function join() {
    const client = getClient();
    if (!client || !userId) return;
    const ch = client.channel(`devices:${userId}`, {
      config: { private: true, presence: { key: self.id }, broadcast: { self: false } },
    });
    channel = ch;
    joined = false;
    state = 'connecting';
    // Joined but no snapshot yet: the list would look empty, which the window
    // would take as every other computer gone, so it stays 'connecting' until then.
    const online = () => {
      clearTimeout(syncTimer);
      if (channel !== ch || !joined) return;
      state = 'online';
      message = '';
      readOthers();
      emit();
    };
    ch.on('presence', { event: 'sync' }, online);
    ch.on('broadcast', { event: 'signal' }, ({ payload: signal }) => {
      if (channel !== ch || signal?.to !== self.id || !ID.test(signal.from) || !SESSION_ID.test(signal.sid)) return;
      if (!SIGNAL_KINDS.has(signal.kind)) return;
      // Only from a copy that's in the channel's presence, i.e. on this account.
      const from = others.find((d) => d.id === signal.from);
      if (!from) return;
      onSignal({ from: signal.from, fromName: from.name, sid: signal.sid, kind: signal.kind, data: signal.data ?? null });
    });
    // realtime-js rejoins by itself after an error or a dropped connection, and
    // this runs again each time it gets back in.
    ch.subscribe((result, err) => {
      if (channel !== ch) return;
      if (result === 'SUBSCRIBED') {
        joined = true;
        state = 'connecting';
        track();
        clearTimeout(syncTimer);
        syncTimer = setTimeout(online, FIRST_SYNC_WAIT);
      } else if (result === 'CHANNEL_ERROR' || result === 'TIMED_OUT') {
        joined = false;
        state = 'connecting';
        message = err?.message ? `Can’t reach your other computers: ${err.message}` : 'Can’t reach your other computers right now.';
        others = [];
      } else if (result === 'CLOSED') {
        joined = false;
        state = 'connecting';
        others = [];
        clearTimeout(rejoinTimer);
        rejoinTimer = setTimeout(() => {
          if (channel !== ch || !userId) return;
          client.removeChannel(ch);
          join();
        }, REJOIN_DELAY);
      }
      emit();
    });
    emit();
  }

  function start(id) {
    if (userId === id && channel) return;
    stop();
    userId = id;
    join();
  }

  function stop() {
    if (!userId && !channel) return;
    clearTimeout(trackTimer);
    clearTimeout(rejoinTimer);
    clearTimeout(syncTimer);
    const ch = channel;
    channel = null;
    joined = false;
    userId = null;
    others = [];
    state = 'offline';
    message = '';
    if (ch) getClient()?.removeChannel(ch).catch(() => {});
    emit();
  }

  // Changes what this computer tells the others (sharing, engine, specs, serving).
  function update(patch) {
    mine = { ...mine, ...patch };
    if (joined && !trackTimer) trackTimer = setTimeout(track, TRACK_DELAY);
  }

  // Sends a WebRTC message from the window to another of the account's computers.
  async function signal(message) {
    const { to, sid, kind, data } = message || {};
    if (!ID.test(to) || !SESSION_ID.test(sid) || !SIGNAL_KINDS.has(kind)) throw new Error('Invalid message.');
    if (JSON.stringify(data ?? null).length > MAX_SIGNAL_CHARS) throw new Error('Message too long.');
    if (!joined || !channel) throw new Error('Not connected to your other computers.');
    const result = await channel.send({ type: 'broadcast', event: 'signal', payload: { from: self.id, to, sid, kind, data: data ?? null } });
    if (result !== 'ok') throw new Error(`Couldn't reach that computer (${result}).`);
  }

  return { self, status, start, stop, update, signal };
}

module.exports = { createDevices, describe };
