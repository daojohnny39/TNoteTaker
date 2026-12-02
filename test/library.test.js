'use strict';

// Tests for src/library.js: saved lectures on this computer, and syncing them
// with the account. A small in-memory stand-in plays the Supabase table, with
// the same size sum and allowance check as the trigger in supabase/setup.sql.
// Like the real API, it refuses tables and columns setup.sql doesn't make.

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { createLibrary, cleanMeta, classify, sizeOf, DEFAULT_QUOTA } = require('../src/library.js');
const { parseSetup } = require('../scripts/check-supabase.js');

const SCHEMA = parseSetup(fs.readFileSync(path.join(__dirname, '..', 'supabase', 'setup.sql'), 'utf8'));
// Everything a query named that setup.sql doesn't make; the last test checks it's empty.
const strays = new Set();

const USER = '11111111-2222-4333-8444-555555555555';
const OTHER = '99999999-2222-4333-8444-555555555555';
const id = (n) => `aaaaaaaa-bbbb-4ccc-8ddd-${String(n).padStart(12, '0')}`;
const tempDir = () => fs.mkdtempSync(path.join(os.tmpdir(), 'tnt-library-'));

// The `lectures` table and lecture_quota(), for one signed-in account.
// The names in a query that setup.sql doesn't make.
function strayNames(q) {
  if (q.op === 'rpc') return SCHEMA.functions.some((f) => f.name === q.fn) ? [] : [`function ${q.fn}()`];
  const table = SCHEMA.tables.find((t) => t.name === q.table);
  if (!table) return [`table ${q.table}`];
  const named = [...(q.columns ? q.columns.split(',') : []), ...Object.keys(q.row ?? {}), ...Object.keys(q.filters), ...q.order, ...(q.conflict ? [q.conflict] : [])];
  return named.filter((column) => !table.columns.includes(column)).map((column) => `column ${q.table}.${column}`);
}

function fakeAccount({ quota = DEFAULT_QUOTA } = {}) {
  const rows = new Map();
  let clock = 0;
  const account = { rows, quota, offline: false, missing: false, requests: [] };
  const bytes = (s) => Buffer.byteLength(s || '');
  function write(row, existing) {
    const next = { ...existing, ...row };
    next.size = 256 + bytes(next.title) + bytes(next.preview) + bytes(next.body);
    const others = [...rows.values()].filter((r) => r.id !== next.id).reduce((sum, r) => sum + r.size, 0);
    if (next.size > (existing?.size ?? 0) && others + next.size > account.quota) {
      return { error: { code: 'P0001', message: 'TNT_STORAGE_FULL' } };
    }
    next.updated_at = `2026-12-02T00:00:${String(++clock).padStart(2, '0')}Z`;
    rows.set(next.id, next);
    return { data: [next] };
  }
  function run(q) {
    account.requests.push(q.op);
    const stray = strayNames(q);
    if (stray.length) {
      for (const name of stray) strays.add(name);
      return { data: null, error: { code: stray[0].startsWith('column') ? '42703' : 'PGRST205', message: `${stray[0]} doesn't exist` } };
    }
    if (account.offline) return { data: null, error: { message: 'TypeError: fetch failed' } };
    if (account.missing) return { data: null, error: { code: 'PGRST205', message: "Could not find the table 'public.lectures'" } };
    const pick = (row) => (q.columns ? Object.fromEntries(q.columns.split(',').map((c) => [c, row[c]])) : row);
    if (q.op === 'rpc') return { data: account.quota };
    const matches = (row) => Boolean(row) && Object.entries(q.filters).every(([column, value]) => row[column] === value);
    if (q.op === 'select') {
      if (q.filters.id) {
        const row = rows.get(q.filters.id);
        return { data: matches(row) ? pick(row) : null };
      }
      const all = [...rows.values()].sort((a, b) => b.started_at.localeCompare(a.started_at));
      return { data: all.slice(q.range[0], q.range[1] + 1).map(pick) };
    }
    if (q.op === 'upsert') {
      const result = write(q.row, rows.get(q.row.id));
      return result.error ? result : { data: result.data.map(pick) };
    }
    if (q.op === 'update') {
      const existing = rows.get(q.filters.id);
      if (!matches(existing)) return { data: [] };
      const result = write(q.row, existing);
      return result.error ? result : { data: result.data.map(pick) };
    }
    if (q.op === 'delete') {
      rows.delete(q.filters.id);
      return { data: null };
    }
    throw new Error(`unexpected ${q.op}`);
  }
  function builder(q) {
    const b = {
      select(columns) {
        if (!q.op) q.op = 'select';
        q.columns = columns;
        return b;
      },
      upsert(row, options) {
        q.op = 'upsert';
        q.row = row;
        q.conflict = options?.onConflict;
        return b;
      },
      update(row) {
        q.op = 'update';
        q.row = row;
        return b;
      },
      delete() {
        q.op = 'delete';
        return b;
      },
      eq(column, value) {
        q.filters[column] = value;
        return b;
      },
      order(column) {
        q.order.push(column);
        return b;
      },
      range(from, to) {
        q.range = [from, to];
        return b;
      },
      maybeSingle: () => b,
      then: (resolve, reject) => Promise.resolve().then(() => run(q)).then(resolve, reject),
    };
    return b;
  }
  account.client = {
    from: (table) => builder({ table, filters: {}, order: [] }),
    rpc: (fn) => builder({ op: 'rpc', fn, filters: {}, order: [] }),
  };
  return account;
}

