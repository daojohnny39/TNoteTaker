'use strict';

// The TNoteTaker account. Everyone signs in the first time they open the app,
// with Google or with an email and password, and stays signed in after that.
// The account links a student's computers, so one can run the speech model for
// another (devices.js).
//
// Supabase runs the accounts; account-config.json names the project. Google's
// page, and the links in Supabase's emails, open in the browser and come back
// to this app on 127.0.0.1, at a port it listens on only while it waits (a
// loopback redirect, RFC 8252, with PKCE). TNoteTaker never sees a Google
// password.
//
// The session is kept in the app's data folder, encrypted with the system's
// keystore (Electron safeStorage) where there is one. Being offline doesn't sign
// anyone out: the app signs out only when asked, or when Supabase turns the
// session down.

const crypto = require('node:crypto');
const { makeDeviceKey, signWithDevice } = require('./storage.js');
const fs = require('node:fs');
const http = require('node:http');
const path = require('node:path');
const { createClient, isAuthRetryableFetchError } = require('@supabase/supabase-js');

const STORAGE_KEY = 'tnt-auth';
const CALLBACK_PATH = '/auth/callback';
// How long the app waits for the browser to come back.
const WAIT = {
  google: 10 * 60_000,
  confirm: 60 * 60_000, // a sign-up's confirmation link
  reset: 60 * 60_000, // a password reset link
};
const MIN_PASSWORD = 8;
const MAX_PASSWORD = 72; // bcrypt's limit, which Supabase uses
const EMAIL = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;

// The Supabase project, from account-config.json. TNT_SUPABASE_URL and
// TNT_SUPABASE_KEY override it, to try another project.
function loadConfig(file) {
  let saved = {};
  try {
    saved = JSON.parse(fs.readFileSync(file, 'utf8'));
  } catch {
    // No file: accounts aren't set up.
  }
  const url = process.env.TNT_SUPABASE_URL || saved.supabaseUrl;
  const key = process.env.TNT_SUPABASE_KEY || saved.supabaseKey;
  if (typeof url !== 'string' || typeof key !== 'string' || !key) return null;
  try {
    const parsed = new URL(url);
    if (parsed.protocol !== 'https:' && parsed.hostname !== '127.0.0.1' && parsed.hostname !== 'localhost') return null;
    return { url: parsed.origin, key };
  } catch {
    return null;
  }
}

// Where supabase-js keeps the session: one file, encrypted when the system can.
// Writes go out one at a time, in order, each replacing the whole file.
function createStore(file, safeStorage) {
  let loaded = null; // promise of the items
  let writing = Promise.resolve();

  async function canEncrypt() {
    try {
      return Boolean(await safeStorage?.isAsyncEncryptionAvailable());
    } catch {
      return false;
    }
  }

  function read() {
    loaded ??= (async () => {
      try {
        const raw = await fs.promises.readFile(file);
        // A plain file starts with "{"; an encrypted one doesn't.
        const text = raw[0] === 0x7b ? raw.toString('utf8') : (await safeStorage.decryptStringAsync(raw)).result;
        const parsed = JSON.parse(text);
        if (parsed && typeof parsed === 'object') return parsed;
      } catch {
        // Missing, or encrypted by a keystore this copy can't open: signed out.
      }
      return {};
    })();
    return loaded;
  }

  function write(items) {
    const text = JSON.stringify(items);
    // A failed write doesn't hold up the ones after it.
    writing = writing.catch(() => {}).then(async () => {
      const data = (await canEncrypt()) ? await safeStorage.encryptStringAsync(text) : Buffer.from(text, 'utf8');
      await fs.promises.mkdir(path.dirname(file), { recursive: true });
      const temp = `${file}.${process.pid}.tmp`;
      await fs.promises.writeFile(temp, data, { mode: 0o600 });
      await fs.promises.rename(temp, file);
    });
    return writing;
  }

  return {
    getItem: async (key) => (await read())[key] ?? null,
    setItem: async (key, value) => {
      const items = await read();
      items[key] = value;
      await write(items);
    },
    removeItem: async (key) => {
      const items = await read();
      if (!(key in items)) return;
      delete items[key];
      await write(items);
    },
  };
}

const escapeHtml = (text) =>
  String(text).replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c]);

