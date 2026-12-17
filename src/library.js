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
//
// The account's classes sync the same way, in the `classes` table: changes
// land here first and upload next, and the last one uploaded wins. A lecture's
// class is its card's `classId`, set when it's first saved (the class it was
// started in) and changed only by move(), never by a save. A move uploads only
// the lecture's class_id, so it can't write over (or make a copy of) a version
// another computer saved meanwhile. Deleting a class leaves its lectures'
// classId as it was; the window shows a lecture whose class is gone under
// "Not in a class" (see supabase/setup.sql for why). On an account whose
// database doesn't have the classes yet (setup.sql not run since), lectures
// still sync; classes and moves wait on this computer until it does.
//
// A class is shared through the account (supabase/setup.sql, "Shared classes"):
// everyone in it keeps the class in their own account, their lectures in it
// stay theirs, and the account lets the others read them. Nothing goes to
// anyone's computer or server. Which classes are shared, and the classmates'
// lectures, are read with the list. A class shared on a storage server before
// that (shareUrl, storageForClass()) keeps syncing there, in syncExternalStorage().

const fs = require('node:fs');
const path = require('node:path');
const zlib = require('node:zlib');
const crypto = require('node:crypto');
const {
  createRemoteStore,
  createClassToken,
  verifyClassToken,
  encodeClassInvite,
  decodeClassInvite,
  probeCertificate,
} = require('./storage.js');
const { promisify } = require('node:util');

const compress = promisify(zlib.brotliCompress);
const decompress = promisify(zlib.brotliDecompress);

const DEFAULT_QUOTA = 50 * 1024 * 1024; // keep in sync with lecture_quota() in supabase/setup.sql
const ROW_BYTES = 256; // what every row counts for besides its text; the same in setup.sql
const MAX_BODY = 8 * 1024 * 1024; // base64 characters; the table allows the same
const MAX_TITLE = 200;
const MAX_PREVIEW = 300;
const MAX_CLASS_NAME = 60; // the table allows the same
// A classmate's lecture, unpacked, at most (the app saves up to 50M characters).
const MAX_SHARED_TEXT = 200 * 1024 * 1024;
const MAX_CLASSES = 100; // per account; the table allows more, for computers racing to add one
const LIST_COLUMNS = 'id,title,started_at,duration,preview,note_count,size,updated_at,class_id';
// The same, on an account whose database has no class_id yet.
const OLD_LIST_COLUMNS = LIST_COLUMNS.replace(',class_id', '');
const CLASS_COLUMNS = 'id,name,color,created_at,updated_at,hidden,shared_on_server';
// A swatch's name (renderer/library-core.js has the list). Any short word is
// kept, so a color added later survives a computer that doesn't know it yet.
const COLOR = /^[a-z]{1,20}$/;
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
// A class's id, or null for none.
const classIdOf = (value) => (ID.test(String(value)) ? String(value).toLowerCase() : null);
const colorOf = (value) => (typeof value === 'string' && COLOR.test(value) ? value : 'indigo');

// What a lecture's card needs, from the renderer. null if it isn't a lecture.
function cleanMeta(meta) {
  if (!meta || typeof meta !== 'object' || !ID.test(String(meta.id))) return null;
  const out = {
    id: String(meta.id).toLowerCase(),
    title: text(meta.title, MAX_TITLE) || 'Untitled lecture',
    startedAt: isoDate(meta.startedAt) || new Date().toISOString(),
    duration: number(meta.duration),
    preview: text(meta.preview, MAX_PREVIEW),
    noteCount: Math.floor(number(meta.noteCount)),
    classId: classIdOf(meta.classId),
  };
  if (Number.isFinite(Number(meta.wordCount))) out.wordCount = Math.floor(number(meta.wordCount));
  if (typeof meta.sessionKey === 'string' && meta.sessionKey.trim()) {
    out.sessionKey = text(meta.sessionKey, 80);
  }
  return out;
}

// A row from the account. Without a class_id column (setup.sql not run since
// classes), it has no classId, so merging it leaves this computer's as it is.
function fromRow(row) {
  const meta = {
    id: String(row.id).toLowerCase(),
    title: text(row.title, MAX_TITLE) || 'Untitled lecture',
    startedAt: isoDate(row.started_at) || new Date(0).toISOString(),
    duration: number(row.duration),
    preview: text(row.preview, MAX_PREVIEW),
    noteCount: Math.floor(number(row.note_count)),
    size: Math.floor(number(row.size)),
    serverUpdatedAt: String(row.updated_at || ''),
  };
  if ('class_id' in row) meta.classId = classIdOf(row.class_id);
  return meta;
}

// A class from the renderer: null if it isn't one.
function cleanClass(info) {
  if (!info || typeof info !== 'object' || !ID.test(String(info.id))) return null;
  const name = text(info.name, MAX_CLASS_NAME);
  if (!name) return null;
  return {
    id: String(info.id).toLowerCase(),
    name,
    color: colorOf(info.color),
    createdAt: isoDate(info.createdAt) || new Date().toISOString(),
    hidden: Boolean(info.hidden),
  };
}

function classFromRow(row) {
  return {
    id: String(row.id).toLowerCase(),
    name: text(row.name, MAX_CLASS_NAME) || 'Untitled class',
    color: colorOf(row.color),
    createdAt: isoDate(row.created_at) || new Date(0).toISOString(),
    hidden: row.hidden === true,
    sharedOnServer: row.shared_on_server === true,
    serverUpdatedAt: String(row.updated_at || ''),
  };
}

// Shared on a storage server from this computer (not through the account).
const sharedOnServerHere = (cls) => Boolean(cls?.shareId && cls.shareVia !== 'account');