// Timers the test runs by hand.
function fakeTimers() {
  let next = 1;
  const pending = new Map();
  return {
    setTimeout(fn) {
      pending.set(next, fn);
      return next++;
    },
    clearTimeout(handle) {
      pending.delete(handle);
    },
    async flush() {
      for (let round = 0; round < 20 && pending.size; round++) {
        const fns = [...pending.values()];
        pending.clear();
        for (const fn of fns) fn();
        await new Promise((resolve) => setTimeout(resolve, 5));
      }
    },
  };
}

function setup(t, { quota, dataDir } = {}) {
  const dir = dataDir || tempDir();
  if (!dataDir) t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const account = fakeAccount({ quota });
  const timers = fakeTimers();
  const changes = [];
  const library = createLibrary({ dataDir: dir, getClient: () => account.client, onChange: (s) => changes.push(s), timers });
  return { dir, account, timers, library, changes };
}

const meta = (n, extra = {}) => ({ id: id(n), title: `Lecture ${n}`, startedAt: `2026-12-0${n}T10:00:00Z`, duration: 3000, preview: 'Glycolysis · Krebs cycle', noteCount: 4, ...extra });
const body = (words = 'the mitochondria is the powerhouse of the cell') => ({ v: 1, paragraphs: [{ s: 0, w: [[words, 0, 5, 1]] }] });

test('a saved lecture is kept on this computer at once, then uploaded', async (t) => {
  const { account, timers, library } = setup(t);
  library.start(USER);
  const saved = await library.save({ meta: meta(1), data: body() });
  assert.equal(saved.ok, true);
  assert.ok(saved.size > 0);
  let status = library.status();
  assert.equal(status.lectures.length, 1);
  assert.equal(status.lectures[0].local, true);
  assert.equal(status.used, saved.size);
  await timers.flush();
  status = library.status();
  assert.equal(status.sync.state, 'synced');
  assert.equal(status.lectures[0].local, false);
  const row = account.rows.get(id(1));
  assert.equal(row.title, 'Lecture 1');
  // The size here is the same sum the table makes.
  assert.equal(row.size, saved.size);
  assert.equal(status.used, row.size);
  const opened = await library.open(id(1));
  assert.deepEqual(opened.data, body());
});

test('uploads after saves skip the list; opening the home screen reads it', async (t) => {
  const { account, timers, library } = setup(t);
  library.start(USER);
  await timers.flush();
  account.requests.length = 0;
  await library.save({ meta: meta(1), data: body() });
  await timers.flush();
  assert.deepEqual(account.requests, ['upsert']);
  account.requests.length = 0;
  library.refresh();
  await timers.flush();
  assert.ok(account.requests.includes('select'));
  assert.ok(account.requests.includes('rpc'));
});

