'use strict';

// Saved lectures. Each lecture's transcript and notes are kept on this computer
// (in the user-data folder, a folder per account) and in the account's
// `lectures` table in Supabase (supabase/setup.sql), so every computer signed in
// to the account has them. A save always lands on this computer first, so
// nothing waits on the network or is lost offline; the upload follows a few
// seconds later. An upload only replaces the copy this computer last saw: if
// another computer changed the lecture since, this computer's version is kept
// as a lecture of its own ("… (this computer's copy)"), so neither is lost.
//
// A lecture's body is whatever app.js saves (transcript, voices and notes) as
// JSON, compressed with Brotli and stored as base64 text. Its size is what it
// takes in the table (title, preview and body, plus a fixed amount per row),
// the same sum the table's trigger makes; the trigger also refuses a save that
// would go over the account's allowance.

const fs = require('node:fs');
const path = require('node:path');
const zlib = require('node:zlib');
const crypto = require('node:crypto');
const { promisify } = require('node:util');

const compress = promisify(zlib.brotliCompress);
const decompress = promisify(zlib.brotliDecompress);

const DEFAULT_QUOTA = 50 * 1024 * 1024; // keep in sync with lecture_quota() in supabase/setup.sql
const ROW_BYTES = 256; // what every row counts for besides its text; the same in setup.sql
const MAX_BODY = 8 * 1024 * 1024; // base64 characters; the table allows the same
const MAX_TITLE = 200;
const MAX_PREVIEW = 300;
const LIST_COLUMNS = 'id,title,started_at,duration,preview,note_count,size,updated_at';
const PAGE = 1000; // rows per request; Supabase returns at most 1000
const UPLOAD_DELAY = 8000; // after a save; a lecture in progress uploads this often at most
const RETRY_DELAYS = [5000, 15_000, 60_000, 300_000];
const UNAVAILABLE_RETRY = 300_000;
const ID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const BROTLI = {
  params: {
    [zlib.constants.BROTLI_PARAM_QUALITY]: 9,
    // A 4 MB window: text repeated far apart (voices keep what was said) still shrinks.
    [zlib.constants.BROTLI_PARAM_LGWIN]: 22,
  },
};

const base64Length = (bytes) => 4 * Math.ceil(bytes / 3);
const hashOf = (text) => crypto.createHash('sha256').update(text).digest('base64').slice(0, 22);
const sizeOf = (title, preview, packedBytes) => ROW_BYTES + Buffer.byteLength(title) + Buffer.byteLength(preview) + base64Length(packedBytes);
// One line of text, without control characters (Postgres refuses \u0000).
const text = (value, max) =>
  typeof value === 'string' ? value.replace(/[\u0000-\u001f\u007f]+/g, ' ').replace(/\s+/g, ' ').trim().slice(0, max) : '';
const number = (value) => (typeof value === 'number' && Number.isFinite(value) && value >= 0 ? value : 0);
const isoDate = (value) => (typeof value === 'string' && Number.isFinite(Date.parse(value)) ? new Date(value).toISOString() : null);

// What a lecture's card needs, from the renderer. null if it isn't a lecture.
function cleanMeta(meta) {
  if (!meta || typeof meta !== 'object' || !ID.test(String(meta.id))) return null;
  return {
    id: String(meta.id).toLowerCase(),
    title: text(meta.title, MAX_TITLE) || 'Untitled lecture',
    startedAt: isoDate(meta.startedAt) || new Date().toISOString(),
    duration: number(meta.duration),
    preview: text(meta.preview, MAX_PREVIEW),
    noteCount: Math.floor(number(meta.noteCount)),
  };
}

function fromRow(row) {
  return {
    id: String(row.id).toLowerCase(),
    title: text(row.title, MAX_TITLE) || 'Untitled lecture',
    startedAt: isoDate(row.started_at) || new Date(0).toISOString(),
    duration: number(row.duration),
    preview: text(row.preview, MAX_PREVIEW),
    noteCount: Math.floor(number(row.note_count)),
    size: Math.floor(number(row.size)),
    serverUpdatedAt: String(row.updated_at || ''),
  };
}

