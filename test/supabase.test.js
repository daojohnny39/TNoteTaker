'use strict';

// Tests for scripts/check-supabase.js, which checks the Supabase project has what
// supabase/setup.sql makes, and a check that the app asks only for tables and
// functions setup.sql makes. (library.test.js checks the columns.)

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const http = require('node:http');
const { execFile } = require('node:child_process');
const { parseSetup, verdict, checkProject } = require('../scripts/check-supabase.js');

const ROOT = path.join(__dirname, '..');
const SETUP = parseSetup(fs.readFileSync(path.join(ROOT, 'supabase', 'setup.sql'), 'utf8'));
const tableNames = (schema) => schema.tables.map((t) => t.name);

test('the check can read all of setup.sql, and finds the lectures, classes, friends and shared classes tables and functions', () => {
  // (Which columns: library.test.js holds the app to them.)
  assert.deepEqual(SETUP.unread, []);
  assert.deepEqual(tableNames(SETUP), [
    'lectures', 'lecture_quotas', 'classes', 'profiles', 'friend_requests', 'friendships',
    'class_shares', 'class_members', 'class_join_requests',
  ]);
  assert.ok(SETUP.tables[0].columns.includes('body') && SETUP.tables[0].columns.includes('updated_at'));
  // Added to a table that was already there, so in an alter table of its own.
  assert.ok(SETUP.tables[0].columns.includes('class_id'));
  // lectures_before_write() and classes_before_write() are trigger functions, which the API can't call.
  assert.deepEqual(SETUP.functions, [
    { name: 'lecture_quota', args: [] },
    { name: 'request_friend', args: ['friend_email'] },
    { name: 'answer_friend', args: ['request', 'accept'] },
    { name: 'cancel_friend_request', args: ['request'] },
    { name: 'remove_friend', args: ['friend'] },
    { name: 'my_friends', args: [] },
    { name: 'set_profile', args: ['new_name', 'new_url', 'new_pin'] },
    { name: 'set_profile_name', args: ['new_name'] },
    { name: 'clear_profile_server', args: ['old_url'] },
    { name: 'add_device_key', args: ['new_key'] },
    // (tnt_private's helpers aren't in public, so the API can't call them.)
    { name: 'set_show_classes', args: ['show'] },
    { name: 'friend_classes', args: ['friend'] },
    { name: 'request_join_class', args: ['target'] },
    { name: 'my_join_requests', args: [] },
    { name: 'answer_join_request', args: ['request', 'accept'] },
    { name: 'cancel_join_request', args: ['request'] },
    { name: 'share_class', args: ['target'] },
    { name: 'join_class_with_code', args: ['share', 'code'] },
    { name: 'my_class_shares', args: [] },
    { name: 'unshare_class', args: ['share'] },
    { name: 'leave_class', args: ['share'] },
    { name: 'classmates_lectures', args: [] },
    { name: 'class_lecture_body', args: ['lecture'] },
  ]);
});

test('comments, strings and function bodies are not read as statements', () => {
  const schema = parseSetup(`
    -- create table public.in_a_comment (id int);
    /* create table public.in_a_block (id int); */
    create table public.notes (
      id uuid primary key, -- a comment, with a comma
      label text default 'a; b, c' check (label <> 'create table x (y int)'),
      CONSTRAINT notes_label check (char_length(label) < 10),
      Kind TEXT,
      unique (id, label)
    );
    create function public.make() returns void language plpgsql as $body$
    begin
      create table public.in_a_body (id int);
      execute 'create table public.in_a_string (id int)';
    end;
    $body$;
  `);
  assert.deepEqual(schema.tables, [{ name: 'notes', columns: ['id', 'label', 'kind'] }]);
  assert.deepEqual(schema.functions, [{ name: 'make', args: [] }]);
});

test('later statements change what earlier ones made, in order', () => {
  const schema = parseSetup(`
    create table if not exists public.a (id int, old_name text, gone text);
    create table if not exists public.a (id int, ignored text);
    alter table public.a add column if not exists added text, add constraint a_id check (id > 0), drop column if exists gone;
    alter table only public.a rename column old_name to new_name;
    alter table public.a enable row level security;
    create table public.b (id int);
    alter table public.b rename to c;
    create table public.dropped (id int);
    drop table if exists public.dropped cascade;
    create function public.dropped_fn() returns int language sql as $$ select 1 $$;
    drop function if exists public.dropped_fn();
  `);
  assert.deepEqual(schema.tables, [
    { name: 'a', columns: ['id', 'new_name', 'added'] },
    { name: 'c', columns: ['id'] },
  ]);
  assert.deepEqual(schema.functions, []);
});

