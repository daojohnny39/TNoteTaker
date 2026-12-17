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
const { createLibrary, cleanMeta, cleanClass, classify, sizeOf, DEFAULT_QUOTA, MAX_CLASSES } = require('../src/library.js');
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
  const rows = new Map(); // the lectures table
  const classes = new Map(); // the classes table
  let clock = 0;
  const account = { rows, classes, quota, offline: false, missing: false, requests: [] };
  const bytes = (s) => Buffer.byteLength(s || '');
  const stamp = () => `2026-12-02T00:${String(Math.floor(++clock / 60)).padStart(2, '0')}:${String(clock % 60).padStart(2, '0')}Z`;
  function write(table, row, existing) {
    const next = { ...existing, ...row };
    if (table === rows) {
      next.size = 256 + bytes(next.title) + bytes(next.preview) + bytes(next.body);
      const others = [...rows.values()].filter((r) => r.id !== next.id).reduce((sum, r) => sum + r.size, 0);
      if (next.size > (existing?.size ?? 0) && others + next.size > account.quota) {
        return { error: { code: 'P0001', message: 'TNT_STORAGE_FULL' } };
      }
    }
    // As the trigger: a lecture whose class alone changed keeps its version.
    const same = table === rows && existing && ['title', 'started_at', 'duration', 'preview', 'note_count', 'body'].every((c) => next[c] === existing[c]);
    next.updated_at = same ? existing.updated_at : stamp();
    table.set(next.id, next);
    return { data: [next] };
  }
  function run(q) {
    account.requests.push(q.table === 'classes' ? `${q.op} classes` : q.op);
    // A database that hasn't had setup.sql since classes came.
    if (account.noClasses) {
      if (q.table === 'classes') return { data: null, error: { code: 'PGRST205', message: "Could not find the table 'public.classes' in the schema cache" } };
      const named = [...(q.columns ? q.columns.split(',') : []), ...Object.keys(q.row ?? {})];
      if (named.includes('class_id')) return { data: null, error: { code: '42703', message: 'column lectures.class_id does not exist' } };
    }
    const stray = strayNames(q);
    // The write happens, but its answer never arrives.
    const lost = account.loseNextReply && ['upsert', 'update'].includes(q.op);
    if (lost) {
      account.loseNextReply = false;
      const result = run({ ...q });
      account.requests.pop();
      if (!result.error) {
        account.afterLostReply?.();
        return { data: null, error: { message: 'TypeError: fetch failed' } };
      }
    }
    if (stray.length) {
      for (const name of stray) strays.add(name);
      return { data: null, error: { code: stray[0].startsWith('column') ? '42703' : 'PGRST205', message: `${stray[0]} doesn't exist` } };
    }
    if (account.offline) return { data: null, error: { message: 'TypeError: fetch failed' } };
    if (account.missing) return { data: null, error: { code: 'PGRST205', message: "Could not find the table 'public.lectures'" } };
    const pick = (row) => (q.columns ? Object.fromEntries(q.columns.split(',').map((c) => [c, row[c] ?? null])) : row);
    if (q.op === 'rpc') return { data: account.quota };
    const table = q.table === 'classes' ? classes : rows;
    const matches = (row) => Boolean(row) && Object.entries(q.filters).every(([column, value]) => row[column] === value);
    if (q.op === 'select') {
      if (q.filters.id) {
        const row = table.get(q.filters.id);
        return { data: matches(row) ? pick(row) : null };
      }
      const all = [...table.values()].sort((a, b) => (table === rows ? b.started_at.localeCompare(a.started_at) : a.created_at.localeCompare(b.created_at)));
      return { data: all.slice(q.range[0], q.range[1] + 1).map(pick) };
    }
    if (q.op === 'upsert') {
      const result = write(table, q.row, table.get(q.row.id));
      return result.error ? result : { data: result.data.map(pick) };
    }
    if (q.op === 'update') {
      const existing = table.get(q.filters.id);
      if (!matches(existing)) return { data: [] };
      const result = write(table, q.row, existing);
      return result.error ? result : { data: result.data.map(pick) };
    }
    if (q.op === 'delete') {
      table.delete(q.filters.id);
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
      // account.delays: { table: ms } holds that table's answers back, to try other orders.
      then: (resolve, reject) => {
        const ms = account.delays?.[q.table];
        return (ms ? new Promise((r) => setTimeout(r, ms)) : Promise.resolve()).then(() => run(q)).then(resolve, reject);
      },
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

const cls = (n, extra = {}) => ({ id: `cccccccc-bbbb-4ccc-8ddd-${String(n).padStart(12, '0')}`, name: `Class ${n}`, color: 'teal', ...extra });

// A second computer signed in to the same account as `first`.
function secondComputer(t, first) {
  const dir = tempDir();
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const timers = fakeTimers();
  const library = createLibrary({ dataDir: dir, getClient: () => first.account.client, timers });
  library.start(USER);
  return { library, timers };
}

test('a class is kept here at once, uploaded, and other computers see it, its changes and its delete', async (t) => {
  const first = setup(t);
  first.library.start(USER);
  assert.deepEqual(first.library.addClass(cls(1, { name: '  Programming   Languages ' })), { ok: true, id: cls(1).id });
  assert.deepEqual(first.library.status().classes.map((c) => [c.name, c.color, c.local]), [['Programming Languages', 'teal', true]]);
  await first.timers.flush();
  assert.equal(first.library.status().classes[0].local, false);
  assert.equal(first.account.classes.get(cls(1).id).name, 'Programming Languages');

  const second = secondComputer(t, first);
  await second.timers.flush();
  assert.deepEqual(second.library.status().classes.map((c) => [c.id, c.name, c.color]), [[cls(1).id, 'Programming Languages', 'teal']]);

  assert.equal(second.library.changeClass(cls(1).id, { name: 'PL', color: 'plum' }).ok, true);
  await second.timers.flush();
  first.library.refresh();
  await first.timers.flush();
  assert.deepEqual(first.library.status().classes.map((c) => [c.name, c.color]), [['PL', 'plum']]);

  second.library.removeClass(cls(1).id);
  await second.timers.flush();
  assert.equal(first.account.classes.size, 0);
  first.library.refresh();
  await first.timers.flush();
  assert.deepEqual(first.library.status().classes, []);
});

test('class names and colors from the window are checked and trimmed', () => {
  assert.equal(cleanClass({ id: '../x', name: 'A' }), null);
  assert.equal(cleanClass({ id: cls(1).id, name: '   ' }), null);
  const clean = cleanClass({ id: cls(1).id.toUpperCase(), name: 'x'.repeat(80), color: 'not a color!' });
  assert.equal(clean.id, cls(1).id);
  assert.equal(clean.name.length, 60);
  assert.equal(clean.color, 'indigo');
  assert.equal(cleanClass({ id: cls(1).id, name: 'A', color: { toString: () => 'teal' } }).color, 'indigo');
  // A color this version doesn't know yet (a newer one added it) is kept.
  assert.equal(cleanClass({ id: cls(1).id, name: 'A', color: 'saffron' }).color, 'saffron');
});

test('a lecture keeps the class it was started in; later saves do not change it, a move does', async (t) => {
  const first = setup(t);
  first.library.start(USER);
  first.library.addClass(cls(1));
  first.library.addClass(cls(2));
  await first.library.save({ meta: meta(1, { classId: cls(1).id }), data: body() });
  assert.equal(first.library.status().lectures[0].classId, cls(1).id);
  // A save sent with another class (one the window built before a move) doesn't move it.
  await first.library.save({ meta: meta(1, { classId: cls(2).id, title: 'Renamed' }), data: body() });
  assert.equal(first.library.status().lectures[0].classId, cls(1).id);
  await first.timers.flush();
  assert.equal(first.account.rows.get(id(1)).class_id, cls(1).id);
  // The classes went up first, so the lecture never names a class the account hasn't got.
  assert.ok(first.account.requests.indexOf('upsert classes') < first.account.requests.indexOf('upsert'));

  assert.deepEqual(await first.library.move([id(1)], cls(2).id), { ok: true, moved: [id(1)] });
  assert.equal(first.library.status().lectures[0].classId, cls(2).id);
  first.account.requests.length = 0;
  const bodyBefore = first.account.rows.get(id(1)).body;
  await first.timers.flush();
  assert.equal(first.account.rows.get(id(1)).class_id, cls(2).id);
  // Only the class went up, not the lecture again.
  assert.deepEqual(first.account.requests, ['update']);
  assert.equal(first.account.rows.get(id(1)).body, bodyBefore);
  // Its new version is this computer's: a later edit here isn't taken for a change elsewhere.
  await first.library.save({ meta: meta(1, { title: 'Edited after the move' }), data: body('edited') });
  await first.timers.flush();
  assert.equal(first.library.status().lectures.length, 1);
  assert.equal(first.account.rows.get(id(1)).title, 'Edited after the move');
  assert.equal(first.account.rows.get(id(1)).class_id, cls(2).id);

  const second = secondComputer(t, first);
  await second.timers.flush();
  assert.equal(second.library.status().lectures[0].classId, cls(2).id);
  // Moved there without opening it (no body on that computer): only its class goes up.
  assert.deepEqual(await second.library.move([id(1)], null), { ok: true, moved: [id(1)] });
  await second.timers.flush();
  assert.equal(first.account.rows.get(id(1)).class_id, null);
  assert.equal(first.account.rows.get(id(1)).title, 'Edited after the move');
});

test('a move on a computer with an older card moves the newer lecture, without writing over it', async (t) => {
  const first = setup(t);
  first.library.start(USER);
  first.library.addClass(cls(1));
  await first.library.save({ meta: meta(1), data: body('first version') });
  await first.timers.flush();
  // The second computer lists it (no body) and opens nothing.
  const second = secondComputer(t, first);
  await second.timers.flush();
  // The first edits it: newer title, preview, notes and body.
  await first.library.save({ meta: meta(1, { title: 'Newer title', preview: 'Newer topics', noteCount: 9 }), data: body('second version') });
  await first.timers.flush();
  const newer = { ...first.account.rows.get(id(1)) };
  // The second, still showing the older card, moves it.
  await second.library.move([id(1)], cls(1).id);
  await second.timers.flush();
  const row = first.account.rows.get(id(1));
  assert.equal(row.class_id, cls(1).id);
  assert.equal(row.title, 'Newer title');
  assert.equal(row.preview, 'Newer topics');
  assert.equal(row.note_count, 9);
  assert.equal(row.body, newer.body);
  // Its next list brings the newer card, still in the class.
  second.library.refresh();
  await second.timers.flush();
  assert.deepEqual(second.library.status().lectures.map((l) => [l.title, l.classId]), [['Newer title', cls(1).id]]);
});

test('a move on a computer that opened an older version moves the lecture, and makes no copy', async (t) => {
  const first = setup(t);
  first.library.start(USER);
  first.library.addClass(cls(1));
  await first.library.save({ meta: meta(1), data: body('first version') });
  await first.timers.flush();
  const second = secondComputer(t, first);
  await second.timers.flush();
  assert.equal((await second.library.open(id(1))).ok, true); // its body is on the second computer now
  await first.library.save({ meta: meta(1, { title: 'Newer title' }), data: body('second version') });
  await first.timers.flush();
  await second.library.move([id(1)], cls(1).id);
  await second.timers.flush();
  assert.equal(first.account.rows.size, 1); // no "(this computer's copy)"
  assert.equal(first.account.rows.get(id(1)).class_id, cls(1).id);
  assert.equal(first.account.rows.get(id(1)).title, 'Newer title');
  second.library.refresh();
  await second.timers.flush();
  assert.deepEqual(second.library.status().lectures.map((l) => [l.title, l.classId]), [['Newer title', cls(1).id]]);
  assert.deepEqual((await second.library.open(id(1))).data, body('second version'));
});

test('a move not yet uploaded stays when the list brings a newer version', async (t) => {
  const first = setup(t);
  first.library.start(USER);
  first.library.addClass(cls(1));
  await first.library.save({ meta: meta(1), data: body() });
  await first.timers.flush();
  const second = secondComputer(t, first);
  await second.timers.flush();
  await first.library.rename(id(1), 'Renamed on the first');
  await first.timers.flush();
  first.account.offline = true;
  await second.library.move([id(1)], cls(1).id);
  await second.timers.flush(); // offline: the move waits
  first.account.offline = false;
  second.library.refresh();
  await second.timers.flush();
  assert.deepEqual(second.library.status().lectures.map((l) => [l.title, l.classId]), [['Renamed on the first', cls(1).id]]);
  assert.equal(first.account.rows.get(id(1)).class_id, cls(1).id);
});

test('a lecture opened before its move uploads stays moved', async (t) => {
  const first = setup(t);
  first.library.start(USER);
  first.library.addClass(cls(1));
  await first.library.save({ meta: meta(1), data: body() });
  await first.timers.flush();
  const second = secondComputer(t, first);
  await second.timers.flush();
  first.account.offline = true;
  await second.library.move([id(1)], cls(1).id);
  await second.timers.flush(); // offline: the move waits
  first.account.offline = false;
  // Opened (downloaded) before the move went up.
  assert.equal((await second.library.open(id(1))).meta.classId, cls(1).id);
  second.library.refresh();
  await second.timers.flush();
  assert.equal(second.library.status().lectures[0].classId, cls(1).id);
  assert.equal(first.account.rows.get(id(1)).class_id, cls(1).id);
});

test('a move on another computer keeps this computer’s copy of the lecture, and its edits make no copy', async (t) => {
  const first = setup(t);
  first.library.start(USER);
  first.library.addClass(cls(1));
  await first.library.save({ meta: meta(1), data: body('first version') });
  await first.timers.flush();
  const second = secondComputer(t, first);
  await second.timers.flush();
  assert.equal((await second.library.open(id(1))).ok, true);
  const stamp = first.account.rows.get(id(1)).updated_at;
  // Moved on the first computer: only its class changes, not its version.
  await first.library.move([id(1)], cls(1).id);
  await first.timers.flush();
  assert.equal(first.account.rows.get(id(1)).updated_at, stamp);
  // The second computer, editing it meanwhile, saves over it: no copy, and the class stays.
  await second.library.save({ meta: meta(1, { title: 'Edited on the second' }), data: body('second version') });
  second.library.refresh();
  await second.timers.flush();
  assert.equal(first.account.rows.size, 1);
  const row = first.account.rows.get(id(1));
  assert.equal(row.title, 'Edited on the second');
  assert.equal(row.class_id, cls(1).id);
  assert.deepEqual(second.library.status().lectures.map((l) => [l.title, l.classId, l.changedAt]), [['Edited on the second', cls(1).id, 0]]);
  // Its body stayed on the second computer the whole time (it opens offline).
  first.account.offline = true;
  assert.deepEqual((await second.library.open(id(1))).data, body('second version'));
});

test('a move on another computer shows here at the next list, without the lecture counting as changed', async (t) => {
  const first = setup(t);
  first.library.start(USER);
  first.library.addClass(cls(1));
  await first.library.save({ meta: meta(1), data: body() });
  await first.timers.flush();
  const second = secondComputer(t, first);
  await second.timers.flush();
  await second.library.open(id(1));
  await first.library.move([id(1)], cls(1).id);
  await first.timers.flush();
  second.library.refresh();
  await second.timers.flush();
  const [lecture] = second.library.status().lectures;
  assert.equal(lecture.classId, cls(1).id);
  assert.equal(lecture.changedAt, 0); // not "changed on another computer"
  first.account.offline = true;
  assert.equal((await second.library.open(id(1))).ok, true); // still on this computer
});

// Runs a computer's syncs until none is under way (the stand-in's delayed
// answers use real time, so this waits on the state, not the clock).
async function settled({ library, timers }) {
  for (let i = 0; i < 400; i++) {
    await timers.flush();
    if (library.status().sync.state !== 'syncing') return;
    await new Promise((r) => setTimeout(r, 5));
  }
  throw new Error('still syncing');
}

test('without classes on the account, lectures sync whichever answer comes first, and an open() alongside a list works', async (t) => {
  const first = setup(t);
  first.account.noClasses = true;
  first.library.start(USER);
  await first.library.save({ meta: meta(1), data: body('one') });
  await settled(first);
  // The classes table's error comes back before the lectures' missing-column error.
  first.account.delays = { lectures: 15 };
  await first.library.save({ meta: meta(2), data: body('two') });
  first.library.refresh();
  await settled(first);
  assert.equal(first.library.status().sync.state, 'synced');
  assert.equal(first.account.rows.size, 2);
  // Another computer, restarted: an open() and its first list at once, in either order.
  const second = secondComputer(t, first);
  await settled(second);
  second.library.stop();
  second.library.start(USER);
  const opening = second.library.open(id(1));
  await second.timers.flush();
  assert.deepEqual((await opening).data, body('one'));
  await settled(second);
  assert.equal(second.library.status().sync.state, 'synced');
  assert.equal(second.library.status().classesSynced, false);
});

test('a first upload whose answer was lost, without classes on the account, still sends its class later', async (t) => {
  const { account, timers, library } = setup(t);
  account.noClasses = true;
  library.start(USER);
  await timers.flush();
  library.addClass(cls(1));
  account.loseNextReply = true;
  await library.save({ meta: meta(1, { classId: cls(1).id }), data: body() });
  await timers.flush(); // the row lands, its answer is lost, and it's tried again later
  assert.equal(account.rows.size, 1);
  library.refresh();
  await timers.flush();
  account.noClasses = false;
  library.refresh();
  await timers.flush();
  assert.equal(account.rows.get(id(1)).class_id, cls(1).id);
  assert.equal(library.status().lectures[0].classId, cls(1).id);
});

test('a first upload whose answer was lost just before the account got classes still sends its class', async (t) => {
  const { account, timers, library } = setup(t);
  account.noClasses = true;
  library.start(USER);
  await timers.flush();
  library.addClass(cls(1));
  account.loseNextReply = true;
  // The row lands without class_id, its answer is lost, and setup.sql is run
  // right then: the retry's list is the first to see the column.
  account.afterLostReply = () => {
    account.noClasses = false;
  };
  await library.save({ meta: meta(1, { classId: cls(1).id }), data: body() });
  await timers.flush();
  library.refresh();
  await timers.flush();
  library.refresh();
  await timers.flush();
  assert.equal(account.rows.get(id(1)).class_id, cls(1).id);
  assert.equal(library.status().lectures[0].classId, cls(1).id);
});

test('a rename on a computer without the body sends only the name', async (t) => {
  const first = setup(t);
  first.library.start(USER);
  await first.library.save({ meta: meta(1), data: body() });
  await first.timers.flush();
  const second = secondComputer(t, first);
  await second.timers.flush();
  await first.library.save({ meta: meta(1, { preview: 'Newer topics', noteCount: 7 }), data: body('newer') });
  await first.timers.flush();
  await second.library.rename(id(1), 'Named on the second');
  await second.timers.flush();
  const row = first.account.rows.get(id(1));
  assert.equal(row.title, 'Named on the second');
  assert.equal(row.preview, 'Newer topics');
  assert.equal(row.note_count, 7);
});

test('an account whose database has no classes yet still syncs lectures; classes wait here until it does', async (t) => {
  const { account, timers, library } = setup(t);
  account.noClasses = true;
  library.start(USER);
  library.addClass(cls(1));
  await library.save({ meta: meta(1, { classId: cls(1).id }), data: body() });
  await library.save({ meta: meta(2), data: body() });
  await timers.flush();
  assert.equal(library.status().sync.state, 'synced');
  assert.equal(account.rows.size, 2);
  assert.equal('class_id' in account.rows.get(id(1)), false);
  await library.move([id(2)], cls(1).id);
  library.refresh();
  await timers.flush();
  assert.equal(library.status().sync.state, 'synced');
  // Here, the class and both lectures in it are kept.
  assert.deepEqual(library.status().classes.map((c) => [c.name, c.local]), [['Class 1', true]]);
  assert.deepEqual(library.status().lectures.map((l) => l.classId), [cls(1).id, cls(1).id]);
  // setup.sql is run: the class and both lectures' class go up.
  account.noClasses = false;
  library.refresh();
  await timers.flush();
  assert.equal(account.classes.get(cls(1).id).name, 'Class 1');
  assert.equal(account.rows.get(id(1)).class_id, cls(1).id);
  assert.equal(account.rows.get(id(2)).class_id, cls(1).id);
  assert.equal(library.status().classes[0].local, false);
  assert.equal(library.status().classesSynced, true);
});

test('without classes on the account, a lecture still downloads on another computer, and the window is told', async (t) => {
  const first = setup(t);
  first.account.noClasses = true;
  first.library.start(USER);
  await first.library.save({ meta: meta(1), data: body('on the first') });
  await first.timers.flush();
  assert.equal(first.library.status().classesSynced, false);
  const second = secondComputer(t, first);
  await second.timers.flush();
  // Restarted, and opened before its first list: open() finds out for itself.
  second.library.stop();
  second.library.start(USER);
  assert.equal(second.library.status().classesSynced, true);
  assert.deepEqual((await second.library.open(id(1))).data, body('on the first'));
});

test('a move waits for a save of the lecture under way, so its first save moves too', async (t) => {
  const { library } = setup(t);
  library.start(USER);
  library.addClass(cls(1));
  const saving = library.save({ meta: meta(1), data: body() });
  const moving = library.move([id(1), id(9)], cls(1).id);
  await saving;
  // id(9) isn't a lecture: it's left out.
  assert.deepEqual(await moving, { ok: true, moved: [id(1)] });
  assert.equal(library.status().lectures[0].classId, cls(1).id);
  assert.deepEqual(await library.move([id(1)], 'not an id'), { ok: false });
});

test('deleting a class keeps its lectures, which name a class that is gone', async (t) => {
  const { account, timers, library } = setup(t);
  library.start(USER);
  library.addClass(cls(1));
  await library.save({ meta: meta(1, { classId: cls(1).id }), data: body() });
  await timers.flush();
  account.requests.length = 0;
  library.removeClass(cls(1).id);
  await timers.flush();
  assert.deepEqual(library.status().classes, []);
  assert.equal(library.status().lectures.length, 1);
  assert.equal(account.rows.size, 1);
  assert.equal(account.classes.size, 0);
  // Nothing about the lecture itself was sent: it isn't changed.
  assert.deepEqual(account.requests, ['delete classes']);
  // The window shows it in no class; moving it puts it in one again.
  assert.equal(library.status().lectures[0].classId, cls(1).id);
});

test('a class changed here and not yet uploaded keeps its name; one deleted elsewhere goes unless changed here', async (t) => {
  const first = setup(t);
  first.library.start(USER);
  first.library.addClass(cls(1));
  first.library.addClass(cls(2));
  await first.timers.flush();
  // Renamed elsewhere, and here while offline.
  first.account.classes.set(cls(1).id, { ...first.account.classes.get(cls(1).id), name: 'From elsewhere', updated_at: '2026-12-09T00:00:00Z' });
  first.account.offline = true;
  first.library.changeClass(cls(1).id, { name: 'From here' });
  await first.timers.flush();
  first.account.offline = false;
  first.library.refresh();
  await first.timers.flush();
  assert.equal(first.account.classes.get(cls(1).id).name, 'From here');
  assert.equal(first.library.status().classes.find((c) => c.id === cls(1).id).name, 'From here');

  // Deleted elsewhere: class 2 (unchanged here) goes; class 1, changed here while offline, goes back up.
  first.account.classes.clear();
  first.account.offline = true;
  first.library.changeClass(cls(1).id, { color: 'clay' });
  await first.timers.flush();
  first.account.offline = false;
  first.library.refresh();
  await first.timers.flush();
  assert.deepEqual(first.library.status().classes.map((c) => [c.id, c.color]), [[cls(1).id, 'clay']]);
  assert.deepEqual([...first.account.classes.keys()], [cls(1).id]);
});

test('an account has at most so many classes', async (t) => {
  const { library } = setup(t);
  library.start(USER);
  for (let n = 0; n < MAX_CLASSES; n++) assert.equal(library.addClass(cls(n)).ok, true);
  const refused = library.addClass(cls(MAX_CLASSES));
  assert.equal(refused.ok, false);
  assert.match(refused.message, /up to 100 classes/);
  // Adding one that's already there is fine.
  assert.equal(library.addClass(cls(0)).ok, true);
});

test('classes and lecture classes survive a restart, and each account has its own', async (t) => {
  const first = setup(t);
  first.library.start(USER);
  first.library.addClass(cls(1));
  await first.library.save({ meta: meta(1, { classId: cls(1).id }), data: body() });
  first.account.offline = true;
  await first.timers.flush();
  first.library.stop();
  first.library.start(OTHER);
  assert.deepEqual(first.library.status().classes, []);
  first.library.stop();
  const again = createLibrary({ dataDir: first.dir, getClient: () => first.account.client, timers: first.timers });
  again.start(USER);
  assert.deepEqual(again.status().classes.map((c) => [c.name, c.local]), [['Class 1', true]]);
  assert.equal(again.status().lectures[0].classId, cls(1).id);
  first.account.offline = false;
  again.refresh();
  await first.timers.flush();
  assert.equal(first.account.classes.get(cls(1).id).name, 'Class 1');
  assert.equal(first.account.rows.get(id(1)).class_id, cls(1).id);
});

test('a table or column that setup.sql makes but the account lacks reads as not set up', () => {
  assert.equal(classify({ code: '42703', message: 'column lectures.class_id does not exist' }), 'unavailable');
  assert.equal(classify({ code: 'PGRST204', message: "Could not find the 'class_id' column of 'lectures' in the schema cache" }), 'unavailable');
  assert.equal(classify({ code: 'PGRST205', message: "Could not find the table 'public.classes' in the schema cache" }), 'unavailable');
});

test('friends link a shared class via remote storage server (https), see attribution, and open classmate transcripts', async () => {
  const { createStorageServer, createRemoteStore } = require('../src/storage.js');
  const { makeCertificate, fingerprintOf } = require('../src/tls.js');
  const storageDir = tempDir();
  const ownerKey = 'owner-secret-key';
  const hmacSecret = 'hmac-secret-key';
  const tls = makeCertificate();
  const pin = fingerprintOf(tls.cert);
  const server = createStorageServer({
    rootDir: storageDir,
    ownerKey,
    secret: hmacSecret,
    sharePolicy: 'shared-classes',
    tls,
    httpsOnly: true,
  });
  const addr = await server.listen(0, '127.0.0.1');
  const url = `https://127.0.0.1:${addr.port}`;

  try {
    const ownerStore = createRemoteStore(url, { token: ownerKey, pin });
    const accountA = fakeAccount();
    const accountB = fakeAccount();
    const timersA = fakeTimers();
    const timersB = fakeTimers();
    const dirA = tempDir();
    const dirB = tempDir();
    const sharedBio = id(20);

    const libA = createLibrary({
      dataDir: dirA,
      getClient: () => accountA.client,
      getStorage: () => ownerStore,
      getAuthor: () => ({ name: 'Alice' }),
      getHostInfo: () => ({ enabled: true, url, secret: hmacSecret, sharePolicy: 'shared-classes', pin }),
      timers: timersA,
    });
    libA.start(USER);
    libA.addClass({ id: sharedBio, name: 'Biology 101', color: 'moss' });
    await libA.save({
      meta: { id: id(1), title: 'Mitosis', classId: sharedBio, duration: 3000, wordCount: 4500, noteCount: 15 },
      data: { notes: 'Mitosis phases', transcript: 'Prophase metaphase anaphase' },
    });

    const shared = await libA.shareClass(sharedBio);
    assert.equal(shared.ok, true);
    assert.ok(shared.invite.startsWith('tnt-class:'));
    // The invite carries the server's certificate, so Bob connects over https without asking.
    assert.equal(require('../src/storage.js').decodeClassInvite(shared.invite).pin, pin);

    // Friend B joins using only the invite (their personal account doesn't use the remote host).
    const libB = createLibrary({
      dataDir: dirB,
      getClient: () => accountB.client,
      getAuthor: () => ({ name: 'Bob' }),
      getWriterKeys: () => ['bob-writer-key-0123456789abcdef-secret'],
      timers: timersB,
    });
    libB.start(OTHER);
    const joined = await libB.joinSharedClass(shared.invite);
    assert.equal(joined.ok, true);
    assert.equal(joined.added, 1);

    const bobLectures = libB.status().lectures;
    assert.equal(bobLectures.length, 1);
    assert.equal(bobLectures[0].authorName, 'Alice');
    assert.equal(bobLectures[0].readOnly, true);

    const opened = await libB.open(id(1));
    assert.equal(opened.ok, true);
    assert.equal(opened.data.notes, 'Mitosis phases');

    // Bob also records his own shorter take for the same class; wait for Bob's upload to hit the server, then Alice pulls it.
    await libB.save({
      meta: { id: id(2), title: 'Mitosis (back row)', classId: joined.id, duration: 900, wordCount: 1100, noteCount: 4 },
      data: { notes: 'Short summary', transcript: 'Short' },
    });
    await timersB.flush();
    for (let i = 0; i < 40 && (await ownerStore.listSharedLectures(shared.shareId)).length < 2; i++) {
      await new Promise((r) => setTimeout(r, 15));
    }
    libA.refresh();
    await timersA.flush();
    for (let i = 0; i < 40 && libA.status().lectures.length < 2; i++) {
      await new Promise((r) => setTimeout(r, 15));
    }

    const aliceStatus = libA.status();
    assert.equal(aliceStatus.lectures.length, 2);
    const bobEntry = aliceStatus.lectures.find((l) => l.id === id(2));
    assert.equal(bobEntry.authorName, 'Bob');
    // The server only ever got a key made for this class, not Bob's account secret.
    const crypto = require('node:crypto');
    const sha = (v) => crypto.createHash('sha256').update(v).digest('base64url');
    const stored = JSON.parse(fs.readFileSync(path.join(storageDir, 'shared', shared.shareId, 'lectures', `${id(2)}.json`), 'utf8'));
    const perClass = crypto.createHmac('sha256', 'bob-writer-key-0123456789abcdef-secret').update(`tnt-writer:${shared.shareId}`).digest('base64url');
    assert.equal(stored.writer, `writer:${sha(perClass)}`);

    libA.setPreferredPrimary(id(2), [id(1)]);
    assert.deepEqual(libA.status().preferredPrimary, [id(2)]);

    fs.rmSync(dirA, { recursive: true, force: true });
    fs.rmSync(dirB, { recursive: true, force: true });
  } finally {
    await server.close();
    fs.rmSync(storageDir, { recursive: true, force: true });
  }
});

test('shared classes: a join never takes over a same-named class, and shared copies follow moves, removals and restarts', async () => {
  const { createStorageServer, createRemoteStore } = require('../src/storage.js');
  const storageDir = tempDir();
  const dirA = tempDir();
  const dirB = tempDir();
  const server = createStorageServer({ rootDir: storageDir, ownerKey: 'k-owner', claimedBy: USER, secret: 's-lib', sharePolicy: 'shared-classes' });
  const { port } = await server.listen(0, '127.0.0.1');
  const url = `http://127.0.0.1:${port}`;
  const ownerStore = createRemoteStore(url, { token: 'k-owner' });
  let puts = 0;
  const counting = { ...ownerStore, putSharedLecture: (...args) => { puts++; return ownerStore.putSharedLecture(...args); } };
  const accountA = fakeAccount();
  const accountB = fakeAccount();
  const timersA = fakeTimers();
  const timersB = fakeTimers();
  const hostInfo = { enabled: true, url, secret: 's-lib', sharePolicy: 'shared-classes' };
  const makeA = () => createLibrary({
    dataDir: dirA,
    getClient: () => accountA.client,
    getStorage: () => counting,
    getAuthor: () => ({ name: 'Alice' }),
    getHostInfo: () => hostInfo,
    timers: timersA,
  });
  async function until(check, timers) {
    for (let i = 0; i < 300; i++) {
      if (await check()) return true;
      await timers.flush();
      await new Promise((r) => setTimeout(r, 10));
    }
    return false;
  }
  try {
    let libA = makeA();
    libA.start(USER);
    const bio = id(30);
    libA.addClass({ id: bio, name: 'Biology', color: 'moss' });
    await libA.save({ meta: meta(1, { classId: bio }), data: body('alice one') });
    await libA.save({ meta: meta(2, { classId: bio }), data: body('alice two') });
    const shared = await libA.shareClass(bio);
    const onServer = () => ownerStore.listSharedLectures(shared.shareId);
    assert.ok(await until(async () => (await onServer()).length === 2, timersA));

    // Bob's own "Biology" (with a private lecture) stays his: the invite makes a class of its own.
    const libB = createLibrary({
      dataDir: dirB,
      getClient: () => accountB.client,
      getAuthor: () => ({ name: 'Bob' }),
      getWriterKeys: () => ['bob-writer-key-0123456789abcdef-secret'],
      timers: timersB,
    });
    libB.start(OTHER);
    const bobBio = id(40);
    libB.addClass({ id: bobBio, name: 'Biology', color: 'clay' });
    await libB.save({ meta: meta(3, { classId: bobBio }), data: body('bob private') });
    const joined = await libB.joinSharedClass(shared.invite);
    assert.equal(joined.ok, true);
    assert.notEqual(joined.id, bobBio);
    assert.equal(joined.name, 'Biology (2)');
    libB.refresh();
    await until(() => libB.status().lectures.filter((l) => l.readOnly).length === 2, timersB);
    assert.ok(!(await onServer()).some((l) => l.id === id(3)), 'Bob’s private lecture never went to Alice’s server');
    assert.equal(server.state().classes[shared.shareId].ownerId, USER, 'a join never rewrites the class');
    // An invite for a class Bob already has, pointing somewhere else, doesn't relink it.
    const { encodeClassInvite } = require('../src/storage.js');
    const hijack = encodeClassInvite({ shareId: shared.shareId, name: 'Biology', ownerId: OTHER, storageUrl: 'http://127.0.0.1:9', shareToken: 'tnt-tok:x.y' });
    assert.equal((await libB.joinSharedClass(hijack)).ok, false);
    assert.equal(libB.status().classes.find((c) => c.id === joined.id).shareUrl, url);

    // A restart doesn't send everything again.
    const before = puts;
    libA.stop();
    libA = makeA();
    libA.start(USER);
    libA.refresh();
    await until(() => false, timersA).catch(() => {});
    assert.equal(puts, before);

    // Moved out of the class: its shared copy goes, and Bob stops seeing it.
    await libA.move([id(2)], null);
    assert.ok(await until(async () => (await onServer()).length === 1, timersA));
    libB.refresh();
    assert.ok(await until(() => !libB.status().lectures.some((l) => l.id === id(2)), timersB));

    // Bob takes Alice's lecture off his list: it stays off after the next sync.
    assert.equal(libB.remove(id(1)).ok, true);
    libB.refresh();
    await until(() => false, timersB).catch(() => {});
    assert.ok(!libB.status().lectures.some((l) => l.id === id(1)));
    assert.equal((await onServer()).length, 1, 'only Alice can delete her lecture');

    // Alice deletes her lecture: gone from the class.
    libA.remove(id(1));
    assert.ok(await until(async () => (await onServer()).length === 0, timersA));
    libA.stop();
    libB.stop();
  } finally {
    await server.close();
    for (const dir of [storageDir, dirA, dirB]) fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('a class joined over http moves to https when its server does, if its certificate can be checked', async () => {
  const { createStorageServer, createRemoteStore } = require('../src/storage.js');
  const { makeCertificate, fingerprintOf } = require('../src/tls.js');
  const tls = makeCertificate();
  const pin = fingerprintOf(tls.cert);
  const storageDir = tempDir();
  const opts = { rootDir: storageDir, ownerKey: 'k-owner', claimedBy: OTHER, secret: 's-up', tls };
  let server = createStorageServer({ ...opts, httpsOnly: false });
  const { port } = await server.listen(0, '127.0.0.1');
  const dirs = [tempDir(), tempDir()];
  try {
    const owner = createRemoteStore(`http://127.0.0.1:${port}`, { token: 'k-owner' });
    const bio = 'cccccccc-0000-4000-8000-00000000c1a5';
    await owner.putClassInfo(bio, { name: 'Bio', ownerId: OTHER, ownerName: 'Owner' });
    const minted = await owner.createClassInvite(bio);
    assert.ok(minted.storageUrl.startsWith('http:'));
    // Two classmates: one whose app knows the certificate (say from the owner's
    // profile), one whose app doesn't.
    const pins = [pin, ''];
    const timers = [fakeTimers(), fakeTimers()];
    const make = (dir, n) => {
      const account = fakeAccount();
      const lib = createLibrary({
        dataDir: dir,
        getClient: () => account.client,
        getAuthor: () => ({ name: 'Mate' }),
        getWriterKeys: () => ['mate-writer-key-0123456789abcdef-secret'],
        getPinFor: () => pins[n],
        timers: timers[n],
      });
      lib.start(USER);
      return lib;
    };
    const knows = make(dirs[0], 0);
    const doesnt = make(dirs[1], 1);
    assert.equal((await knows.joinSharedClass(minted.invite)).ok, true);
    assert.equal((await doesnt.joinSharedClass(minted.invite)).ok, true);
    // The server goes https only.
    await server.close();
    server = createStorageServer({ ...opts, httpsOnly: true });
    await server.listen(port, '127.0.0.1');
    const secureOwner = createRemoteStore(`https://127.0.0.1:${port}`, { token: 'k-owner', pin });
    await secureOwner.putSharedLecture(bio, 'aaaaaaaa-0000-4000-8000-00000000c1a5', { id: 'aaaaaaaa-0000-4000-8000-00000000c1a5', title: 'Cells', authorId: OTHER }, Buffer.from('x'));
    const classOf = (lib) => lib.status().classes.find((c) => c.shareId === bio);
    const joinedId = (lib) => classOf(lib).id;
    // A join again (or any sync) meets the 426.
    await knows.joinSharedClass({ ...require('../src/storage.js').decodeClassInvite(minted.invite) });
    await doesnt.joinSharedClass({ ...require('../src/storage.js').decodeClassInvite(minted.invite) });
    assert.ok(classOf(knows).shareUrl.startsWith('https:'), 'moved to https with the known certificate');
    assert.ok(knows.status().lectures.some((l) => l.title === 'Cells'), 'and syncs there');
    assert.equal(classOf(doesnt).shareNeedsInvite, true, 'the other waits for a new invite');
    assert.ok(classOf(doesnt).shareUrl.startsWith('http:'));
    assert.ok(joinedId(knows) && joinedId(doesnt));
    const syncs = async (lib, n) => {
      lib.refresh();
      for (let i = 0; i < 30; i++) {
        await timers[n].flush();
        await new Promise((r) => setTimeout(r, 20));
      }
    };
    // A later start tries once more; still unknown, it stays marked (and nothing goes over http).
    await syncs(doesnt, 1);
    assert.equal(classOf(doesnt).shareNeedsInvite, true);
    // The certificate becomes known while the server can't be reached: still marked
    // (its token doesn't go back to plain http).
    await server.close();
    pins[1] = pin;
    await syncs(doesnt, 1);
    assert.equal(classOf(doesnt).shareNeedsInvite, true, 'a failed try keeps it marked');
    assert.ok(classOf(doesnt).shareUrl.startsWith('http:'));
    server = createStorageServer({ ...opts, httpsOnly: true });
    await server.listen(port, '127.0.0.1');
    // Reachable again: the next sync moves it.
    doesnt.refresh();
    for (let i = 0; i < 100 && classOf(doesnt).shareNeedsInvite; i++) {
      await timers[1].flush();
      await new Promise((r) => setTimeout(r, 20));
    }
    assert.equal(classOf(doesnt).shareNeedsInvite, false, 'retried once the certificate is known');
    assert.ok(classOf(doesnt).shareUrl.startsWith('https:'));
    // Back to a classmate who doesn't know it, for the new-invite case below.
    pins[1] = '';
    doesnt.unlinkSharedClass(joinedId(doesnt));
    assert.equal((await doesnt.joinSharedClass(minted.invite)).ok, true);
    assert.equal(classOf(doesnt).shareNeedsInvite, true);
    // A new https invite for the same class is taken, and it syncs again.
    const fresh = await secureOwner.createClassInvite(bio);
    assert.equal((await doesnt.joinSharedClass(fresh.invite)).ok, true);
    assert.equal(classOf(doesnt).shareNeedsInvite, false);
    assert.ok(doesnt.status().lectures.some((l) => l.title === 'Cells'));
  } finally {
    await server.close();
    for (const dir of [storageDir, ...dirs]) fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('syncExternalStorage publishes non-hidden class directory headers to a pinned HTTPS friend host', async () => {
  const { createStorageServer, createRemoteStore, makeDeviceKey, signWithDevice } = require('../src/storage.js');
  const { makeCertificate, fingerprintOf } = require('../src/tls.js');
  const tls = makeCertificate();
  const pin = fingerprintOf(tls.cert);
  const hostDir = tempDir();
  const libDir = tempDir();
  const host = createStorageServer({
    rootDir: hostDir,
    tls,
    httpsOnly: true,
    claimedBy: USER,
    ownerKey: 'k-host',
    secret: 's-host',
    allowFriendSharedClasses: true,
    requireJoinApproval: true,
  });
  try {
    const { port } = await host.listen(0, '127.0.0.1');
    const url = `https://127.0.0.1:${port}`;
    const friendKey = makeDeviceKey();
    await createRemoteStore(url, { token: 'k-host', pin }).syncFriends([
      { userId: OTHER, displayName: 'Friend', keys: [friendKey.publicKey] },
    ]);
    const account = fakeAccount();
    const timers = fakeTimers();
    const lib = createLibrary({
      dataDir: libDir,
      getClient: () => account.client,
      getAuthor: () => ({ name: 'Owner' }),
      getHostInfo: () => ({ enabled: true, url, ownerKey: 'k-host', pin, sharePolicy: 'shared-classes' }),
      timers,
    });
    lib.start(USER);
    lib.addClass({ id: id(1), name: 'Physics', color: 'sage' });
    lib.addClass({ id: id(2), name: 'Private Diary', color: 'slate', hidden: true });
    lib.refresh();
    for (let i = 0; i < 40; i++) {
      await timers.flush();
      await new Promise((r) => setTimeout(r, 20));
    }
    const friendAnon = createRemoteStore(url, { pin });
    const friendToken = await friendAnon.signIn({
      userId: OTHER,
      publicKey: friendKey.publicKey,
      sign: (m) => signWithDevice(friendKey.privateKey, m),
    });
    const dir = await createRemoteStore(url, { token: friendToken, pin }).classDirectory();
    assert.deepEqual(dir.classes.map((c) => c.name), ['Physics']);
    lib.stop();
  } finally {
    await host.close();
    fs.rmSync(hostDir, { recursive: true, force: true });
    fs.rmSync(libDir, { recursive: true, force: true });
  }
});

test('class names go out again to a new host (another address), not only the first one', async () => {
  const { createStorageServer, createRemoteStore, makeDeviceKey, signWithDevice } = require('../src/storage.js');
  const { makeCertificate, fingerprintOf } = require('../src/tls.js');
  const friendKey = makeDeviceKey();
  const hosts = [];
  const dirs = [];
  async function startHost(ownerKey) {
    const tls = makeCertificate();
    const dir = tempDir();
    dirs.push(dir);
    const server = createStorageServer({
      rootDir: dir, tls, httpsOnly: true, claimedBy: USER, ownerKey, secret: `s-${ownerKey}`,
      allowFriendSharedClasses: true, requireJoinApproval: true,
    });
    hosts.push(server);
    const { port } = await server.listen(0, '127.0.0.1');
    const info = { enabled: true, url: `https://127.0.0.1:${port}`, ownerKey, pin: fingerprintOf(tls.cert), sharePolicy: 'shared-classes' };
    await createRemoteStore(info.url, { token: ownerKey, pin: info.pin }).syncFriends([
      { userId: OTHER, displayName: 'Friend', keys: [friendKey.publicKey] },
    ]);
    return info;
  }
  const namesOn = async (info) => {
    const token = await createRemoteStore(info.url, { pin: info.pin }).signIn({
      userId: OTHER,
      publicKey: friendKey.publicKey,
      sign: (m) => signWithDevice(friendKey.privateKey, m),
    });
    return (await createRemoteStore(info.url, { token, pin: info.pin }).classDirectory()).classes.map((c) => c.name);
  };
  const libDir = tempDir();
  try {
    const first = await startHost('k-first');
    const second = await startHost('k-second');
    let host = first;
    const account = fakeAccount();
    const timers = fakeTimers();
    const lib = createLibrary({
      dataDir: libDir,
      getClient: () => account.client,
      getAuthor: () => ({ name: 'Owner' }),
      getHostInfo: () => host,
      timers,
    });
    const settle = async () => {
      for (let i = 0; i < 40; i++) {
        await timers.flush();
        await new Promise((r) => setTimeout(r, 20));
      }
    };
    lib.start(USER);
    lib.addClass({ id: id(1), name: 'Physics', color: 'sage' });
    lib.refresh();
    await settle();
    assert.deepEqual(await namesOn(first), ['Physics']);
    host = second; // the host came back on another address, or you moved to another one
    lib.refresh();
    await settle();
    assert.deepEqual(await namesOn(second), ['Physics']);
    lib.stop();
  } finally {
    await Promise.all(hosts.map((h) => h.close()));
    for (const d of [...dirs, libDir]) fs.rmSync(d, { recursive: true, force: true });
  }
});

test('a class published to a directory by an older version keeps its id when shared', async () => {
  const dir = tempDir();
  try {
    const account = fakeAccount();
    const make = () => createLibrary({ dataDir: dir, getClient: () => account.client, getAuthor: () => ({ name: 'Owner' }), timers: fakeTimers() });
    let lib = make();
    lib.start(USER);
    lib.addClass({ id: id(1), name: 'Physics', color: 'sage' });
    lib.stop();
    // Before directories were kept per server, a published class said `publishedDir: true`.
    const file = path.join(dir, USER.toLowerCase(), 'index.json');
    const saved = JSON.parse(fs.readFileSync(file, 'utf8'));
    saved.classes[id(1)].publishedDir = true;
    fs.writeFileSync(file, JSON.stringify(saved));
    lib = make();
    lib.start(USER);
    await lib.shareClass(id(1));
    // Friends who saw it in the directory asked to join by that id.
    assert.equal(lib.status().classes.find((c) => c.id === id(1)).shareId, id(1));
    lib.stop();
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('friends connect end-to-end across server-to-peer, peer-to-server, and peer-to-peer topologies', async () => {
  const https = require('node:https');
  const {
    createStorageServer,
    createRemoteStore,
    decodeClassInvite,
    makeDeviceKey,
    signWithDevice,
  } = require('../src/storage.js');
  const { makeCertificate, fingerprintOf } = require('../src/tls.js');

  const SRV_USER = USER;
  const PEER_A = OTHER;
  const PEER_B = '77777777-2222-4333-8444-555555555555';

  const srvTls = makeCertificate();
  const proxyTls = makeCertificate();
  const peerATls = makeCertificate();
  const peerBTls = makeCertificate();

  const srvPin = fingerprintOf(srvTls.cert);
  const peerAPin = fingerprintOf(peerATls.cert);
  const peerBPin = fingerprintOf(peerBTls.cert);

  const dirs = [tempDir(), tempDir(), tempDir(), tempDir(), tempDir(), tempDir()];
  const [srvData, peerAData, peerBData, srvLibDir, peerALibDir, peerBLibDir] = dirs;

  const srvHost = createStorageServer({
    rootDir: srvData, tls: srvTls, httpsOnly: true,
    claimedBy: SRV_USER, ownerKey: 'k-srv', secret: 's-srv',
    allowFriendSharedClasses: true, requireJoinApproval: true,
  });
  // Peer A starts with a pre-sign-in placeholder `claimedBy` and updates on sign-in, matching main.js startup order.
  const peerAHost = createStorageServer({
    rootDir: peerAData, tls: peerATls, httpsOnly: true,
    claimedBy: 'placeholder-client-id', ownerKey: 'k-pa', secret: 's-pa',
    allowFriendSharedClasses: true, allowFriendPersonalBackups: false, requireJoinApproval: true,
  });
  const peerBHost = createStorageServer({
    rootDir: peerBData, tls: peerBTls, httpsOnly: true,
    claimedBy: PEER_B, ownerKey: 'k-pb', secret: 's-pb',
    allowFriendSharedClasses: true, allowFriendPersonalBackups: false, requireJoinApproval: true,
  });

  const prevAgent = https.globalAgent;
  const upstreamAgent = new https.Agent({ ca: srvTls.cert, checkServerIdentity: () => undefined });
  let proxy;
  try {
    const [srvAddr, paAddr, pbAddr] = await Promise.all([
      srvHost.listen(0, '127.0.0.1'),
      peerAHost.listen(0, '127.0.0.1'),
      peerBHost.listen(0, '127.0.0.1'),
    ]);
    const srvLocalUrl = `https://127.0.0.1:${srvAddr.port}`;
    const peerAUrl = `https://127.0.0.1:${paAddr.port}`;
    const peerBUrl = `https://127.0.0.1:${pbAddr.port}`;

    // Front proxy in front of srvHost simulates Cloudflare/Apache publicUrl termination.
    proxy = https.createServer({ cert: proxyTls.cert, key: proxyTls.key }, (req, res) => {
      const chunks = [];
      req.on('data', (c) => chunks.push(c));
      req.on('end', () => {
        const up = https.request(`${srvLocalUrl}${req.url}`, {
          method: req.method,
          headers: { ...req.headers, host: req.headers.host },
          agent: upstreamAgent,
        }, (upRes) => {
          res.writeHead(upRes.statusCode || 502, upRes.headers);
          upRes.pipe(res);
        });
        up.on('error', (e) => { res.writeHead(502); res.end(e.message); });
        up.end(Buffer.concat(chunks));
      });
    });
    await new Promise((r) => proxy.listen(0, '127.0.0.1', r));
    const srvPublicUrl = `https://127.0.0.1:${proxy.address().port}`;
    srvHost.updateConfig({ publicUrl: srvPublicUrl });
    https.globalAgent = new https.Agent({ ca: proxyTls.cert, checkServerIdentity: () => undefined });

    // Keys for each user's device + friend ACL sync across all three servers.
    const srvDev = makeDeviceKey();
    const paDev = makeDeviceKey();
    const pbDev = makeDeviceKey();
    const friendEntries = [
      { userId: SRV_USER, displayName: 'Server Owner', keys: [srvDev.publicKey] },
      { userId: PEER_A, displayName: 'Peer A', keys: [paDev.publicKey] },
      { userId: PEER_B, displayName: 'Peer B', keys: [pbDev.publicKey] },
    ];
    const srvAdmin = createRemoteStore(srvLocalUrl, { token: 'k-srv', pin: srvPin });
    const paAdmin = createRemoteStore(peerAUrl, { token: 'k-pa', pin: peerAPin });
    const pbAdmin = createRemoteStore(peerBUrl, { token: 'k-pb', pin: peerBPin });
    await Promise.all([
      srvAdmin.syncFriends(friendEntries),
      paAdmin.syncFriends(friendEntries),
      pbAdmin.syncFriends(friendEntries),
    ]);

    const timers = [fakeTimers(), fakeTimers(), fakeTimers()];
    const settleAll = async () => {
      for (let i = 0; i < 40; i++) {
        await Promise.all(timers.map((t) => t.flush()));
        await new Promise((r) => setTimeout(r, 15));
      }
    };
    const until = async (fn) => {
      for (let i = 0; i < 200; i++) {
        if (await fn()) return true;
        await Promise.all(timers.map((t) => t.flush()));
        await new Promise((r) => setTimeout(r, 15));
      }
      return false;
    };

    const makePeerLib = (libDir, userId, name, hostInfo, storageStore, t) => {
      const account = fakeAccount();
      const lib = createLibrary({
        dataDir: libDir,
        getClient: () => account.client,
        getStorage: () => storageStore,
        getAuthor: () => ({ name }),
        getWriterKeys: () => [`${userId}-writer-key-0123456789abcdef`],
        getHostInfo: () => hostInfo,
        timers: t,
      });
      lib.start(userId);
      return lib;
    };

    const srvLib = makePeerLib(srvLibDir, SRV_USER, 'Server Owner', { enabled: false }, srvAdmin, timers[0]);
    const paLib = makePeerLib(
      peerALibDir, PEER_A, 'Peer A',
      { enabled: true, url: peerAUrl, ownerKey: 'k-pa', pin: peerAPin, secret: 's-pa', sharePolicy: 'shared-classes' },
      null, timers[1],
    );
    const pbLib = makePeerLib(
      peerBLibDir, PEER_B, 'Peer B',
      { enabled: true, url: peerBUrl, ownerKey: 'k-pb', pin: peerBPin, secret: 's-pb', sharePolicy: 'shared-classes' },
      null, timers[2],
    );

    const signInFriend = async (url, pin, uid, dev) => {
      const tok = await createRemoteStore(url, { pin }).signIn({
        userId: uid, publicKey: dev.publicKey, sign: (m) => signWithDevice(dev.privateKey, m),
      });
      return createRemoteStore(url, { token: tok, pin });
    };

    // Create classes + lectures BEFORE sign-in finishes claimedBy sync on Peer A to exercise startup ordering.
    const srvClassId = id(101);
    const paClassId = id(102);
    const pbClassId = id(103);
    srvLib.addClass({ id: srvClassId, name: 'Algebra', color: 'cobalt' });
    paLib.addClass({ id: paClassId, name: 'Physics', color: 'sage' });
    pbLib.addClass({ id: pbClassId, name: 'Biology', color: 'moss' });
    await settleAll();

    // Sign-in completes -> updateConfig updates Peer A's claimedBy to PEER_A (main.js
    // names the computer's stand-in id as the one to take over from).
    peerAHost.updateConfig({ claimedBy: PEER_A, adoptFrom: ['placeholder-client-id'] });

    // Helper performing full browse -> requestJoin -> approve -> ensureClassSharedByShareId -> joinSharedClass.
    async function connectFriendToClass(joinerLib, ownerAdmin, ownerLib, targetUrl, targetPin, joinerId, joinerDev, className) {
      const friendClient = await signInFriend(targetUrl, targetPin, joinerId, joinerDev);
      const dir = await friendClient.classDirectory();
      const cls = dir.classes.find((c) => c.name === className);
      assert.ok(cls, `${className} visible in ${targetUrl} directory`);
      const req = await friendClient.requestJoinClass(cls.shareId);
      assert.equal(req.status, 'pending');
      const approved = await ownerAdmin.respondJoinRequest(req.request.id, 'approve');
      assert.equal(await ownerLib.ensureClassSharedByShareId(approved.request.shareId), true);
      const parsed = decodeClassInvite(approved.request.invite);
      const joined = await joinerLib.joinSharedClass({ ...parsed, storageUrl: targetUrl, pin: targetPin });
      assert.equal(joined.ok, true);
    }

    // 1. Peer -> Server (Peer A joins Server's Algebra via proxied publicUrl, pin '')
    await connectFriendToClass(paLib, srvAdmin, srvLib, srvPublicUrl, '', PEER_A, paDev, 'Algebra');
    await srvLib.save({ meta: meta(1, { classId: srvClassId, title: 'Server Algebra Lec' }), data: body('quadratic formula') });
    await paLib.save({
      meta: meta(2, { classId: paLib.status().classes.find((c) => c.shareId === srvClassId).id, title: 'Peer Notes Lec' }),
      data: body('completed square'),
    });
    assert.ok(await until(() => {
      srvLib.refresh();
      paLib.refresh();
      return paLib.status().lectures.some((l) => l.title === 'Server Algebra Lec');
    }), 'peer receives server lecture');
    assert.ok(await until(() => {
      paLib.refresh();
      srvLib.refresh();
      return srvLib.status().lectures.some((l) => l.title === 'Peer Notes Lec');
    }), 'server receives peer lecture');

    // 2. Server -> Peer (Server joins Peer A's Physics on Peer A's pinned friendHost)
    await connectFriendToClass(srvLib, paAdmin, paLib, peerAUrl, peerAPin, SRV_USER, srvDev, 'Physics');
    await paLib.save({ meta: meta(3, { classId: paClassId, title: 'Peer A Physics Lec' }), data: body('newtons laws') });
    assert.ok(await until(() => {
      paLib.refresh();
      srvLib.refresh();
      return srvLib.status().lectures.some((l) => l.title === 'Peer A Physics Lec');
    }), 'server receives peer lecture');

    // 3. Peer -> Peer (Peer A <-> Peer B both on pinned friendHost)
    await connectFriendToClass(paLib, pbAdmin, pbLib, peerBUrl, peerBPin, PEER_A, paDev, 'Biology');
    await pbLib.save({ meta: meta(4, { classId: pbClassId, title: 'Peer B Bio Lec' }), data: body('mitochondria') });
    assert.ok(await until(() => {
      pbLib.refresh();
      paLib.refresh();
      return paLib.status().lectures.some((l) => l.title === 'Peer B Bio Lec');
    }), 'peer A receives peer B lecture');

    await connectFriendToClass(pbLib, paAdmin, paLib, peerAUrl, peerAPin, PEER_B, pbDev, 'Physics');
    assert.ok(await until(() => {
      paLib.refresh();
      pbLib.refresh();
      return pbLib.status().lectures.some((l) => l.title === 'Peer A Physics Lec');
    }), 'peer B receives peer A lecture');

    srvLib.stop();
    paLib.stop();
    pbLib.stop();
  } finally {
    https.globalAgent = prevAgent;
    if (proxy) await new Promise((r) => proxy.close(r));
    await Promise.all([srvHost.close(), peerAHost.close(), peerBHost.close()]);
    for (const d of dirs) fs.rmSync(d, { recursive: true, force: true });
  }
});

test('letting a friend into a class gives a never-shared class the server it was asked on, and moves no other class', async () => {
  const dir = tempDir();
  try {
    const account = fakeAccount();
    // Nothing listens here: these syncs fail at once, which is all this test needs.
    const host = { enabled: true, url: 'https://127.0.0.1:9', secret: 's-host', pin: 'sha256:host', sharePolicy: 'shared-classes' };
    const remote = { kind: 'remote', origin: 'https://127.0.0.1:7' };
    const make = () => createLibrary({
      dataDir: dir,
      getClient: () => account.client,
      getStorage: () => remote,
      getAuthor: () => ({ name: 'Owner' }),
      getHostInfo: () => host,
      timers: fakeTimers(),
    });
    let lib = make();
    lib.start(USER);
    for (const n of [1, 2, 3]) lib.addClass({ id: id(n), name: `Class ${n}`, color: 'sage' });
    lib.stop();
    // Class 3 was shared on the account's server before this computer ran a host.
    const file = path.join(dir, USER.toLowerCase(), 'index.json');
    const saved = JSON.parse(fs.readFileSync(file, 'utf8'));
    Object.assign(saved.classes[id(3)], { shareId: 'share-3', shareOwnerId: USER, shareUrl: remote.origin, shareToken: '' });
    fs.writeFileSync(file, JSON.stringify(saved));
    lib = make();
    lib.start(USER);

    assert.equal(await lib.ensureClassSharedByShareId(id(1), { serverUrl: `${host.url}/` }), true);
    assert.equal(await lib.ensureClassSharedByShareId(id(2), { serverUrl: remote.origin }), true);
    assert.equal(await lib.ensureClassSharedByShareId('share-3', { serverUrl: host.url }), true);
    lib.stop();
    const after = JSON.parse(fs.readFileSync(file, 'utf8')).classes;
    // Asked on this computer's host: the class lives there now, with a token for it.
    assert.equal(after[id(1)].shareId, id(1));
    assert.equal(after[id(1)].shareUrl, host.url);
    assert.ok(after[id(1)].shareToken);
    // Asked on the account's server: it lives there, as before (no host address).
    assert.equal(after[id(2)].shareId, id(2));
    assert.equal(after[id(2)].shareUrl || '', '');
    assert.equal(after[id(2)].shareToken || '', '');
    // Already shared elsewhere: it stays where it is.
    assert.equal(after[id(3)].shareUrl, remote.origin);
    assert.equal(after[id(3)].shareToken || '', '');
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

// Last, so it sees every query the tests above made.
test('every query names only tables and columns that supabase/setup.sql makes', () => {
  assert.deepEqual([...strays], []);
});