test('another computer sees the lecture, downloads it when opened, and sees renames and deletes', async (t) => {
  const first = setup(t);
  first.library.start(USER);
  await first.library.save({ meta: meta(1), data: body() });
  await first.timers.flush();

  // A second computer on the same account.
  const dir = tempDir();
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const timers = fakeTimers();
  const second = createLibrary({ dataDir: dir, getClient: () => first.account.client, timers });
  second.start(USER);
  await timers.flush();
  assert.deepEqual(second.status().lectures.map((l) => [l.title, l.local]), [['Lecture 1', false]]);
  const opened = await second.open(id(1));
  assert.equal(opened.ok, true);
  assert.deepEqual(opened.data, body());

  await second.rename(id(1), '  Biology   101 ');
  await timers.flush();
  assert.equal(first.account.rows.get(id(1)).title, 'Biology 101');
  first.library.refresh();
  await first.timers.flush();
  assert.equal(first.library.status().lectures[0].title, 'Biology 101');

  second.remove(id(1));
  await timers.flush();
  assert.equal(first.account.rows.size, 0);
  first.library.refresh();
  await first.timers.flush();
  assert.equal(first.library.status().lectures.length, 0);
  assert.equal(fs.existsSync(path.join(first.dir, USER, `${id(1)}.br`)), false);
});

test('a lecture changed on another computer is downloaded again', async (t) => {
  const { account, timers, library, dir } = setup(t);
  library.start(USER);
  await library.save({ meta: meta(1), data: body('first version') });
  await timers.flush();
  // Edited elsewhere: the account's copy is newer.
  const newer = Buffer.from(require('node:zlib').brotliCompressSync(Buffer.from(JSON.stringify(body('second version'))))).toString('base64');
  account.rows.set(id(1), { ...account.rows.get(id(1)), body: newer, updated_at: '2026-12-03T00:00:00Z' });
  library.refresh();
  await timers.flush();
  assert.equal(fs.existsSync(path.join(dir, USER, `${id(1)}.br`)), false);
  assert.deepEqual((await library.open(id(1))).data, body('second version'));
});

test('offline, lectures save here and upload once the account is back', async (t) => {
  const { account, timers, library } = setup(t);
  account.offline = true;
  library.start(USER);
  await timers.flush();
  assert.equal(library.status().sync.state, 'offline');
  await library.save({ meta: meta(1), data: body() });
  await timers.flush();
  assert.equal(library.status().lectures[0].local, true);
  assert.equal((await library.open(id(1))).ok, true);
  account.offline = false;
  library.refresh();
  await timers.flush();
  assert.equal(library.status().sync.state, 'synced');
  assert.equal(account.rows.size, 1);
});

test('without the table set up, lectures stay on this computer', async (t) => {
  const { account, timers, library } = setup(t);
  account.missing = true;
  library.start(USER);
  await library.save({ meta: meta(1), data: body() });
  await timers.flush();
  assert.equal(library.status().sync.state, 'unavailable');
  assert.equal(library.status().lectures.length, 1);
});

test('a save over the allowance is refused by the account, and a delete makes room', async (t) => {
  const { account, timers, library } = setup(t);
  library.start(USER);
  const big = (n) => ({ v: 1, filler: Array.from({ length: 200 }, (_, i) => `${n}-${i}-${Math.sin(i * n)}`) });
  const { size } = await library.save({ meta: meta(1), data: big(1) });
  account.quota = Math.round(size * 1.5);
  await timers.flush();
  assert.equal(library.status().sync.state, 'synced');
  await library.save({ meta: meta(2), data: big(2) });
  await timers.flush();
  let status = library.status();
  assert.equal(status.sync.state, 'full');
  assert.equal(status.quota, account.quota);
  assert.ok(status.used > status.quota);
  assert.deepEqual(status.lectures.map((l) => [l.id, l.full]).sort(), [[id(1), false], [id(2), true]]);
  assert.equal(account.rows.size, 1);
  library.remove(id(1));
  await timers.flush();
  status = library.status();
  assert.equal(status.sync.state, 'synced');
  assert.deepEqual([...account.rows.keys()], [id(2)]);
});

test('saves land in order, and one after a delete is dropped', async (t) => {
  const { timers, library } = setup(t);
  library.start(USER);
  const a = library.save({ meta: meta(1), data: body('one') });
  const b = library.save({ meta: meta(1), data: body('two') });
  await Promise.all([a, b]);
  assert.deepEqual((await library.open(id(1))).data, body('two'));
  const late = library.save({ meta: meta(1), data: body('three') });
  library.remove(id(1));
  assert.equal((await late).ok, false);
  assert.equal(library.status().lectures.length, 0);
  await timers.flush();
});