// What went wrong talking to the account, in a word the home screen can act on.
function classify(error) {
  const code = String(error?.code || '');
  const words = `${code} ${error?.message || error || ''} ${error?.details || ''}`;
  if (/TNT_STORAGE_FULL/.test(words)) return 'full';
  // A table, column or function setup.sql makes isn't there: it hasn't been run.
  if (['PGRST205', 'PGRST204', 'PGRST202', '42P01', '42703', '42883'].includes(code) || /Could not find the (table|function|'[^']*' column)|(relation|column) .* does not exist/i.test(words)) return 'unavailable';
  return /fetch failed|failed to fetch|network|ENOTFOUND|ECONNREFUSED|ECONNRESET|ETIMEDOUT|EAI_AGAIN|timed? ?out|JWT/i.test(words) ? 'offline' : 'error';
}

function writeAtomic(file, data) {
  const temp = `${file}.${process.pid}.tmp`;
  fs.writeFileSync(temp, data);
  fs.renameSync(temp, file);
}

function createLibrary({
  dataDir,
  getClient,
  getStorage = null,
  getAuthor = null,
  getHostInfo = null,
  getWriterKeys = null,
  getPinFor = null,
  // Secrets of servers this app ran and doesn't any more: classes shared on
  // them stop being shared (start()).
  getRetiredSecrets = null,
  onChange,
  timers = globalThis,
}) {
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
  // Whether the account's database has the classes (setup.sql run since they
  // came). Found out again each time the list is read.
  let classesOk = true;
  const gone = new Set(); // deleted here this session: a save still on its way is dropped
  const chains = new Map(); // id -> the save under way, so saves land in order
  const written = new Map(); // id -> sequence number of the last body written
  let sequence = 0;

  // --- this computer ---------------------------------------------------------

  const bodyFile = (id) => path.join(folder, `${id}.br`);
  const sharedBodyFile = (id) => path.join(folder, `shared-${id}.br`);
  // Classes shared or joined through the account on this computer, and when: a
  // list asked for before then doesn't say they aren't.
  const sharedHere = new Map();

  const isMe = (id) => Boolean(user) && String(id || '').toLowerCase() === String(user).toLowerCase();
  // This account's lectures were last opened by a version from before classes
  // went through the account (loadIndex), until start() is done with it.
  let upgrading = false;

  function authorInfo() {
    const info = typeof getAuthor === 'function' ? getAuthor() : null;
    return {
      id: user || '',
      name: text(info?.name || '', 80) || 'You',
    };
  }

  function storageForClass(cls) {
    // (A class shared through the account has no storage: see syncAccountShares().)
    if (!cls?.shareId || cls.shareVia === 'account') return null;
    const configured = typeof getStorage === 'function' ? getStorage() : null;
    if (cls.shareUrl && cls.shareToken) {
      const origin = String(cls.shareUrl).replace(/\/+$/, '');
      // Your own class on your own server goes with your key. Anyone else's class
      // only ever gets their invite, even if the invite points at your server.
      const mine = !cls.shareOwnerId || cls.shareOwnerId === user;
      if (mine && configured?.kind === 'remote' && configured.origin === origin) return configured;
      // A key of its own for each class, made from the account's: a server only ever
      // sees the one for its class, so it can't use it for the account's lectures elsewhere.
      const secrets = typeof getWriterKeys === 'function' ? getWriterKeys() || [] : [];
      const writerKey = secrets.map((secret) => crypto.createHmac('sha256', secret).update(`tnt-writer:${cls.shareId}`).digest('base64url'));
      // The invite's fingerprint, else one the user trusted for that address.
      const pin = cls.sharePin || (typeof getPinFor === 'function' ? getPinFor(origin, cls) || '' : '');
      return Object.assign(createRemoteStore(origin, { token: cls.shareToken, writerKey, pin }), { byInvite: true });
    }
    return configured || null;
  }

  // Takes this account's lecture off a shared class's storage. Queued in the index,
  // so a delete made offline (or before a restart) still happens on a later sync.
  function unshare(meta, cls) {
    if (!meta || !cls?.shareId) return;
    // Through the account, there's no copy: its class alone says who sees it.
    if (cls.shareVia === 'account') {
      delete meta.sharedRev;
      delete meta.sharedClassId;
      return;
    }
    const queue = (index.sharedDeletes || []).filter((d) => !(d.id === meta.id && d.shareId === cls.shareId));
    queue.push({
      id: meta.id,
      shareId: cls.shareId,
      shareUrl: cls.shareUrl || '',
      shareToken: cls.shareToken || '',
      sharePin: cls.sharePin || '',
      shareOwnerId: cls.shareOwnerId || '',
    });
    index.sharedDeletes = queue;
    delete meta.sharedRev;
    delete meta.sharedClassId;
  }

  // This account's lectures that went to a class's shared storage.
  const sharedFrom = (key) => Object.values(index.lectures).filter((m) => m.classId === key || m.sharedClassId === key);

  // Classmates' lectures in a class, off this computer.
  function forgetClassmates(classId) {
    for (const [sid, entry] of Object.entries(index.shared || {})) {
      if (entry.classId !== classId) continue;
      delete index.shared[sid];
      try { fs.unlinkSync(sharedBodyFile(sid)); } catch {}
    }
  }

  // The class isn't shared (here) any more. It stays, with this account's lectures.
  function dropShare(cls) {
    forgetClassmates(cls.id);
    for (const meta of sharedFrom(cls.id)) {
      delete meta.sharedRev;
      delete meta.sharedClassId;
    }
    Object.assign(cls, {
      shareId: '',
      shareVia: '',
      shareCode: '',
      shareName: '',
      shareUrl: '',
      shareToken: '',
      sharePin: '',
      shareNeedsInvite: false,
      shareOwnerId: '',
      shareOwnerName: '',
    });
    sharedHere.delete(cls.id);
  }

  function cleanSharedEntry(id, entry) {
    const clean = cleanMeta(entry);
    if (!clean || clean.id !== id) return null;
    return {
      ...clean,
      size: Math.floor(number(entry.size)),
      wordCount: Math.floor(number(entry.wordCount)),
      authorId: String(entry.authorId || ''),
      authorName: text(entry.authorName || '', 80) || 'Classmate',
      shareId: String(entry.shareId || ''),
      sharedUpdatedAt: String(entry.sharedUpdatedAt || entry.updatedAt || ''),
    };
  }

  function loadIndex() {
    try {
      const saved = JSON.parse(fs.readFileSync(path.join(folder, 'index.json'), 'utf8'));
      const lectures = {};
      for (const [id, meta] of Object.entries(saved.lectures || {})) {
        const clean = cleanMeta(meta);
        if (!clean || clean.id !== id) continue;
        lectures[id] = {
          ...clean,
          wordCount: Math.floor(number(meta.wordCount)),
          size: Math.floor(number(meta.size)),
          rev: Math.floor(number(meta.rev)),
          dirty: meta.dirty === true,
          onServer: meta.onServer === true,
          hasBody: meta.hasBody === true && fs.existsSync(bodyFile(id)),
          serverUpdatedAt: String(meta.serverUpdatedAt || ''),
          changedAt: Math.floor(number(meta.changedAt)),
          copiedTo: ID.test(String(meta.copiedTo)) ? meta.copiedTo : undefined,
          replaced: meta.replaced === true,
          // Moved to another class, and the account doesn't have that yet.
          classDirty: meta.classDirty === true,
          classRev: Math.floor(number(meta.classRev)),
          sent: Array.isArray(meta.sent) ? meta.sent.filter((h) => typeof h === 'string').slice(-5) : [],
          full: meta.full === true,
          // Which version went to the shared class and to the storage backup, so a
          // restart doesn't send everything again.
          sharedRev: Math.floor(number(meta.sharedRev)) || undefined,
          sharedClassId: ID.test(String(meta.sharedClassId)) ? meta.sharedClassId : undefined,
          backedUpRev: Math.floor(number(meta.backedUpRev)) || undefined,
        };
      }
      const classes = {};
      for (const [id, info] of Object.entries(saved.classes || {})) {
        const clean = cleanClass(info);
        if (!clean || clean.id !== id) continue;
        classes[id] = {
          ...clean,
          rev: Math.floor(number(info.rev)),
          dirty: info.dirty === true,
          onServer: info.onServer === true,
          serverUpdatedAt: String(info.serverUpdatedAt || ''),
          shareId: String(info.shareId || ''),
          shareUrl: String(info.shareUrl || ''),
          shareToken: String(info.shareToken || ''),
          // The class server's certificate fingerprint (see tls.js), from the invite.
          sharePin: /^[0-9A-F]{64}$/.test(String(info.sharePin || '')) ? info.sharePin : '',
          // 'account': shared through the account, with no server (shareUrl).
          shareVia: info.shareVia === 'account' ? 'account' : '',
          // Its invite code there (the owner's computers only).
          shareCode: /^[0-9a-f]{32,100}$/.test(String(info.shareCode || '')) ? info.shareCode : '',
          // The owner's name for it, as last seen (see applyShares()).
          shareName: text(info.shareName || '', MAX_CLASS_NAME),
          shareNeedsInvite: info.shareNeedsInvite === true,
          shareOwnerId: String(info.shareOwnerId || ''),
          shareOwnerName: text(info.shareOwnerName || '', 80),
          hidden: Boolean(info.hidden),
          // A name, color or visibility change not yet sent to shared storage.
          classMetaDirty: info.classMetaDirty === true,
          // Shared on a storage server from one of the account's computers (the
          // account's classes.shared_on_server), maybe not this one. Only a computer
          // holding the server link sets it, and only that one clears it
          // (`flagPending`: unlinked here, and the account hasn't heard yet).
          sharedOnServer: info.sharedOnServer === true,
          flagPending: info.flagPending === true,
          // Hidden here from before the account had it (see mergeClasses).
          legacyHidden: info.legacyHidden === true,
          // Hidden or shown here, and the account hasn't heard yet. Only then does
          // `hidden` go up (uploadClass), so a rename never resets it.
          hiddenDirty: info.hiddenDirty === true,
        };
        const cls = classes[id];
        // From before classes went through the account, where whether a class was
        // hidden or on a server stayed on each computer, and the account's first
        // copy says neither: hidden here stays hidden, whatever the account says,
        // so friends never see it (the account's copy is only made hidden, never
        // shown); on a server here goes up with the next upload (uploadClass).
        if (saved.flagsSent !== true) {
          upgrading = true;
          if (cls.hidden) cls.legacyHidden = true;
          cls.sharedOnServer ||= sharedOnServerHere(cls);
        }
      }
      const shared = {};
      for (const [id, entry] of Object.entries(saved.shared || {})) {
        const clean = cleanSharedEntry(id, entry);
        if (clean) shared[id] = clean;
      }
      const ids = (list) => (Array.isArray(list) ? list : []).filter((id) => ID.test(id));
      return {
        quota: number(saved.quota) || DEFAULT_QUOTA,
        lectures,
        deleted: ids(saved.deleted),
        classes,
        deletedClasses: ids(saved.deletedClasses),
        shared,
        preferredPrimary: ids(saved.preferredPrimary),
        sharedDeletes: (Array.isArray(saved.sharedDeletes) ? saved.sharedDeletes : [])
          .filter((d) => d && ID.test(String(d.id)) && typeof d.shareId === 'string' && d.shareId)
          .map((d) => ({
            id: String(d.id).toLowerCase(),
            shareId: String(d.shareId),
            shareUrl: String(d.shareUrl || ''),
            shareToken: String(d.shareToken || ''),
            sharePin: /^[0-9A-F]{64}$/.test(String(d.sharePin || '')) ? d.sharePin : '',
            shareOwnerId: String(d.shareOwnerId || ''),
          })),
        hiddenShared: ids(saved.hiddenShared),
        // Shared classes this computer left, or stopped sharing, that the account
        // hasn't heard of yet ({ shareId, owner }).
        accountLeaves: (Array.isArray(saved.accountLeaves) ? saved.accountLeaves : [])
          .filter((l) => l && ID.test(String(l.shareId)))
          .map((l) => ({ shareId: String(l.shareId).toLowerCase(), owner: l.owner === true })),
        flagsSent: true,
      };
    } catch {
      return {
        quota: DEFAULT_QUOTA,
        lectures: {},
        deleted: [],
        classes: {},
        deletedClasses: [],
        shared: {},
        preferredPrimary: [],
        sharedDeletes: [],
        hiddenShared: [],
        accountLeaves: [],
        flagsSent: true,
      };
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
    if (!index) return { ready: false, lectures: [], classes: [], preferredPrimary: [], classesSynced: true, used: 0, quota: DEFAULT_QUOTA, sync };
    const me = authorInfo();
    const ownLectures = Object.values(index.lectures).map((m) => ({
      id: m.id,
      title: m.title,
      startedAt: m.startedAt,
      duration: m.duration,
      preview: m.preview,
      noteCount: m.noteCount,
      wordCount: m.wordCount || 0,
      sessionKey: m.sessionKey || '',
      // Its class's id, or null. The class may be gone (deleted): then it's in none.
      classId: m.classId || null,
      size: m.size,
      // Not on the account yet (offline, not set up, or no room).
      local: m.dirty || !m.onServer,
      full: m.full,
      // When another computer's changes last replaced this computer's copy.
      changedAt: m.changedAt || 0,
      // This computer's version went to a lecture of its own (see keepAsCopy()).
      copiedTo: m.copiedTo || null,
      authorId: me.id,
      authorName: me.name,
      shared: Boolean(m.classId && index.classes[m.classId]?.shareId),
      readOnly: false,
    }));
    const sharedLectures = Object.values(index.shared || {})
      .filter((m) => !index.lectures[m.id] && index.classes[m.classId]?.shareId)
      .map((m) => ({
        id: m.id,
        title: m.title,
        startedAt: m.startedAt,
        duration: m.duration,
        preview: m.preview,
        noteCount: m.noteCount,
        wordCount: m.wordCount || 0,
        sessionKey: m.sessionKey || '',
        classId: m.classId || null,
        size: m.size || 0,
        local: false,
        full: false,
        changedAt: 0,
        copiedTo: null,
        authorId: m.authorId || '',
        authorName: m.authorName || 'Classmate',
        shared: true,
        readOnly: m.authorId !== me.id,
      }));
    const used = ownLectures.reduce((sum, m) => sum + m.size, 0);
    const lectures = [...ownLectures, ...sharedLectures];
    const classes = Object.values(index.classes).map((c) => ({
      id: c.id,
      name: c.name,
      color: c.color,
      createdAt: c.createdAt,
      local: c.dirty || !c.onServer,
      shareId: c.shareId || '',
      // 'account': shared through the account; else on a server (shareUrl) or a folder.
      shareVia: c.shareVia || '',
      // Shared on a storage server, from this computer or another of the account's.
      sharedOnServer: Boolean(c.sharedOnServer || sharedOnServerHere(c)),
      shareUrl: c.shareUrl || '',
      shareOwnerId: c.shareOwnerId || '',
      shareOwnerName: c.shareOwnerName || '',
      hidden: Boolean(c.hidden),
      // Its server now takes https only, and its certificate couldn't be checked.
      shareNeedsInvite: c.shareNeedsInvite === true,
    }));
    // classesSynced: false while the account's database hasn't got classes, so
    // they (and moves) stay on this computer for now.
    return { ready: true, lectures, classes, preferredPrimary: index.preferredPrimary || [], classesSynced: classesOk, used, quota: index.quota, sync };
  }

  let classesShown = true; // the classesSynced the window last heard
  const emit = () => {
    classesShown = classesOk;
    onChange?.(status());
  };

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
      // The class it was started in; after that, only move() changes it, so a
      // save sent before a move can't put it back.
      classId: before ? before.classId || null : clean.classId,
      wordCount: clean.wordCount ?? before?.wordCount ?? 0,
      sessionKey: clean.sessionKey || before?.sessionKey || '',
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
      classDirty: before?.classDirty === true,
      classRev: before?.classRev || 0,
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

  // Puts lectures in a class (classId null: in none). Each waits for a save of
  // it under way, so a lecture saved for the first time just now moves too.
  async function move(ids, classId) {
    if (!index || !Array.isArray(ids)) return { ok: false };
    const target = classId == null ? null : classIdOf(classId);
    if (classId != null && !target) return { ok: false };
    const forUser = user;
    const moved = [];
    const wanted = [...new Set(ids.map((id) => String(id).toLowerCase()).filter((id) => ID.test(id)))];
    await Promise.all(wanted.map((id) => inOrder(id, () => {
      const meta = user === forUser ? index?.lectures[id] : null;
      if (!meta || gone.has(id)) return;
      moved.push(id);
      if ((meta.classId || null) === target) return;
      // Out of a shared class: its copy there goes too.
      for (const key of new Set([meta.classId, meta.sharedClassId])) {
        const from = key ? index.classes[key] : null;
        if (from?.shareId) unshare(meta, from);
      }
      // Only the class goes up (uploadMove()), not the lecture as this computer has it.
      meta.classId = target;
      meta.classRev = (meta.classRev || 0) + 1;
      meta.classDirty = true;
    })));
    if (user !== forUser || !index) return { ok: false };
    if (moved.length) {
      writeIndex();
      emit();
      later(0);
    }
    return { ok: true, moved };
  }

  // --- classes ---------------------------------------------------------------------

  function addClass(info) {
    if (!index) return { ok: false, message: 'Sign in to make classes.' };
    const clean = cleanClass(info);
    if (!clean) return { ok: false, message: 'A class needs a name.' };
    if (index.classes[clean.id]) return { ok: true, id: clean.id };
    if (Object.keys(index.classes).length >= MAX_CLASSES) {
      return { ok: false, message: `You can have up to ${MAX_CLASSES} classes. Delete one you don’t need first.` };
    }
    index.deletedClasses = index.deletedClasses.filter((x) => x !== clean.id);
    index.classes[clean.id] = { ...clean, rev: 1, dirty: true, onServer: false, serverUpdatedAt: '' };
    writeIndex();
    emit();
    later(0);
    return { ok: true, id: clean.id };
  }

  // Renames a class, changes its color, or toggles hidden visibility ({ name, color, hidden }).
  function changeClass(id, changes) {
    const info = index?.classes[String(id).toLowerCase()];
    if (!info || !changes || typeof changes !== 'object') return { ok: false };
    const name = changes.name === undefined ? info.name : text(changes.name, MAX_CLASS_NAME);
    const color = changes.color === undefined ? info.color : colorOf(changes.color);
    const hidden = changes.hidden === undefined ? Boolean(info.hidden) : Boolean(changes.hidden);
    if (!name) return { ok: false };
    if (name === info.name && color === info.color && hidden === Boolean(info.hidden)) return { ok: true };
    if (hidden !== Boolean(info.hidden)) {
      info.hiddenDirty = true;
      // Your choice now, over one from before the upgrade.
      delete info.legacyHidden;
    }
    Object.assign(info, { name, color, hidden, dirty: true, classMetaDirty: true });
    info.rev++;
    writeIndex();
    emit();
    later(0);
    return { ok: true };
  }

  // Deletes a class. Its lectures stay as they are, in no class now. A class
  // shared through the account goes from its share with it: deleting yours ends
  // the share, and deleting one you joined leaves it (supabase/setup.sql).
  function removeClass(id) {
    const key = String(id).toLowerCase();
    if (!index || !ID.test(key)) return { ok: false };
    if (!index.deletedClasses.includes(key)) index.deletedClasses.push(key);
    forgetClassmates(key);
    sharedHere.delete(key);
    // Its lectures stay, in no class, so they stop being shared too.
    const removed = index.classes[key];
    if (removed?.shareId) for (const meta of sharedFrom(key)) unshare(meta, removed);
    delete index.classes[key];
    writeIndex();
    emit();
    later(0);
    return { ok: true };
  }

  function remove(id) {
    if (!index || !ID.test(String(id))) return { ok: false };
    if (index.shared?.[id] && !index.lectures[id]) {
      // A classmate's lecture: off this computer's list only, and it stays off.
      delete index.shared[id];
      try { fs.unlinkSync(sharedBodyFile(id)); } catch {}
      index.hiddenShared = [...(index.hiddenShared || []).filter((x) => x !== id), id].slice(-1000);
      writeIndex();
      emit();
      return { ok: true };
    }
    const own = index.lectures[id];
    for (const key of new Set([own?.classId, own?.sharedClassId])) {
      const cls = key ? index.classes[key] : null;
      if (cls?.shareId) unshare(own, cls);
    }
    gone.add(id);
    // Deleted from the account too, even if it seems never to have got there:
    // its first upload may be on its way.
    if (!index.deleted.includes(id)) index.deleted.push(id);
    delete index.lectures[id];
    dropBody(id);
    writeIndex();
    emit();
    later(0);
    const personal = typeof getStorage === 'function' ? getStorage() : null;
    if (personal && user) personal.deletePersonalLecture(user, id).catch(() => {});
    return { ok: true };
  }

  // A lecture's body: from this computer, shared class storage, or the account.
  async function open(id) {
    const shared = index?.shared?.[id];
    const own = index?.lectures?.[id];
    const meta = own || shared;
    if (!meta) return { ok: false, message: 'That lecture isn’t here anymore.' };
    const forUser = user;
    let packed = null;
    // Which version the body is, taken with it (a refresh may come while it's read).
    let version = '';
    if (!own && shared) {
      try {
        packed = fs.readFileSync(sharedBodyFile(id));
      } catch {
        packed = null;
      }
      const cls = index.classes[shared.classId];
      if (!packed && cls?.shareVia === 'account') {
        const client = getClient();
        if (!client) return { ok: false, message: 'This shared lecture isn’t on this computer, and your account can’t be reached right now.' };
        const { data, error } = await client.rpc('class_lecture_body', { lecture: id });
        if (user !== forUser || !index) return { ok: false, message: '' };
        if (error) {
          return {
            ok: false,
            message: classify(error) === 'offline'
              ? 'This shared lecture isn’t on this computer yet. Check your internet connection and try again.'
              : `Couldn’t download this shared lecture: ${error.message}`,
          };
        }
        const row = Array.isArray(data) ? data[0] : data;
        if (!row?.body) return { ok: false, message: 'This lecture isn’t shared with you any more.' };
        packed = Buffer.from(String(row.body), 'base64');
        try { writeAtomic(sharedBodyFile(id), packed); } catch {}
        // The version kept is the one downloaded, so the next list doesn't fetch it again.
        const entry = index.shared[id];
        if (entry && row.updated_at) {
          entry.sharedUpdatedAt = String(row.updated_at);
          writeIndex();
        }
      }
      if (!packed) {
        const store = storageForClass(cls);
        if (!store) return { ok: false, message: 'This shared lecture isn’t cached here and its storage drive isn’t connected.' };
        try {
          packed = await store.getSharedLectureBody(cls.shareId, id);
        } catch (err) {
          return { ok: false, message: `Couldn’t download this shared lecture: ${err.message}` };
        }
        if (user !== forUser || !index) return { ok: false, message: '' };
        if (!packed) return { ok: false, message: 'This shared lecture wasn’t found on the shared drive.' };
        try { writeAtomic(sharedBodyFile(id), packed); } catch {}
      }
      const card = status().lectures.find((m) => m.id === id) || null;
      try {
        const data = JSON.parse((await decompress(packed, { maxOutputLength: MAX_SHARED_TEXT })).toString('utf8'));
        return { ok: true, meta: card, data, version: shared.sharedUpdatedAt || '' };
      } catch {
        return { ok: false, message: 'This lecture couldn’t be read. It may be damaged.' };
      }
    }
    if (own.hasBody) {
      try {
        packed = fs.readFileSync(bodyFile(id));
        version = own.serverUpdatedAt;
      } catch {
        own.hasBody = false;
      }
    }
    if (!packed) {
      const client = getClient();
      const personalStore = typeof getStorage === 'function' ? getStorage() : null;
      if ((!client || !own.onServer) && personalStore && forUser) {
        try {
          packed = await personalStore.getPersonalLectureBody(forUser, id);
          if (packed && user === forUser && index) {
            try { writeAtomic(bodyFile(id), packed); own.hasBody = true; writeIndex(); emit(); } catch {}
          }
        } catch {
          packed = null;
        }
      }
      if (!packed) {
        if (!client || !own.onServer) return { ok: false, message: 'This lecture isn’t on this computer, and your account can’t be reached right now.' };
        const ask = (withClasses) => client.from('lectures').select(`${withClasses ? LIST_COLUMNS : OLD_LIST_COLUMNS},body`).eq('id', id).maybeSingle();
        // Decided by what this request asked for, not by classesOk later: a
        // list running meanwhile may change that.
        const withClasses = classesOk;
        let { data, error } = await ask(withClasses);
        if (error && withClasses && classify(error) === 'unavailable') {
          // Maybe the account's database has no class_id yet: asked again without it.
          const again = await ask(false);
          if (!again.error && user === forUser && index) {
            classesOk = false;
            emit();
          }
          ({ data, error } = again);
        }
        if (user !== forUser || !index) return { ok: false, message: '' };
        if (error && personalStore && forUser) {
          try { packed = await personalStore.getPersonalLectureBody(forUser, id); } catch { packed = null; }
        }
        if (!packed) {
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
              takeRemote(current, fromRow(data), { hasBody: true });
              writeIndex();
              emit();
            } catch {
              // It opens anyway; it's downloaded again next time.
            }
          }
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

  // The account's lectures, with their class_id. If its database hasn't got
  // that column yet, they're read again without it (withClasses: false).
  async function listAll(client) {
    const rows = [];
    let withClasses = true;
    for (let from = 0; ; from += PAGE) {
      const columns = withClasses ? LIST_COLUMNS : OLD_LIST_COLUMNS;
      const { data, error } = await client.from('lectures').select(columns).order('started_at', { ascending: false }).order('id').range(from, from + PAGE - 1);
      if (error && withClasses && classify(error) === 'unavailable') {
        withClasses = false;
        rows.length = 0;
        from = -PAGE;
        continue;
      }
      if (error) throw error;
      rows.push(...data);
      if (data.length < PAGE) return { rows, withClasses };
    }
  }

  // The account's classes, or null if its database hasn't got them yet.
  async function listClasses(client) {
    const { data, error } = await client.from('classes').select(CLASS_COLUMNS).order('created_at').order('id').range(0, PAGE - 1);
    if (error && classify(error) === 'unavailable') return null;
    if (error) throw error;
    return data;
  }

  // The account's classes, folded into this computer's. A class changed here
  // and not yet uploaded keeps this computer's name and color.
  function mergeClasses(rows) {
    const seen = new Set();
    for (const row of rows) {
      if (!ID.test(String(row.id))) continue;
      const remote = classFromRow(row);
      seen.add(remote.id);
      if (index.deletedClasses.includes(remote.id)) continue;
      const local = index.classes[remote.id];
      if (!local) {
        index.classes[remote.id] = { ...remote, rev: 0, dirty: false, onServer: true };
      } else if (local.dirty) {
        local.onServer = true;
      } else {
        Object.assign(local, remote, { onServer: true });
        // Hidden on this computer before the account had it: hidden in the account too.
        if (local.legacyHidden && !local.hidden) {
          local.hidden = true;
          local.hiddenDirty = true;
          local.rev = (local.rev || 0) + 1;
          local.dirty = true;
        } else if (local.legacyHidden) {
          delete local.legacyHidden;
        }
        // This computer has it on a server: the account hears so again.
        if (sharedOnServerHere(local) && !local.sharedOnServer) {
          local.sharedOnServer = true;
          local.dirty = true;
        }
      }
    }
    for (const [id, local] of Object.entries(index.classes)) {
      if (seen.has(id) || !local.onServer) continue;
      // Deleted on another computer. Changed here since: it goes back up.
      if (local.dirty) local.onServer = false;
      else delete index.classes[id];
    }
  }

  async function uploadClass(client, id) {
    const info = index.classes[id];
    const rev = info.rev;
    // Whether it's on a server goes up only from the computer holding the link (or
    // that just let go of it), so another's stale copy never changes it.
    const flag = sharedOnServerHere(info) || info.flagPending ? { shared_on_server: sharedOnServerHere(info) } : {};
    // Hidden goes up only when it was changed here (or the class is new), so
    // another computer's hiding isn't undone by an older copy's rename.
    let hiding = info.hiddenDirty || !info.onServer ? { hidden: Boolean(info.hidden) } : {};
    const fields = { name: info.name, color: info.color, created_at: info.createdAt, ...flag };
    const upsert = () => client.from('classes').upsert({ id, ...fields, ...hiding }, { onConflict: 'id' }).select('updated_at');
    // Without `hidden`, only a change to the row that's there: if another computer
    // deleted it meanwhile, it goes back up whole, hidden as it is here (an insert
    // would make it not hidden).
    let { data, error } = 'hidden' in hiding ? await upsert() : await client.from('classes').update(fields).eq('id', id).select('updated_at');
    if (!error && !('hidden' in hiding) && !data?.length) {
      hiding = { hidden: Boolean(info.hidden) };
      ({ data, error } = await upsert());
    }
    if (error) throw error;
    const current = index?.classes[id];
    if (!current) return; // deleted meanwhile; its delete follows
    current.onServer = true;
    current.serverUpdatedAt = String(data?.[0]?.updated_at || current.serverUpdatedAt);
    if (current.rev === rev) {
      current.dirty = false;
      if ('hidden' in hiding) {
        current.hiddenDirty = false;
        if (hiding.hidden) delete current.legacyHidden;
      }
      if ('shared_on_server' in flag) {
        current.sharedOnServer = flag.shared_on_server;
        current.flagPending = false;
      }
    }
    writeIndex();
    emit();
  }

  // A lecture's card as the account has it, over this computer's. A move made
  // here and not yet uploaded stays.
  function takeRemote(local, remote, extra) {
    const moved = local.classDirty ? local.classId : undefined;
    Object.assign(local, remote, extra);
    if (local.classDirty) local.classId = moved;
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
        index.lectures[remote.id] = { classId: null, ...remote, rev: 0, dirty: false, onServer: true, hasBody: false, changedAt: 0, full: false };
        continue;
      }
      // Its first upload went through unanswered while the account had no
      // classes (or has the column only since): its class is still to go up.
      if (!local.onServer && local.classId && !remote.classId) local.classDirty = true;
      local.onServer = true;
      // Its class, as the account has it: a move on another computer doesn't
      // make a new version (setup.sql), so it's read here, unless a move made
      // here is still to go up.
      if (!local.classDirty && 'classId' in remote) local.classId = remote.classId;
      // Changes made here win; they upload next.
      if (local.dirty || local.serverUpdatedAt === remote.serverUpdatedAt) continue;
      // Changed on another computer since this one last saw it. A screen here
      // may still show the old version; its saves become a copy (route()).
      takeRemote(local, remote, { hasBody: false, changedAt: Date.now(), replaced: true, sent: [] });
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
      // Its class goes up with it. The original keeps a move made here too.
      classDirty: false,
      classRev: 0,
    };
    Object.assign(meta, { dirty: false, hasBody: false, copiedTo: copyId, changedAt: Date.now(), sent: [] });
    writeIndex();
    emit();
    later(0, { list: true });
  }

  // Changes a few of a lecture's columns on the account (its name, its class)
  // and sends nothing else, so what another computer saved meanwhile isn't
  // written over. `same`: the account had the version this computer last saw,
  // so the reply's updated_at is this computer's version now. Otherwise the
  // change still goes in, and the next list brings that version here.
  async function patch(client, id, fields) {
    const seen = index.lectures[id].serverUpdatedAt;
    if (seen) {
      const { data, error } = await client.from('lectures').update(fields).eq('id', id).eq('updated_at', seen).select('size,updated_at');
      if (error) throw error;
      if (data?.length) return { saved: data[0], same: true };
    }
    const { data, error } = await client.from('lectures').update(fields).eq('id', id).select('size,updated_at');
    if (error) throw error;
    return { saved: data?.[0] || null, same: false };
  }

  // A lecture moved to another class, and nothing else changed here: only its class goes up.
  async function uploadMove(client, id) {
    const classRev = index.lectures[id].classRev;
    const { saved, same } = await patch(client, id, { class_id: index.lectures[id].classId || null });
    const current = index?.lectures[id];
    if (!current) return; // deleted meanwhile
    if (saved && same) current.serverUpdatedAt = String(saved.updated_at || '');
    if (current.classRev === classRev) current.classDirty = false;
    writeIndex();
    emit();
  }

  async function upload(client, id) {
    const meta = index.lectures[id];
    const rev = meta.rev;
    const classRev = meta.classRev || 0;
    // Its class goes up with it when it's this computer's to send: a lecture
    // new to the account, or one moved here. Otherwise the account's class
    // stands (another computer may have moved it).
    const ownClass = meta.classDirty || !meta.onServer;
    const withClass = classesOk && ownClass;
    if (!meta.hasBody) return uploadName(client, id, { rev, classRev, withClass });
    const row = {
      id,
      title: meta.title,
      started_at: meta.startedAt,
      duration: meta.duration,
      preview: meta.preview,
      note_count: meta.noteCount,
    };
    if (withClass) row.class_id = meta.classId || null;
    // Over the account's copy only if it's still the one this computer last saw.
    const guarded = meta.onServer && Boolean(meta.serverUpdatedAt);
    let request;
    row.body = fs.readFileSync(bodyFile(id)).toString('base64');
    if (guarded) {
      // What was sent, in case the reply is lost but the update went through.
      meta.sent = [...(meta.sent || []), hashOf(row.body)].slice(-5);
      writeIndex();
      request = client.from('lectures').update(row).eq('id', id).eq('updated_at', meta.serverUpdatedAt);
    } else {
      request = client.from('lectures').upsert(row, { onConflict: 'id' });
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
      // Its class went with it; or, without classes on the account yet, it goes once they are.
      if (withClass && current.classRev === classRev) current.classDirty = false;
      else if (ownClass && !classesOk && current.classId) current.classDirty = true;
    }
    current.full = false;
    if (current.rev === rev) current.dirty = false;
    writeIndex();
    emit();
    return 'ok';
  }

  // Renamed (or moved too) without its body on this computer: only its name
  // (and class) go up.
  async function uploadName(client, id, { rev, classRev, withClass }) {
    const fields = { title: index.lectures[id].title };
    if (withClass) fields.class_id = index.lectures[id].classId || null;
    let result;
    try {
      result = await patch(client, id, fields);
    } catch (err) {
      if (classify(err) !== 'full' || !index?.lectures[id]) throw err;
      index.lectures[id].full = true;
      writeIndex();
      emit();
      return 'full';
    }
    const current = index?.lectures[id];
    if (!current) return 'ok';
    if (result.saved && result.same) {
      current.serverUpdatedAt = String(result.saved.updated_at || '');
      if (current.rev === rev) current.size = Math.floor(number(result.saved.size)) || current.size;
    }
    current.full = false;
    if (current.rev === rev) current.dirty = false;
    if (withClass && current.classRev === classRev) current.classDirty = false;
    writeIndex();
    emit();
    return 'ok';
  }

  // A class whose server now takes https only (it answered 426 at its http address):
  // moved to its https address when its certificate can be trusted (one from an
  // authority, or a fingerprint known for it: this computer's own server, or the
  // owner's, from their profile). Otherwise it waits for a new invite.
  // Returns true when moved, 'unreachable' when nothing answered at https, else false.
  async function moveShareToHttps(cls, forUser) {
    const secureUrl = cls.shareUrl.replace(/^http:/i, 'https:');
    const known = typeof getPinFor === 'function' ? getPinFor(secureUrl, cls) || '' : '';
    let seen = null;
    try {
      // A short wait: a server that's off shouldn't hold up the classes after it.
      seen = await probeCertificate(secureUrl, { timeout: 3000 });
    } catch {
      // Can't reach https there now (offline, the server down, or someone dropping
      // it): the class stays marked, so its token never goes back to plain http. A
      // new invite, or a later try that works, clears it.
      if (!cls.shareNeedsInvite && user === forUser && index) {
        cls.shareNeedsInvite = true;
        writeIndex();
        emit();
      }
      return 'unreachable';
    }
    if (user !== forUser || !index) return false;
    if (seen.trusted || (known && known === seen.fingerprint)) {
      Object.assign(cls, { shareUrl: secureUrl, sharePin: seen.trusted ? '' : known, shareNeedsInvite: false });
    } else {
      cls.shareNeedsInvite = true;
    }
    writeIndex();
    emit();
    return !cls.shareNeedsInvite;
  }

  const retriedMove = new Set(); // classes whose new-invite mark was retried this session

  async function syncOneSharedClass(cls, forUser, { moved = false } = {}) {
    if (!cls?.shareId || cls.shareVia === 'account' || !index || user !== forUser) return { added: 0 };
    if (cls.shareNeedsInvite) {
      // Tried again once per start, and whenever its certificate becomes known (the
      // owner's profile can arrive after the first sync). Never over http meanwhile.
      const known = typeof getPinFor === 'function' && getPinFor(cls.shareUrl.replace(/^http:/i, 'https:'), cls);
      if (retriedMove.has(cls.id) && !known) return { added: 0 };
      // A try that reached nothing (offline, say) doesn't use up this start's try.
      if ((await moveShareToHttps(cls, forUser)) !== 'unreachable') retriedMove.add(cls.id);
      if (cls.shareNeedsInvite || user !== forUser || !index) return { added: 0 };
    }
    try {
      return await syncSharedClassNow(cls, forUser);
    } catch (err) {
      const httpsOnly = err?.status === 426 || err?.code === 'TNT_NEEDS_HTTPS';
      if (!httpsOnly || moved || !/^http:/i.test(cls.shareUrl || '')) throw err;
      if ((await moveShareToHttps(cls, forUser)) !== true) return { added: 0 };
      return syncOneSharedClass(cls, forUser, { moved: true });
    }
  }

  async function syncSharedClassNow(cls, forUser) {
    const store = storageForClass(cls);
    if (!store) return { added: 0 };
    const me = authorInfo();
    // Ensure class manifest exists & push visibility/name/color updates when owner edited them.
    try {
      const existingInfo = await store.getClassInfo(cls.shareId);
      const isOwner = !cls.shareOwnerId || cls.shareOwnerId === me.id;
      // Only the class's owner describes it; a joined class never creates or edits one.
      if (isOwner && (!existingInfo || cls.classMetaDirty || existingInfo.hidden !== Boolean(cls.hidden))) {
        await store.putClassInfo(cls.shareId, {
          shareId: cls.shareId,
          name: cls.name,
          color: cls.color,
          hidden: Boolean(cls.hidden),
          ownerId: cls.shareOwnerId || me.id,
          ownerName: cls.shareOwnerName || me.name,
          updatedAt: new Date().toISOString(),
        });
        cls.classMetaDirty = false;
      } else if (existingInfo?.name && !isOwner) {
        // The owner's name for it, unless another class here already has that name.
        const theirs = text(existingInfo.name, MAX_CLASS_NAME);
        const clash = Object.values(index.classes).some((c) => c !== cls && c.name.toLowerCase() === theirs.toLowerCase());
        if (theirs && !clash) cls.name = theirs;
      }
    } catch {
      // Classmate token may still be allowed to list/put lectures even if manifest exists.
    }
    if (user !== forUser || !index) return { added: 0 };

    // Push any local lectures in this class that haven't been synced or changed since last push.
    // Through an invite, only once this account's writer key is known: a lecture
    // sent without one could be changed by anyone else holding the same invite.
    const canWrite = !store.byInvite || Boolean(store.writerKey);
    const mine = canWrite ? Object.values(index.lectures).filter((m) => m.classId === cls.id && m.hasBody) : [];
    for (const meta of mine) {
      if (meta.sharedRev === meta.rev && meta.sharedClassId === cls.id) continue;
      // The version being sent: a rename or save during the upload makes a newer one.
      const sendingRev = meta.rev;
      // Back in a class it had left: a delete still queued for it there is dropped.
      if ((index.sharedDeletes || []).some((d) => d.id === meta.id && d.shareId === cls.shareId)) {
        index.sharedDeletes = index.sharedDeletes.filter((d) => !(d.id === meta.id && d.shareId === cls.shareId));
      }
      try {
        const packed = fs.readFileSync(bodyFile(meta.id));
        const sharedMeta = {
          id: meta.id,
          title: meta.title,
          startedAt: meta.startedAt,
          duration: meta.duration,
          preview: meta.preview,
          noteCount: meta.noteCount,
          wordCount: meta.wordCount || 0,
          sessionKey: meta.sessionKey || '',
          size: meta.size,
          authorId: me.id,
          authorName: me.name,
          shareId: cls.shareId,
          updatedAt: new Date().toISOString(),
        };
        await store.putSharedLecture(cls.shareId, meta.id, sharedMeta, packed);
        // save() replaces the lecture's record, so mark the one that's current now.
        const current = index?.lectures[meta.id];
        if (current && current.rev === sendingRev && current.classId === cls.id) {
          current.sharedRev = sendingRev;
          current.sharedClassId = cls.id;
        }
      } catch {
        // Retry next sync if drive is temporarily offline or blocked by server owner.
      }
    }

    // Pull classmates' lectures from the shared drive into `index.shared`.
    const remoteList = await store.listSharedLectures(cls.shareId);
    if (user !== forUser || !index) return { added: 0 };
    const seen = new Set();
    let added = 0;
    for (const item of remoteList) {
      if (!item || !ID.test(String(item.id))) continue;
      const lid = String(item.id).toLowerCase();
      seen.add(lid);
      // Never shadow one of the user's own local lectures with a shared duplicate.
      if (index.lectures[lid] || gone.has(lid) || (index.hiddenShared || []).includes(lid)) continue;
      if ((index.sharedDeletes || []).some((d) => d.id === lid)) continue;
      const clean = cleanSharedEntry(lid, { ...item, classId: cls.id, shareId: cls.shareId });
      if (!clean) continue;
      const prev = index.shared[lid];
      if (!prev) added++;
      else if (prev.sharedUpdatedAt && clean.sharedUpdatedAt && prev.sharedUpdatedAt !== clean.sharedUpdatedAt) {
        try { fs.unlinkSync(sharedBodyFile(lid)); } catch {}
      }
      index.shared[lid] = clean;
    }
    for (const [sid, entry] of Object.entries(index.shared || {})) {
      if (entry.shareId !== cls.shareId || seen.has(sid)) continue;
      delete index.shared[sid];
      try { fs.unlinkSync(sharedBodyFile(sid)); } catch {}
    }
    writeIndex();
    return { added };
  }

  // Shared classes and the storage backup sync on their own, so a slow or
  // switched-off storage server never holds up the account's sync. One at a time;
  // a kick while one runs makes it go round once more.
  let externalRunning = false;
  let externalAgain = false;
  function kickExternal(forUser) {
    if (externalRunning) {
      externalAgain = true;
      return;
    }
    externalRunning = true;
    (async () => {
      try {
        do {
          externalAgain = false;
          await syncExternalStorage(forUser).catch(() => {});
        } while (externalAgain && user === forUser && index);
      } finally {
        externalRunning = false;
      }
      // Kicked for an account signed in since: its turn now.
      if (externalAgain && user && user !== forUser && index) kickExternal(user);
    })();
  }

  async function syncExternalStorage(forUser) {
    if (!index || user !== forUser) return;
    for (const d of [...(index.sharedDeletes || [])]) {
      if (user !== forUser || !index) return;
      const store = storageForClass(d);
      if (!store || (store.byInvite && !store.writerKey)) continue;
      let done = false;
      try {
        await store.deleteSharedLecture(d.shareId, d.id);
        done = true;
      } catch (err) {
        // Refused for good (not ours, or no access any more): nothing more to try.
        done = err?.status === 403 || err?.status === 401;
      }
      if (done && index) {
        index.sharedDeletes = index.sharedDeletes.filter((x) => x !== d);
        writeIndex();
      }
    }
    const personal = typeof getStorage === 'function' ? getStorage() : null;
    if (personal) {
      for (const meta of Object.values(index.lectures)) {
        if (user !== forUser || !index) return;
        if (!meta.hasBody || meta.backedUpRev === meta.rev) continue;
        const sendingRev = meta.rev;
        try {
          const packed = fs.readFileSync(bodyFile(meta.id));
          await personal.putPersonalLecture(forUser, meta.id, {
            id: meta.id,
            title: meta.title,
            startedAt: meta.startedAt,
            duration: meta.duration,
            preview: meta.preview,
            noteCount: meta.noteCount,
            wordCount: meta.wordCount || 0,
            classId: meta.classId || null,
            size: meta.size,
            updatedAt: new Date().toISOString(),
          }, packed);
          const current = index?.lectures[meta.id];
          if (current && current.rev === sendingRev) current.backedUpRev = sendingRev;
          writeIndex();
        } catch {
          // Leave dirty backup revision for next pass.
        }
      }
    }
    let changed = false;
    for (const cls of Object.values(index.classes)) {
      if (user !== forUser || !index) return;
      // (Friends see your classes through the account now: my_friends() and
      // friend_classes() in supabase/setup.sql.)
      if (!cls.shareId || cls.shareVia === 'account') continue;
      try {
        await syncOneSharedClass(cls, forUser);
        changed = true;
      } catch {
        // Ignore transient NAS/remote server offline errors per class.
      }
    }
    if (changed && user === forUser && index) emit();
  }

  // --- classes shared through the account (supabase/setup.sql) ----------------------

  // What went wrong sharing or joining a class through the account, in words.
  const SHARE_ERRORS = {
    TNT_BAD_INVITE: 'That invite code doesn’t work any more. Ask for a new one.',
    TNT_CLASS_JOINED: 'Only the class’s owner can share it.',
    TNT_CLASS_NOT_SAVED: 'This class hasn’t reached your account yet. Try again in a moment.',
    TNT_CLASS_ON_SERVER: 'This class is shared on a storage server from another of your computers. Share its invite code from there.',
    TNT_TOO_MANY_CLASSES: 'You have too many classes. Delete one you don’t need first.',
    TNT_NOT_SIGNED_IN: 'Sign in first.',
  };
  function shareProblem(error) {
    const words = `${error?.message || error || ''}`;
    const code = Object.keys(SHARE_ERRORS).find((c) => words.includes(c));
    if (code) return SHARE_ERRORS[code];
    const kind = classify(error);
    if (kind === 'offline') return 'You’re offline. Sharing classes goes through your account; try again once you’re back.';
    if (kind === 'unavailable') return 'Sharing classes isn’t set up on your account yet.';
    return words || 'Something went wrong.';
  }

  const accountInvite = (cls) => encodeClassInvite({
    shareId: cls.shareId,
    name: cls.name,
    color: cls.color,
    ownerId: cls.shareOwnerId,
    ownerName: cls.shareOwnerName,
    shareToken: cls.shareCode,
    via: 'account',
  });

  // Leaving or stopping a share, queued here so it happens even offline, and
  // kept until the account has it (it does nothing with one that's gone or not
  // yours). Returns whether none are left.
  async function sendLeaves(client, forUser) {
    let all = true;
    for (const leave of [...(index?.accountLeaves || [])]) {
      let error;
      try {
        ({ error } = await client.rpc(leave.owner ? 'unshare_class' : 'leave_class', { share: leave.shareId }));
      } catch (err) {
        error = err;
      }
      if (user !== forUser || !index) return false;
      if (error) {
        all = false;
        continue;
      }
      index.accountLeaves = index.accountLeaves.filter((l) => l !== leave);
      writeIndex();
    }
    return all;
  }
  const LEAVES_WAITING = 'A class you left or stopped sharing hasn’t reached your account yet. Try again in a moment.';

  // Which of this account's classes are shared, from the account (my_class_shares()).
  // `asked`: when the list was asked for. A class shared here since stays shared.
  function applyShares(rows, asked) {
    const leaving = new Set((index.accountLeaves || []).map((l) => l.shareId));
    const inShare = new Set();
    for (const row of rows) {
      const classId = classIdOf(row.class_id);
      const shareId = classIdOf(row.share_id);
      const cls = classId && index.classes[classId];
      if (!cls || !shareId || leaving.has(shareId)) continue;
      // Shared on a storage server (from here, or another of the account's
      // computers): it stays there, with its classmates, and the share a computer
      // made through the account before it heard is stopped. Every computer does
      // the same, so none of them undoes it.
      if (cls.sharedOnServer || sharedOnServerHere(cls)) {
        index.accountLeaves = [...(index.accountLeaves || []).filter((l) => l.shareId !== shareId), { shareId, owner: isMe(row.owner_id) }];
        later(0);
        continue;
      }
      inShare.add(classId);
      const ownerId = String(row.owner_id || '').toLowerCase();
      const mine = isMe(ownerId);
      const ownName = text(row.name, MAX_CLASS_NAME);
      // Moved to another share (or here from a server): the old one's lectures go.
      if (cls.shareId !== shareId || cls.shareVia !== 'account') {
        forgetClassmates(cls.id);
        cls.shareName = '';
      }
      Object.assign(cls, {
        shareVia: 'account',
        shareId,
        shareCode: mine ? String(row.invite_code || '') : '',
        shareOwnerId: ownerId,
        shareOwnerName: text(row.owner_name || '', 80),
        shareUrl: '',
        shareToken: '',
        sharePin: '',
        shareNeedsInvite: false,
      });
      // A class you joined takes its owner's new name when they rename theirs (not
      // when you rename yours, and not to a name another of your classes has).
      // (A change of yours still going up waits: the rename is looked at again after.)
      if (!mine && ownName && ownName !== cls.shareName && !cls.dirty) {
        const clash = Object.values(index.classes).some((c) => c !== cls && c.name.toLowerCase() === ownName.toLowerCase());
        if (cls.shareName && !clash && cls.name !== ownName) {
          cls.name = ownName;
          cls.rev = (cls.rev || 0) + 1;
          cls.dirty = true;
        }
        cls.shareName = ownName;
      }
    }
    for (const cls of Object.values(index.classes)) {
      if (cls.shareVia !== 'account' || inShare.has(cls.id)) continue;
      if ((sharedHere.get(cls.id) || 0) >= asked) continue;
      dropShare(cls);
    }
  }

  // Classmates' lectures in this account's shared classes, as cards (not what's
  // in them: open() downloads that).
  function applyClassmates(rows) {
    const byShare = new Map();
    for (const cls of Object.values(index.classes)) if (cls.shareVia === 'account' && cls.shareId) byShare.set(cls.shareId, cls);
    const seen = new Set();
    let added = 0;
    for (const row of rows) {
      const cls = byShare.get(String(row.share_id || '').toLowerCase());
      const lid = classIdOf(row.id);
      if (!cls || !lid) continue;
      // Never shadow one of the user's own local lectures with a shared duplicate.
      if (index.lectures[lid] || gone.has(lid) || (index.hiddenShared || []).includes(lid)) continue;
      const clean = cleanSharedEntry(lid, {
        id: lid,
        title: row.title,
        startedAt: row.started_at,
        duration: row.duration,
        preview: row.preview,
        noteCount: row.note_count,
        size: row.size,
        authorId: String(row.author_id || '').toLowerCase(),
        authorName: row.author_name,
        classId: cls.id,
        shareId: cls.shareId,
        sharedUpdatedAt: String(row.updated_at || ''),
      });
      if (!clean) continue;
      seen.add(lid);
      const prev = index.shared[lid];
      if (!prev) added++;
      else if (prev.sharedUpdatedAt !== clean.sharedUpdatedAt) {
        try { fs.unlinkSync(sharedBodyFile(lid)); } catch {}
      }
      index.shared[lid] = clean;
    }
    for (const [sid, entry] of Object.entries(index.shared)) {
      if (seen.has(sid) || index.classes[entry.classId]?.shareVia !== 'account') continue;
      delete index.shared[sid];
      try { fs.unlinkSync(sharedBodyFile(sid)); } catch {}
    }
    return added;
  }

  async function listClassmates(client) {
    const rows = [];
    for (let from = 0; ; from += PAGE) {
      const { data, error } = await client.rpc('classmates_lectures').order('id').range(from, from + PAGE - 1);
      if (error) throw error;
      const page = Array.isArray(data) ? data : [];
      rows.push(...page);
      if (page.length < PAGE) return rows;
    }
  }

  // Leaves and stops first, then (`list`) which classes are shared and the
  // classmates' lectures in them. Returns how many of those are new here.
  async function syncAccountShares(client, forUser, { list = true } = {}) {
    // (One that didn't go is tried again next time; applyShares() skips it meanwhile.)
    await sendLeaves(client, forUser);
    if (!list || user !== forUser || !index) return 0;
    const asked = Date.now();
    const { data, error } = await client.rpc('my_class_shares');
    if (error) throw error;
    if (user !== forUser || !index) return 0;
    applyShares(Array.isArray(data) ? data : [], asked);
    let added = 0;
    if (Object.values(index.classes).some((c) => c.shareVia === 'account')) {
      const rows = await listClassmates(client);
      if (user !== forUser || !index) return 0;
      added = applyClassmates(rows);
    } else {
      applyClassmates([]);
    }
    writeIndex();
    emit();
    // A joined class renamed after its owner's goes up.
    if (Object.values(index.classes).some((c) => c.dirty)) later(0);
    return added;
  }

  // Shares a class through the account, or gives its code again (the owner's).
  async function shareThroughAccount(cls) {
    const client = getClient();
    const forUser = user;
    if (!client) return { ok: false, message: 'Sharing a class goes through your account, which can’t be reached right now.' };
    if (cls.shareVia === 'account' && cls.shareOwnerId && !isMe(cls.shareOwnerId)) {
      return { ok: false, message: `Only ${cls.shareOwnerName || 'its owner'} can share this class’s invite code.` };
    }
    if (cls.sharedOnServer && cls.shareVia !== 'account') return { ok: false, message: SHARE_ERRORS.TNT_CLASS_ON_SERVER };
    if (!classesOk) return { ok: false, message: 'Classes aren’t set up on your account yet, so they can’t be shared.' };
    let row;
    try {
      // A stop still on its way goes first, so it can't undo this.
      if (!(await sendLeaves(client, forUser))) return { ok: false, message: LEAVES_WAITING };
      if (cls.dirty || !cls.onServer) await uploadClass(client, cls.id);
      const { data, error } = await client.rpc('share_class', { target: cls.id });
      if (error) throw error;
      row = Array.isArray(data) ? data[0] : data;
    } catch (err) {
      return { ok: false, message: shareProblem(err) };
    }
    if (user !== forUser || !index || index.classes[cls.id] !== cls) return { ok: false, message: 'Signed out.' };
    const shareId = classIdOf(row?.share_id);
    if (!shareId || !row?.invite_code) return { ok: false, message: 'Your account didn’t share it. Try again.' };
    const me = authorInfo();
    if (cls.shareId !== shareId) forgetClassmates(cls.id);
    Object.assign(cls, {
      shareVia: 'account',
      shareId,
      shareCode: String(row.invite_code),
      shareName: cls.name,
      shareOwnerId: me.id,
      shareOwnerName: me.name,
      shareUrl: '',
      shareToken: '',
      sharePin: '',
      shareNeedsInvite: false,
    });
    sharedHere.set(cls.id, Date.now());
    writeIndex();
    emit();
    return { ok: true, id: cls.id, shareId, invite: accountInvite(cls) };
  }

  // Joins a class with its invite code, in a class of this account's that the
  // account makes for it.
  async function joinThroughAccount(parsed) {
    const client = getClient();
    const forUser = user;
    if (!client) return { ok: false, message: 'Joining a class goes through your account, which can’t be reached right now.' };
    const shareId = classIdOf(parsed.shareId);
    if (!shareId || !parsed.shareToken) return { ok: false, message: 'That invite code doesn’t look valid.' };
    const already = Object.values(index.classes).find((c) => c.shareVia === 'account' && c.shareId === shareId);
    if (!already && Object.keys(index.classes).length >= MAX_CLASSES) {
      return { ok: false, message: `You can have up to ${MAX_CLASSES} classes. Delete one you don’t need first.` };
    }
    let row;
    try {
      if (!(await sendLeaves(client, forUser))) return { ok: false, message: LEAVES_WAITING };
      const { data, error } = await client.rpc('join_class_with_code', { share: shareId, code: parsed.shareToken });
      if (error) throw error;
      row = Array.isArray(data) ? data[0] : data;
    } catch (err) {
      return { ok: false, message: shareProblem(err) };
    }
    if (user !== forUser || !index) return { ok: false, message: 'Signed out.' };
    const classId = classIdOf(row?.class_id);
    if (!classId) return { ok: false, message: 'Your account didn’t add the class. Try again.' };
    let cls = index.classes[classId];
    if (!cls) {
      // The account made it. It's sent once more (the same), so the list knows
      // it's here even if one asked before now doesn't have it.
      cls = {
        id: classId,
        name: text(row.name, MAX_CLASS_NAME) || 'Shared class',
        color: colorOf(row.color),
        createdAt: isoDate(row.created_at) || new Date().toISOString(),
        hidden: false,
        rev: 0,
        dirty: false,
        onServer: false,
        serverUpdatedAt: '',
      };
      index.classes[classId] = cls;
      index.deletedClasses = index.deletedClasses.filter((x) => x !== classId);
    }
    const ownerId = String(row.owner_id || '').toLowerCase();
    if (cls.shareId !== shareId) forgetClassmates(cls.id);
    Object.assign(cls, {
      shareVia: 'account',
      shareId,
      shareCode: isMe(ownerId) ? parsed.shareToken : '',
      shareName: isMe(ownerId) ? cls.name : text(parsed.name, MAX_CLASS_NAME),
      shareOwnerId: ownerId,
      shareOwnerName: text(row.owner_name || '', 80),
      shareUrl: '',
      shareToken: '',
      sharePin: '',
      shareNeedsInvite: false,
    });
    sharedHere.set(classId, Date.now());
    writeIndex();
    emit();
    let added = 0;
    try {
      added = await syncAccountShares(client, forUser);
    } catch {
      // Its lectures come with the next list.
    }
    later(0);
    if (user !== forUser || !index?.classes[classId]) return { ok: false, message: 'Signed out.' };
    return { ok: true, id: classId, name: index.classes[classId].name, added };
  }

  // Shares a class with classmates and gives its invite. A class not shared yet
  // is shared through the account. One shared on a storage server before that
  // stays there (shareOnServer()).
  async function shareClass(id, options = {}) {
    const key = String(id || '').toLowerCase();
    const cls = index?.classes[key];
    if (!cls || !user) return { ok: false, message: 'Sign in and choose a class first.' };
    if (!cls.shareId || cls.shareVia === 'account') return shareThroughAccount(cls);
    return shareOnServer(cls, options);
  }

  async function shareOnServer(cls, options = {}) {
    // Someone else's class: its invite as it is. Never moved to a server of yours.
    if (cls.shareOwnerId && !isMe(cls.shareOwnerId)) return getClassInvite(cls.id);
    if (!cls.shareUrl && !storageForClass(cls)) {
      return { ok: false, message: 'This class’s shared storage isn’t set up on this computer. Unlink it from the class menu, then share it again.' };
    }
    const me = authorInfo();
    const hostInfo = typeof getHostInfo === 'function' ? getHostInfo() : null;
    const storage = typeof getStorage === 'function' ? getStorage() : null;
    if (options.hidden !== undefined) cls.hidden = Boolean(options.hidden);
    cls.classMetaDirty = true;
    if (!cls.shareOwnerId) {
      cls.shareOwnerId = me.id;
      cls.shareOwnerName = me.name;
    }
    if (hostInfo?.enabled && hostInfo.sharePolicy !== 'owner-only' && hostInfo.secret) {
      cls.shareUrl = String(hostInfo.url || '').replace(/\/+$/, '');
      cls.sharePin = hostInfo.pin || '';
      cls.shareToken = createClassToken(hostInfo.secret, { shareId: cls.shareId, ownerId: cls.shareOwnerId });
    } else if (!hostInfo?.enabled && storage?.kind === 'remote') {
      cls.shareUrl = storage.origin || '';
      cls.sharePin = storage.pin || '';
    } else if (hostInfo?.sharePolicy === 'owner-only') {
      cls.shareUrl = '';
      cls.shareToken = '';
      cls.sharePin = '';
    }
    writeIndex();
    emit();
    await syncOneSharedClass(cls, user).catch(() => {});
    if (storage?.kind === 'remote' && typeof storage.createClassInvite === 'function' && (!hostInfo?.enabled || storage.origin !== hostInfo.url)) {
      try {
        const minted = await storage.createClassInvite(cls.shareId);
        if (minted?.shareToken) {
          // The server's public address (with a certificate from an authority) if it
          // has one, else the address this computer reaches it on, with the
          // certificate it checked there.
          const publicAddress = minted.storageUrl && minted.storageUrl !== storage.origin && !minted.pin;
          cls.shareUrl = publicAddress ? minted.storageUrl : storage.origin || cls.shareUrl;
          cls.sharePin = publicAddress ? '' : storage.pin || '';
          cls.shareToken = minted.shareToken;
          writeIndex();
        }
      } catch {
        // Keep existing class share metadata if server doesn't mint per-class invite tokens.
      }
    }
    emit();
    const invite = encodeClassInvite({
      shareId: cls.shareId,
      name: cls.name,
      color: cls.color,
      ownerId: cls.shareOwnerId,
      ownerName: cls.shareOwnerName,
      storageUrl: cls.shareUrl,
      shareToken: cls.shareToken,
      pin: cls.sharePin,
    });
    return { ok: true, id: cls.id, shareId: cls.shareId, invite };
  }

  function getClassInvite(id) {
    const cls = index?.classes[String(id || '').toLowerCase()];
    if (!cls?.shareId) return { ok: false, message: 'This class is not shared yet.' };
    if (cls.shareVia === 'account') {
      // Only its owner has the code (from the account).
      if (!cls.shareCode) return { ok: false, message: `Only ${cls.shareOwnerName || 'its owner'} can share this class’s invite code.` };
      return { ok: true, shareId: cls.shareId, invite: accountInvite(cls) };
    }
    const hostInfo = typeof getHostInfo === 'function' ? getHostInfo() : null;
    let storageUrl = cls.shareUrl || '';
    let shareToken = cls.shareToken || '';
    let pin = cls.sharePin || '';
    const mine = !cls.shareOwnerId || isMe(cls.shareOwnerId);
    if (mine && hostInfo?.enabled && hostInfo.sharePolicy !== 'owner-only' && hostInfo.secret) {
      storageUrl = String(hostInfo.url || '').replace(/\/+$/, '');
      shareToken = createClassToken(hostInfo.secret, { shareId: cls.shareId, ownerId: cls.shareOwnerId || user });
      pin = hostInfo.pin || '';
      cls.shareUrl = storageUrl;
      cls.shareToken = shareToken;
      cls.sharePin = pin;
      writeIndex();
    } else if (mine && hostInfo?.sharePolicy === 'owner-only') {
      storageUrl = '';
      shareToken = '';
      pin = '';
    }
    return {
      ok: true,
      shareId: cls.shareId,
      invite: encodeClassInvite({
        shareId: cls.shareId,
        name: cls.name,
        color: cls.color,
        ownerId: cls.shareOwnerId,
        ownerName: cls.shareOwnerName,
        storageUrl,
        shareToken,
        pin,
      }),
    };
  }

  async function joinSharedClass(inviteInput) {
    if (!index || !user) return { ok: false, message: 'Sign in first to join a shared class.' };
    const parsed = typeof inviteInput === 'string' ? decodeClassInvite(inviteInput) : decodeClassInvite(encodeClassInvite(inviteInput || {}));
    if (!parsed) return { ok: false, message: 'That invite code doesn’t look valid.' };
    if (parsed.via === 'account') return joinThroughAccount(parsed);
    const storage = typeof getStorage === 'function' ? getStorage() : null;
    if (!parsed.storageUrl && !storage) {
      return {
        ok: false,
        message: 'Configure a shared NAS folder in Settings → Storage first, or ask the class owner to include a remote server invite.',
      };
    }

    // Only the class already linked to this invite is reused. A class of yours that
    // just has the same name stays yours: linking it would send all its lectures to
    // someone else's storage.
    if (!parsed.ownerId) return { ok: false, message: 'That invite code doesn’t look valid.' };
    let existing = Object.values(index.classes).find((c) => c.shareId === parsed.shareId);
    // Already linked: only the same class on the same server takes a newer invite.
    // Anything else would send this class's lectures somewhere new.
    if (existing) {
      const yours = !existing.shareOwnerId || existing.shareOwnerId === user;
      // (Its server moving from http to https at the same address is the same server.)
      const before = existing.shareUrl || '';
      const sameServer = before === (parsed.storageUrl || '') || (/^http:/i.test(before) && before.replace(/^http:/i, 'https:') === parsed.storageUrl);
      const elsewhere = !sameServer || existing.shareOwnerId !== parsed.ownerId;
      if (yours || elsewhere) {
        return { ok: false, message: 'You already have this class. Unlink it first to use a different invite for it.' };
      }
    }

    if (!existing) {
      if (Object.keys(index.classes).length >= MAX_CLASSES) {
        return { ok: false, message: `You can have up to ${MAX_CLASSES} classes. Delete one you don’t need first.` };
      }
      const id = crypto.randomUUID();
      const wanted = text(parsed.name, MAX_CLASS_NAME) || 'Shared Class';
      const taken = (name) => Object.values(index.classes).some((c) => c.name.toLowerCase() === name.toLowerCase());
      let name = wanted;
      for (let n = 2; taken(name) && n < 100; n++) name = `${wanted.slice(0, MAX_CLASS_NAME - 5).trim()} (${n})`;
      existing = {
        id,
        name,
        color: colorOf(parsed.color),
        createdAt: new Date().toISOString(),
        rev: 1,
        dirty: true,
        onServer: false,
        serverUpdatedAt: '',
      };
      index.classes[id] = existing;
    }

    Object.assign(existing, {
      shareId: parsed.shareId,
      shareUrl: parsed.storageUrl || '',
      shareToken: parsed.shareToken || '',
      sharePin: parsed.pin || '',
      shareNeedsInvite: false,
      shareOwnerId: parsed.ownerId || '',
      shareOwnerName: parsed.ownerName || '',
    });
    // The account hears it's on a server, so it isn't shared through it as well.
    if (!existing.sharedOnServer) {
      existing.sharedOnServer = true;
      existing.rev = (existing.rev || 0) + 1;
      existing.dirty = true;
    }
    writeIndex();
    emit();
    later(0);

    try {
      const { added } = await syncOneSharedClass(existing, user);
      emit();
      return { ok: true, id: existing.id, name: existing.name, added };
    } catch (err) {
      return { ok: false, message: `Linked class, but couldn’t reach shared storage: ${err.message}` };
    }
  }

  // Leaves a shared class, or stops sharing your own. The class and your lectures
  // in it stay. Through the account, everyone else is out of your own (setup.sql).
  // `force`: a class on a server from another computer, which only that one
  // unlinks; forgotten here anyway (that computer is gone, say). If it still has
  // it, it says so again at its next sync.
  function unlinkSharedClass(id, { force = false } = {}) {
    const key = String(id || '').toLowerCase();
    const cls = index?.classes[key];
    if (!cls) return { ok: false };
    if (cls.sharedOnServer && !sharedOnServerHere(cls) && cls.shareVia !== 'account') {
      if (!force) return { ok: false, message: 'This class is shared on a storage server from another of your computers. Unlink it there.' };
      cls.sharedOnServer = false;
      cls.flagPending = true;
      cls.rev = (cls.rev || 0) + 1;
      cls.dirty = true;
      writeIndex();
      emit();
      later(0);
      return { ok: true };
    }
    if (cls.shareVia === 'account' && cls.shareId) {
      const owner = isMe(cls.shareOwnerId);
      index.accountLeaves = [...(index.accountLeaves || []).filter((l) => l.shareId !== cls.shareId), { shareId: cls.shareId, owner }];
    } else if (cls.shareId) {
      // Stops sharing your lectures too: their copies come off the class's storage.
      for (const meta of sharedFrom(key)) unshare(meta, cls);
    }
    // Not on a server any more: the account hears so with the next upload.
    if (sharedOnServerHere(cls)) {
      cls.sharedOnServer = false;
      cls.flagPending = true;
      cls.rev = (cls.rev || 0) + 1;
      cls.dirty = true;
    }
    dropShare(cls);
    writeIndex();
    emit();
    later(0);
    return { ok: true };
  }

  function setPreferredPrimary(id, siblingIds = []) {
    if (!index || !ID.test(String(id || ''))) return { ok: false };
    const cleanId = String(id).toLowerCase();
    const remove = new Set((siblingIds || []).map((s) => String(s).toLowerCase()));
    const next = (index.preferredPrimary || []).filter((x) => !remove.has(x) && x !== cleanId);
    next.push(cleanId);
    index.preferredPrimary = next;
    writeIndex();
    emit();
    return { ok: true };
  }

  async function runSync() {
    const client = getClient();
    const forUser = user;
    if (!index || !forUser) return;
    if (!client) {
      kickExternal(forUser);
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
      // An account whose database hasn't got the classes yet keeps them (and
      // moves) waiting here; its lectures still sync.
      const noClasses = (err) => {
        if (classify(err) !== 'unavailable') return false;
        classesOk = false;
        return true;
      };
      for (const id of classesOk ? [...index.deletedClasses] : []) {
        const { error } = await client.from('classes').delete().eq('id', id);
        if (error && noClasses(error)) break;
        if (error) throw error;
        if (user !== forUser) return;
        index.deletedClasses = index.deletedClasses.filter((x) => x !== id);
        writeIndex();
      }
      if (list) {
        const [listed, quota, classRows] = await Promise.all([listAll(client), client.rpc('lecture_quota'), listClasses(client)]);
        if (quota.error) throw quota.error;
        if (user !== forUser) return;
        // Whether the account has the classes, found out again from these answers.
        classesOk = listed.withClasses && classRows !== null;
        index.quota = number(Number(quota.data)) || DEFAULT_QUOTA;
        merge(listed.rows);
        if (classesOk) mergeClasses(classRows);
        writeIndex();
        emit();
      }
      let full = false;
      let problem = null;
      // Classes before lectures, so a lecture never names a class the account hasn't got yet.
      for (const info of Object.values(index.classes).filter((c) => c.dirty || !c.onServer)) {
        if (!classesOk) break;
        if (!index.classes[info.id]) continue;
        try {
          await uploadClass(client, info.id);
        } catch (err) {
          if (noClasses(err)) break;
          if (classify(err) !== 'error') throw err;
          problem = err;
        }
        if (user !== forUser) return;
      }
      const waiting = Object.values(index.lectures)
        .filter((m) => ((m.dirty || !m.onServer) && (m.hasBody || m.onServer)) || (m.classDirty && m.onServer))
        .sort((a, b) => a.startedAt.localeCompare(b.startedAt));
      for (const meta of waiting) {
        if (!index.lectures[meta.id]) continue;
        const changed = meta.dirty || !meta.onServer;
        if (!changed && !classesOk) continue;
        try {
          if (!changed) await uploadMove(client, meta.id);
          else if ((await upload(client, meta.id)) === 'full') full = true;
        } catch (err) {
          if (!changed && noClasses(err)) continue;
          // One lecture the account refuses doesn't hold up the others.
          if (classify(err) !== 'error') throw err;
          problem = err;
        }
        if (user !== forUser) return;
      }
      // Classes shared through the account, now that this account's own are up.
      // A problem there doesn't hold up the rest; the next list tries again.
      if (classesOk) {
        try {
          await syncAccountShares(client, forUser, { list });
        } catch {
          // (Offline, or the account hasn't got them yet.)
        }
        if (user !== forUser || !index) return;
      }
      if (problem) throw problem;
      kickExternal(forUser);
      failures = 0;
      setSync(full ? 'full' : 'synced');
      if (classesShown !== classesOk) emit();
    } catch (err) {
      if (user !== forUser || !index) return;
      const kind = classify(err);
      kickExternal(forUser);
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
    upgrading = false;
    index = loadIndex();
    retireShares();
    upgrading = false;
    classesOk = true;
    sync = { state: 'idle', message: '' };
    emit();
    later(0, { list: true });
  }

  // Your classes shared on a server this app ran and doesn't any more (the
  // friend host "Share classes from this computer" was one) aren't shared now:
  // nobody can reach it. Shared again, they go through the account.
  function retireShares() {
    const secrets = (typeof getRetiredSecrets === 'function' ? getRetiredSecrets() || [] : []).filter(Boolean);
    if (!secrets.length) return;
    const retired = (token) => Boolean(token) && secrets.some((secret) => verifyClassToken(secret, token));
    // A friend let into one of yours there (through its class list, so under the
    // class's own id) left it with neither address nor token: with no storage
    // either, it's nowhere. Looked at once, on the first start after the upgrade,
    // so a folder share whose storage is only switched off now and then stays.
    const nowhere = (cls) => upgrading && cls.shareId === cls.id && !cls.shareUrl && !cls.shareToken && !storageForClass(cls);
    let changed = false;
    for (const cls of Object.values(index.classes)) {
      if (!cls.shareId || cls.shareVia === 'account' || !(retired(cls.shareToken) || nowhere(cls))) continue;
      if (cls.shareOwnerId && !isMe(cls.shareOwnerId)) continue;
      dropShare(cls);
      cls.sharedOnServer = false;
      cls.flagPending = true;
      cls.rev = (cls.rev || 0) + 1;
      cls.dirty = true;
      changed = true;
    }
    const deletes = index.sharedDeletes.filter((d) => !retired(d.shareToken));
    if (deletes.length !== index.sharedDeletes.length) {
      index.sharedDeletes = deletes;
      changed = true;
    }
    if (changed) writeIndex();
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
    sharedHere.clear();
    sync = { state: 'idle', message: '' };
    emit();
  }

  // The home screen opened, or the window came back: check the account for changes.
  function refresh() {
    later(0, { list: true });
  }

  return {
    start,
    stop,
    status,
    save,
    saveNow,
    rename,
    remove,
    open,
    adopted,
    refresh,
    move,
    addClass,
    changeClass,
    removeClass,
    shareClass,
    getClassInvite,
    joinSharedClass,
    unlinkSharedClass,
    setPreferredPrimary,
  };
}

module.exports = { createLibrary, cleanMeta, cleanClass, classify, sizeOf, DEFAULT_QUOTA, MAX_CLASSES };