// The page the browser shows when it comes back to the app.
function callbackPage({ title, text, nonce }) {
  return `<!doctype html>
<html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1">
<title>${escapeHtml(title)} · TNoteTaker</title>
<style>
  :root { color-scheme: light dark; --bg: #fbfaf7; --text: #2b2724; --muted: #6f6861; }
  @media (prefers-color-scheme: dark) { :root { --bg: #141210; --text: #f1eee9; --muted: #a39d96; } }
  body { margin: 0; min-height: 100vh; display: grid; place-items: center; background: var(--bg); color: var(--text);
         font: 15px/1.5 "Segoe UI Variable Text", "Segoe UI", -apple-system, BlinkMacSystemFont, system-ui, sans-serif; }
  main { max-width: 26rem; padding: 24px; text-align: center; }
  .mark { font-weight: 650; letter-spacing: -0.015em; }
  h1 { margin: 18px 0 6px; font-size: 20px; font-weight: 600; letter-spacing: -0.01em; }
  p { margin: 0; color: var(--muted); }
</style></head>
<body><main><div class="mark">TNoteTaker</div><h1>${escapeHtml(title)}</h1><p>${escapeHtml(text)}</p></main>
<script nonce="${nonce}">
  // Supabase puts some errors after the #, which never reaches the app. Send them along.
  if (location.hash.length > 1 && !location.search) location.replace('?' + location.hash.slice(1));
</script>
</body></html>`;
}

// Serves http://127.0.0.1:<port>/auth/callback until closed. Each visit's query
// goes to `onVisit`, which returns { title, text } for the page.
async function openLoopback(onVisit) {
  const server = http.createServer(async (req, res) => {
    let url;
    try {
      url = new URL(req.url, 'http://127.0.0.1');
    } catch {
      url = null;
    }
    if (req.method !== 'GET' || url?.pathname !== CALLBACK_PATH) {
      res.writeHead(404, { 'Content-Type': 'text/plain' }).end('Not found');
      return;
    }
    let page;
    try {
      page = await onVisit(url.searchParams);
    } catch (err) {
      page = { title: 'Something went wrong', text: err.message };
    }
    const nonce = crypto.randomBytes(16).toString('base64');
    res.writeHead(200, {
      'Content-Type': 'text/html; charset=utf-8',
      'Cache-Control': 'no-store',
      'Referrer-Policy': 'no-referrer',
      'Content-Security-Policy': `default-src 'none'; style-src 'unsafe-inline'; script-src 'nonce-${nonce}'`,
    });
    res.end(callbackPage({ ...page, nonce }));
  });
  server.keepAliveTimeout = 1000;
  await new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', resolve);
  });
  return {
    redirectTo: `http://127.0.0.1:${server.address().port}${CALLBACK_PATH}`,
    // Stops taking new visits. The visit being answered still gets its page;
    // idle keep-alive connections are dropped a moment later.
    close: () => {
      server.close();
      setTimeout(() => server.closeAllConnections?.(), 2000).unref();
    },
  };
}

// A message a person can act on, for an error from Supabase or the network.
function friendly(error) {
  if (!error) return '';
  if (isAuthRetryableFetchError(error) || /fetch failed|network|ENOTFOUND|ECONNREFUSED|ETIMEDOUT/i.test(error.message || '')) {
    return 'Can’t reach the TNoteTaker account server. Check your internet connection and try again.';
  }
  switch (error.code) {
    case 'invalid_credentials':
      return 'That email and password don’t match an account.';
    case 'email_not_confirmed':
      return 'Confirm your email first: open the link we sent you, then sign in.';
    case 'user_already_exists':
    case 'email_exists':
      return 'There’s already an account with this email. Sign in instead.';
    case 'weak_password':
      return error.message || `Choose a longer password (at least ${MIN_PASSWORD} characters).`;
    case 'over_email_send_rate_limit':
    case 'over_request_rate_limit':
      return 'Too many tries. Wait a few minutes, then try again.';
    case 'email_address_not_authorized':
      return 'The account server can’t send email to that address yet. Use Continue with Google instead.';
    case 'same_password':
      return 'That’s your current password. Choose a different one.';
    case 'otp_expired':
      return 'That link expired. Ask for a new one.';
    default:
      return error.message || 'Something went wrong. Try again.';
  }
}

function checkEmail(email) {
  if (typeof email !== 'string' || email.length > 254 || !EMAIL.test(email.trim())) return 'Enter a valid email address.';
  return '';
}