test('an add after a drop or rename in the same statement is kept', () => {
  const schema = parseSetup(`
    create table public.t (id int, old text, before text);
    alter table public.t drop column old, add column fresh text;
    alter table public.t rename column before to after;
    alter table public.t add column later text;
  `);
  assert.deepEqual(schema.tables, [{ name: 't', columns: ['id', 'after', 'fresh', 'later'] }]);
});

test('statements that make tables, views or columns it can\'t follow are listed, not skipped', () => {
  const schema = parseSetup(`
    create table public.t (id int);
    create table public.copy (like public.t including all);
    create table public.made as select * from public.t;
    create table public.part partition of public.t for values in (1);
    create or replace view public.recent as select * from public.t;
    create materialized view public.counts as select count(*) from public.t;
    alter table public.t add oops;
    alter table public.t add constraint t_id check (id > 0), drop constraint if exists t_old, rename constraint a to b;
    alter table public.t alter column id set not null, enable row level security;
    alter table public.made_elsewhere add column extra text;
    alter table public.made_elsewhere enable row level security;
    alter table realtime.messages add column extra text;
    create view private.hidden as select 1;
    create temp view scratch as select 1;
    do $$ begin create table public.conditional (id int); end $$;
    select * into public.copied from public.t;
    select public.make_tables();
    with x as (select 1) select * into public.w from x;
    call public.p();
    create foreign table public.ft (id int) server s;
    alter table private.x set schema public;
    create schema extra create table inner_t (id int);
    create table public.child (extra int) inherits (public.t);
    insert into public.t values (1);
  `);
  assert.deepEqual(schema.unread, [
    'create table public.copy (like public.t including all)',
    'create table public.made as select * from public.t',
    'create table public.part partition of public.t for values in (1)',
    'create or replace view public.recent as select * from public.t',
    'create materialized view public.counts as select count(*) from public.t',
    'alter table public.t add oops',
    'alter table public.made_elsewhere add column extra text',
    "do ''",
    'select * into public.copied from public.t',
    'select public.make_tables()',
    'with x as (select 1) select * into public.w from x',
    'call public.p()',
    'create foreign table public.ft (id int) server s',
    'alter table private.x set schema public',
    'create schema extra create table inner_t (id int)',
    'create table public.child (extra int) inherits (public.t)',
  ]);
});

test('E strings, nested comments and unended text don\'t hide what follows', () => {
  const schema = parseSetup(String.raw`
    create table public.t (a text default E'it\'s; create table public.no (id int)', b int);
    /* outer /* inner; */ still a comment; create table public.no2 (id int); */
    create table public.u (id int, price$ int);
  `);
  assert.deepEqual(schema.tables, [
    { name: 't', columns: ['a', 'b'] },
    { name: 'u', columns: ['id', 'price$'] },
  ]);
  assert.deepEqual(schema.unread, []);
  for (const unended of ["create table public.t (a text default 'oops);", 'create table public.t (id int); /* never closed', 'create function public.f() returns int as $$ select 1;']) {
    assert.deepEqual(parseSetup(unended).unread, ['a string, quoted name, $$ body or /* comment */ that never ends'], unended);
  }
});

test('commas inside brackets don\'t split columns', () => {
  const schema = parseSetup("create table public.t (tags int[] default array[1,2], id int);");
  assert.deepEqual(schema.tables, [{ name: 't', columns: ['tags', 'id'] }]);
});

test('spaces around the dot in a name are the same name', () => {
  const schema = parseSetup(`
    create table public . t (id int);
    alter table public .t add column fresh text;
    alter table "public". "t" add column quoted text;
  `);
  assert.deepEqual(schema, { tables: [{ name: 't', columns: ['id', 'fresh', 'quoted'] }], functions: [], unread: [] });
});

test('only the public schema counts, and temporary tables don\'t', () => {
  const schema = parseSetup(`
    create table realtime.other (id int);
    create table "public"."Mixed Case" ("Some Column" int, "say ""hi""" text);
    create temp table scratch (id int);
    create table plain (id int);
    create function private.hidden() returns int language sql as $$ select 1 $$;
  `);
  assert.deepEqual(schema.tables, [
    { name: 'Mixed Case', columns: ['Some Column', 'say "hi"'] },
    { name: 'plain', columns: ['id'] },
  ]);
  assert.deepEqual(schema.functions, []);
});

test('functions keep the names of the arguments the API passes', () => {
  const schema = parseSetup(`
    create or replace function public.share(p_id uuid, in p_to text default null, out ok boolean)
    language sql as $$ select true $$;
    create function public.on_write() returns trigger language plpgsql as $$ begin return new; end $$;
    create function public.unnamed(uuid) returns int language sql as $$ select 1 $$;
  `);
  assert.deepEqual(schema.functions, [{ name: 'share', args: ['p_id', 'p_to'] }]);
});