test('a save while the window closes lands at once and uploads next time', async (t) => {
  const first = setup(t);
  first.account.offline = true;
  first.library.start(USER);
  assert.equal(first.library.saveNow({ meta: meta(1), data: body() }).ok, true);
  first.library.stop();
  // The next launch.
  const timers = fakeTimers();
  const again = createLibrary({ dataDir: first.dir, getClient: () => first.account.client, timers });
  first.account.offline = false;
  again.start(USER);
  assert.equal(again.status().lectures.length, 1);
  await timers.flush();
  assert.equal(first.account.rows.size, 1);
  assert.deepEqual((await again.open(id(1))).data, body());
});

test('each account has its own lectures on a shared computer', async (t) => {
  const { library, timers } = setup(t);
  library.start(USER);
  await library.save({ meta: meta(1), data: body() });
  library.start(OTHER);
  assert.equal(library.status().lectures.length, 0);
  library.stop();
  assert.equal(library.status().ready, false);
  assert.equal((await library.save({ meta: meta(2), data: body() })).ok, false);
  await timers.flush();
});

test('card details from the window are checked and trimmed', () => {
  assert.equal(cleanMeta({ id: '../../etc' }), null);
  assert.equal(cleanMeta(null), null);
  const clean = cleanMeta({ id: id(1).toUpperCase(), title: ` ${'x'.repeat(300)} `, startedAt: 'never', duration: -5, preview: 'a\n\nb', noteCount: 2.7 });
  assert.equal(clean.id, id(1));
  assert.equal(clean.title.length, 200);
  assert.ok(Number.isFinite(Date.parse(clean.startedAt)));
  assert.equal(clean.duration, 0);
  assert.equal(clean.preview, 'a b');
  assert.equal(cleanMeta({ id: id(1), title: 'Null\u0000byte' }).title, 'Null byte');
  assert.equal(clean.noteCount, 2);
  assert.equal(cleanMeta({ id: id(1), title: '   ' }).title, 'Untitled lecture');
});

test('errors from the account are sorted into what the home screen can say', () => {
  assert.equal(classify({ message: 'TypeError: fetch failed' }), 'offline');
  assert.equal(classify({ code: 'PGRST205', message: 'Could not find the table' }), 'unavailable');
  assert.equal(classify({ code: 'P0001', message: 'TNT_STORAGE_FULL' }), 'full');
  assert.equal(classify({ code: '23505', message: 'duplicate key' }), 'error');
  assert.equal(sizeOf('ab', 'é', 3), 256 + 2 + 2 + 4);
});

test('a lecture deleted while its first upload is on its way is deleted from the account too', async (t) => {
  const { account, timers, library } = setup(t);
  library.start(USER);
  await timers.flush();
  await library.save({ meta: meta(1), data: body() });
  // The upload starts, and the delete comes before it's done.
  const flushing = timers.flush();
  library.remove(id(1));
  await flushing;
  await timers.flush();
  assert.equal(account.rows.size, 0);
  library.refresh();
  await timers.flush();
  assert.equal(library.status().lectures.length, 0);
});

test('one lecture the account refuses does not hold up the others', async (t) => {
  const { account, timers, library } = setup(t);
  library.start(USER);
  await timers.flush();
  const upsert = account.client.from;
  account.client.from = (table) => {
    const b = upsert(table);
    const original = b.upsert;
    b.upsert = (row, options) => (row.id === id(1) ? { select: async () => ({ error: { code: '22P05', message: 'unsupported Unicode escape sequence' } }) } : original(row, options));
    return b;
  };
  await library.save({ meta: meta(1), data: body('bad') });
  await library.save({ meta: meta(2), data: body('good') });
  await timers.flush();
  assert.deepEqual([...account.rows.keys()], [id(2)]);
  assert.equal(library.status().sync.state, 'error');
  assert.equal(library.status().lectures.find((l) => l.id === id(1)).local, true);
});

test('a lecture changed on another computer says when', async (t) => {
  const { account, timers, library } = setup(t);
  library.start(USER);
  await library.save({ meta: meta(1), data: body() });
  await timers.flush();
  assert.equal(library.status().lectures[0].changedAt, 0);
  account.rows.set(id(1), { ...account.rows.get(id(1)), title: 'Edited elsewhere', updated_at: '2026-12-03T00:00:00Z' });
  library.refresh();
  await timers.flush();
  const [lecture] = library.status().lectures;
  assert.equal(lecture.title, 'Edited elsewhere');
  assert.ok(lecture.changedAt > 0);
});