function checkPassword(password) {
  if (typeof password !== 'string' || password.length < MIN_PASSWORD) return `Use at least ${MIN_PASSWORD} characters for your password.`;
  if (Buffer.byteLength(password) > MAX_PASSWORD) return `Use at most ${MAX_PASSWORD} characters for your password.`;
  return '';
}

function describeUser(user) {
  if (!user?.id) return null;
  const provider = user.app_metadata?.provider === 'google' ? 'google' : 'email';
  const meta = user.user_metadata && typeof user.user_metadata === 'object' ? user.user_metadata : {};
  const claimedServerUrl = typeof meta.claimedServerUrl === 'string' ? meta.claimedServerUrl.trim().replace(/\/+$/, '') : '';
  const claimedServerName = typeof meta.claimedServerName === 'string' ? meta.claimedServerName.trim().slice(0, 80) : '';
  // The name from Google (or one set on the account), for classmates to see.
  const rawName = typeof meta.full_name === 'string' ? meta.full_name : typeof meta.name === 'string' ? meta.name : '';
  const name = rawName.trim().slice(0, 60);
  return { id: user.id, email: user.email || '', provider, name, claimedServerUrl, claimedServerName };
}

// `onChange(status)` hears about every change. `openExternal(url)` opens the
// browser; `focusApp()` brings the window back once the browser is done.
// `makeClient` is supabase-js's createClient; tests pass a stand-in.
function createAccount({ dataDir, configFile, safeStorage, openExternal, focusApp, onChange, makeClient = createClient }) {
  const config = loadConfig(configFile);
  const store = createStore(path.join(dataDir, 'session.bin'), safeStorage);
  const client = config
    ? makeClient(config.url, config.key, {
        auth: {
          flowType: 'pkce',
          storage: store,
          storageKey: STORAGE_KEY,
          persistSession: true,
          autoRefreshToken: true,
          detectSessionInUrl: false,
        },
      })
    : null;

  let loading = Boolean(client);
  let user = null;
  let recovering = false; // signed in from a password reset link; asks for a new password
  // What's being sent: 'google' | 'finishing' (a code from the browser) | 'sign-in' |
  // 'sign-up' | 'reset' | 'new-password' | 'sign-out'.
  let busy = null;
  let message = ''; // why the last try failed
  let notice = ''; // a confirmation, like "Password changed."
  let wait = null; // the browser trip under way: { kind, email, url, loopback, timer }

  function status() {
    let state = 'loading';
    if (!client) state = 'unavailable';
    else if (!loading) state = !user ? 'signed-out' : recovering ? 'new-password' : 'signed-in';
    return {
      state,
      user,
      busy,
      message: client ? message : 'Accounts aren’t set up in this copy of TNoteTaker: src/account-config.json is missing.',
      notice,
      waiting: wait && { kind: wait.kind, email: wait.email || '' },
    };
  }

  const emit = () => onChange(status());

  // The owner key of the storage server this account claimed (user_metadata, so
  // only this account can read it). Kept out of status(): the window doesn't need it.
  let claimedKey = '';
  let claimedPin = ''; // its certificate fingerprint (tls.js), for a self-made certificate
  // This account's secret for its lectures in classes joined by invite (see
  // storage.js createRemoteStore), the same on all its computers. Two computers
  // making one at the same moment can't be ruled out (user_metadata has no
  // compare-and-set), so a key that gets replaced is kept as an old one: lectures
  // sent with it stay this account's.
  let writerKey = '';
  let oldWriterKeys = [];
  const writerKeyOk = (k) => typeof k === 'string' && k.length >= 32 && k.length <= 256;
  // Every writer key this computer has used, per account, kept apart from the
  // session so signing out doesn't lose them: a lecture sent with one stays
  // openable even if another computer's key replaced it unseen.
  const keyStore = createStore(path.join(dataDir, 'writer-keys.bin'), safeStorage);
  let usedKeys = {}; // user id → keys this computer used, oldest first
  let sentOld = ''; // the old-key list last sent to the account

  function setUser(next) {
    const before = user?.id;
    user = describeUser(next);
    const key = next?.user_metadata?.claimedServerKey;
    claimedKey = user && typeof key === 'string' ? key.trim().slice(0, 256) : '';
    const pin = next?.user_metadata?.claimedServerPin;
    claimedPin = user && typeof pin === 'string' && /^[0-9A-F]{64}$/.test(pin) ? pin : '';
    const writer = next?.user_metadata?.shareWriterKey;
    writerKey = user && writerKeyOk(writer) ? writer : '';
    oldWriterKeys = [];
    if (user) {
      const saved = Array.isArray(next.user_metadata?.shareWriterKeysOld) ? next.user_metadata.shareWriterKeysOld.filter(writerKeyOk) : [];
      const mine = Array.isArray(usedKeys[user.id]) ? usedKeys[user.id] : [];
      if (writerKey && !mine.includes(writerKey)) {
        usedKeys = { ...usedKeys, [user.id]: [...mine, writerKey].slice(-5) };
        keyStore.setItem('keys', usedKeys).catch(() => {});
      }
      const local = usedKeys[user.id] || [];
      oldWriterKeys = [...new Set([...saved, ...local])].filter((k) => k !== writerKey);
      // A key of this computer's that another one replaced: kept in the account too,
      // for the account's other computers.
      const missing = local.filter((k) => k !== writerKey && !saved.includes(k));
      if (writerKey && missing.length) keepOldWriterKeys(saved, missing);
    }
    if (!user) recovering = false;
    if (user?.id !== before) notice = '';
  }

  function endWait() {
    if (!wait) return;
    clearTimeout(wait.timer);
    wait.loopback.close();
    wait = null;
  }

  // What the browser shows, and what happens, when it comes back with a code.
  async function handleVisit(trip, params) {
    if (wait !== trip || trip.exchanging) {
      if (trip.exchanging) return { title: 'Finishing sign-in', text: 'Go back to TNoteTaker. You can close this tab.' };
      return user
        ? { title: 'You’re signed in', text: 'Go back to TNoteTaker. You can close this tab.' }
        : { title: 'This link has already been used', text: 'Go back to TNoteTaker to sign in.' };
    }
    const failure = params.get('error_description') || params.get('error');
    if (failure) {
      endWait();
      message =
        params.get('error_code') === 'otp_expired'
          ? 'That link expired. Ask for a new one.'
          : trip.kind === 'google'
            ? `Google sign-in didn’t finish: ${failure}`
            : failure;
      emit();
      return { title: 'That didn’t work', text: `${message} Go back to TNoteTaker to try again.` };
    }
    const code = params.get('code');
    if (!code) return { title: 'Nothing to do here', text: 'Go back to TNoteTaker. You can close this tab.' };
    if (busy) return { title: 'TNoteTaker is busy', text: 'Go back to TNoteTaker, then open the link again.' };

    // The exchange runs like any other request: until it's done nothing else
    // starts and the wait can't be cancelled, so it can't land on top of a newer
    // sign-in. A code works once, so a second visit (a reload) just waits too.
    trip.exchanging = true;
    busy = 'finishing';
    message = '';
    emit();
    let result;
    try {
      result = await client.auth.exchangeCodeForSession(code);
    } catch (err) {
      result = { data: null, error: err };
    }
    busy = null;
    if (wait === trip) endWait();
    const { data, error } = result;
    if (error) {
      message = friendly(error);
      emit();
      return { title: 'That didn’t work', text: `${message} Go back to TNoteTaker to try again.` };
    }
    message = '';
    if (data.redirectType === 'recovery') recovering = true;
    setUser(data.session?.user);
    emit();
    focusApp();
    return recovering
      ? { title: 'Choose a new password', text: 'Go back to TNoteTaker to finish. You can close this tab.' }
      : { title: 'You’re signed in', text: 'Go back to TNoteTaker. You can close this tab.' };
  }

  // Starts listening for the browser's return. Any earlier trip ends: PKCE keeps
  // one code verifier at a time, so only the latest link can finish.
  async function beginWait(kind, email = '') {
    endWait();
    const trip = { kind, email };
    trip.loopback = await openLoopback((params) => handleVisit(trip, params));
    trip.timer = setTimeout(() => {
      if (wait !== trip) return;
      endWait();
      if (kind === 'google') message = 'Google sign-in timed out. Try again.';
      emit();
    }, WAIT[kind]);
    wait = trip;
    return trip;
  }

  // Runs one request with `busy` set, turning failures into `message`.
  async function run(kind, request) {
    if (!client) return { ok: false, message: status().message };
    if (busy) return { ok: false, message: 'Still working on the last request.' };
    busy = kind;
    message = '';
    notice = '';
    emit();
    try {
      const result = await request();
      return { ok: !message, message, ...result };
    } catch (err) {
      message = friendly(err);
      return { ok: false, message };
    } finally {
      busy = null;
      emit();
    }
  }

  async function signInWithGoogle() {
    return run('google', async () => {
      const trip = await beginWait('google');
      const { data, error } = await client.auth.signInWithOAuth({
        provider: 'google',
        options: { redirectTo: trip.loopback.redirectTo, skipBrowserRedirect: true, queryParams: { prompt: 'select_account' } },
      });
      if (error || !data?.url || new URL(data.url).origin !== config.url) {
        endWait();
        message = error ? friendly(error) : 'Couldn’t start Google sign-in.';
        return {};
      }
      trip.url = data.url;
      await openExternal(data.url);
      return {};
    });
  }

  async function reopenGooglePage() {
    if (wait?.kind !== 'google' || !wait.url) return { ok: false, message: 'There’s no Google sign-in under way.' };
    await openExternal(wait.url);
    return { ok: true };
  }

  function cancel() {
    if (busy === 'finishing') return { ok: false, message: 'Finishing sign-in…' };
    endWait();
    message = '';
    emit();
    return { ok: true };
  }

  async function signIn(email, password) {
    const problem = checkEmail(email) || (typeof password === 'string' && password ? '' : 'Enter your password.');
    if (problem) return { ok: false, message: problem };
    return run('sign-in', async () => {
      endWait();
      const { data, error } = await client.auth.signInWithPassword({ email: email.trim(), password });
      if (error) message = friendly(error);
      else setUser(data.user);
      return {};
    });
  }

  async function signUp(email, password) {
    const problem = checkEmail(email) || checkPassword(password);
    if (problem) return { ok: false, message: problem };
    return run('sign-up', async () => {
      const address = email.trim();
      const trip = await beginWait('confirm', address);
      const { data, error } = await client.auth.signUp({
        email: address,
        password,
        options: { emailRedirectTo: trip.loopback.redirectTo },
      });
      if (error) {
        endWait();
        message = friendly(error);
      } else if (data.session) {
        // Email confirmation is off in this project: signed in right away.
        endWait();
        setUser(data.user);
      } else if (data.user && !data.user.identities?.length) {
        // Supabase answers this way, without sending anything, when the email is taken.
        endWait();
        message = 'There’s already an account with this email. Sign in instead.';
      }
      return {};
    });
  }

  async function resetPassword(email) {
    const problem = checkEmail(email);
    if (problem) return { ok: false, message: problem };
    return run('reset', async () => {
      const address = email.trim();
      const trip = await beginWait('reset', address);
      const { error } = await client.auth.resetPasswordForEmail(address, { redirectTo: trip.loopback.redirectTo });
      if (error) {
        endWait();
        message = friendly(error);
      }
      return {};
    });
  }

  async function setNewPassword(password) {
    const problem = checkPassword(password);
    if (problem) return { ok: false, message: problem };
    return run('new-password', async () => {
      const { error } = await client.auth.updateUser({ password });
      if (error) {
        message = friendly(error);
        return {};
      }
      recovering = false;
      notice = 'Password changed.';
      return {};
    });
  }

  // Keeps the old password: the reset link already signed them in.
  function skipNewPassword() {
    recovering = false;
    emit();
    return { ok: true };
  }

  async function signOut() {
    return run('sign-out', async () => {
      endWait();
      // Signs this computer out even offline; the server call only revokes the session.
      await client.auth.signOut({ scope: 'local' });
      setUser(null);
      return {};
    });
  }

  // Reads the saved session. Offline, an expired one can't be refreshed yet, but
  // it still counts: the app keeps working and refreshes it later.
  async function init() {
    if (!client) {
      emit();
      return;
    }
    client.auth.onAuthStateChange((event, session) => {
      // INITIAL_SESSION comes out empty while offline; init() reads the session itself.
      if (event === 'INITIAL_SESSION' || loading) return;
      if (event === 'PASSWORD_RECOVERY') recovering = true;
      setUser(event === 'SIGNED_OUT' ? null : session?.user ?? null);
      emit();
    });
    try {
      const saved = await keyStore.getItem('keys');
      if (saved && typeof saved === 'object' && !Array.isArray(saved)) {
        usedKeys = Object.fromEntries(Object.entries(saved).map(([id, keys]) => [id, Array.isArray(keys) ? keys.filter(writerKeyOk) : []]));
      }
    } catch {
      // None yet.
    }
    try {
      const { data, error } = await client.auth.getSession();
      let session = data?.session;
      if (!session && error && isAuthRetryableFetchError(error)) {
        session = JSON.parse((await store.getItem(STORAGE_KEY)) || 'null');
      }
      setUser(session?.user);
      // Fresh user_metadata (e.g. a server claimed on another computer).
      if (session?.user) refreshUser();
    } catch {
      setUser(null);
    }
    loading = false;
    emit();
  }

  async function refreshUser() {
    if (!client || !user) return;
    try {
      const { data } = await client.auth.getUser();
      if (data?.user && data.user.id === user?.id) {
        setUser(data.user);
        emit();
      }
    } catch {
      // Offline: the copy from sign-in stays.
    }
  }

  function keepOldWriterKeys(saved, keys) {
    if (!client) return;
    // Up to 4 in the account; a full list isn't pushed around (each computer
    // keeps its own keys anyway).
    const room = Math.max(0, 4 - saved.length);
    if (!room) return;
    const list = [...new Set([...saved, ...keys.slice(-room)])];
    if (list.join(',') === sentOld) return;
    sentOld = list.join(',');
    client.auth.updateUser({ data: { shareWriterKeysOld: list } }).then(({ error }) => {
      if (error) sentOld = ''; // tried again on the next account change
    }, () => {
      sentOld = '';
    });
  }

  // Makes the writer key once per account: after reading the account again, so a key
  // another computer just made is used rather than replaced.
  let makingWriterKey = null;
  function ensureWriterKey() {
    if (!client || !user || writerKey) return Promise.resolve(writerKey);
    makingWriterKey ||= (async () => {
      try {
        await refreshUser();
        if (writerKey || !user) return writerKey;
        const fresh = crypto.randomBytes(32).toString('base64url');
        const { data, error } = await client.auth.updateUser({ data: { shareWriterKey: fresh } });
        if (!error && data?.user) {
          setUser(data.user);
          emit();
        }
        return writerKey;
      } catch {
        return '';
      } finally {
        makingWriterKey = null;
      }
    })();
    return makingWriterKey;
  }

  // The claimed server, for this account's other computers to connect to.
  const claimedServer = () => (user ? { url: user.claimedServerUrl, name: user.claimedServerName, key: claimedKey, pin: claimedPin } : null);

  async function setClaimedServer({ url = '', name = '', key = '', pin = '' } = {}) {
    if (!client || !user) return { ok: false, message: 'Not signed in' };
    const cleanUrl = String(url || '').trim().replace(/\/+$/, '');
    const cleanName = String(name || '').trim().slice(0, 80) || (cleanUrl === user.claimedServerUrl ? user.claimedServerName : '');
    const cleanKey = String(key || '').trim().slice(0, 256);
    const cleanPin = /^[0-9A-F]{64}$/.test(String(pin || '')) ? pin : '';
    if (user.claimedServerUrl === cleanUrl && user.claimedServerName === cleanName && claimedKey === cleanKey && claimedPin === cleanPin) {
      return { ok: true, claimedServerUrl: cleanUrl, claimedServerName: cleanName };
    }
    try {
      const { data, error } = await client.auth.updateUser({
        data: { claimedServerUrl: cleanUrl, claimedServerName: cleanName, claimedServerKey: cleanKey, claimedServerPin: cleanPin },
      });
      if (error) return { ok: false, message: error.message };
      if (data?.user) {
        setUser(data.user);
        emit();
      }
      return { ok: true, claimedServerUrl: cleanUrl, claimedServerName: cleanName };
    } catch (err) {
      return { ok: false, message: err.message };
    }
  }

  // --- friends, by sign-up email (supabase/setup.sql) -----------------------------

  // This computer's key for the account: made once per account, kept encrypted
  // here, its public half listed in the account (add_device_key) so the account's
  // friends' storage servers know it's really this account signing in.
  const deviceStore = createStore(path.join(dataDir, 'device-keys.bin'), safeStorage);
  let deviceKeys = null; // user id → { publicKey, privateKey, listed }

  async function deviceKey() {
    if (!client || !user) return null;
    const forUser = user.id;
    deviceKeys ||= (await deviceStore.getItem('keys').catch(() => null)) || {};
    let entry = deviceKeys[forUser];
    if (!entry?.publicKey || !entry?.privateKey) {
      entry = { ...makeDeviceKey(), listed: false };
      deviceKeys = { ...deviceKeys, [forUser]: entry };
      await deviceStore.setItem('keys', deviceKeys);
    }
    if (!entry.listed) {
      const { error } = await client.rpc('add_device_key', { new_key: entry.publicKey });
      if (!error && user?.id === forUser) {
        entry = { ...entry, listed: true };
        deviceKeys = { ...deviceKeys, [forUser]: entry };
        await deviceStore.setItem('keys', deviceKeys).catch(() => {});
      }
    }
    const { privateKey } = entry;
    return { userId: forUser, publicKey: entry.publicKey, sign: (message) => signWithDevice(privateKey, message) };
  }

  const FRIEND_ERRORS = {
    TNT_BAD_EMAIL: 'That doesn’t look like an email address.',
    TNT_OWN_EMAIL: 'That’s your own email.',
    TNT_TOO_MANY_REQUESTS: 'You have 100 friend requests waiting. Cancel some first.',
    TNT_TOO_MANY_JOIN_REQUESTS: 'You’ve asked to join 100 classes that haven’t answered yet.',
    TNT_EMAIL_NOT_CONFIRMED: 'Confirm your email address first (check your inbox).',
    TNT_NOT_SIGNED_IN: 'Sign in first.',
    TNT_CLASS_UNAVAILABLE: 'That class isn’t open to join any more.',
    TNT_NOT_FRIENDS: 'You aren’t friends any more.',
    TNT_CLASS_JOINED: 'That’s a class you joined. Only its owner can let people in.',
    TNT_TOO_MANY_CLASSES: 'They have too many classes to join another.',
    TNT_CLASS_ON_SERVER: 'That class is shared on a storage server. Send its invite code instead.',
  };
  function friendError(error) {
    const code = Object.keys(FRIEND_ERRORS).find((c) => String(error?.message || '').includes(c));
    if (code) return FRIEND_ERRORS[code];
    if (classifyRpc(error) === 'unavailable') return 'Friends aren’t set up on the TNoteTaker server yet.';
    return friendly(error) || String(error?.message || error);
  }
  const classifyRpc = (error) => (/PGRST202|42883|could not find the function/i.test(`${error?.code || ''} ${error?.message || ''}`) ? 'unavailable' : 'error');

  // Your friends, requests waiting for you, and requests you sent.
  async function friends() {
    if (!client || !user) return { ok: false, message: 'Sign in first.' };
    const { data, error } = await client.rpc('my_friends');
    if (error) return { ok: false, message: friendError(error), unavailable: classifyRpc(error) === 'unavailable' };
    const rows = Array.isArray(data) ? data : [];
    const keyList = (keys) => (Array.isArray(keys) ? keys.filter((k) => typeof k === 'string').slice(0, 10) : []);
    return {
      ok: true,
      friends: rows.filter((r) => r.kind === 'friend').map((r) => ({
        userId: String(r.user_id || ''),
        email: String(r.email || ''),
        displayName: String(r.display_name || ''),
        keys: keyList(r.device_keys),
        serverUrl: String(r.server_url || ''),
        serverPin: String(r.server_pin || ''),
        since: r.since,
        // They show you their classes (friend_classes()).
        showsClasses: r.show_classes === true,
      })),
      incoming: rows.filter((r) => r.kind === 'incoming').map((r) => ({ id: r.request_id, email: String(r.email || ''), displayName: String(r.display_name || '') })),
      outgoing: rows.filter((r) => r.kind === 'outgoing').map((r) => ({ id: r.request_id, email: String(r.email || '') })),
    };
  }

  async function friendCall(fn, args) {
    if (!client || !user) return { ok: false, message: 'Sign in first.' };
    const { error } = await client.rpc(fn, args);
    return error ? { ok: false, message: friendError(error) } : { ok: true };
  }

  const requestFriend = (email) => friendCall('request_friend', { friend_email: String(email || '').trim() });
  const answerFriend = (id, accept) => friendCall('answer_friend', { request: id, accept: Boolean(accept) });
  const cancelFriendRequest = (id) => friendCall('cancel_friend_request', { request: id });
  const removeFriend = (userId) => friendCall('remove_friend', { friend: userId });
  // Your name and storage server, as your friends see them.
  const setProfile = ({ name = '', url = '', pin = '' } = {}) =>
    friendCall('set_profile', { new_name: String(name).slice(0, 60), new_url: String(url).slice(0, 300), new_pin: String(pin) });

  // Just the name, leaving the server another computer published.
  const setProfileName = (name = '') => friendCall('set_profile_name', { new_name: String(name).slice(0, 60) });
  // Takes the server out of the profile only if it's still `url` (checked in one step).
  const clearProfileServer = (url) => friendCall('clear_profile_server', { old_url: String(url || '') });

  // --- friends' classes, and asking to join them ---------------------------------

  // Whether your friends see your classes, as the account has it.
  async function myProfile() {
    if (!client || !user) return { ok: false, message: 'Sign in first.' };
    const { data, error } = await client.from('profiles').select('show_classes').eq('user_id', user.id).maybeSingle();
    if (error) return { ok: false, message: friendError(error) };
    return { ok: true, showClasses: data?.show_classes === true };
  }

  const setShowClasses = (show) => friendCall('set_show_classes', { show: Boolean(show) });

  // A friend's classes you can see, and where you stand with each ('member',
  // 'requested' or '').
  async function friendClasses(friendId) {
    if (!client || !user) return { ok: false, classes: [], message: 'Sign in first.' };
    const { data, error } = await client.rpc('friend_classes', { friend: friendId });
    if (error) return { ok: false, classes: [], message: friendError(error) };
    return {
      ok: true,
      classes: (Array.isArray(data) ? data : []).map((r) => ({
        classId: String(r.class_id || ''),
        name: String(r.name || ''),
        color: String(r.color || ''),
        status: ['member', 'requested'].includes(r.status) ? r.status : '',
      })),
    };
  }

  async function requestJoinClass(classId) {
    if (!client || !user) return { ok: false, message: 'Sign in first.' };
    const { data, error } = await client.rpc('request_join_class', { target: classId });
    if (error) return { ok: false, message: friendError(error) };
    return { ok: true, status: data === 'member' ? 'member' : 'requested' };
  }

  // Requests to join your classes ('incoming') and yours ('outgoing').
  async function joinRequests() {
    if (!client || !user) return { ok: false, requests: [], message: 'Sign in first.' };
    const { data, error } = await client.rpc('my_join_requests');
    if (error) return { ok: false, requests: [], message: friendError(error) };
    return {
      ok: true,
      requests: (Array.isArray(data) ? data : []).map((r) => ({
        id: String(r.id || ''),
        direction: r.direction === 'incoming' ? 'incoming' : 'outgoing',
        classId: String(r.class_id || ''),
        className: String(r.class_name || ''),
        userId: String(r.user_id || ''),
        email: String(r.email || ''),
        displayName: String(r.display_name || ''),
      })),
    };
  }

  // Yes or no to a friend's request to join one of your classes.
  const answerJoinRequest = (id, accept) => friendCall('answer_join_request', { request: id, accept: Boolean(accept) });
  const cancelJoinRequest = (id) => friendCall('cancel_join_request', { request: id });

  return {
    client,
    deviceKey,
    friends,
    requestFriend,
    answerFriend,
    cancelFriendRequest,
    removeFriend,
    setProfile,
    setProfileName,
    clearProfileServer,
    myProfile,
    setShowClasses,
    friendClasses,
    requestJoinClass,
    joinRequests,
    answerJoinRequest,
    cancelJoinRequest,
    claimedServer,
    // The writer keys, newest first.
    writerKeys: () => (writerKey ? [writerKey, ...oldWriterKeys.filter((k) => k !== writerKey)].slice(0, 5) : []),
    ensureWriterKey,
    refreshUser,
    setClaimedServer,
    status,
    init,
    signInWithGoogle,
    reopenGooglePage,
    cancel,
    signIn,
    signUp,
    resetPassword,
    setNewPassword,
    skipNewPassword,
    signOut,
    stop: endWait,
  };
}

module.exports = { createAccount, loadConfig, friendly, checkEmail, checkPassword, openLoopback, CALLBACK_PATH };
