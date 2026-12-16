'use strict';

// Tests for src/account.js that need no network: the project settings, form
// checks, error messages, the page the browser comes back to, and the saved session.

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { checkEmail, checkPassword, friendly, loadConfig, openLoopback, CALLBACK_PATH } = require('../src/account.js');

const tempDir = () => fs.mkdtempSync(path.join(os.tmpdir(), 'tnt-account-'));

test('reads the Supabase project from account-config.json, https only', (t) => {
  const dir = tempDir();
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const file = path.join(dir, 'config.json');
  fs.writeFileSync(file, JSON.stringify({ supabaseUrl: 'https://abc.supabase.co/', supabaseKey: 'sb_publishable_x' }));
  assert.deepEqual(loadConfig(file), { url: 'https://abc.supabase.co', key: 'sb_publishable_x' });
  fs.writeFileSync(file, JSON.stringify({ supabaseUrl: 'http://abc.supabase.co', supabaseKey: 'k' }));
  assert.equal(loadConfig(file), null);
  fs.writeFileSync(file, JSON.stringify({ supabaseUrl: 'http://127.0.0.1:54321', supabaseKey: 'k' }));
  assert.deepEqual(loadConfig(file), { url: 'http://127.0.0.1:54321', key: 'k' });
  assert.equal(loadConfig(path.join(dir, 'missing.json')), null);
});

test('checks emails and passwords before sending them', () => {
  assert.equal(checkEmail('student@school.edu'), '');
  assert.notEqual(checkEmail('student@'), '');
  assert.notEqual(checkEmail(''), '');
  assert.notEqual(checkEmail(42), '');
  assert.equal(checkPassword('long enough'), '');
  assert.match(checkPassword('short'), /at least 8/);
  assert.match(checkPassword('é'.repeat(40)), /at most 72/);
});

test('turns Supabase errors into messages a student can act on', () => {
  assert.match(friendly({ code: 'invalid_credentials' }), /don’t match/);
  assert.match(friendly({ code: 'user_already_exists' }), /Sign in instead/);
  assert.match(friendly({ message: 'fetch failed' }), /internet connection/);
  assert.equal(friendly({ message: 'Something odd' }), 'Something odd');
  assert.equal(friendly(null), '');
});

test('the loopback page reaches the browser even when the visit closes the server', async () => {
  let loopback;
  loopback = await openLoopback(async (params) => {
    loopback.close(); // as a successful sign-in does
    return { title: 'You’re signed in', text: `code ${params.get('code')}` };
  });
  assert.match(loopback.redirectTo, new RegExp(`^http://127\\.0\\.0\\.1:\\d+${CALLBACK_PATH}$`));
  const res = await fetch(`${loopback.redirectTo}?code=abc<script>`);
  assert.equal(res.status, 200);
  assert.match(res.headers.get('content-security-policy'), /default-src 'none'/);
  const page = await res.text();
  assert.match(page, /You’re signed in/);
  assert.match(page, /code abc&lt;script&gt;/);
  // Closed now: nothing else gets in.
  await assert.rejects(fetch(`${loopback.redirectTo}?code=again`));
});

test('the loopback server answers only its callback path', async () => {
  const loopback = await openLoopback(async () => ({ title: 't', text: 't' }));
  try {
    const res = await fetch(loopback.redirectTo.replace(CALLBACK_PATH, '/other'));
    assert.equal(res.status, 404);
  } finally {
    loopback.close();
  }
});

test('a writer key another computer replaced stays usable, after sign-out and restart too', async (t) => {
  const { createAccount } = require('../src/account.js');
  const dir = tempDir();
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const configFile = path.join(dir, 'config.json');
  fs.writeFileSync(configFile, JSON.stringify({ supabaseUrl: 'https://abc.supabase.co', supabaseKey: 'k' }));
  const KEY_A = 'A'.repeat(43); // this laptop's
  const KEY_B = 'B'.repeat(43); // the desktop's, which won
  let current = { id: 'u1', email: 'x@y.z', user_metadata: { shareWriterKey: KEY_A } };
  const updates = [];
  let listener = null;
  const makeClient = () => ({
    auth: {
      onAuthStateChange(fn) {
        listener = fn;
        return { data: { subscription: { unsubscribe() {} } } };
      },
      getSession: async () => ({ data: { session: current ? { user: current } : null }, error: null }),
      getUser: async () => ({ data: { user: current }, error: null }),
      updateUser: async ({ data }) => {
        updates.push(data);
        current = { ...current, user_metadata: { ...current.user_metadata, ...data } };
        return { data: { user: current }, error: null };
      },
    },
  });
  const open = async () => {
    const account = createAccount({ dataDir: dir, configFile, safeStorage: null, onChange() {}, makeClient });
    await account.init();
    await new Promise((r) => setTimeout(r, 20));
    return account;
  };
  let account = await open();
  assert.deepEqual(account.writerKeys(), [KEY_A]);
  // Signed out before seeing that the desktop's key replaced this one.
  listener('SIGNED_OUT', null);
  current = { id: 'u1', email: 'x@y.z', user_metadata: { shareWriterKey: KEY_B } };
  listener('SIGNED_IN', { user: current });
  assert.deepEqual(account.writerKeys(), [KEY_B, KEY_A]);
  await new Promise((r) => setTimeout(r, 20));
  assert.deepEqual(updates.at(-1), { shareWriterKeysOld: [KEY_A] }, 'kept in the account for its other computers');
  // A restart, with the account not yet updated: still known here.
  current = { id: 'u1', email: 'x@y.z', user_metadata: { shareWriterKey: KEY_B } };
  account = await open();
  assert.deepEqual(account.writerKeys(), [KEY_B, KEY_A]);
});
