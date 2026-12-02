'use strict';

// Checks that the Supabase project has every table, column and function that
// supabase/setup.sql makes, so code that needs them doesn't reach people first.
// (Saved lectures did on 2026-12-02: the app said "Saving to your account isn't
// set up yet" until the file was run.)
//
//   node scripts/check-supabase.js            (npm run check:supabase)
//   git show HEAD:supabase/setup.sql | node scripts/check-supabase.js --stdin
//
// It asks the API the way the app does, with the public key in
// src/account-config.json (TNT_SUPABASE_URL and TNT_SUPABASE_KEY override it),
// so it needs no secrets. Only GET requests, which the API runs read-only.
// It sees names only: a green check means the tables, columns and functions
// exist, not that the latest policies, grants, triggers or function bodies do.
// Those still come from running the file.
//
// Exits 1 when something is missing (or setup.sql has a statement this can't
// read), 2 when it only couldn't ask (offline, or the project is paused).
// GitHub fails on either (.github/workflows/supabase.yml); the pre-push hook
// (.githooks/pre-push) stops a push on 1 and only warns on 2.

const fs = require('node:fs');
const path = require('node:path');

const ROOT = path.join(__dirname, '..');
const SETUP = path.join(ROOT, 'supabase', 'setup.sql');
const CONFIG = path.join(ROOT, 'src', 'account-config.json');
const TIMEOUT = 15_000;
const RETRY_DELAY = 2_000;

// The SQL lowercased, with comments removed and strings and dollar-quoted
// bodies blanked, so what's left is only the statements' shape. Quoted names
// become "0", "1"... and `names` has them as written. `broken` is true when a
// string, name, body or comment never ends, so what follows can't be read.
function strip(sql) {
  const names = [];
  let out = '';
  let broken = false;
  let i = 0;
  // Where the quote that opens at `start` closes ('' and "" inside are quotes;
  // in E'…' a backslash escapes the next character), or -1.
  const closing = (quote, start, backslashes) => {
    for (let j = start + 1; j < sql.length; j++) {
      if (backslashes && sql[j] === '\\') j++;
      else if (sql[j] === quote && sql[j + 1] === quote) j++;
      else if (sql[j] === quote) return j;
    }
    return -1;
  };
  while (i < sql.length) {
    if (sql.startsWith('--', i)) {
      const end = sql.indexOf('\n', i);
      i = end === -1 ? sql.length : end;
    } else if (sql.startsWith('/*', i)) {
      // Block comments nest.
      let depth = 0;
      let j = i;
      do {
        if (sql.startsWith('/*', j)) {
          depth++;
          j += 2;
        } else if (sql.startsWith('*/', j)) {
          depth--;
          j += 2;
        } else {
          j++;
        }
      } while (depth > 0 && j < sql.length);
      if (depth > 0) broken = true;
      i = j;
      out += ' ';
    } else if (sql[i] === "'") {
      const escaped = /(?:^|[^\w$])[eE]$/.test(sql.slice(Math.max(0, i - 2), i));
      const end = closing("'", i, escaped);
      if (end === -1) broken = true;
      i = end === -1 ? sql.length : end + 1;
      out += "''";
    } else if (sql[i] === '"') {
      const end = closing('"', i, false);
      if (end === -1) broken = true;
      out += `"${names.push(sql.slice(i + 1, end === -1 ? sql.length : end).replaceAll('""', '"')) - 1}"`;
      i = end === -1 ? sql.length : end + 1;
    } else if (sql[i] === '$' && !/[\w$]/.test(sql[i - 1] ?? '')) {
      const tag = /^\$([A-Za-z_]\w*)?\$/.exec(sql.slice(i, i + 64))?.[0];
      if (!tag) {
        out += sql[i++];
        continue;
      }
      const end = sql.indexOf(tag, i + tag.length);
      if (end === -1) broken = true;
      i = end === -1 ? sql.length : end + tag.length;
      out += "''";
    } else {
      out += sql[i++].toLowerCase();
    }
  }
  return { text: out, names, broken };
}

// Splits on commas that aren't inside parentheses or brackets (`array[1,2]`).
function splitTop(text) {
  const parts = [];
  let depth = 0;
  let start = 0;
  for (let i = 0; i < text.length; i++) {
    if (text[i] === '(' || text[i] === '[') depth++;
    else if (text[i] === ')' || text[i] === ']') depth--;
    else if (text[i] === ',' && depth === 0) {
      parts.push(text.slice(start, i));
      start = i + 1;
    }
  }
  parts.push(text.slice(start));
  return parts.map((p) => p.trim()).filter(Boolean);
}