test('an offline state stays on show while it is tried again', async (t) => {
  const { account, timers, library, changes } = setup(t);
  account.offline = true;
  library.start(USER);
  await timers.flush();
  changes.length = 0;
  library.refresh();
  await timers.flush();
  assert.ok(changes.every((s) => s.sync.state === 'offline'));
});

test('a lecture changed on another computer since this one saw it is kept as a copy, not written over', async (t) => {
  const { account, timers, library } = setup(t);
  library.start(USER);
  await library.save({ meta: meta(1), data: body('first') });
  await timers.flush();
  // Another computer records more; this one, not having looked, fixes a typo.
  const zlib = require('node:zlib');
  const theirs = zlib.brotliCompressSync(Buffer.from(JSON.stringify(body('thirty more minutes')))).toString('base64');
  account.rows.set(id(1), { ...account.rows.get(id(1)), body: theirs, updated_at: '2026-12-09T00:00:00Z' });
  await library.save({ meta: meta(1), data: body('first, typo fixed') });
  await timers.flush();
  assert.equal(account.rows.get(id(1)).body, theirs);
  const status = library.status();
  const original = status.lectures.find((l) => l.id === id(1));
  const copy = status.lectures.find((l) => l.id === original.copiedTo);
  assert.equal(copy.title, 'Lecture 1 (this computer’s copy)');
  assert.ok(account.rows.has(copy.id));
  assert.deepEqual((await library.open(copy.id)).data, body('first, typo fixed'));
  // A save still meant for the original goes to the copy, until the original is opened again.
  const late = await library.save({ meta: meta(1), data: body('typo fixed again') });
  assert.equal(late.id, copy.id);
  const opened = await library.open(id(1));
  assert.deepEqual(opened.data, body('thirty more minutes'));
  assert.equal((await library.save({ meta: meta(1), data: body('not on screen yet') })).id, copy.id);
  library.adopted(id(1), opened.version);
  assert.equal((await library.save({ meta: meta(1), data: body('on top of theirs') })).id, id(1));
  await timers.flush();
  assert.notEqual(account.rows.get(id(1)).body, theirs);
});

test('a lecture deleted on another computer but changed here goes back up', async (t) => {
  const { account, timers, library } = setup(t);
  library.start(USER);
  await library.save({ meta: meta(1), data: body('first') });
  await timers.flush();
  account.rows.delete(id(1));
  await library.save({ meta: meta(1), data: body('changed here') });
  await timers.flush();
  assert.ok(account.rows.has(id(1)));
  assert.equal(library.status().lectures.length, 1);
});

test('a save from a screen that still shows the old version, after the list says it changed, becomes a copy', async (t) => {
  const { account, timers, library } = setup(t);
  library.start(USER);
  await library.save({ meta: meta(1), data: body('first') });
  await timers.flush();
  const zlib = require('node:zlib');
  const theirs = zlib.brotliCompressSync(Buffer.from(JSON.stringify(body('thirty more minutes')))).toString('base64');
  account.rows.set(id(1), { ...account.rows.get(id(1)), body: theirs, updated_at: '2026-12-09T00:00:00Z' });
  library.refresh();
  await timers.flush();
  // The screen here hasn't reloaded yet, and saves what it shows.
  const result = await library.save({ meta: meta(1), data: body('first, typo fixed') });
  assert.notEqual(result.id, id(1));
  await timers.flush();
  assert.equal(account.rows.get(id(1)).body, theirs);
  assert.equal(account.rows.get(result.id).title, 'Lecture 1 (this computer’s copy)');
  // Opened again from the account and on screen, it saves to itself.
  const opened = await library.open(id(1));
  assert.deepEqual(opened.data, body('thirty more minutes'));
  library.adopted(id(1), opened.version);
  assert.equal((await library.save({ meta: meta(1), data: body('on top of theirs') })).id, id(1));
});

