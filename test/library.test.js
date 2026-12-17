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
    account.requests.push(q.table === 'classes' ? `${q.op} classes` : q.op === 'rpc' && q.fn !== 'lecture_quota' ? `rpc ${q.fn}` : q.op);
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
    // Shared classes' functions, played by fakeClassroom() below.
    if (q.op === 'rpc' && account.rpcs?.[q.fn]) return account.rpcs[q.fn](q.args || {}, q);
    if (q.op === 'rpc' && q.fn !== 'lecture_quota') return { data: null, error: { code: 'PGRST202', message: `Could not find the function public.${q.fn}` } };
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
      account.afterDelete?.(q.table, q.filters.id);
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
      // account.delays: { table or function: ms } holds those answers back, to try other orders.
      // account.late: the same, but the answer is made at once (as the database would).
      then: (resolve, reject) => {
        const late = account.late?.[q.table || q.fn];
        if (late) {
          const result = run(q);
          return new Promise((r) => setTimeout(r, late)).then(() => result).then(resolve, reject);
        }
        const ms = account.delays?.[q.table || q.fn];
        return (ms ? new Promise((r) => setTimeout(r, ms)) : Promise.resolve()).then(() => run(q)).then(resolve, reject);
      },
    };
    return b;
  }
  account.client = {
    from: (table) => builder({ table, filters: {}, order: [] }),
    rpc: (fn, args) => builder({ op: 'rpc', fn, args, filters: {}, order: [] }),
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

// A class shared on a storage server, the way classes were shared before they
// went through the account: shareClass() keeps such a class where it is.
function markSharedOnServer(dir, userId, classId, ownerName = 'Alice') {
  const file = path.join(dir, userId.toLowerCase(), 'index.json');
  const saved = JSON.parse(fs.readFileSync(file, 'utf8'));
  Object.assign(saved.classes[classId], { shareId: require('node:crypto').randomUUID(), shareOwnerId: userId, shareOwnerName: ownerName });
  fs.writeFileSync(file, JSON.stringify(saved));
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
    libA.stop();
    markSharedOnServer(dirA, USER, sharedBio);
    libA.start(USER);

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
    libA.stop();
    markSharedOnServer(dirA, USER, bio);
    libA = makeA();
    libA.start(USER);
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

// --- classes shared through the account ------------------------------------------

const THIRD = '77777777-2222-4333-8444-555555555555';

// The shared-class functions of supabase/setup.sql, for a few fake accounts at
// once. (The SQL itself is checked on Postgres.)
function fakeClassroom() {
  const crypto = require('node:crypto');
  const accounts = new Map(); // user id -> fakeAccount()
  const names = new Map();
  const shares = new Map(); // share id -> { shareId, classId, ownerId, code }
  let members = []; // { shareId, userId, classId }
  const ok = (data) => ({ data });
  const fail = (code) => ({ data: null, error: { code: 'P0001', message: code } });
  const memberOf = (shareId, userId) => members.find((m) => m.shareId === shareId && m.userId === userId);
  const joined = (classId) => members.some((m) => m.classId === classId && shares.get(m.shareId)?.classId !== classId);
  function shareOf(ownerId, classId) {
    let share = [...shares.values()].find((s) => s.classId === classId);
    if (!share) {
      share = { shareId: crypto.randomUUID(), classId, ownerId, code: crypto.randomBytes(32).toString('hex') };
      shares.set(share.shareId, share);
      members.push({ shareId: share.shareId, userId: ownerId, classId });
    }
    return share;
  }
  // In a class of their own, named like the owner's (with " (2)" and on).
  function addMember(share, userId) {
    const there = memberOf(share.shareId, userId);
    if (there) return there.classId;
    const theirs = accounts.get(share.ownerId).classes.get(share.classId);
    const account = accounts.get(userId);
    let name = theirs.name;
    for (let n = 2; [...account.classes.values()].some((c) => c.name.toLowerCase() === name.toLowerCase()); n++) name = `${theirs.name} (${n})`;
    const classId = crypto.randomUUID();
    account.classes.set(classId, { id: classId, name, color: theirs.color, created_at: '2026-12-16T00:00:00Z', updated_at: '2026-12-16T00:00:00Z', hidden: false });
    members.push({ shareId: share.shareId, userId, classId });
    return classId;
  }
  // Lectures `me` can read in others' classes: [membership, lecture row].
  function visible(me) {
    const out = [];
    for (const mine of members.filter((m) => m.userId === me)) {
      for (const theirs of members.filter((m) => m.shareId === mine.shareId && m.userId !== me)) {
        for (const row of accounts.get(theirs.userId).rows.values()) if (row.class_id === theirs.classId) out.push([theirs, row]);
      }
    }
    return out;
  }
  function handlers(me) {
    return {
      my_class_shares: () => ok(members.filter((m) => m.userId === me).map((m) => {
        const share = shares.get(m.shareId);
        const owners = accounts.get(share.ownerId).classes.get(share.classId);
        return {
          share_id: share.shareId,
          class_id: m.classId,
          owner_id: share.ownerId,
          owner_name: names.get(share.ownerId),
          name: owners.name,
          color: owners.color,
          invite_code: share.ownerId === me ? share.code : '',
        };
      })),
      share_class: ({ target }) => {
        if (!accounts.get(me).classes.has(target)) return fail('TNT_CLASS_NOT_SAVED');
        if (joined(target)) return fail('TNT_CLASS_JOINED');
        if (accounts.get(me).classes.get(target).shared_on_server) return fail('TNT_CLASS_ON_SERVER');
        const share = shareOf(me, target);
        return ok([{ share_id: share.shareId, invite_code: share.code }]);
      },
      join_class_with_code: ({ share: shareId, code }) => {
        const share = shares.get(shareId);
        if (!share || share.code !== code) return fail('TNT_BAD_INVITE');
        const classId = addMember(share, me);
        const row = accounts.get(me).classes.get(classId);
        return ok([{ class_id: classId, name: row.name, color: row.color, created_at: row.created_at, updated_at: row.updated_at, owner_id: share.ownerId, owner_name: names.get(share.ownerId) }]);
      },
      unshare_class: ({ share: shareId }) => {
        if (shares.get(shareId)?.ownerId === me) {
          shares.delete(shareId);
          members = members.filter((m) => m.shareId !== shareId);
        }
        return ok(null);
      },
      leave_class: ({ share: shareId }) => {
        if (shares.get(shareId)?.ownerId !== me) members = members.filter((m) => !(m.shareId === shareId && m.userId === me));
        return ok(null);
      },
      classmates_lectures: (_args, q) => {
        const rows = visible(me)
          .map(([theirs, row]) => ({
            share_id: theirs.shareId,
            id: row.id,
            author_id: theirs.userId,
            author_name: names.get(theirs.userId),
            title: row.title,
            started_at: row.started_at,
            duration: row.duration,
            preview: row.preview,
            note_count: row.note_count,
            size: row.size,
            updated_at: row.updated_at,
          }))
          .sort((a, b) => a.id.localeCompare(b.id));
        const [from, to] = q.range || [0, rows.length];
        return ok(rows.slice(from, to + 1));
      },
      class_lecture_body: ({ lecture }) => ok(visible(me).filter(([, row]) => row.id === lecture).map(([, row]) => ({ body: row.body, updated_at: row.updated_at }))),
    };
  }
  return {
    shares,
    members: () => members,
    add(userId, name) {
      const account = fakeAccount();
      accounts.set(userId, account);
      names.set(userId, name);
      account.rpcs = handlers(userId);
      // Deleting a class: the owner's ends its share, anyone else's leaves it.
      account.afterDelete = (table, classId) => {
        if (table !== 'classes') return;
        for (const share of [...shares.values()]) if (share.classId === classId) shares.delete(share.shareId);
        members = members.filter((m) => m.classId !== classId && shares.has(m.shareId));
      };
      return account;
    },
    // The owner's yes to a friend's request (answer_join_request).
    letIn: (ownerId, classId, userId) => addMember(shareOf(ownerId, classId), userId),
  };
}

// Runs a library's timers until `check()` holds (or gives up).
async function until(check, timers) {
  for (let i = 0; i < 200; i++) {
    if (await check()) return true;
    await timers.flush();
    await new Promise((r) => setTimeout(r, 5));
  }
  return false;
}

function classmates(t, room, ...people) {
  return people.map(([userId, name, extra = {}]) => {
    const dir = tempDir();
    t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
    const account = room.add(userId, name);
    const timers = fakeTimers();
    const library = createLibrary({ dataDir: dir, getClient: () => account.client, getAuthor: () => ({ name }), timers, ...extra });
    library.start(userId);
    t.after(() => library.stop());
    return { account, timers, library, dir };
  });
}

test('a class shared through the account: its code lets a classmate in, and each sees the other’s lectures, with no server', async (t) => {
  const { decodeClassInvite, encodeClassInvite } = require('../src/storage.js');
  const room = fakeClassroom();
  // Alice backs her lectures up to a folder; shared classes never use it.
  const sharedCalls = [];
  const backup = new Proxy({ kind: 'folder' }, {
    get: (target, prop) => (prop in target ? target[prop] : async (...args) => {
      if (/Shared|ClassInfo/.test(String(prop))) sharedCalls.push(prop);
      return prop === 'listSharedLectures' ? [] : null;
    }),
  });
  const [a, b] = classmates(t, room, [USER, 'Alice', { getStorage: () => backup }], [OTHER, 'Bob']);
  const bio = id(50);
  a.library.addClass({ id: bio, name: 'Biology', color: 'moss' });
  await a.library.save({ meta: meta(1, { classId: bio }), data: body('alice on mitosis') });
  await a.timers.flush();

  const shared = await a.library.shareClass(bio);
  assert.equal(shared.ok, true, shared.message);
  const invite = decodeClassInvite(shared.invite);
  assert.equal(invite.via, 'account');
  assert.equal(invite.storageUrl, '');
  assert.equal(invite.shareId, shared.shareId);
  assert.equal(a.library.status().classes[0].shareVia, 'account');
  assert.equal((await a.library.shareClass(bio)).invite, shared.invite, 'sharing it again gives the same code');
  assert.equal(a.library.getClassInvite(bio).invite, shared.invite);

  // Bob has a Biology of his own: the code makes him a class of his own for this one.
  b.library.addClass({ id: id(60), name: 'Biology', color: 'clay' });
  await b.timers.flush();
  const joined = await b.library.joinSharedClass(shared.invite);
  assert.equal(joined.ok, true, joined.message);
  assert.notEqual(joined.id, id(60));
  assert.equal(joined.name, 'Biology (2)');
  assert.equal(joined.added, 1);
  const seen = b.library.status().lectures.find((l) => l.id === id(1));
  assert.deepEqual([seen.authorName, seen.readOnly, seen.classId], ['Alice', true, joined.id]);
  const opened = await b.library.open(id(1));
  assert.equal(opened.ok, true, opened.message);
  assert.equal(opened.data.paragraphs[0].w[0][0], 'alice on mitosis');
  assert.equal((await b.library.joinSharedClass(shared.invite)).id, joined.id, 'joining again is the same class');
  // Only the owner hands out the code.
  assert.match((await b.library.shareClass(joined.id)).message, /Only Alice/);
  assert.equal(b.library.getClassInvite(joined.id).ok, false);
  // An account invite never points anywhere, whatever's put in it.
  const forged = `tnt-class:${Buffer.from(JSON.stringify({ ...invite, storageUrl: 'https://elsewhere.example', pin: 'AB'.repeat(32) })).toString('base64url')}`;
  assert.deepEqual([decodeClassInvite(forged).storageUrl, decodeClassInvite(forged).pin], ['', '']);
  assert.match((await b.library.joinSharedClass(encodeClassInvite({ ...invite, shareToken: 'f'.repeat(64) }))).message, /doesn’t work/);

  // Bob's lecture in it: Alice sees it with her next list. His own Biology's stays his.
  await b.library.save({ meta: meta(2, { classId: joined.id }), data: body('bob from the back row') });
  await b.library.save({ meta: meta(3, { classId: id(60) }), data: body('bob private') });
  await b.timers.flush();
  a.library.refresh();
  await a.timers.flush();
  assert.deepEqual(a.library.status().lectures.filter((l) => l.readOnly).map((l) => [l.id, l.authorName, l.classId]), [[id(2), 'Bob', bio]]);
  assert.equal((await a.library.open(id(2))).data.paragraphs[0].w[0][0], 'bob from the back row');
  // Alice takes Bob's lecture off her list: it stays off after her next list.
  assert.equal(a.library.remove(id(2)).ok, true);
  a.library.refresh();
  await a.timers.flush();
  assert.ok(!a.library.status().lectures.some((l) => l.id === id(2)));

  // Moved out of the class, Alice's lecture goes from Bob's list at his next one.
  await a.library.move([id(1)], null);
  await a.timers.flush();
  b.library.refresh();
  await b.timers.flush();
  assert.ok(!b.library.status().lectures.some((l) => l.id === id(1)));
  // Nothing went to a server or folder: the lectures stay in their authors' own rows.
  assert.deepEqual(sharedCalls, []);
  assert.equal(a.account.rows.size, 1);
  assert.equal(b.account.rows.size, 2);
});

test('a friend let into a class gets it with their next list, and the owner’s other computer sees it shared', async (t) => {
  const room = fakeClassroom();
  const [a, b] = classmates(t, room, [USER, 'Alice'], [OTHER, 'Bob']);
  const bio = id(50);
  a.library.addClass({ id: bio, name: 'Biology', color: 'moss' });
  await a.library.save({ meta: meta(1, { classId: bio }), data: body('alice on mitosis') });
  await a.timers.flush();
  room.letIn(USER, bio, OTHER);

  b.library.refresh();
  await b.timers.flush();
  const theirs = b.library.status().classes.find((c) => c.shareVia === 'account');
  assert.ok(theirs, 'Bob has the class');
  assert.deepEqual([theirs.name, theirs.shareOwnerId, theirs.shareOwnerName], ['Biology', USER, 'Alice']);
  assert.ok(b.library.status().lectures.some((l) => l.id === id(1) && l.classId === theirs.id));

  a.library.refresh();
  await a.timers.flush();
  assert.equal(a.library.status().classes[0].shareVia, 'account');

  // Alice's laptop: the same class, shared, with the same code.
  const dir = tempDir();
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const timers = fakeTimers();
  const laptop = createLibrary({ dataDir: dir, getClient: () => a.account.client, getAuthor: () => ({ name: 'Alice' }), timers });
  laptop.start(USER);
  t.after(() => laptop.stop());
  await timers.flush();
  assert.equal(laptop.status().classes.find((c) => c.id === bio)?.shareVia, 'account');
  assert.equal(laptop.getClassInvite(bio).invite, a.library.getClassInvite(bio).invite);
});

test('leaving a shared class or stopping one takes it off the others, and both keep their own class and lectures', async (t) => {
  const room = fakeClassroom();
  const [a, b] = classmates(t, room, [USER, 'Alice'], [OTHER, 'Bob']);
  const bio = id(50);
  a.library.addClass({ id: bio, name: 'Biology', color: 'moss' });
  await a.library.save({ meta: meta(1, { classId: bio }), data: body('alice') });
  await a.timers.flush();
  const { invite } = await a.library.shareClass(bio);
  const joined = await b.library.joinSharedClass(invite);
  await b.library.save({ meta: meta(2, { classId: joined.id }), data: body('bob') });
  await b.timers.flush();

  // Bob leaves while the account can't be reached: it's sent when it can be, and
  // the class stays left meanwhile.
  const leave = b.account.rpcs.leave_class;
  b.account.rpcs.leave_class = () => ({ data: null, error: { code: '500', message: 'Internal Server Error' } });
  assert.equal(b.library.unlinkSharedClass(joined.id).ok, true);
  assert.equal(b.library.status().classes.find((c) => c.id === joined.id).shareId, '');
  assert.ok(!b.library.status().lectures.some((l) => l.id === id(1)), 'Alice’s lecture is off his list at once');
  b.library.refresh();
  await b.timers.flush();
  assert.ok(room.members().some((m) => m.userId === OTHER), 'not sent yet');
  b.account.rpcs.leave_class = leave;
  b.library.refresh();
  assert.ok(await until(() => !room.members().some((m) => m.userId === OTHER), b.timers), 'sent once back');
  assert.equal(b.library.status().classes.find((c) => c.id === joined.id).shareId, '', 'and the list doesn’t bring it back');
  assert.ok(b.library.status().lectures.some((l) => l.id === id(2)), 'Bob’s own lecture stays');
  a.library.refresh();
  await a.timers.flush();
  assert.ok(!a.library.status().lectures.some((l) => l.id === id(2)), 'Alice no longer sees his');

  // Alice stops sharing: Bob (back in) is out at his next list.
  await b.library.joinSharedClass(invite);
  assert.equal(a.library.unlinkSharedClass(bio).ok, true);
  await a.timers.flush();
  assert.equal(room.shares.size, 0);
  b.library.refresh();
  await b.timers.flush();
  assert.ok(b.library.status().classes.every((c) => c.shareVia !== 'account'));
  assert.ok(!b.library.status().lectures.some((l) => l.id === id(1)));
  assert.equal(a.library.status().classes.find((c) => c.id === bio).shareId, '');
  assert.ok(a.library.status().lectures.some((l) => l.id === id(1)), 'her lecture stays');

  // Shared again, then deleted by its owner: gone for Bob too.
  const again = await a.library.shareClass(bio);
  assert.notEqual(again.invite, invite, 'a new share, with a new code');
  const rejoined = await b.library.joinSharedClass(again.invite);
  assert.equal(rejoined.ok, true);
  assert.equal(a.library.removeClass(bio).ok, true);
  await a.timers.flush();
  b.library.refresh();
  await b.timers.flush();
  assert.equal(b.library.status().classes.find((c) => c.id === rejoined.id)?.shareId, '');
});

test('a class you joined takes its owner’s new name, unless you named it yourself', async (t) => {
  const room = fakeClassroom();
  const [a, b] = classmates(t, room, [USER, 'Alice'], [OTHER, 'Bob']);
  const bio = id(50);
  a.library.addClass({ id: bio, name: 'Biology', color: 'moss' });
  await a.timers.flush();
  const theirs = room.letIn(USER, bio, OTHER);
  b.library.refresh();
  await b.timers.flush();
  const nameOf = () => b.library.status().classes.find((c) => c.id === theirs).name;
  assert.equal(nameOf(), 'Biology');
  a.library.changeClass(bio, { name: 'Biology 101' });
  await a.timers.flush();
  b.library.refresh();
  await b.timers.flush();
  assert.equal(nameOf(), 'Biology 101');
  assert.equal(b.account.classes.get(theirs).name, 'Biology 101', 'and it goes up');
  b.library.changeClass(theirs, { name: 'Bio with Alice' });
  await b.timers.flush();
  b.library.refresh();
  await b.timers.flush();
  assert.equal(nameOf(), 'Bio with Alice');
  // Not to a name another of his classes has.
  b.library.addClass({ id: id(61), name: 'Bio II', color: 'clay' });
  a.library.changeClass(bio, { name: 'Bio II' });
  await a.timers.flush();
  await b.timers.flush();
  b.library.refresh();
  await b.timers.flush();
  assert.equal(nameOf(), 'Bio with Alice');
});

test('a list asked for before a class was shared doesn’t unshare it', async (t) => {
  const room = fakeClassroom();
  const [a] = classmates(t, room, [USER, 'Alice']);
  const bio = id(50);
  a.library.addClass({ id: bio, name: 'Biology', color: 'moss' });
  await a.timers.flush();
  // The list's answer is made now (not shared yet) and arrives after the share.
  a.account.late = { my_class_shares: 60 };
  a.account.requests.length = 0;
  a.library.refresh();
  const listing = a.timers.flush();
  assert.ok(await until(() => a.account.requests.includes('rpc my_class_shares'), { flush: async () => {} }));
  assert.equal((await a.library.shareClass(bio)).ok, true);
  await listing;
  // The late answer lands, and the list's sync ends.
  await new Promise((r) => setTimeout(r, 150));
  await a.timers.flush();
  assert.ok(!a.account.requests.includes('rpc share_class') || a.account.requests.indexOf('rpc my_class_shares') < a.account.requests.indexOf('rpc share_class'));
  assert.equal(a.library.status().classes[0].shareVia, 'account');
  a.account.late = null;
  a.library.refresh();
  await a.timers.flush();
  assert.equal(a.library.status().classes[0].shareVia, 'account');
});

test('classes shared on the old friend host stop being shared; others stay', async (t) => {
  const { createClassToken } = require('../src/storage.js');
  const dir = tempDir();
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const account = fakeAccount();
  const make = () => createLibrary({ dataDir: dir, getClient: () => account.client, getRetiredSecrets: () => ['old-host-secret', ''], timers: fakeTimers() });
  let lib = make();
  lib.start(USER);
  lib.addClass({ id: id(1), name: 'Physics', color: 'sage' });
  lib.addClass({ id: id(2), name: 'Chemistry', color: 'teal' });
  lib.addClass({ id: id(3), name: 'Joined', color: 'teal' });
  lib.stop();
  const file = path.join(dir, USER.toLowerCase(), 'index.json');
  const saved = JSON.parse(fs.readFileSync(file, 'utf8'));
  const share = (classId, secret, ownerId) => {
    const shareId = require('node:crypto').randomUUID();
    Object.assign(saved.classes[classId], {
      shareId,
      shareUrl: 'https://100.111.243.64:47833',
      shareToken: createClassToken(secret, { shareId, ownerId }),
      shareOwnerId: ownerId,
    });
  };
  share(id(1), 'old-host-secret', USER);
  share(id(2), 'storage-host-secret', USER);
  share(id(3), 'old-host-secret', OTHER); // someone else's, whatever its token
  // A friend let into one of hers there: under the class's own id, neither address
  // nor token, and no storage. Looked at on the first start after the upgrade only.
  saved.classes[id(4)] = { ...saved.classes[id(1)], id: id(4), name: 'Drama', shareId: id(4), shareUrl: '', shareToken: '', shareOwnerId: USER };
  // A folder share (its own share id) whose folder is switched off for now: stays.
  saved.classes[id(5)] = { ...saved.classes[id(1)], id: id(5), name: 'Art', shareId: require('node:crypto').randomUUID(), shareUrl: '', shareToken: '', shareOwnerId: USER };
  delete saved.flagsSent;
  fs.writeFileSync(file, JSON.stringify(saved));
  lib = make();
  lib.start(USER);
  const byId = (key) => lib.status().classes.find((c) => c.id === key);
  assert.equal(byId(id(1)).shareId, '');
  assert.equal(byId(id(1)).shareUrl, '');
  assert.notEqual(byId(id(2)).shareId, '');
  assert.notEqual(byId(id(3)).shareId, '');
  assert.equal(byId(id(4)).shareId, '');
  assert.notEqual(byId(id(5)).shareId, '');
  // Later starts leave such a class alone.
  lib.stop();
  const again = JSON.parse(fs.readFileSync(file, 'utf8'));
  again.classes[id(4)] = { ...again.classes[id(4)], shareId: id(4), shareOwnerId: USER };
  fs.writeFileSync(file, JSON.stringify(again));
  lib = make();
  lib.start(USER);
  assert.equal(lib.status().classes.find((c) => c.id === id(4)).shareId, id(4));
  lib.stop();
});

test('a class shared through the account from another computer before it heard the class is on a server here is stopped; the server share stays', async (t) => {
  const room = fakeClassroom();
  const [a] = classmates(t, room, [USER, 'Alice']);
  const bio = id(50);
  a.library.addClass({ id: bio, name: 'Biology', color: 'moss' });
  await a.timers.flush();
  a.library.stop();
  markSharedOnServer(a.dir, USER, bio);
  // Her laptop shares it first, through the account.
  const dir = tempDir();
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const timers = fakeTimers();
  const laptop = createLibrary({ dataDir: dir, getClient: () => a.account.client, getAuthor: () => ({ name: 'Alice' }), timers });
  laptop.start(USER);
  t.after(() => laptop.stop());
  await timers.flush();
  assert.equal((await laptop.shareClass(bio)).ok, true);
  assert.equal(room.shares.size, 1);
  // The desktop, with the server share, comes along, but can't reach the account's
  // sharing for now: the laptop hears the class is on a server, and neither keeps
  // the account share nor says otherwise.
  const unshare = a.account.rpcs.unshare_class;
  a.account.rpcs.unshare_class = () => ({ data: null, error: { code: '500', message: 'Internal Server Error' } });
  a.library.start(USER);
  await a.timers.flush();
  assert.equal(a.account.classes.get(bio).shared_on_server, true);
  assert.equal(room.shares.size, 1);
  laptop.refresh();
  await timers.flush();
  assert.equal(laptop.status().classes[0].shareVia, '');
  laptop.changeClass(bio, { name: 'Biology 101' });
  await timers.flush();
  assert.equal(a.account.classes.get(bio).shared_on_server, true, 'the laptop’s upload leaves it as it is');
  // Back: the account share goes.
  a.account.rpcs.unshare_class = unshare;
  a.library.refresh();
  assert.ok(await until(() => room.shares.size === 0, a.timers));
  const desk = a.library.status().classes.find((c) => c.id === bio);
  assert.equal(desk.shareVia, '');
  assert.notEqual(desk.shareId, '');
  assert.equal(a.account.classes.get(bio).shared_on_server, true);
  laptop.refresh();
  await timers.flush();
  assert.equal(laptop.status().classes[0].shareVia, '');
  assert.equal(laptop.status().classes[0].sharedOnServer, true);
});

test('a class shared on a server with no storage here says so instead of handing out an empty invite', async (t) => {
  const { account, library, dir } = setup(t);
  library.start(USER);
  library.addClass(cls(1));
  library.stop();
  const file = path.join(dir, USER.toLowerCase(), 'index.json');
  const saved = JSON.parse(fs.readFileSync(file, 'utf8'));
  Object.assign(saved.classes[cls(1).id], { shareId: cls(1).id, shareOwnerId: USER });
  fs.writeFileSync(file, JSON.stringify(saved));
  library.start(USER);
  assert.match((await library.shareClass(cls(1).id)).message, /isn’t set up on this computer/);
  assert.equal(account.rows.size, 0);
});

test('a class shared on a storage server says so in the account, so it isn’t shared through it too; unlinking clears that', async (t) => {
  const room = fakeClassroom();
  const [a] = classmates(t, room, [USER, 'Alice']);
  const bio = id(50);
  a.library.addClass({ id: bio, name: 'Biology', color: 'moss' });
  await a.timers.flush();
  a.library.stop();
  markSharedOnServer(a.dir, USER, bio);
  a.library.start(USER);
  await a.timers.flush();
  assert.equal(a.account.classes.get(bio).shared_on_server, true);

  // Alice's laptop doesn't have the server share, but knows of it.
  const dir = tempDir();
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const timers = fakeTimers();
  const laptop = createLibrary({ dataDir: dir, getClient: () => a.account.client, getAuthor: () => ({ name: 'Alice' }), timers });
  laptop.start(USER);
  t.after(() => laptop.stop());
  await timers.flush();
  assert.equal(laptop.status().classes[0].sharedOnServer, true);
  assert.match((await laptop.shareClass(bio)).message, /storage server from another of your computers/);
  assert.equal(room.shares.size, 0);
  // Only the computer holding the link unlinks it.
  assert.match(laptop.unlinkSharedClass(bio).message, /Unlink it there/);
  assert.equal(laptop.status().classes[0].sharedOnServer, true);
  // A rename there keeps it so.
  laptop.changeClass(bio, { name: 'Biology 101' });
  await timers.flush();
  assert.equal(a.account.classes.get(bio).shared_on_server, true);

  // The account told otherwise (a stale write) while Alice's desktop has it: it says so again.
  a.account.classes.get(bio).shared_on_server = false;
  a.library.refresh();
  await a.timers.flush();
  assert.equal(a.account.classes.get(bio).shared_on_server, true);
  // Forgotten on the laptop anyway (as if the desktop were gone): the desktop, still
  // here, says so again at its next sync.
  assert.equal(laptop.unlinkSharedClass(bio, { force: true }).ok, true);
  await timers.flush();
  assert.equal(a.account.classes.get(bio).shared_on_server, false);
  a.library.refresh();
  await a.timers.flush();
  assert.equal(a.account.classes.get(bio).shared_on_server, true);
  laptop.refresh();
  await timers.flush();
  assert.equal(laptop.status().classes[0].sharedOnServer, true);

  // Unlinked on the desktop: shareable through the account from either.
  assert.equal(a.library.unlinkSharedClass(bio).ok, true);
  await a.timers.flush();
  assert.equal(a.account.classes.get(bio).shared_on_server, false);
  laptop.refresh();
  await timers.flush();
  assert.equal(laptop.status().classes[0].sharedOnServer, false);
  assert.equal((await laptop.shareClass(bio)).ok, true);
});

test('a rename from an older copy doesn’t show a class another computer hid, and a choice made here before the first sync stays', async (t) => {
  const first = setup(t);
  first.library.start(USER);
  first.library.addClass(cls(1));
  first.library.addClass(cls(2));
  await first.timers.flush();
  // The laptop renames class 1 (its copy says not hidden) while the desktop hides it.
  const dir = tempDir();
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const timers = fakeTimers();
  const laptop = createLibrary({ dataDir: dir, getClient: () => first.account.client, timers });
  laptop.start(USER);
  t.after(() => laptop.stop());
  await timers.flush();
  laptop.changeClass(cls(1).id, { name: 'Renamed' });
  first.library.changeClass(cls(1).id, { hidden: true });
  await first.timers.flush();
  await timers.flush();
  assert.equal(first.account.classes.get(cls(1).id).name, 'Renamed');
  assert.equal(first.account.classes.get(cls(1).id).hidden, true);

  // Hidden here before the upgrade, then shown here before the first sync: shown.
  first.library.stop();
  const file = path.join(first.dir, USER.toLowerCase(), 'index.json');
  const saved = JSON.parse(fs.readFileSync(file, 'utf8'));
  saved.classes[cls(2).id].hidden = true;
  delete saved.flagsSent;
  fs.writeFileSync(file, JSON.stringify(saved));
  first.account.offline = true;
  first.library.start(USER);
  await first.timers.flush();
  first.library.changeClass(cls(2).id, { hidden: false });
  first.account.offline = false;
  first.library.refresh();
  await first.timers.flush();
  first.library.refresh();
  await first.timers.flush();
  assert.equal(first.library.status().classes.find((c) => c.id === cls(2).id).hidden, false);
  assert.equal(first.account.classes.get(cls(2).id).hidden, false);
});

test('a hidden class deleted on another computer and renamed here comes back hidden', async (t) => {
  const { account, timers, library } = setup(t);
  library.start(USER);
  library.addClass(cls(1, { hidden: true }));
  await timers.flush();
  assert.equal(account.classes.get(cls(1).id).hidden, true);
  account.classes.delete(cls(1).id);
  library.changeClass(cls(1).id, { name: 'Renamed' });
  await timers.flush();
  assert.equal(account.classes.get(cls(1).id).name, 'Renamed');
  assert.equal(account.classes.get(cls(1).id).hidden, true);
  library.refresh();
  await timers.flush();
  assert.equal(library.status().classes[0].hidden, true);
});

test('a computer without the server link never says a class isn’t on a server, even with an older copy', async (t) => {
  const { account, timers, library } = setup(t);
  library.start(USER);
  library.addClass(cls(1));
  await timers.flush();
  // A rename here, from before this computer heard the class went on a server
  // from another one (whose upload lands meanwhile).
  library.changeClass(cls(1).id, { name: 'Renamed' });
  account.classes.get(cls(1).id).shared_on_server = true;
  await timers.flush();
  assert.equal(account.classes.get(cls(1).id).name, 'Renamed');
  assert.equal(account.classes.get(cls(1).id).shared_on_server, true);
});

test('classes hidden or on a server before classes went through the account go up once, so friends never see them', async (t) => {
  const first = setup(t);
  first.library.start(USER);
  first.library.addClass(cls(1));
  first.library.addClass(cls(2));
  await first.timers.flush();
  first.library.stop();
  // As an older version left it: hidden only on this computer, and no flagsSent.
  // Class 3, hidden here too, was deleted on another computer meanwhile.
  first.library.start(USER);
  first.library.addClass(cls(3));
  await first.timers.flush();
  first.library.stop();
  first.account.classes.delete(cls(3).id);
  const file = path.join(first.dir, USER.toLowerCase(), 'index.json');
  const saved = JSON.parse(fs.readFileSync(file, 'utf8'));
  saved.classes[cls(1).id].hidden = true;
  saved.classes[cls(3).id].hidden = true;
  delete saved.flagsSent;
  fs.writeFileSync(file, JSON.stringify(saved));
  assert.equal(first.account.classes.get(cls(1).id).hidden, false);
  first.library.start(USER);
  await first.timers.flush();
  assert.equal(first.account.classes.get(cls(1).id).hidden, true);
  assert.equal(first.library.status().classes.find((c) => c.id === cls(1).id).hidden, true);
  assert.equal(first.account.classes.get(cls(2).id).hidden, false);
  assert.ok(!first.account.classes.has(cls(3).id), 'a class deleted elsewhere doesn’t come back');
  assert.ok(!first.library.status().classes.some((c) => c.id === cls(3).id));
  // Once: hidden on another computer after that comes down here.
  first.account.classes.get(cls(2).id).hidden = true;
  first.library.stop();
  first.library.start(USER);
  await first.timers.flush();
  assert.equal(first.library.status().classes.find((c) => c.id === cls(2).id).hidden, true);
});

test('hiding a class from friends goes to the account, and other computers', async (t) => {
  const first = setup(t);
  first.library.start(USER);
  first.library.addClass(cls(1));
  await first.timers.flush();
  first.library.changeClass(cls(1).id, { hidden: true });
  await first.timers.flush();
  assert.equal(first.account.classes.get(cls(1).id).hidden, true);
  const dir = tempDir();
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const timers = fakeTimers();
  const second = createLibrary({ dataDir: dir, getClient: () => first.account.client, timers });
  second.start(USER);
  await timers.flush();
  assert.equal(second.status().classes[0].hidden, true);
  second.stop();
});

// Last, so it sees every query the tests above made.
test('every query names only tables and columns that supabase/setup.sql makes', () => {
  assert.deepEqual([...strays], []);
});