// What's between the parenthesis at `open` and the one that closes it.
function inside(text, open) {
  let depth = 0;
  for (let i = open; i < text.length; i++) {
    if (text[i] === '(') depth++;
    else if (text[i] === ')' && --depth === 0) return text.slice(open + 1, i);
  }
  return text.slice(open + 1);
}

const NAME = '("\\d+"|[a-z_][a-z0-9_$]*)';
const QUALIFIED = `(?:${NAME}\\.)?${NAME}`;
const NOT_COLUMNS = new Set(['constraint', 'primary', 'unique', 'check', 'foreign', 'exclude', 'like']);
const ARG_MODES = new Set(['in', 'out', 'inout', 'variadic']);

// The public tables (with their columns) and the functions the API can call
// (not trigger functions, with their argument names), as setup.sql leaves them.
// `unread` has the start of each statement that could add a table, view or
// column in a way this doesn't follow, so the check fails rather than skip it.
function parseSetup(sql) {
  const tables = new Map();
  const functions = new Map();
  const unread = [];
  const { text, names, broken } = strip(sql);
  if (broken) unread.push('a string, quoted name, $$ body or /* comment */ that never ends');
  // A name as Postgres has it: a quoted one as written, a plain one lowercased.
  const unquote = (word) => (/^"\d+"$/.test(word) ? names[Number(word.slice(1, -1))] : word);
  // A name in the public schema: `public.x` or a bare `x`. Other schemas give null.
  const inPublic = (schema, name) => (!schema || unquote(schema) === 'public' ? unquote(name) : null);
  for (const statement of text.split(';')) {
    // One space between words, none around the dot in `public . t`.
    const s = statement.trim().replace(/\s+/g, ' ').replace(/ ?\. ?/g, '.');
    const skipped = () => unread.push(s.length > 80 ? `${s.slice(0, 80)}…` : s);
    let m;
    if ((m = new RegExp(`^create (?:(?:global |local )?(?:temp|temporary|unlogged) )?table (?:if not exists )?${QUALIFIED} ?\\(`).exec(s))) {
      const name = inPublic(m[1], m[2]);
      if (!name || /^create (?:global |local )?temp/.test(s)) continue;
      if (tables.has(name) && /^create table if not exists /.test(s)) continue;
      const words = splitTop(inside(s, m[0].length - 1)).map((item) => item.split(' ')[0]);
      // `like other_table` and `inherits (other_table)` bring columns this can't see.
      if (words.includes('like') || / inherits ?\(/.test(s)) skipped();
      tables.set(name, words.filter((word) => !NOT_COLUMNS.has(word)).map(unquote));
    } else if ((m = new RegExp(`^alter table (?:if exists )?(?:only )?${QUALIFIED} (.*)$`).exec(s))) {
      const name = inPublic(m[1], m[2]);
      // Moving a table into or out of public.
      if (/ set schema /.test(s)) skipped();
      if (!name) continue;
      const columns = tables.get(name);
      // Each action changes `columns` itself, so the next one in the statement sees it.
      for (const action of splitTop(m[3])) {
        let a;
        if (/^(?:add|drop|rename) constraint |^add (?:primary|unique|check|foreign|exclude)\b/.test(action)) {
          continue;
        } else if (!columns) {
          // A table setup.sql didn't make: its columns aren't known, so a change to them can't be checked.
          if (/^(?:add|drop|rename)\b/.test(action)) skipped();
        } else if ((a = new RegExp(`^add (?:column )?(?:if not exists )?${NAME} `).exec(action))) {
          const column = unquote(a[1]);
          if (!columns.includes(column)) columns.push(column);
        } else if ((a = new RegExp(`^drop (?:column )?(?:if exists )?${NAME}(?: cascade| restrict)?$`).exec(action))) {
          const at = columns.indexOf(unquote(a[1]));
          if (at !== -1) columns.splice(at, 1);
        } else if ((a = new RegExp(`^rename (?:column )?${NAME} to ${NAME}$`).exec(action)) && a[1] !== 'to') {
          const at = columns.indexOf(unquote(a[1]));
          if (at !== -1) columns[at] = unquote(a[2]);
        } else if ((a = new RegExp(`^rename to ${NAME}$`).exec(action))) {
          tables.delete(name);
          tables.set(unquote(a[1]), columns);
        } else if (/^(?:add|drop|rename)\b/.test(action)) {
          skipped();
        }
      }
    } else if ((m = new RegExp(`^drop table (?:if exists )?(.*)$`).exec(s))) {
      for (const item of splitTop(m[1].replace(/ (cascade|restrict)$/, ''))) {
        const t = new RegExp(`^${QUALIFIED}$`).exec(item);
        const name = t && inPublic(t[1], t[2]);
        if (name) tables.delete(name);
      }
    } else if ((m = new RegExp(`^create (?:or replace )?function ${QUALIFIED} ?\\(`).exec(s))) {
      const name = inPublic(m[1], m[2]);
      if (!name) continue;
      const argText = inside(s, m[0].length - 1);
      const after = s.slice(m[0].length - 1 + argText.length + 2);
      if (/^ ?returns (?:trigger|event_trigger)\b/.test(after)) continue;
      const args = [];
      let callable = true;
      for (const arg of splitTop(argText)) {
        const words = arg.split(' ');
        const mode = ARG_MODES.has(words[0]) ? words.shift() : 'in';
        if (mode === 'out') continue;
        // An argument with only a type has no name, so the API can't call the function.
        if (words.length < 2 || /^(default|=)$/.test(words[1])) callable = false;
        else args.push(unquote(words[0]));
      }
      // (Of overloads, the last one made is the one checked.)
      if (callable) functions.set(name, args);
      else functions.delete(name);
    } else if ((m = new RegExp(`^drop function (?:if exists )?(.*)$`).exec(s))) {
      for (const item of splitTop(m[1].replace(/ (cascade|restrict)$/, ''))) {
        const f = new RegExp(`^${QUALIFIED}`).exec(item);
        const name = f && inPublic(f[1], f[2]);
        if (name) functions.delete(name);
      }
    } else if ((m = new RegExp(`^create (?:or replace )?(?:(?:global |local )?(?:temp|temporary|unlogged|materialized|recursive) )*(?:table|view) (?:if not exists )?${QUALIFIED}`).exec(s))) {
      // `create table … as`, `… partition of`, views: the API can read them, but their columns aren't listed.
      if (inPublic(m[1], m[2]) && !/^create (?:or replace )?(?:global |local )?temp/.test(s)) skipped();
    } else if (
      /^alter table |^do\b|^call\b|^select\b|^create foreign table |^create schema .* create /.test(s) ||
      /^(?!insert |merge ).*\binto\b/.test(s)
    ) {
      // An ALTER the patterns above don't match, code that runs (`do $$ … $$`,
      // `call`, a top-level select), or `… into`: any of them can make or change tables.
      skipped();
    }
  }
  return {
    tables: [...tables].map(([name, columns]) => ({ name, columns })),
    functions: [...functions].map(([name, args]) => ({ name, args })),
    unread,
  };
}

// What one answer from the API says about a table or function.
// Returns null when it's there, or the problem.
function verdict(kind, name, status, body) {
  let parsed = null;
  try {
    parsed = JSON.parse(body);
  } catch {
    // Not JSON: a gateway page, so it's reported as unexpected below.
  }
  const code = typeof parsed?.code === 'string' ? parsed.code : '';
  const said = parsed?.message || String(body).slice(0, 200) || `HTTP ${status}`;
  const ok = status >= 200 && status < 300;
  // Closed to the public key. Only proof when it's about a table (or function):
  // that comes after Postgres found the names asked for, while denied use of the
  // whole schema comes before it looks for any.
  const denied = (what) => code === '42501' && new RegExp(`^permission denied for (?:${what}) `).test(said);
  if (kind === 'table') {
    // There, with every column asked for (Postgres finds columns before it checks access).
    if (ok || denied('table|view|materialized view|relation')) return null;
    if (code === 'PGRST205' || code === '42P01') return `table ${name} is missing`;
    if (code === '42703' || code === 'PGRST204') return `table ${name} is missing a column: ${said}`;
  } else {
    if (code === 'PGRST202' || code === '42883') return `function ${name}() is missing`;
    // Found and called: closed to the public key, refused the empty arguments
    // (22…, 23…), tried to write in the read-only transaction (25006), or raised
    // an error of its own (P0001). Other errors, like a timeout, prove nothing.
    if (ok || denied('function') || /^2[23]/.test(code) || code === '25006' || code === 'P0001') return null;
  }
  return `couldn't check ${kind} ${name}: HTTP ${status}${code ? ` ${code}` : ''}, ${said}`;
}

// Asks the project about everything `schema` lists. Returns the problems found;
// the ones that start "couldn't check" are about asking, not about the project.
async function checkProject({ url, key, schema, fetch = globalThis.fetch, retryDelay = RETRY_DELAY }) {
  const headers = { apikey: key, Authorization: `Bearer ${key}`, Accept: 'application/json' };
  const once = async (kind, name, address) => {
    try {
      const res = await fetch(address, { headers, signal: AbortSignal.timeout(TIMEOUT) });
      return verdict(kind, name, res.status, await res.text());
    } catch (err) {
      return `couldn't check ${kind} ${name}: ${err.message}`;
    }
  };
  // Once more after a moment if it couldn't ask, so one network blip isn't a red check.
  const ask = async (kind, name, address) => {
    const first = await once(kind, name, address);
    if (!first?.startsWith("couldn't")) return first;
    await new Promise((resolve) => setTimeout(resolve, retryDelay));
    return once(kind, name, address);
  };
  const asks = [
    ...schema.tables.map((t) => {
      const query = new URLSearchParams({ select: t.columns.join(','), limit: '0' });
      return ask('table', t.name, `${url}/rest/v1/${encodeURIComponent(t.name)}?${query}`);
    }),
    // GET, so the API runs it read-only: a function that writes can't change
    // anything. One the public key may call does run, though, with '' for each
    // argument; a function with effects outside the database (an HTTP call)
    // shouldn't be open to it anyway.
    ...schema.functions.map((f) => {
      const query = new URLSearchParams(f.args.map((arg) => [arg, '']));
      return ask('function', f.name, `${url}/rest/v1/rpc/${encodeURIComponent(f.name)}${f.args.length ? `?${query}` : ''}`);
    }),
  ];
  return (await Promise.all(asks)).filter(Boolean);
}

// The project the app uses, as account.js finds it.
function loadProject(env = process.env) {
  let saved = {};
  try {
    saved = JSON.parse(fs.readFileSync(CONFIG, 'utf8'));
  } catch {
    // No file: only the environment can say.
  }
  const url = env.TNT_SUPABASE_URL || saved.supabaseUrl;
  const key = env.TNT_SUPABASE_KEY || saved.supabaseKey;
  if (typeof url !== 'string' || typeof key !== 'string' || !url || !key) return null;
  return { url: new URL(url).origin, key };
}

async function main(argv) {
  const project = loadProject();
  if (!project) {
    console.error(`No Supabase project: ${path.relative(ROOT, CONFIG)} has no supabaseUrl and supabaseKey.`);
    return 1;
  }
  const schema = parseSetup(fs.readFileSync(argv.includes('--stdin') ? 0 : SETUP, 'utf8'));
  if (!schema.tables.length) {
    console.error('supabase/setup.sql makes no tables this can find, so there is nothing to check.');
    return 1;
  }
  if (schema.unread.length) {
    console.error('scripts/check-supabase.js can\'t follow these statements in supabase/setup.sql, so it can\'t check what they make:');
    for (const statement of schema.unread) console.error(`  - ${statement}`);
    console.error('Teach parseSetup() to read them (test/supabase.test.js has examples).\n');
  }
  const problems = await checkProject({ ...project, schema });
  const ref = /^https:\/\/([a-z0-9]+)\.supabase\.co$/.exec(project.url)?.[1];
  const count = (n, word) => `${n} ${word}${n === 1 ? '' : 's'}`;
  const what = `${count(schema.tables.length, 'table')} and ${count(schema.functions.length, 'function')}`;
  if (!problems.length) {
    console.log(`${project.url} has everything supabase/setup.sql makes (${what}).`);
    return schema.unread.length ? 1 : 0;
  }
  const missing = problems.filter((p) => !p.startsWith("couldn't"));
  console.error(`${project.url} ${missing.length ? "doesn't match" : "couldn't be asked about"} supabase/setup.sql (${what}):`);
  for (const problem of problems) console.error(`  - ${problem}`);
  if (missing.length) {
    console.error('\nRun all of supabase/setup.sql in the SQL editor (it is safe to rerun), then check again:');
    console.error(ref ? `  https://supabase.com/dashboard/project/${ref}/sql/new` : "  the project's SQL editor");
  }
  if (missing.some((p) => p.includes('missing a column'))) {
    console.error(
      'If a column was added inside `create table if not exists`, rerunning the file won\'t add it to a table that ' +
        'already exists. Add it with `alter table public.<table> add column if not exists …` further down instead.',
    );
  }
  return missing.length || schema.unread.length ? 1 : 2;
}

if (require.main === module) {
  main(process.argv.slice(2)).then(
    (code) => (process.exitCode = code),
    (err) => {
      console.error(err);
      process.exitCode = 1;
    },
  );
}

module.exports = { parseSetup, verdict, checkProject, loadProject };