test('a reload that fails leaves the protection on', async (t) => {
  const { account, timers, library } = setup(t);
  library.start(USER);
  await library.save({ meta: meta(1), data: body('first') });
  await timers.flush();
  const zlib = require('node:zlib');
  const theirs = zlib.brotliCompressSync(Buffer.from(JSON.stringify(body('theirs')))).toString('base64');
  account.rows.set(id(1), { ...account.rows.get(id(1)), body: theirs, updated_at: '2026-12-09T00:00:00Z' });
  library.refresh();
  await timers.flush();
  account.offline = true;
  assert.equal((await library.open(id(1))).ok, false);
  account.offline = false;
  const saved = await library.save({ meta: meta(1), data: body('old screen') });
  assert.notEqual(saved.id, id(1));
  await timers.flush();
  assert.equal(account.rows.get(id(1)).body, theirs);
});

test('adopting a version that is no longer the newest leaves the protection on', async (t) => {
  const { account, timers, library } = setup(t);
  library.start(USER);
  await library.save({ meta: meta(1), data: body('first') });
  await timers.flush();
  const zlib = require('node:zlib');
  const edit = (words, stamp) => account.rows.set(id(1), { ...account.rows.get(id(1)), body: zlib.brotliCompressSync(Buffer.from(JSON.stringify(body(words)))).toString('base64'), updated_at: stamp });
  edit('second', '2026-12-09T00:00:00Z');
  library.refresh();
  await timers.flush();
  const opened = await library.open(id(1));
  // Changed again before it's on screen.
  edit('third', '2026-12-09T00:00:01Z');
  library.refresh();
  await timers.flush();
  assert.equal(library.adopted(id(1), opened.version).ok, false);
  assert.equal(library.status().lectures.find((l) => l.id === id(1)).copiedTo, null);
  assert.notEqual((await library.save({ meta: meta(1), data: body('second, edited') })).id, id(1));
});

test('an upload that went through but whose reply was lost is not taken for a change elsewhere', async (t) => {
  const { account, timers, library } = setup(t);
  library.start(USER);
  await library.save({ meta: meta(1), data: body('first') });
  await timers.flush();
  // The next update reaches the account, but its reply doesn't come back.
  const from = account.client.from;
  let dropped = false;
  account.client.from = (table) => {
    const b = from(table);
    const update = b.update;
    b.update = (row) => {
      const q = update(row);
      const then = q.then;
      q.then = (resolve, reject) => then((result) => {
        if (dropped) return resolve(result);
        dropped = true;
        return reject(new TypeError('fetch failed'));
      }, reject);
      return q;
    };
    return b;
  };
  await library.save({ meta: meta(1), data: body('second') });
  await library.save({ meta: meta(1), data: body('third') });
  // (The fake timers run the retry at once.)
  await timers.flush();
  assert.ok(dropped);
  assert.equal(library.status().lectures.length, 1);
  assert.equal(account.rows.size, 1);
  assert.equal(library.status().sync.state, 'synced');
  const zlib = require('node:zlib');
  assert.deepEqual(JSON.parse(zlib.brotliDecompressSync(Buffer.from(account.rows.get(id(1)).body, 'base64'))), body('third'));
});

test('the version open() gives is the one its body is, even if a refresh lands while it is read', async (t) => {
  const { account, timers, library } = setup(t);
  library.start(USER);
  await library.save({ meta: meta(1), data: body('first') });
  await timers.flush();
  const zlib = require('node:zlib');
  const edit = (words, stamp) => account.rows.set(id(1), { ...account.rows.get(id(1)), body: zlib.brotliCompressSync(Buffer.from(JSON.stringify(body(words)))).toString('base64'), updated_at: stamp });
  edit('second', '2026-12-09T00:00:00Z');
  library.refresh();
  await timers.flush();
  await library.open(id(1)); // downloads the second version
  // Opened again from this computer's copy, while a third version arrives.
  edit('third', '2026-12-09T00:00:01Z');
  const opening = library.open(id(1));
  // The refresh lands while the body is decompressed (the stand-in account
  // answers in microtasks; Brotli runs on the thread pool).
  library.refresh();
  await timers.flush();
  const opened = await opening;
  assert.deepEqual(opened.data, body('second'));
  assert.equal(opened.version, '2026-12-09T00:00:00Z');
  assert.equal(library.adopted(id(1), opened.version).ok, false);
});

// Last, so it sees every query the tests above made.
test('every query names only tables and columns that supabase/setup.sql makes', () => {
  assert.deepEqual([...strays], []);
});