// What went wrong talking to the account, in a word the home screen can act on.
function classify(error) {
  const code = String(error?.code || '');
  const words = `${code} ${error?.message || error || ''} ${error?.details || ''}`;
  if (/TNT_STORAGE_FULL/.test(words)) return 'full';
  if (['PGRST205', 'PGRST202', '42P01', '42883'].includes(code) || /Could not find the (table|function)|relation .* does not exist/i.test(words)) return 'unavailable';
  return /fetch failed|failed to fetch|network|ENOTFOUND|ECONNREFUSED|ECONNRESET|ETIMEDOUT|EAI_AGAIN|timed? ?out|JWT/i.test(words) ? 'offline' : 'error';
}

function writeAtomic(file, data) {
  const temp = `${file}.${process.pid}.tmp`;
  fs.writeFileSync(temp, data);
  fs.renameSync(temp, file);
}

function createLibrary({ dataDir, getClient, onChange, timers = globalThis }) {
  let user = null; // the signed-in account's id
  let folder = null;
  let index = null; // { quota, lectures: { id: meta }, deleted: [id] }
  let sync = { state: 'idle', message: '' };
  let timer = null;
  let timerDue = 0;
  let wantList = false; // the next sync also reads the account's list (not just uploads)
  let running = null; // the sync under way
  let again = false; // another sync was asked for while one ran
  let failures = 0;
  const gone = new Set(); // deleted here this session: a save still on its way is dropped
  const chains = new Map(); // id -> the save under way, so saves land in order
  const written = new Map(); // id -> sequence number of the last body written
  let sequence = 0;

  // --- this computer ---------------------------------------------------------

  const bodyFile = (id) => path.join(folder, `${id}.br`);

  function loadIndex() {
    try {
      const saved = JSON.parse(fs.readFileSync(path.join(folder, 'index.json'), 'utf8'));
      const lectures = {};
      for (const [id, meta] of Object.entries(saved.lectures || {})) {
        const clean = cleanMeta(meta);
        if (!clean || clean.id !== id) continue;
        lectures[id] = {
          ...clean,
          size: Math.floor(number(meta.size)),
          rev: Math.floor(number(meta.rev)),
          dirty: meta.dirty === true,
          onServer: meta.onServer === true,
          hasBody: meta.hasBody === true && fs.existsSync(bodyFile(id)),
          serverUpdatedAt: String(meta.serverUpdatedAt || ''),
          changedAt: Math.floor(number(meta.changedAt)),
          copiedTo: ID.test(String(meta.copiedTo)) ? meta.copiedTo : undefined,
          replaced: meta.replaced === true,
          sent: Array.isArray(meta.sent) ? meta.sent.filter((h) => typeof h === 'string').slice(-5) : [],
          full: meta.full === true,
        };
      }
      return {
        quota: number(saved.quota) || DEFAULT_QUOTA,
        lectures,
        deleted: (Array.isArray(saved.deleted) ? saved.deleted : []).filter((id) => ID.test(id)),
      };
    } catch {
      return { quota: DEFAULT_QUOTA, lectures: {}, deleted: [] };
    }
  }

  function writeIndex() {
    if (!index) return;
    try {
      writeAtomic(path.join(folder, 'index.json'), JSON.stringify(index));
    } catch (err) {
      console.error(`Couldn't save the lecture list: ${err.message}`);
    }
  }

  function dropBody(id) {
    fs.rmSync(bodyFile(id), { force: true });
  }

  // --- what the window sees ----------------------------------------------------

  function status() {
    if (!index) return { ready: false, lectures: [], used: 0, quota: DEFAULT_QUOTA, sync };
    const lectures = Object.values(index.lectures).map((m) => ({
      id: m.id,
      title: m.title,
      startedAt: m.startedAt,
      duration: m.duration,
      preview: m.preview,
      noteCount: m.noteCount,
      size: m.size,
      // Not on the account yet (offline, not set up, or no room).
      local: m.dirty || !m.onServer,
      full: m.full,
      // When another computer's changes last replaced this computer's copy.
      changedAt: m.changedAt || 0,
      // This computer's version went to a lecture of its own (see keepAsCopy()).
      copiedTo: m.copiedTo || null,
    }));
    const used = lectures.reduce((sum, m) => sum + m.size, 0);
    return { ready: true, lectures, used, quota: index.quota, sync };
  }

  const emit = () => onChange?.(status());

  function setSync(state, message = '') {
    if (sync.state === state && sync.message === message) return;
    sync = { state, message };
    emit();
  }

  // --- saving --------------------------------------------------------------------

  // Saves run one after another per lecture, so an older one never lands last.
  function inOrder(id, work) {
    const next = (chains.get(id) || Promise.resolve()).then(work, work);
    chains.set(id, next);
    next.finally(() => chains.get(id) === next && chains.delete(id)).catch(() => {});
    return next;
  }

  function store(clean, packed, seq) {
    const id = clean.id;
    if ((written.get(id) || 0) > seq) return null; // a newer save already landed
    written.set(id, seq);
    writeAtomic(bodyFile(id), packed);
    const before = index.lectures[id];
    const meta = {
      ...clean,
      size: sizeOf(clean.title, clean.preview, packed.length),
      rev: (before?.rev || 0) + 1,
      dirty: true,
      onServer: before?.onServer === true,
      hasBody: true,
      serverUpdatedAt: before?.serverUpdatedAt || '',
      changedAt: before?.changedAt || 0,
      copiedTo: before?.copiedTo,
      replaced: before?.replaced === true,
      sent: before?.sent || [],
      full: false,
    };
    index.lectures[id] = meta;
    writeIndex();
    return meta;
  }

  // Where a save for `clean.id` goes. A lecture whose version here became a
  // copy saves to the copy from then on (until it's opened again from the
  // account). One that another computer changed since the screen here loaded
  // it (merge() replaced it) becomes a copy now, so the screen's older version
  // can't go up over the newer one.
  function route(clean) {
    const original = index.lectures[clean.id];
    if (!original) return clean;
    let copy = index.lectures[original.copiedTo];
    if (!copy && original.replaced) {
      const id = crypto.randomUUID();
      original.copiedTo = id;
      copy = { id, title: copyTitle(clean.title) };
    }
    return copy ? { ...clean, id: copy.id, title: index.lectures[copy.id] ? copy.title : copyTitle(clean.title) } : clean;
  }

  const copyTitle = (title) => `${title} (this computer’s copy)`.slice(0, MAX_TITLE);

  async function save(request) {
    if (!index) return { ok: false, message: 'Sign in to save lectures.' };
    const asked = cleanMeta(request?.meta);
    if (!asked) return { ok: false, message: 'That isn’t a lecture.' };
    const forUser = user;
    const seq = ++sequence;
    return inOrder(asked.id, async () => {
      if (gone.has(asked.id)) return { ok: false, gone: true };
      let packed;
      try {
        packed = await compress(Buffer.from(JSON.stringify(request.data ?? null)), BROTLI);
      } catch (err) {
        return { ok: false, message: err.message };
      }
      if (base64Length(packed.length) > MAX_BODY) return { ok: false, message: 'This lecture is too long to save.' };
      if (user !== forUser || !index || gone.has(asked.id)) return { ok: false, gone: true };
      // Routed only now, so a copy made while this was compressed is followed.
      const clean = route(asked);
      let meta;
      try {
        meta = store(clean, packed, seq);
      } catch (err) {
        return { ok: false, message: `Couldn’t save on this computer: ${err.message}` };
      }
      if (!meta) return { ok: true, id: clean.id, size: index.lectures[clean.id]?.size ?? 0 };
      emit();
      later(UPLOAD_DELAY);
      return { ok: true, id: clean.id, size: meta.size };
    });
  }

  // The window is closing: saved here right away, uploaded next time.
  function saveNow(request) {
    const asked = index ? cleanMeta(request?.meta) : null;
    if (!asked || gone.has(asked.id)) return { ok: false };
    const clean = route(asked);
    try {
      const packed = zlib.brotliCompressSync(Buffer.from(JSON.stringify(request.data ?? null)), BROTLI);
      if (base64Length(packed.length) > MAX_BODY) return { ok: false };
      store(clean, packed, ++sequence);
      return { ok: true };
    } catch (err) {
      console.error(`Couldn't save the lecture: ${err.message}`);
      return { ok: false };
    }
  }

  async function rename(id, title) {
    const meta = index?.lectures[id];
    const clean = text(title, MAX_TITLE);
    if (!meta || !clean) return { ok: false };
    meta.title = clean;
    try {
      if (meta.hasBody) meta.size = sizeOf(clean, meta.preview, fs.statSync(bodyFile(id)).size);
    } catch {
      meta.hasBody = false; // gone from disk: only the card uploads
    }
    meta.rev++;
    meta.dirty = true;
    writeIndex();
    emit();
    later(0);
    return { ok: true };
  }

  function remove(id) {
    if (!index || !ID.test(String(id))) return { ok: false };
    gone.add(id);
    // Deleted from the account too, even if it seems never to have got there:
    // its first upload may be on its way.
    if (!index.deleted.includes(id)) index.deleted.push(id);
    delete index.lectures[id];
    dropBody(id);
    writeIndex();
    emit();
    later(0);
    return { ok: true };
  }

  // A lecture's body: from this computer, or downloaded from the account.
  async function open(id) {
    const meta = index?.lectures[id];
    if (!meta) return { ok: false, message: 'That lecture isn’t here anymore.' };
    const forUser = user;
    let packed = null;
    // Which version the body is, taken with it (a refresh may come while it's read).
    let version = '';
    if (meta.hasBody) {
      try {
        packed = fs.readFileSync(bodyFile(id));
        version = meta.serverUpdatedAt;
      } catch {
        meta.hasBody = false;
      }
    }
    if (!packed) {
      const client = getClient();
      if (!client || !meta.onServer) return { ok: false, message: 'This lecture isn’t on this computer, and your account can’t be reached right now.' };
      const { data, error } = await client.from('lectures').select(`${LIST_COLUMNS},body`).eq('id', id).maybeSingle();
      if (user !== forUser || !index) return { ok: false, message: '' };
      if (error) {
        return {
          ok: false,
          message: classify(error) === 'offline'
            ? 'This lecture isn’t on this computer yet. Check your internet connection and try again.'
            : `Couldn’t download this lecture: ${error.message}`,
        };
      }
      if (!data) {
        delete index.lectures[id];
        writeIndex();
        emit();
        return { ok: false, message: 'This lecture was deleted on another computer.' };
      }
      packed = Buffer.from(String(data.body || ''), 'base64');
      version = String(data.updated_at || '');
      const current = index.lectures[id];
      if (current && !current.dirty) {
        try {
          writeAtomic(bodyFile(id), packed);
          Object.assign(current, fromRow(data), { hasBody: true });
          writeIndex();
          emit();
        } catch {
          // It opens anyway; it's downloaded again next time.
        }
      }
    }
    // The card as it is now, with the body it goes with.
    const card = status().lectures.find((m) => m.id === id) || null;
    try {
      const data = JSON.parse((await decompress(packed)).toString('utf8'));
      // `version` is for adopted(), once it's on screen.
      return { ok: true, meta: card, data, version };
    } catch {
      return { ok: false, message: 'This lecture couldn’t be read. It may be damaged.' };
    }
  }

  // The window has put the lecture on screen as open() gave it (`version`).
  // That's no longer this computer's older version, so its saves stop going to
  // an earlier copy. They go to the lecture again, unless a newer version came
  // meanwhile: then they still become a (new) copy.
  function adopted(id, version) {
    const meta = index?.lectures[id];
    if (!meta || (!meta.copiedTo && !meta.replaced)) return { ok: false };
    const newest = meta.serverUpdatedAt === String(version || '');
    delete meta.copiedTo;
    if (newest) meta.replaced = false;
    writeIndex();
    emit();
    return { ok: newest };
  }

  // --- the account -----------------------------------------------------------------

  // A sync in `delay` ms, or sooner if one is already due; never later, so a
  // lecture that keeps changing still uploads. `list` also reads the account's
  // list for changes made elsewhere (a few KB a time; uploads after each save
  // skip it, since Supabase counts what's downloaded).
  function later(delay, { list = false } = {}) {
    if (!index) return;
    if (list) wantList = true;
    const due = Date.now() + delay;
    if (timer && timerDue <= due) return;
    timers.clearTimeout(timer);
    timerDue = due;
    timer = timers.setTimeout(kick, delay);
  }

  function kick() {
    timer = null;
    if (running) {
      again = true;
      return;
    }
    running = runSync().finally(() => {
      running = null;
      if (again) {
        again = false;
        kick();
      }
    });
  }

  async function listAll(client) {
    const rows = [];
    for (let from = 0; ; from += PAGE) {
      const { data, error } = await client.from('lectures').select(LIST_COLUMNS).order('started_at', { ascending: false }).order('id').range(from, from + PAGE - 1);
      if (error) throw error;
      rows.push(...data);
      if (data.length < PAGE) return rows;
    }
  }

  // The account's list, folded into this computer's.
  function merge(rows) {
    const seen = new Set();
    for (const row of rows) {
      if (!ID.test(String(row.id))) continue;
      const remote = fromRow(row);
      seen.add(remote.id);
      if (gone.has(remote.id) || index.deleted.includes(remote.id)) continue;
      const local = index.lectures[remote.id];
      if (!local) {
        index.lectures[remote.id] = { ...remote, rev: 0, dirty: false, onServer: true, hasBody: false, changedAt: 0, full: false };
        continue;
      }
      local.onServer = true;
      // Changes made here win; they upload next.
      if (local.dirty || local.serverUpdatedAt === remote.serverUpdatedAt) continue;
      // Changed on another computer since this one last saw it. A screen here
      // may still show the old version; its saves become a copy (route()).
      Object.assign(local, remote, { hasBody: false, changedAt: Date.now(), replaced: true, sent: [] });
      dropBody(remote.id);
    }
    for (const [id, local] of Object.entries(index.lectures)) {
      if (seen.has(id) || !local.onServer) continue;
      if (local.dirty) {
        // Deleted on another computer, but changed here since: it goes back up.
        local.onServer = false;
      } else {
        delete index.lectures[id];
        dropBody(id);
      }
    }
  }

  // This computer's version of a lecture that another computer changed since
  // this one last saw it: kept as a lecture of its own, and the account's
  // version is downloaded when it's next opened.
  function keepAsCopy(id) {
    const meta = index.lectures[id];
    const copyId = crypto.randomUUID();
    const title = copyTitle(meta.title);
    fs.renameSync(bodyFile(id), bodyFile(copyId));
    index.lectures[copyId] = {
      ...meta,
      id: copyId,
      title,
      size: sizeOf(title, meta.preview, fs.statSync(bodyFile(copyId)).size),
      dirty: true,
      onServer: false,
      serverUpdatedAt: '',
      changedAt: 0,
      copiedTo: undefined,
      replaced: false,
      sent: [],
      full: false,
    };
    Object.assign(meta, { dirty: false, hasBody: false, copiedTo: copyId, changedAt: Date.now(), sent: [] });
    writeIndex();
    emit();
    later(0, { list: true });
  }

  async function upload(client, id) {
    const meta = index.lectures[id];
    const rev = meta.rev;
    const row = {
      id,
      title: meta.title,
      started_at: meta.startedAt,
      duration: meta.duration,
      preview: meta.preview,
      note_count: meta.noteCount,
    };
    // Over the account's copy only if it's still the one this computer last saw.
    const guarded = meta.hasBody && meta.onServer && Boolean(meta.serverUpdatedAt);
    let request;
    if (guarded) {
      row.body = fs.readFileSync(bodyFile(id)).toString('base64');
      // What was sent, in case the reply is lost but the update went through.
      meta.sent = [...(meta.sent || []), hashOf(row.body)].slice(-5);
      writeIndex();
      request = client.from('lectures').update(row).eq('id', id).eq('updated_at', meta.serverUpdatedAt);
    } else if (meta.hasBody) {
      row.body = fs.readFileSync(bodyFile(id)).toString('base64');
      request = client.from('lectures').upsert(row, { onConflict: 'id' });
    } else {
      // Renamed without its body on this computer: only the card changes.
      request = client.from('lectures').update(row).eq('id', id);
    }
    const { data, error } = await request.select('size,updated_at');
    const current = index?.lectures[id];
    if (!current) return 'ok'; // deleted meanwhile
    if (guarded && !error && !data?.length && current.rev === rev && current.hasBody) {
      // Not the copy this computer last saw: changed on another computer, or
      // deleted there, or an earlier upload from here went through unanswered.
      const { data: still, error: lookup } = await client.from('lectures').select('body,updated_at').eq('id', id).maybeSingle();
      if (lookup) throw lookup;
      if (!index?.lectures[id]) return 'ok';
      if (still && current.sent?.includes(hashOf(String(still.body || '')))) {
        current.serverUpdatedAt = String(still.updated_at || '');
        return upload(client, id);
      }
      if (still) {
        keepAsCopy(id);
        return 'ok';
      }
      // Deleted there, but changed here since: it goes back up as it is here.
      current.onServer = false;
      current.serverUpdatedAt = '';
      return upload(client, id);
    }
    if (error) {
      if (classify(error) !== 'full') throw error;
      current.full = true;
      writeIndex();
      emit();
      return 'full';
    }
    const saved = data?.[0];
    if (saved) {
      current.onServer = true;
      current.sent = [];
      current.serverUpdatedAt = String(saved.updated_at || '');
      if (current.rev === rev) current.size = Math.floor(number(saved.size)) || current.size;
    }
    current.full = false;
    if (current.rev === rev) current.dirty = false;
    writeIndex();
    emit();
    return 'ok';
  }

  async function runSync() {
    const client = getClient();
    const forUser = user;
    if (!index || !forUser) return;
    if (!client) {
      setSync('unavailable');
      return;
    }
    const list = wantList || sync.state !== 'synced';
    wantList = false;
    // A problem stays on show while it's tried again, until it's gone.
    if (['idle', 'synced'].includes(sync.state)) setSync('syncing');
    try {
      // Deletes first: they make room.
      for (const id of [...index.deleted]) {
        const { error } = await client.from('lectures').delete().eq('id', id);
        if (error) throw error;
        if (user !== forUser) return;
        index.deleted = index.deleted.filter((x) => x !== id);
        writeIndex();
      }
      if (list) {
        const [rows, quota] = await Promise.all([listAll(client), client.rpc('lecture_quota')]);
        if (quota.error) throw quota.error;
        if (user !== forUser) return;
        index.quota = number(Number(quota.data)) || DEFAULT_QUOTA;
        merge(rows);
        writeIndex();
        emit();
      }
      let full = false;
      let problem = null;
      const waiting = Object.values(index.lectures)
        .filter((m) => (m.dirty || !m.onServer) && (m.hasBody || m.onServer))
        .sort((a, b) => a.startedAt.localeCompare(b.startedAt));
      for (const meta of waiting) {
        if (!index.lectures[meta.id]) continue;
        try {
          if ((await upload(client, meta.id)) === 'full') full = true;
        } catch (err) {
          // One lecture the account refuses doesn't hold up the others.
          if (classify(err) !== 'error') throw err;
          problem = err;
        }
        if (user !== forUser) return;
      }
      if (problem) throw problem;
      failures = 0;
      setSync(full ? 'full' : 'synced');
    } catch (err) {
      if (user !== forUser || !index) return;
      const kind = classify(err);
      setSync(kind, kind === 'error' ? String(err?.message || err) : '');
      if (kind === 'unavailable') later(UNAVAILABLE_RETRY, { list: true });
      else if (kind !== 'full') later(RETRY_DELAYS[Math.min(failures++, RETRY_DELAYS.length - 1)], { list: true });
    }
  }

  // --- signing in and out ------------------------------------------------------------

  function start(userId) {
    if (!ID.test(String(userId)) || user === userId) return;
    stop();
    user = userId;
    folder = path.join(dataDir, String(userId).toLowerCase());
    fs.mkdirSync(folder, { recursive: true });
    index = loadIndex();
    sync = { state: 'idle', message: '' };
    emit();
    later(0, { list: true });
  }

  function stop() {
    timers.clearTimeout(timer);
    timer = null;
    wantList = false;
    user = null;
    folder = null;
    index = null;
    failures = 0;
    gone.clear();
    sync = { state: 'idle', message: '' };
    emit();
  }

  // The home screen opened, or the window came back: check the account for changes.
  function refresh() {
    later(0, { list: true });
  }

  return { start, stop, status, save, saveNow, rename, remove, open, adopted, refresh };
}

module.exports = { createLibrary, cleanMeta, classify, sizeOf, DEFAULT_QUOTA };