test('the API\'s answers say what is there and what is missing', () => {
  const answer = (code, message) => JSON.stringify({ code, details: null, hint: null, message });
  // Answers the real project gave, with the public key.
  assert.equal(verdict('table', 'lectures', 401, answer('42501', 'permission denied for table lectures')), null);
  assert.equal(verdict('table', 'open', 200, '[]'), null);
  assert.equal(
    verdict('table', 'lectures', 404, answer('PGRST205', "Could not find the table 'public.lectures' in the schema cache")),
    'table lectures is missing',
  );
  assert.equal(
    verdict('table', 'lectures', 400, answer('42703', 'column lectures.nope does not exist')),
    'table lectures is missing a column: column lectures.nope does not exist',
  );
  assert.equal(verdict('function', 'lecture_quota', 401, answer('42501', 'permission denied for function lecture_quota')), null);
  // Denied the whole schema: Postgres hasn't looked for the table, its columns or the function.
  assert.match(verdict('table', 't', 401, answer('42501', 'permission denied for schema public')), /^couldn't check table t: HTTP 401 42501/);
  assert.match(verdict('function', 'f', 401, answer('42501', 'permission denied for schema public')), /^couldn't check function f/);
  assert.equal(verdict('function', 'f', 400, answer('22P02', 'invalid input syntax for type uuid: ""')), null);
  assert.equal(verdict('function', 'f', 400, answer('23502', 'null value in column')), null);
  assert.equal(verdict('function', 'f', 400, answer('25006', 'cannot execute INSERT in a read-only transaction')), null);
  assert.equal(verdict('function', 'f', 400, answer('P0001', 'TNT_SOMETHING')), null);
  assert.equal(verdict('function', 'f', 200, '52428800'), null);
  assert.equal(verdict('function', 'f', 404, answer('PGRST202', 'Could not find the function public.f')), 'function f() is missing');
  // Anything else is a failed check, not a pass.
  assert.match(verdict('table', 'lectures', 401, JSON.stringify({ message: 'Invalid API key' })), /^couldn't check table lectures: HTTP 401, Invalid API key$/);
  assert.match(verdict('function', 'f', 503, '<html>paused</html>'), /^couldn't check function f: HTTP 503, <html>paused<\/html>$/);
  assert.match(verdict('table', 't', 503, answer('PGRST002', 'Could not query the database for the schema cache')), /^couldn't check table t: HTTP 503 PGRST002/);
  // A database in trouble proves nothing about the function.
  assert.match(verdict('function', 'f', 500, answer('57014', 'canceling statement due to statement timeout')), /^couldn't check function f: HTTP 500 57014/);
  assert.match(verdict('function', 'f', 500, answer('XX000', 'internal error')), /^couldn't check function f/);
});

test('the check asks for every column with GET, and reports each problem', async () => {
  const asked = [];
  const answers = {
    '/rest/v1/lectures': [401, { code: '42501', message: 'permission denied for table lectures' }],
    '/rest/v1/notes': [404, { code: 'PGRST205', message: 'Could not find the table' }],
    '/rest/v1/rpc/share': [401, { code: '42501', message: 'permission denied for function share' }],
    '/rest/v1/rpc/gone': [404, { code: 'PGRST202', message: 'Could not find the function' }],
  };
  const fetch = async (address, options) => {
    const url = new URL(address);
    asked.push({ path: url.pathname, query: Object.fromEntries(url.searchParams), method: options.method ?? 'GET', key: options.headers.apikey });
    if (url.pathname === '/rest/v1/rpc/down') throw new Error('fetch failed');
    const [status, body] = answers[url.pathname];
    return { status, text: async () => JSON.stringify(body) };
  };
  const schema = {
    tables: [
      { name: 'lectures', columns: ['id', 'body'] },
      { name: 'notes', columns: ['id'] },
    ],
    functions: [
      { name: 'share', args: ['p_id', 'p_to'] },
      { name: 'gone', args: [] },
      { name: 'down', args: [] },
    ],
  };
  const problems = await checkProject({ url: 'https://example.supabase.co', key: 'public-key', schema, fetch, retryDelay: 0 });
  assert.deepEqual(problems, ['table notes is missing', 'function gone() is missing', "couldn't check function down: fetch failed"]);
  const get = (p, query) => ({ path: p, query, method: 'GET', key: 'public-key' });
  assert.deepEqual(asked, [
    get('/rest/v1/lectures', { select: 'id,body', limit: '0' }),
    get('/rest/v1/notes', { select: 'id', limit: '0' }),
    get('/rest/v1/rpc/share', { p_id: '', p_to: '' }),
    get('/rest/v1/rpc/gone', {}),
    get('/rest/v1/rpc/down', {}),
    // Asked once more, since it couldn't ask the first time.
    get('/rest/v1/rpc/down', {}),
  ]);
});

test('one failed ask is tried again before it counts', async () => {
  let calls = 0;
  const fetch = async () => {
    if (++calls === 1) throw new Error('fetch failed');
    return { status: 401, text: async () => JSON.stringify({ code: '42501', message: 'permission denied for table lectures' }) };
  };
  const schema = { tables: [{ name: 'lectures', columns: ['id'] }], functions: [] };
  assert.deepEqual(await checkProject({ url: 'https://example.supabase.co', key: 'k', schema, fetch, retryDelay: 0 }), []);
  assert.equal(calls, 2);
});

// Runs the script on `sql` against a local stand-in for the API that answers `answers`
// ({ path: [status, body] }, anything else PGRST205). Resolves its exit code and output.
async function runCheck(sql, answers) {
  const server = http.createServer((req, res) => {
    const [status, body] = answers[new URL(req.url, 'http://x').pathname] ?? [404, { code: 'PGRST205', message: 'Could not find the table' }];
    res.writeHead(status, { 'Content-Type': 'application/json' }).end(JSON.stringify(body));
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const env = { ...process.env, TNT_SUPABASE_URL: `http://127.0.0.1:${server.address().port}`, TNT_SUPABASE_KEY: 'k' };
  try {
    return await new Promise((resolve) => {
      const child = execFile(process.execPath, [path.join(ROOT, 'scripts', 'check-supabase.js'), '--stdin'], { env }, (err, stdout, stderr) =>
        resolve({ code: err ? err.code : 0, output: stdout + stderr }),
      );
      child.stdin.end(sql);
    });
  } finally {
    server.close();
  }
}

test('the script exits 0 when all is there, 1 when something is missing, 2 when it couldn\'t ask', async () => {
  const denied = [401, { code: '42501', message: 'permission denied for table t' }];
  const deniedFn = [401, { code: '42501', message: 'permission denied for function f' }];
  const sql = 'create table public.t (id int); create function public.f() returns int language sql as $$ select 1 $$;';
  const there = await runCheck(sql, { '/rest/v1/t': denied, '/rest/v1/rpc/f': deniedFn });
  assert.equal(there.code, 0, there.output);
  assert.match(there.output, /has everything supabase\/setup\.sql makes \(1 table and 1 function\)/);

  const missing = await runCheck(sql, { '/rest/v1/rpc/f': deniedFn });
  assert.equal(missing.code, 1, missing.output);
  assert.match(missing.output, /table t is missing[\s\S]*Run all of supabase\/setup\.sql/);

  const column = await runCheck(sql, { '/rest/v1/t': [400, { code: '42703', message: 'column t.id does not exist' }], '/rest/v1/rpc/f': deniedFn });
  assert.equal(column.code, 1, column.output);
  assert.match(column.output, /If a column was added inside `create table if not exists`[\s\S]*alter table public\.<table> add column if not exists/);

  const down = [503, { code: 'PGRST002', message: 'Could not query the database for the schema cache' }];
  const unreachable = await runCheck(sql, { '/rest/v1/t': down, '/rest/v1/rpc/f': down });
  assert.equal(unreachable.code, 2, unreachable.output);
  assert.match(unreachable.output, /couldn't be asked about supabase\/setup\.sql/);
  assert.doesNotMatch(unreachable.output, /Run all of/);

  const view = await runCheck(`${sql} create view public.v as select 1;`, { '/rest/v1/t': denied, '/rest/v1/rpc/f': deniedFn });
  assert.equal(view.code, 1, view.output);
  assert.match(view.output, /can't follow these statements[\s\S]*create view public\.v as select 1/);

  const empty = await runCheck('', {});
  assert.equal(empty.code, 1, empty.output);
  assert.match(empty.output, /makes no tables this can find/);
});

test('the app asks only for tables and functions that setup.sql makes', () => {
  const files = fs.readdirSync(path.join(ROOT, 'src'), { recursive: true }).filter((f) => f.endsWith('.js'));
  const used = { from: new Set(), rpc: new Set() };
  for (const file of files) {
    const code = fs.readFileSync(path.join(ROOT, 'src', file), 'utf8');
    // client.from('lectures'), not Buffer.from('…') or Array.from(…).
    for (const [, kind, name] of code.matchAll(/(?<![A-Z]\w*)\.(from|rpc)\(\s*['"`]([^'"`$]*)['"`]/g)) used[kind].add(name);
  }
  // Guards against the pattern above matching nothing, which would pass anything.
  assert.ok(used.from.has('lectures') && used.from.has('classes') && used.rpc.has('lecture_quota'), 'expected library.js to use lectures, classes and lecture_quota');
  assert.deepEqual([...used.from].filter((name) => !tableNames(SETUP).includes(name)), []);
  assert.deepEqual([...used.rpc].filter((name) => !SETUP.functions.some((f) => f.name === name)), []);
});
