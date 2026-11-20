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
