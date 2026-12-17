'use strict';

// Long-term storage backends (NAS/mounted folder, WebDAV, and TNoteTaker's own
// remote HTTP storage host) plus signed class-sharing invites and access policy.

const crypto = require('node:crypto');
const fs = require('node:fs');
const http = require('node:http');
const https = require('node:https');
const net = require('node:net');
const os = require('node:os');
const path = require('node:path');
const tls = require('node:tls');
const { fingerprintOf, cleanFingerprint } = require('./tls.js');

const INVITE_PREFIX = 'tnt-class:';
const TOKEN_PREFIX = 'tnt-tok:';
const SESSION_PREFIX = 'tnt-ses:';
const SHARE_POLICIES = ['owner-only', 'shared-classes', 'anyone-with-key'];
const MAX_JSON_BYTES = 1024 * 1024;
const MAX_BODY_BYTES = 64 * 1024 * 1024;

function makeClaimCode() {
  const hex = crypto.randomBytes(6).toString('hex').toUpperCase();
  return `TNT-CLAIM-${hex.slice(0, 4)}-${hex.slice(4, 8)}-${hex.slice(8, 12)}`;
}

function safeSegment(value, label = 'segment') {
  const s = String(value || '').trim();
  if (!s || s.length > 120 || s.startsWith('.') || s.endsWith('.') || !/^[a-zA-Z0-9._-]+$/.test(s)) {
    throw new Error(`Invalid ${label}: "${s}"`);
  }
  return s;
}

// Ids that name folders on disk (users, classes, lectures). Lowercased, because
// Windows and macOS folders ignore case: "Victim" and "victim" must be one id,
// not two users sharing one backup folder.
function idSegment(value, label = 'id') {
  return safeSegment(value, label).toLowerCase();
}

function b64uEncode(bufOrStr) {
  return Buffer.from(bufOrStr).toString('base64url');
}

function b64uDecode(str) {
  return Buffer.from(String(str || ''), 'base64url');
}

function timingSafeEqualStr(a, b) {
  const left = Buffer.from(String(a || ''));
  const right = Buffer.from(String(b || ''));
  if (left.length !== right.length || left.length === 0) return false;
  return crypto.timingSafeEqual(left, right);
}

// Create a class-scoped HMAC token so the storage host can verify that a
// classmate was invited to one exact `shareId` without exposing the owner's key.
// `forUser`: a token for one friend (an approved join), which stops working when
// they're no longer the owner's friend. Without it, an invite anyone holding it can use.
function createClassToken(secret, { shareId, ownerId = '', issuedAt = Date.now(), forUser = '' }) {
  if (!secret) throw new Error('Storage server secret is required to mint a class token');
  const claims = { shareId: idSegment(shareId, 'shareId'), ownerId, iat: issuedAt };
  if (forUser) claims.uid = idSegment(forUser, 'userId');
  const payload = b64uEncode(JSON.stringify(claims));
  const sig = crypto.createHmac('sha256', String(secret)).update(payload).digest('base64url');
  return `${TOKEN_PREFIX}${payload}.${sig}`;
}

function verifyClassToken(secret, token) {
  if (!secret || typeof token !== 'string' || !token.startsWith(TOKEN_PREFIX)) return null;
  const raw = token.slice(TOKEN_PREFIX.length);
  const dot = raw.indexOf('.');
  if (dot <= 0) return null;
  const payload = raw.slice(0, dot);
  const sig = raw.slice(dot + 1);
  const expected = crypto.createHmac('sha256', String(secret)).update(payload).digest('base64url');
  if (!timingSafeEqualStr(sig, expected)) return null;
  try {
    const parsed = JSON.parse(b64uDecode(payload).toString('utf8'));
    if (!parsed || typeof parsed.shareId !== 'string') return null;
    return { ...parsed, shareId: idSegment(parsed.shareId, 'shareId') };
  } catch {
    return null;
  }
}

// Pack a shared-class invite into a copy-pasteable string. Includes optional
// remote storage connection info when the server owner allows classmate access.
// `via: 'account'`: a class shared through the account (library.js), whose
// `shareToken` is its invite code there; no server.
function encodeClassInvite(invite) {
  const clean = {
    v: 1,
    shareId: safeSegment(invite.shareId, 'shareId'),
    name: String(invite.name || '').trim().slice(0, 80),
    color: String(invite.color || 'clay'),
    ownerId: String(invite.ownerId || ''),
    ownerName: String(invite.ownerName || '').trim().slice(0, 80),
    storageUrl: String(invite.storageUrl || '').trim().replace(/\/+$/, ''),
    shareToken: String(invite.shareToken || '').trim(),
    // The server's certificate fingerprint, so joining is over https from the start.
    pin: cleanFingerprint(invite.pin),
  };
  if (invite.via === 'account') {
    clean.via = 'account';
    clean.storageUrl = '';
    clean.pin = '';
  }
  return `${INVITE_PREFIX}${b64uEncode(JSON.stringify(clean))}`;
}

function decodeClassInvite(raw) {
  const text = String(raw || '').trim();
  if (!text) return null;
  // Also accept raw JSON in case a user pastes an unpacked invite.
  let parsed = null;
  try {
    if (text.startsWith(INVITE_PREFIX)) {
      parsed = JSON.parse(b64uDecode(text.slice(INVITE_PREFIX.length)).toString('utf8'));
    } else if (text.startsWith('{')) {
      parsed = JSON.parse(text);
    }
  } catch {
    return null;
  }
  if (!parsed || typeof parsed !== 'object' || !parsed.shareId) return null;
  try {
    safeSegment(parsed.shareId, 'shareId');
  } catch {
    return null;
  }
  const account = parsed.via === 'account';
  return {
    v: 1,
    shareId: parsed.shareId,
    name: String(parsed.name || '').trim().slice(0, 80) || 'Shared Class',
    color: String(parsed.color || 'clay'),
    ownerId: String(parsed.ownerId || ''),
    ownerName: String(parsed.ownerName || '').trim().slice(0, 80),
    storageUrl: account ? '' : String(parsed.storageUrl || '').trim().replace(/\/+$/, ''),
    shareToken: String(parsed.shareToken || '').trim(),
    pin: account ? '' : cleanFingerprint(parsed.pin),
    via: account ? 'account' : '',
  };
}

// What a server prints for its owner to paste into the app: its address, claim code
// and certificate fingerprint in one string, so the first connection is already
// checked (nobody in between can pretend to be the server and take the code).
const CLAIM_PREFIX = 'tnt-claim:';

function encodeClaimLink({ url, code, pin }) {
  const clean = { v: 1, url: String(url || '').trim().replace(/\/+$/, ''), code: String(code || '').trim(), pin: cleanFingerprint(pin) };
  return `${CLAIM_PREFIX}${b64uEncode(JSON.stringify(clean))}`;
}

function decodeClaimLink(raw) {
  const text = String(raw || '').trim();
  if (!text.startsWith(CLAIM_PREFIX)) return null;
  try {
    const parsed = JSON.parse(b64uDecode(text.slice(CLAIM_PREFIX.length)).toString('utf8'));
    const url = String(parsed?.url || '').trim().replace(/\/+$/, '');
    const code = String(parsed?.code || '').trim().toUpperCase();
    if (!/^https?:\/\//i.test(url) || !code) return null;
    return { url, code, pin: cleanFingerprint(parsed.pin) };
  } catch {
    return null;
  }
}

// --- Device keys -------------------------------------------------------------------
// Each computer signed in to an account has its own Ed25519 key. The public half is
// listed in the account (Supabase `profiles`), so a friend's server can check that
// a sign-in really is that account's computer; the private half never leaves it.

function makeDeviceKey() {
  const { publicKey, privateKey } = crypto.generateKeyPairSync('ed25519');
  return {
    publicKey: publicKey.export({ type: 'spki', format: 'der' }).toString('base64url'),
    privateKey: privateKey.export({ type: 'pkcs8', format: 'der' }).toString('base64url'),
  };
}

function isDeviceKey(publicKey) {
  if (typeof publicKey !== 'string' || publicKey.length > 100) return false;
  try {
    return crypto.createPublicKey({ key: Buffer.from(publicKey, 'base64url'), format: 'der', type: 'spki' }).asymmetricKeyType === 'ed25519';
  } catch {
    return false;
  }
}

function signWithDevice(privateKey, message) {
  const key = crypto.createPrivateKey({ key: Buffer.from(privateKey, 'base64url'), format: 'der', type: 'pkcs8' });
  return crypto.sign(null, Buffer.from(message, 'utf8'), key).toString('base64url');
}

function verifyDevice(publicKey, message, signature) {
  if (!isDeviceKey(publicKey) || typeof signature !== 'string' || signature.length > 200) return false;
  try {
    const key = crypto.createPublicKey({ key: Buffer.from(publicKey, 'base64url'), format: 'der', type: 'spki' });
    return crypto.verify(null, Buffer.from(message, 'utf8'), key, Buffer.from(signature, 'base64url'));
  } catch {
    return false;
  }
}

async function atomicWrite(filePath, data) {
  await fs.promises.mkdir(path.dirname(filePath), { recursive: true });
  const tmp = `${filePath}.tmp-${process.pid}-${crypto.randomBytes(4).toString('hex')}`;
  await fs.promises.writeFile(tmp, data);
  await fs.promises.rename(tmp, filePath);
}

async function readJsonIfExists(filePath) {
  try {
    return JSON.parse(await fs.promises.readFile(filePath, 'utf8'));
  } catch (err) {
    if (err.code === 'ENOENT') return null;
    throw err;
  }
}

async function readBufferIfExists(filePath) {
  try {
    return await fs.promises.readFile(filePath);
  } catch (err) {
    if (err.code === 'ENOENT') return null;
    throw err;
  }
}

async function removeIfExists(filePath) {
  try {
    await fs.promises.unlink(filePath);
  } catch (err) {
    if (err.code !== 'ENOENT') throw err;
  }
}

// Local folder / mounted NAS backend using a portable directory tree:
//   <root>/personal/<scope>/lectures/<id>.{json,br}
//   <root>/shared/<shareId>/class.json
//   <root>/shared/<shareId>/lectures/<id>.{json,br}
function createFolderStore(rootDir) {
  const root = path.resolve(String(rootDir || ''));
  if (!rootDir) throw new Error('Storage folder path is required');

  const personalDir = (scope) => path.join(root, 'personal', idSegment(scope || 'default', 'scope'), 'lectures');
  const sharedRoot = (shareId) => path.join(root, 'shared', idSegment(shareId, 'shareId'));
  const sharedLectures = (shareId) => path.join(sharedRoot(shareId), 'lectures');

  return {
    kind: 'folder',
    root,

    async testConnection() {
      await fs.promises.mkdir(root, { recursive: true });
      const probe = path.join(root, `.tnt-probe-${process.pid}`);
      await fs.promises.writeFile(probe, 'ok');
      await fs.promises.unlink(probe);
      return { ok: true, mode: 'folder', root };
    },

    async getClassInfo(shareId) {
      return readJsonIfExists(path.join(sharedRoot(shareId), 'class.json'));
    },

    async putClassInfo(shareId, info) {
      await atomicWrite(path.join(sharedRoot(shareId), 'class.json'), JSON.stringify(info, null, 2));
      return info;
    },

    async listSharedLectures(shareId) {
      const dir = sharedLectures(shareId);
      let entries;
      try {
        entries = await fs.promises.readdir(dir, { withFileTypes: true });
      } catch (err) {
        if (err.code === 'ENOENT') return [];
        throw err;
      }
      const items = [];
      for (const entry of entries) {
        if (!entry.isFile() || !entry.name.endsWith('.json')) continue;
        const meta = await readJsonIfExists(path.join(dir, entry.name)).catch(() => null);
        // A file only speaks for the lecture it's named after.
        if (meta && String(meta.id || '').toLowerCase() === entry.name.slice(0, -5).toLowerCase()) items.push(meta);
      }
      return items;
    },

    async putSharedLecture(shareId, id, meta, bodyBuffer) {
      const dir = sharedLectures(shareId);
      const safeId = idSegment(id, 'lecture id');
      if (bodyBuffer) {
        await atomicWrite(path.join(dir, `${safeId}.br`), bodyBuffer);
      }
      await atomicWrite(path.join(dir, `${safeId}.json`), JSON.stringify(meta));
    },

    async getSharedLectureBody(shareId, id) {
      const safeId = idSegment(id, 'lecture id');
      return readBufferIfExists(path.join(sharedLectures(shareId), `${safeId}.br`));
    },

    async deleteSharedLecture(shareId, id) {
      const dir = sharedLectures(shareId);
      const safeId = idSegment(id, 'lecture id');
      await Promise.all([
        removeIfExists(path.join(dir, `${safeId}.json`)),
        removeIfExists(path.join(dir, `${safeId}.br`)),
      ]);
    },

    async listPersonalLectures(scope) {
      const dir = personalDir(scope);
      let entries;
      try {
        entries = await fs.promises.readdir(dir, { withFileTypes: true });
      } catch (err) {
        if (err.code === 'ENOENT') return [];
        throw err;
      }
      const items = [];
      for (const entry of entries) {
        if (!entry.isFile() || !entry.name.endsWith('.json')) continue;
        const meta = await readJsonIfExists(path.join(dir, entry.name)).catch(() => null);
        // A file only speaks for the lecture it's named after.
        if (meta && String(meta.id || '').toLowerCase() === entry.name.slice(0, -5).toLowerCase()) items.push(meta);
      }
      return items;
    },

    async putPersonalLecture(scope, id, meta, bodyBuffer) {
      const dir = personalDir(scope);
      const safeId = idSegment(id, 'lecture id');
      if (bodyBuffer) {
        await atomicWrite(path.join(dir, `${safeId}.br`), bodyBuffer);
      }
      await atomicWrite(path.join(dir, `${safeId}.json`), JSON.stringify(meta));
    },

    async getPersonalLectureBody(scope, id) {
      const safeId = idSegment(id, 'lecture id');
      return readBufferIfExists(path.join(personalDir(scope), `${safeId}.br`));
    },

    async deletePersonalLecture(scope, id) {
      const dir = personalDir(scope);
      const safeId = idSegment(id, 'lecture id');
      await Promise.all([
        removeIfExists(path.join(dir, `${safeId}.json`)),
        removeIfExists(path.join(dir, `${safeId}.br`)),
      ]);
    },
  };
}

// Remote client speaking TNoteTaker's Storage Server API (/v1/...).
// How long a request may take before it's given up: a server that's off or
// unreachable shouldn't hold up anything waiting on it.
const REQUEST_TIMEOUT = 20_000;
const BODY_TIMEOUT = 5 * 60_000;
const MAX_ANSWER_BYTES = MAX_BODY_BYTES + 1024 * 1024;

const CERT_UNTRUSTED = new Set([
  'DEPTH_ZERO_SELF_SIGNED_CERT',
  'SELF_SIGNED_CERT_IN_CHAIN',
  'UNABLE_TO_VERIFY_LEAF_SIGNATURE',
  'UNABLE_TO_GET_ISSUER_CERT_LOCALLY',
  'ERR_TLS_CERT_ALTNAME_INVALID',
  'CERT_HAS_EXPIRED',
]);

// The certificate a server shows, without trusting it: its fingerprint, and
// whether the computer's own trusted certificates vouch for it (for its name).
function probeCertificate(url, { timeout = 10_000 } = {}) {
  return new Promise((resolve, reject) => {
    const target = new URL(url);
    if (target.protocol !== 'https:') return reject(new Error('Not an https address'));
    const socket = tls.connect({
      host: target.hostname,
      port: Number(target.port) || 443,
      servername: net.isIP(target.hostname) ? undefined : target.hostname,
      rejectUnauthorized: false,
    });
    socket.setTimeout(timeout, () => socket.destroy(Object.assign(new Error('The server took too long to answer.'), { code: 'TNT_TIMEOUT' })));
    socket.once('secureConnect', () => {
      const fingerprint = fingerprintOf(socket.getPeerCertificate(true)?.raw);
      const trusted = socket.authorized === true;
      socket.end();
      resolve({ fingerprint, trusted });
    });
    socket.once('error', reject);
  });
}

// One request. Over https the server's certificate is checked before anything is
// sent: against `pin` (a fingerprint) when there is one, otherwise against the
// certificates the computer trusts. A certificate that fails says so
// (TNT_CERT_MISMATCH, TNT_UNTRUSTED_CERT), with its fingerprint.
function send(url, { method = 'GET', headers = {}, body = null, timeout = REQUEST_TIMEOUT, pin = '', freshTls = false } = {}) {
  return new Promise((resolve, reject) => {
    let target;
    try {
      target = new URL(url);
    } catch {
      reject(new Error(`Not a server address: ${url}`));
      return;
    }
    const secure = target.protocol === 'https:';
    if (!secure && target.protocol !== 'http:') {
      reject(new Error(`Not a server address: ${url}`));
      return;
    }
    const options = { method, headers: { ...headers }, timeout };
    if (body != null) options.headers['Content-Length'] = Buffer.byteLength(body);
    const want = cleanFingerprint(pin);
    // A sign-in needs the peer certificate itself, and a resumed TLS session leaves
    // getPeerCertificate(true) empty (`{}`). The global agent resumes sessions and
    // keeps resumed sockets open for the next request, so a sign-in goes on an agent
    // like it with nothing to reuse: a new socket, a full handshake. (Pinned requests
    // make their own socket below.)
    if (secure && freshTls && !want) {
      options.agent = new https.Agent({ ...https.globalAgent.options, keepAlive: false, maxCachedSessions: 0 });
    }
    let mismatch = null;
    if (secure && want) {
      options.createConnection = (_opts, done) => {
        let settled = false;
        const finish = (err, socket) => {
          if (settled) return;
          settled = true;
          done(err, socket);
        };
        const socket = tls.connect({
          host: target.hostname,
          port: Number(target.port) || 443,
          servername: net.isIP(target.hostname) ? undefined : target.hostname,
          rejectUnauthorized: false,
          ALPNProtocols: ['http/1.1'],
        });
        socket.once('secureConnect', () => {
          const got = fingerprintOf(socket.getPeerCertificate(true)?.raw);
          if (got === want) return finish(null, socket);
          mismatch = got;
          socket.destroy();
          finish(Object.assign(new Error('This server’s certificate isn’t the one this app trusts for it. Someone may be in between, or the server got a new certificate.'), {
            code: 'TNT_CERT_MISMATCH',
            fingerprint: got,
          }));
        });
        socket.once('error', (err) => finish(err));
      };
    }
    const req = (secure ? https : http).request(target, options, (res) => {
      const chunks = [];
      let size = 0;
      res.on('data', (chunk) => {
        size += chunk.length;
        if (size > MAX_ANSWER_BYTES) req.destroy(new Error('The server’s answer is too big.'));
        else chunks.push(chunk);
      });
      // The certificate this answer came over (for signIn(): which server it really is).
      const peer = secure ? fingerprintOf(res.socket?.getPeerCertificate?.(true)?.raw) : '';
      res.on('end', () => resolve({ status: res.statusCode || 0, headers: res.headers, body: Buffer.concat(chunks), peerFingerprint: peer }));
      res.on('error', reject);
    });
    req.on('timeout', () => req.destroy(Object.assign(new Error('The server took too long to answer.'), { code: 'TNT_TIMEOUT' })));
    req.on('error', async (err) => {
      if (mismatch || err.code === 'TNT_CERT_MISMATCH') return reject(err);
      if (secure && CERT_UNTRUSTED.has(err.code)) {
        const seen = await probeCertificate(url).catch(() => null);
        return reject(Object.assign(new Error('This server’s certificate isn’t one this computer trusts yet. Check its fingerprint against the one the server shows.'), {
          code: 'TNT_UNTRUSTED_CERT',
          fingerprint: seen?.fingerprint || '',
        }));
      }
      reject(err);
    });
    if (body != null) req.write(body);
    req.end();
  });
}

// `pin` is the server's certificate fingerprint, for a server with a certificate
// it made itself (see tls.js). `onRequest(method, url, headers)` is for tests.
// `writerKey` is the app's own secret for its lectures in classes joined by invite:
// one invite is often shared by a whole class, so the invite alone can't say whose
// lecture is whose. The server keeps only a hash of it. It may be a list, newest
// first: an older key still opens lectures sent with it (and moves them to the newest).
function createRemoteStore(baseUrl, { token = '', writerKey = '', pin = '', onRequest = null } = {}) {
  const writerKeys = (Array.isArray(writerKey) ? writerKey : [writerKey]).filter(Boolean).slice(0, 5);
  const origin = String(baseUrl || '').trim().replace(/\/+$/, '');
  if (!origin) throw new Error('Remote storage URL is required');
  // This address as a sign-in names it, if it's https (see signIn).
  const address = urlIdentity(origin);
  const pinned = cleanFingerprint(pin);

  async function request(method, pathname, { json, buffer, headers = {}, tokenOverride, withPeer = false } = {}) {
    const authToken = tokenOverride ?? token;
    const reqHeaders = { ...headers };
    if (authToken) reqHeaders.Authorization = `Bearer ${authToken}`;
    // Only with changes: reading needs no writer key.
    if (writerKeys.length && method !== 'GET') reqHeaders['X-TNT-Writer'] = writerKeys.join(',');
    let body = null;
    if (json !== undefined) {
      reqHeaders['Content-Type'] = 'application/json';
      body = JSON.stringify(json);
    } else if (buffer !== undefined) {
      reqHeaders['Content-Type'] = 'application/octet-stream';
      body = buffer;
    }
    const timeout = buffer !== undefined || pathname.endsWith('/body') ? BODY_TIMEOUT : REQUEST_TIMEOUT;
    if (httpsOnlyOrigins.has(origin)) {
      throw Object.assign(new Error('This server only takes secure (https) connections now.'), { status: 426, code: 'TNT_NEEDS_HTTPS' });
    }
    onRequest?.(method, `${origin}${pathname}`, reqHeaders);
    const res = await send(`${origin}${pathname}`, { method, headers: reqHeaders, body, timeout, pin: pinned, freshTls: withPeer });
    if (res.status === 404) return null;
    if (res.status === 426 && origin.startsWith('http:')) httpsOnlyOrigins.add(origin);
    if (res.status < 200 || res.status >= 300) {
      let message = `${method} ${pathname} failed (${res.status})`;
      try {
        const errJson = JSON.parse(res.body.toString('utf8'));
        if (errJson?.error) message = errJson.error;
      } catch {
        // Ignore parse error on non-JSON error responses.
      }
      const err = new Error(message);
      err.status = res.status;
      throw err;
    }
    const ct = String(res.headers['content-type'] || '');
    const data = ct.includes('application/json') ? JSON.parse(res.body.toString('utf8')) : res.body;
    return withPeer ? { data, peerFingerprint: res.peerFingerprint } : data;
  }

  return {
    kind: 'remote',
    origin,
    pin: pinned,
    writerKey: writerKeys[0] || '',

    async testConnection(tokenOverride) {
      const health = await request('GET', '/v1/health', { tokenOverride });
      return { ok: true, mode: 'remote', origin, ...(health || {}) };
    },

    async serverStatus() {
      return request('GET', '/v1/server/status', { tokenOverride: '' });
    },

    async claimServer({ claimCode, ownerId, ownerName, serverName }) {
      return request('POST', '/v1/server/claim', {
        json: { claimCode, ownerId, ownerName, serverName },
        tokenOverride: '',
      });
    },

    async getServerConfig(tokenOverride) {
      return request('GET', '/v1/server/config', { tokenOverride });
    },

    async updateServerConfig(patch, tokenOverride) {
      return request('PUT', '/v1/server/config', { json: patch, tokenOverride });
    },

    async rotateOwnerKey(tokenOverride) {
      return request('POST', '/v1/server/rotate-key', { json: {}, tokenOverride });
    },

    // The owner's friends (from their TNoteTaker account) are who may sign in here.
    async syncFriends(friends, tokenOverride) {
      return request('PUT', '/v1/server/friends', { json: { friends }, tokenOverride });
    },

    // Signs in as `userId` with one of that account's device keys: `sign(message)`
    // returns the signature (base64url) and `publicKey` is the key's SPKI (base64url).
    // Returns a session token for this server.
    async signIn({ userId, publicKey, sign }) {
      const { data, peerFingerprint } = await request('POST', '/v1/auth/challenge', { json: {}, tokenOverride: '', withPeer: true });
      const { nonce, server, publicUrl } = data || {};
      // Only what this connection really is gets signed: the certificate it came over.
      // Or, with no pin, the https address this store was given, when the server says
      // that address is its own: behind a proxy that adds TLS (Cloudflare, Apache) the
      // certificate is the proxy's, and the computer's trusted authorities have just
      // checked it is that address's. A server naming another server, or another
      // address (another path on the same host too), gets nothing.
      // Over https only: plain http says nothing about which server answered (anyone
      // can name any host), so a signature there could be passed on.
      if (!peerFingerprint) {
        throw Object.assign(new Error('Signing in to a friend’s server needs a secure (https) connection.'), { code: 'TNT_NEEDS_HTTPS' });
      }
      let signFor = '';
      if (server === `sha256:${peerFingerprint}`) signFor = server;
      else if (!pinned && address && publicUrl === address) signFor = address;
      if (!signFor || typeof nonce !== 'string') {
        throw Object.assign(new Error('This server asked to be signed in to as a different server, so it wasn’t.'), { code: 'TNT_WRONG_SERVER' });
      }
      const signature = await sign(loginMessage(signFor, nonce, userId));
      const res = await request('POST', '/v1/auth/login', {
        // `server` says which of the two was signed (servers before it read only the certificate).
        json: { userId, publicKey, nonce, signature, server: signFor },
        tokenOverride: '',
      });
      return res?.token || '';
    },

    async getMe(tokenOverride) {
      return request('GET', '/v1/users/me', { tokenOverride });
    },

    // The server owner's classes a friend may see (not hidden ones), with whether
    // you're in each or asked to be.
    async classDirectory(tokenOverride) {
      return request('GET', '/v1/classes/directory', { tokenOverride });
    },

    async requestJoinClass(shareId, tokenOverride) {
      return request('POST', `/v1/classes/${safeSegment(shareId, 'shareId')}/request-join`, {
        json: {},
        tokenOverride,
      });
    },

    async listJoinRequests(tokenOverride) {
      return request('GET', '/v1/classes/join-requests', { tokenOverride });
    },

    async respondJoinRequest(reqId, action, tokenOverride) {
      return request('POST', `/v1/classes/join-requests/${safeSegment(reqId, 'request id')}/respond`, {
        json: { action },
        tokenOverride,
      });
    },

    async dismissJoinRequest(reqId, tokenOverride) {
      return request('DELETE', `/v1/classes/join-requests/${safeSegment(reqId, 'request id')}`, { tokenOverride });
    },

    async getClassInfo(shareId, tokenOverride) {
      return request('GET', `/v1/shared/${safeSegment(shareId, 'shareId')}/class`, { tokenOverride });
    },

    async putClassInfo(shareId, info, tokenOverride) {
      return request('PUT', `/v1/shared/${safeSegment(shareId, 'shareId')}/class`, { json: info, tokenOverride });
    },

    async createClassInvite(shareId, tokenOverride) {
      return request('POST', `/v1/classes/${safeSegment(shareId, 'shareId')}/invite`, { json: {}, tokenOverride });
    },

    async listSharedLectures(shareId, tokenOverride) {
      const data = await request('GET', `/v1/shared/${safeSegment(shareId, 'shareId')}/lectures`, { tokenOverride });
      return data?.lectures || [];
    },

    async putSharedLecture(shareId, id, meta, bodyBuffer, tokenOverride) {
      const sid = safeSegment(shareId, 'shareId');
      const lid = safeSegment(id, 'lecture id');
      if (bodyBuffer) {
        await request('PUT', `/v1/shared/${sid}/lectures/${lid}/body`, { buffer: bodyBuffer, tokenOverride });
      }
      await request('PUT', `/v1/shared/${sid}/lectures/${lid}`, { json: meta, tokenOverride });
    },

    async getSharedLectureBody(shareId, id, tokenOverride) {
      const sid = safeSegment(shareId, 'shareId');
      const lid = safeSegment(id, 'lecture id');
      return request('GET', `/v1/shared/${sid}/lectures/${lid}/body`, { tokenOverride });
    },

    async deleteSharedLecture(shareId, id, tokenOverride) {
      const sid = safeSegment(shareId, 'shareId');
      const lid = safeSegment(id, 'lecture id');
      await request('DELETE', `/v1/shared/${sid}/lectures/${lid}`, { tokenOverride });
    },

    async listPersonalLectures(scope) {
      const data = await request('GET', `/v1/personal/${safeSegment(scope || 'default', 'scope')}/lectures`);
      return data?.lectures || [];
    },

    async putPersonalLecture(scope, id, meta, bodyBuffer) {
      const sc = safeSegment(scope || 'default', 'scope');
      const lid = safeSegment(id, 'lecture id');
      if (bodyBuffer) {
        await request('PUT', `/v1/personal/${sc}/lectures/${lid}/body`, { buffer: bodyBuffer });
      }
      await request('PUT', `/v1/personal/${sc}/lectures/${lid}`, { json: meta });
    },

    async getPersonalLectureBody(scope, id) {
      const sc = safeSegment(scope || 'default', 'scope');
      const lid = safeSegment(id, 'lecture id');
      return request('GET', `/v1/personal/${sc}/lectures/${lid}/body`);
    },

    async deletePersonalLecture(scope, id) {
      const sc = safeSegment(scope || 'default', 'scope');
      const lid = safeSegment(id, 'lecture id');
      await request('DELETE', `/v1/personal/${sc}/lectures/${lid}`);
    },
  };
}

// Servers that answered "https only" (426) at their http address: nothing more is
// sent there, keys included, until the app moves to https.
const httpsOnlyOrigins = new Set();

// What a device signs to sign in to a server: bound to that server (its certificate
// fingerprint, or its address over plain http), so a server can't pass the
// signature on to another one.
const loginMessage = (server, nonce, userId) => `tnt-login\n${server}\n${nonce}\n${userId}`;

// An https address as a sign-in names a server (see signIn): its origin and path,
// with no trailing slash, so `https://Host:443/tnt/` is `https://host/tnt`. '' when
// it isn't an https URL, or has a ?query or #fragment (requests go after those, so
// the path alone wouldn't say where they land).
function urlIdentity(url) {
  let parsed;
  try {
    parsed = url instanceof URL ? url : new URL(String(url));
  } catch {
    return '';
  }
  if (parsed.protocol !== 'https:' || parsed.search || parsed.hash || /[?#]/.test(String(url))) return '';
  return `${parsed.origin}${parsed.pathname.replace(/\/+$/, '')}`;
}

function readBody(req, limit) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let total = 0;
    req.on('data', (chunk) => {
      total += chunk.length;
      if (total > limit) {
        reject(Object.assign(new Error('Payload too large'), { status: 413 }));
        req.destroy();
        return;
      }
      chunks.push(chunk);
    });
    req.on('end', () => resolve(Buffer.concat(chunks)));
    req.on('error', reject);
  });
}

function sendJson(res, status, data) {
  const payload = JSON.stringify(data);
  res.writeHead(status, {
    'Content-Type': 'application/json',
    'Content-Length': Buffer.byteLength(payload),
  });
  res.end(payload);
}

function defaultServerConfig(options = {}) {
  return {
    serverName: String(options.serverName || 'TNoteTaker Storage Server').slice(0, 80),
    sharePolicy: SHARE_POLICIES.includes(options.sharePolicy) ? options.sharePolicy : 'shared-classes',
    allowFriendSharedClasses: options.allowFriendSharedClasses !== false,
    allowFriendPersonalBackups: Boolean(options.allowFriendPersonalBackups),
    maxStoragePerFriendBytes: Math.max(0, Number(options.maxStoragePerFriendBytes) || 0),
    maxServerStorageBytes: Math.max(0, Number(options.maxServerStorageBytes) || 0),
    requireJoinApproval: options.requireJoinApproval !== false,
  };
}

async function filesystemStats(targetDir) {
  if (typeof fs.promises.statfs === 'function') {
    try {
      const st = await fs.promises.statfs(targetDir);
      const bsize = Number(st.bsize || st.frsize || 4096);
      const total = Math.max(0, Number(st.blocks || 0) * bsize);
      const free = Math.max(0, Number(st.bavail ?? st.bfree ?? 0) * bsize);
      if (total > 0) return { diskTotalBytes: total, diskFreeBytes: free };
    } catch {
      // Fall back to df below.
    }
  }
  return { diskTotalBytes: 0, diskFreeBytes: 0 };
}

async function folderBytes(dir) {
  let total = 0;
  let entries;
  try {
    entries = await fs.promises.readdir(dir, { withFileTypes: true });
  } catch (err) {
    if (err.code === 'ENOENT') return 0;
    throw err;
  }
  for (const entry of entries) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) total += await folderBytes(full);
    else if (entry.isFile()) {
      const st = await fs.promises.stat(full).catch(() => null);
      if (st) total += st.size;
    }
  }
  return total;
}

// Built-in HTTP Storage Server used both by the desktop app ("Host storage server")
// and standalone headless Ubuntu servers (`src/server.js`).
// `tls` ({ cert, key }, see tls.js) makes it answer https as well, on the same
// port; `httpsOnly` turns plain http away. Who may sign in besides the owner is
// the owner's friends, from their TNoteTaker account (PUT /v1/server/friends),
// each with the public keys of their devices.
function createStorageServer(options = {}) {
  const tlsOptions = options.tls?.cert && options.tls?.key ? { cert: options.tls.cert, key: options.tls.key } : null;
  const fingerprint = tlsOptions ? fingerprintOf(tlsOptions.cert) : '';
  const httpsOnly = Boolean(tlsOptions && options.httpsOnly);
  let rootDir = path.resolve(String(options.rootDir || ''));
  let folder = createFolderStore(rootDir);
  let allowedShareIds = options.allowedShareIds ? new Set(options.allowedShareIds) : null;
  let publicUrl = String(options.publicUrl || '').replace(/\/+$/, '');

  // The owner key, signing secret and every user's token live here. `stateDir`
  // keeps them out of the storage folder, which classmates may mount as a NAS.
  const stateDir = options.stateDir ? path.resolve(String(options.stateDir)) : null;
  const stateFile = () => path.join(stateDir || rootDir, 'server-state.json');
  const legacyStateFile = () => path.join(rootDir, 'server-state.json');

  function loadInitialState() {
    fs.mkdirSync(rootDir, { recursive: true });
    let saved = null;
    let fromLegacy = false;
    try {
      saved = JSON.parse(fs.readFileSync(stateFile(), 'utf8'));
    } catch {
      saved = null;
    }
    if (!saved && stateDir) {
      try {
        saved = JSON.parse(fs.readFileSync(legacyStateFile(), 'utf8'));
        fromLegacy = true;
      } catch {
        saved = null;
      }
    }
    const baseCfg = defaultServerConfig(options);
    const hasExplicitOwner = Boolean(options.ownerKey);
    const state = {
      secret: saved?.secret || String(options.secret || options.ownerKey || crypto.randomBytes(24).toString('base64url')),
      claimedBy: saved?.claimedBy || (hasExplicitOwner ? String(options.claimedBy || 'owner') : ''),
      ownerName: saved?.ownerName || String(options.ownerName || 'Owner'),
      ownerKey: hasExplicitOwner ? String(options.ownerKey) : (saved?.ownerKey || ''),
      claimCode: saved?.claimCode || (hasExplicitOwner || saved?.claimedBy ? '' : makeClaimCode()),
      config: { ...baseCfg, ...(saved?.config || {}) },
      users: saved?.users && typeof saved.users === 'object' ? saved.users : {},
      sessions: saved?.sessions && typeof saved.sessions === 'object' ? saved.sessions : {},
      classes: saved?.classes && typeof saved.classes === 'object' ? saved.classes : {},
      joinRequests: Array.isArray(saved?.joinRequests) ? saved.joinRequests : [],
    };
    if (SHARE_POLICIES.includes(options.sharePolicy)) state.config.sharePolicy = options.sharePolicy;
    lowercaseIds(state);
    // Members from before friends came from the owner's account (they chose their own
    // ids) are dropped; the owner's app adds its friends back.
    for (const [id, u] of Object.entries(state.users)) {
      if (u.role !== 'owner' && !Array.isArray(u.keys)) delete state.users[id];
    }
    // The owner's record, for their name on classes and join requests.
    if (state.claimedBy && !state.users[state.claimedBy]) {
      state.users[state.claimedBy] = {
        userId: state.claimedBy,
        displayName: state.ownerName || 'Owner',
        role: 'owner',
        createdAt: new Date().toISOString(),
      };
    }
    if (persistStateSync(state) && fromLegacy) fs.rmSync(legacyStateFile(), { force: true });
    return state;
  }

  // State saved before ids were lowercased. Each id becomes lowercase. Where two
  // users differ only in case, the one already lowercase (Supabase ids are) keeps
  // it, else the first made; the others are dropped and their tokens stop working,
  // so nobody takes over another user's folder. Folders move to their lowercase
  // names, unless one is already there.
  function lowercaseIds(st) {
    const lower = (v) => String(v || '').toLowerCase();
    const rank = (u) => [u.role === 'owner' ? 0 : 1, u.userId === lower(u.userId) ? 0 : 1, String(u.createdAt || '')];
    const byRank = (a, b) => {
      const [x, y] = [rank(a), rank(b)];
      return x[0] - y[0] || x[1] - y[1] || x[2].localeCompare(y[2]);
    };
    const users = {};
    for (const u of Object.values(st.users).filter((v) => v && typeof v.userId === 'string').sort(byRank)) {
      const key = lower(u.userId);
      if (!users[key]) users[key] = { ...u, userId: key };
    }
    st.users = users;
    st.claimedBy = lower(st.claimedBy);
    const classes = {};
    for (const [key, c] of Object.entries(st.classes)) {
      const id = lower(key);
      if (classes[id] && key !== id) continue; // the lowercase one was there first
      classes[id] = {
        ...c,
        shareId: id,
        ownerId: lower(c.ownerId),
        members: [...new Set((Array.isArray(c.members) ? c.members : []).map(lower))],
      };
    }
    st.classes = classes;
    st.joinRequests = st.joinRequests.map((r) => ({
      ...r,
      shareId: lower(r.shareId),
      classOwnerId: lower(r.classOwnerId),
      fromId: lower(r.fromId),
    }));
    for (const area of ['personal', 'shared']) {
      let names = [];
      try {
        names = fs.readdirSync(path.join(rootDir, area));
      } catch {
        continue;
      }
      for (const name of names) {
        const want = lower(name);
        if (want === name || names.includes(want)) continue;
        try {
          fs.renameSync(path.join(rootDir, area, name), path.join(rootDir, area, want));
        } catch {
          // Left where it is: not reachable under its old name any more.
        }
      }
    }
  }

  function persistStateSync(targetState = state) {
    try {
      fs.mkdirSync(stateDir || rootDir, { recursive: true });
      const tmp = `${stateFile()}.tmp-${process.pid}`;
      fs.writeFileSync(tmp, JSON.stringify(targetState, null, 2));
      fs.renameSync(tmp, stateFile());
      return true;
    } catch {
      // Ignore write failures during teardown.
      return false;
    }
  }

  let state = loadInitialState();

  async function getStorageStats() {
    await fs.promises.mkdir(folder.root, { recursive: true }).catch(() => {});
    const [tntUsedBytes, fsStats] = await Promise.all([
      folderBytes(folder.root),
      filesystemStats(folder.root),
    ]);
    const diskTotalBytes = fsStats.diskTotalBytes;
    const diskFreeBytes = fsStats.diskFreeBytes;
    const otherAppsBytes = diskTotalBytes > 0
      ? Math.max(0, diskTotalBytes - diskFreeBytes - tntUsedBytes)
      : 0;
    const limit = Math.max(0, Number(state.config.maxServerStorageBytes) || 0);
    const tntFreeBytes = limit > 0
      ? Math.min(Math.max(0, limit - tntUsedBytes), diskFreeBytes > 0 ? diskFreeBytes : Math.max(0, limit - tntUsedBytes))
      : diskFreeBytes;
    return {
      rootDir: folder.root,
      diskTotalBytes,
      otherAppsBytes,
      tntUsedBytes,
      tntFreeBytes,
      diskFreeBytes,
      maxServerStorageBytes: limit,
    };
  }

  async function checkTotalQuota(targetFile, incomingBytes) {
    const prev = (await fs.promises.stat(targetFile).catch(() => null))?.size || 0;
    const delta = Math.max(0, incomingBytes - prev);
    const limit = Math.max(0, Number(state.config.maxServerStorageBytes) || 0);
    if (limit > 0) {
      const used = await folderBytes(folder.root);
      if (used + delta > limit) {
        return { ok: false, error: 'TNoteTaker server storage limit reached.' };
      }
    }
    return { ok: true };
  }

  // A friend of the owner's (from the owner's account), who may sign in here.
  const isFriend = (userId) => state.users[userId]?.role === 'member';

  const tokenHash = (token) => crypto.createHash('sha256').update(token).digest('base64url');
  const SESSION_DAYS = 30;

  // Sign-in challenges handed out and not used yet: nonce → expiry.
  const challenges = new Map();
  const CHALLENGE_MS = 2 * 60_000;

  // What this server is, in what a device signs to sign in here (see loginMessage):
  // its certificate. Sign-ins are over https only (see the challenge below).
  const serverIdentity = () => `sha256:${fingerprint}`;

  // Its public https address too (`publicUrl`, from --public-url), '' if none: a
  // device that reached it there through a proxy that adds TLS (Cloudflare, Apache)
  // sees the proxy's certificate, not this one, so it signs the address instead (see
  // signIn). Only a device that was given that address, and whose computer checked the
  // address's certificate, signs it, so it can be offered to anyone.
  const publicIdentity = () => urlIdentity(publicUrl);

  // Who asked, for the limit on sign-in challenges: the connection's address, or, from
  // a proxy on this computer (cloudflared, Apache), every request comes from here, so
  // the address the proxy last added to X-Forwarded-For (one a client can't write).
  // Weaker in two setups, still better than one bucket for everyone: behind Cloudflare
  // and then a local proxy, that's the Cloudflare edge's address, shared by all who
  // come through it; a local proxy that doesn't add one (nginx without
  // `proxy_set_header X-Forwarded-For`) passes on whatever the client wrote.
  function askerAddress(req) {
    const from = req.socket.remoteAddress || '';
    const local = from === '::1' || from.startsWith('127.') || from.startsWith('::ffff:127.');
    if (!local) return from;
    return String(req.headers['x-forwarded-for'] || '').split(',').map((s) => s.trim()).filter(Boolean).at(-1) || from;
  }

  function canAccessSharedClass(auth, shareId) {
    if (auth.role === 'owner') return true;
    if (state.config.sharePolicy === 'owner-only' || !state.config.allowFriendSharedClasses) {
      return { ok: false, status: 403, error: 'Server owner disabled shared drive access' };
    }
    if (auth.fromInvite) {
      // An invite only ever opens its own class, whatever the policy.
      if (auth.shareId !== shareId) {
        return { ok: false, status: 403, error: 'Token only grants access to its own shared class' };
      }
      if (state.config.sharePolicy === 'shared-classes' && allowedShareIds && !allowedShareIds.has(shareId)) {
        return { ok: false, status: 403, error: 'This shared class is no longer hosted on this drive' };
      }
      return true;
    }
    if (auth.userId) {
      const cls = state.classes[shareId];
      if (!cls) return { ok: false, status: 403, error: 'This shared class requires an invite code or approval' };
      if (cls.ownerId === auth.userId || (Array.isArray(cls.members) && cls.members.includes(auth.userId))) {
        return true;
      }
      return { ok: false, status: 403, error: 'Join this class with an invite code or request approval from the owner' };
    }
    return { ok: false, status: 403, error: 'Access denied' };
  }

  function authorize(req, target) {
    const auth = String(req.headers.authorization || '');
    const bearer = auth.startsWith('Bearer ') ? auth.slice(7).trim() : '';
    if (!bearer) return { ok: false, status: 401, error: 'Missing storage access token' };

    if (state.ownerKey && timingSafeEqualStr(bearer, state.ownerKey)) {
      return { ok: true, role: 'owner', userId: state.claimedBy || 'owner' };
    }

    // A friend signed in with a device key (POST /v1/auth/login). Owner records sign
    // in with the owner key above only, so a rotated or reset owner key stops working.
    const session = bearer.startsWith(SESSION_PREFIX) ? state.sessions[tokenHash(bearer)] : null;
    const matchedUser = session && Date.parse(session.expiresAt) > Date.now() && isFriend(session.userId)
      ? state.users[session.userId]
      : null;
    if (matchedUser) {
      if (target.kind === 'owner') return { ok: false, status: 403, error: 'Server owner key required' };
      if (target.kind === 'personal') {
        if (!state.config.allowFriendPersonalBackups) {
          return { ok: false, status: 403, error: 'Personal backups on this server are restricted to the owner' };
        }
        if (target.scope !== String(matchedUser.userId).toLowerCase()) {
          return { ok: false, status: 403, error: 'Cannot access another user’s personal backups' };
        }
        return { ok: true, role: matchedUser.role || 'member', userId: matchedUser.userId, user: matchedUser };
      }
      if (target.kind === 'shared') {
        const check = canAccessSharedClass({ role: matchedUser.role, userId: matchedUser.userId }, target.shareId);
        if (check !== true) return check;
      }
      return { ok: true, role: matchedUser.role || 'member', userId: matchedUser.userId, user: matchedUser };
    }

    if (target.kind === 'owner') return { ok: false, status: 403, error: 'Server owner key required' };
    if (target.kind === 'user') return { ok: false, status: 401, error: 'Sign in again: this session ended, or you’re no longer friends with the owner.' };
    if (target.kind === 'personal') return { ok: false, status: 403, error: 'Personal backups require the owner key' };

    if (target.kind === 'health') {
      const parsed = verifyClassToken(state.secret, bearer);
      const stillIn = !parsed?.uid || (isFriend(parsed.uid) && state.classes[parsed.shareId]?.members?.includes(parsed.uid));
      if (parsed && stillIn && state.config.sharePolicy !== 'owner-only') return { ok: true, role: 'classmate', shareId: parsed.shareId };
      return { ok: false, status: 403, error: 'Invalid storage key' };
    }

    const claims = verifyClassToken(state.secret, bearer);
    if (!claims) return { ok: false, status: 403, error: 'Invalid or expired class share token' };
    // A friend's join: only while they're the owner's friend and in the class.
    if (claims.uid && (!isFriend(claims.uid) || !state.classes[claims.shareId]?.members?.includes(claims.uid))) {
      return { ok: false, status: 403, error: 'You’re no longer in this class. Ask the owner to add you again.' };
    }
    const check = canAccessSharedClass({ role: 'classmate', fromInvite: true, shareId: claims.shareId }, target.shareId);
    if (check !== true) return check;
    // Invite holders have no account here: who they are is their writer key, or for
    // an app without one, the invite itself.
    const hash = (value) => crypto.createHash('sha256').update(value).digest('base64url');
    const writerHashes = String(req.headers['x-tnt-writer'] || '')
      .split(',')
      .slice(0, 5)
      .filter((key) => key.length >= 16 && key.length <= 256)
      .map(hash);
    return { ok: true, role: 'classmate', shareId: claims.shareId, tokenHash: hash(bearer), writerHash: writerHashes[0] || '', writerHashes };
  }

  // Who wrote a shared lecture, kept with it on the server so only they (or the
  // server owner) can change or remove it later.
  function writerOf(auth) {
    if (auth.role === 'owner') return 'owner';
    if (auth.userId) return `user:${auth.userId}`;
    if (auth.writerHash) return `writer:${auth.writerHash}`;
    return `invite:${auth.tokenHash}`;
  }

  function mayChangeLecture(existing, auth) {
    if (auth.role === 'owner' || !existing) return true;
    if (existing.writer) {
      return existing.writer === writerOf(auth) || (auth.writerHashes || []).some((h) => existing.writer === `writer:${h}`);
    }
    // Saved before writers were recorded: only its registered author (ids were
    // lowercased since, so an older author id may not be).
    return Boolean(auth.userId && existing.authorId && String(existing.authorId).toLowerCase() === auth.userId);
  }

  const publicLecture = ({ writer, ...meta }) => meta;

  function sanitizeUser(u) {
    if (!u) return null;
    return {
      userId: u.userId,
      displayName: u.displayName,
      role: u.role || 'member',
    };
  }

  // The certificate to pin for the address in effectiveOrigin(): this server's own,
  // when it made it itself (`tlsTrusted`: one from an authority, which needs no pin).
  const originPin = (req) => (req.socket.encrypted && !options.tlsTrusted ? fingerprint : '');

  function effectiveOrigin(req) {
    if (publicUrl) return publicUrl;
    const host = req.headers.host;
    if (host) return `${req.socket.encrypted ? 'https' : 'http'}://${host}`;
    const port = server.address()?.port || 47832;
    return suggestServerUrl(port);
  }

  async function handle(req, res) {
    try {
      const url = new URL(req.url || '/', 'http://localhost');
      const parts = url.pathname.split('/').filter(Boolean);

      // Plain http turned away: keys and lectures only go over https here.
      if (httpsOnly && !req.socket.encrypted) {
        return sendJson(res, 426, {
          error: 'This server only takes secure (https) connections.',
          https: true,
          fingerprint,
        });
      }

      // --- Server discovery, claiming, and owner rule configuration ---
      if (parts[0] === 'v1' && parts[1] === 'server') {
        if (parts[2] === 'status' && req.method === 'GET') {
          return sendJson(res, 200, {
            ok: true,
            claimed: Boolean(state.claimedBy),
            serverName: state.config.serverName,
            sharePolicy: state.config.sharePolicy,
            // Whether it answers https, and its certificate (only a hint when asked over http).
            tls: Boolean(tlsOptions),
            fingerprint,
            allowFriendSharedClasses: state.config.allowFriendSharedClasses,
            allowFriendPersonalBackups: state.config.allowFriendPersonalBackups,
            maxStoragePerFriendBytes: state.config.maxStoragePerFriendBytes,
            requireJoinApproval: state.config.requireJoinApproval,
          });
        }
        if (parts[2] === 'claim' && req.method === 'POST') {
          if (state.claimedBy) return sendJson(res, 409, { error: 'This storage server has already been claimed.' });
          const body = JSON.parse((await readBody(req, MAX_JSON_BYTES)).toString('utf8'));
          const code = String(body?.claimCode || '').trim().toUpperCase();
          if (!state.claimCode || !timingSafeEqualStr(code, state.claimCode)) {
            return sendJson(res, 403, { error: 'Invalid claim code.' });
          }
          const ownerId = idSegment(body.ownerId || crypto.randomUUID(), 'ownerId');
          const ownerName = String(body.ownerName || 'Owner').trim().slice(0, 60) || 'Owner';
          const ownerKey = crypto.randomBytes(24).toString('base64url');
          state.claimedBy = ownerId;
          state.ownerName = ownerName;
          state.ownerKey = ownerKey;
          state.claimCode = '';
          if (body.serverName) state.config.serverName = String(body.serverName).trim().slice(0, 80) || state.config.serverName;
          const ownerUser = {
            userId: ownerId,
            displayName: ownerName,
            role: 'owner',
            createdAt: new Date().toISOString(),
          };
          state.users[ownerId] = ownerUser;
          // Classes left by an owner before a reset go to the new owner.
          for (const cls of Object.values(state.classes)) {
            if (state.users[cls.ownerId]) continue;
            const was = cls.ownerId;
            cls.ownerId = ownerId;
            cls.ownerName = ownerName;
            cls.members = [...new Set([...(cls.members || []).filter((m) => m !== was), ownerId])];
            for (const r of state.joinRequests) if (r.shareId === cls.shareId) r.classOwnerId = ownerId;
            await folder.putClassInfo(cls.shareId, cls).catch(() => {});
          }
          persistStateSync();
          return sendJson(res, 200, { ok: true, ownerKey, user: sanitizeUser(ownerUser), config: state.config });
        }
        if (parts[2] === 'config') {
          const auth = authorize(req, { kind: req.method === 'PUT' ? 'owner' : 'user' });
          if (!auth.ok) return sendJson(res, auth.status, { error: auth.error });
          if (req.method === 'GET') {
            const storage = await getStorageStats();
            // Where the files are on the server's disk is the owner's business.
            if (auth.role !== 'owner') delete storage.rootDir;
            return sendJson(res, 200, {
              config: state.config,
              claimed: Boolean(state.claimedBy),
              role: auth.role,
              storage,
              stats: {
                users: Object.keys(state.users).length,
                classes: Object.keys(state.classes).length,
                friends: Object.values(state.users).filter((u) => u.role === 'member').length,
              },
            });
          }
          if (req.method === 'PUT') {
            const patch = JSON.parse((await readBody(req, MAX_JSON_BYTES)).toString('utf8'));
            if (typeof patch.serverName === 'string' && patch.serverName.trim()) {
              state.config.serverName = patch.serverName.trim().slice(0, 80);
            }
            if (SHARE_POLICIES.includes(patch.sharePolicy)) state.config.sharePolicy = patch.sharePolicy;
            for (const key of ['allowFriendSharedClasses', 'allowFriendPersonalBackups', 'requireJoinApproval']) {
              if (typeof patch[key] === 'boolean') state.config[key] = patch[key];
            }
            if (Number.isFinite(Number(patch.maxStoragePerFriendBytes))) {
              state.config.maxStoragePerFriendBytes = Math.max(0, Math.round(Number(patch.maxStoragePerFriendBytes)));
            }
            if (Number.isFinite(Number(patch.maxServerStorageBytes))) {
              state.config.maxServerStorageBytes = Math.max(0, Math.round(Number(patch.maxServerStorageBytes)));
            }
            persistStateSync();
            return sendJson(res, 200, { ok: true, config: state.config, storage: await getStorageStats() });
          }
        }
        if (parts[2] === 'rotate-key' && req.method === 'POST') {
          const auth = authorize(req, { kind: 'owner' });
          if (!auth.ok) return sendJson(res, auth.status, { error: auth.error });
          const nextKey = crypto.randomBytes(24).toString('base64url');
          state.ownerKey = nextKey;
          if (state.claimedBy && state.users[state.claimedBy]) state.users[state.claimedBy].token = nextKey;
          persistStateSync();
          return sendJson(res, 200, { ok: true, ownerKey: nextKey });
        }
      }

      // --- Health ---
      if (req.method === 'GET' && parts.length === 2 && parts[0] === 'v1' && parts[1] === 'health') {
        const auth = authorize(req, { kind: 'health' });
        if (!auth.ok) return sendJson(res, auth.status, { error: auth.error });
        return sendJson(res, 200, {
          ok: true,
          policy: state.config.sharePolicy,
          role: auth.role,
          serverName: state.config.serverName,
          config: state.config,
          user: sanitizeUser(state.users[auth.userId]),
        });
      }

      // --- The owner's friends, and how they sign in ---
      if (parts[0] === 'v1' && parts[1] === 'server' && parts[2] === 'friends' && req.method === 'PUT') {
        const auth = authorize(req, { kind: 'owner' });
        if (!auth.ok) return sendJson(res, auth.status, { error: auth.error });
        const body = JSON.parse((await readBody(req, MAX_JSON_BYTES)).toString('utf8'));
        const list = Array.isArray(body?.friends) ? body.friends.slice(0, 500) : [];
        const next = {};
        for (const f of list) {
          let userId;
          try {
            userId = idSegment(f?.userId, 'userId');
          } catch {
            continue;
          }
          // The owner, or one already listed (ids are lowercased: a case twin is dropped).
          if (userId === state.claimedBy || next[userId]) continue;
          const keys = (Array.isArray(f.keys) ? f.keys : []).filter(isDeviceKey).slice(0, 10);
          const before = state.users[userId];
          next[userId] = {
            userId,
            displayName: String(f.displayName || '').trim().slice(0, 60) || 'Friend',
            keys,
            role: 'member',
            createdAt: before?.createdAt || new Date().toISOString(),
          };
        }
        // Everyone else (unfriended, or from before) is out, sessions and all. So is
        // the record of an account that owned this server before the one signed in now:
        // it's a friend like any other here.
        const ownerRecord = state.users[state.claimedBy];
        if (ownerRecord?.role === 'owner') next[state.claimedBy] = ownerRecord;
        state.users = next;
        for (const [hash, sess] of Object.entries(state.sessions)) {
          if (!isFriend(sess.userId)) delete state.sessions[hash];
        }
        persistStateSync();
        return sendJson(res, 200, { ok: true, friends: Object.values(next).filter((u) => u.role === 'member').length });
      }

      // Friends sign in over https only, where the certificate says which server this is.
      // (Over http a server's name is whatever the request says, so another server
      // could pass a sign-in on.) Behind a proxy that adds TLS (Cloudflare, Apache), the
      // proxy reaches this server over https too, and --public-url is the address
      // friends use (see publicIdentity).
      if (parts[0] === 'v1' && parts[1] === 'auth' && !(req.socket.encrypted && fingerprint)) {
        return sendJson(res, 403, { error: 'Sign in to this server over https.', https: true });
      }

      if (parts[0] === 'v1' && parts[1] === 'auth' && parts[2] === 'challenge' && req.method === 'POST') {
        const now = Date.now();
        const from = askerAddress(req);
        for (const [nonce, c] of challenges) if (c.expires < now) challenges.delete(nonce);
        // 20 waiting per address; past 1,000 in all, the oldest go. So nobody can
        // use them up and keep everyone else from signing in.
        if ([...challenges.values()].filter((c) => c.from === from).length >= 20) {
          return sendJson(res, 429, { error: 'Too many sign-ins at once. Try again in a minute.' });
        }
        while (challenges.size >= 1000) challenges.delete(challenges.keys().next().value);
        const nonce = crypto.randomBytes(24).toString('base64url');
        // `server` is always the certificate (all an app before `publicUrl` reads, and
        // what a pinned app signs); `publicUrl` is offered as well, if there is one.
        const address = publicIdentity();
        challenges.set(nonce, { expires: now + CHALLENGE_MS, from, address });
        return sendJson(res, 200, address ? { nonce, server: serverIdentity(), publicUrl: address } : { nonce, server: serverIdentity() });
      }

      if (parts[0] === 'v1' && parts[1] === 'auth' && parts[2] === 'login' && req.method === 'POST') {
        const body = JSON.parse((await readBody(req, MAX_JSON_BYTES)).toString('utf8'));
        const nonce = String(body?.nonce || '');
        const challenge = challenges.get(nonce);
        const expires = challenge?.expires;
        challenges.delete(nonce); // one try per challenge
        let userId = '';
        try {
          userId = idSegment(body?.userId, 'userId');
        } catch {
          // Refused below.
        }
        const user = state.users[userId];
        const key = String(body?.publicKey || '');
        // What the device signed: the certificate (apps before `publicUrl` don't say), or
        // the public address this challenge offered.
        const signedFor = typeof body?.server === 'string' && body.server ? body.server : serverIdentity();
        const offered = signedFor === serverIdentity() || (Boolean(challenge?.address) && signedFor === challenge.address);
        const ok = expires > Date.now()
          && offered
          && isFriend(userId)
          && user.keys.includes(key)
          && verifyDevice(key, loginMessage(signedFor, nonce, userId), String(body?.signature || ''));
        if (!ok) return sendJson(res, 403, { error: 'Only the server owner’s friends can sign in here. Ask them to add your TNoteTaker email as a friend.' });
        const token = `${SESSION_PREFIX}${crypto.randomBytes(24).toString('base64url')}`;
        const expiresAt = new Date(Date.now() + SESSION_DAYS * 24 * 60 * 60 * 1000).toISOString();
        for (const [hash, sess] of Object.entries(state.sessions)) {
          if (Date.parse(sess.expiresAt) <= Date.now()) delete state.sessions[hash];
        }
        state.sessions[tokenHash(token)] = { userId, expiresAt };
        persistStateSync();
        return sendJson(res, 200, { ok: true, token, expiresAt, user: sanitizeUser(user) });
      }

      if (parts[0] === 'v1' && parts[1] === 'users' && parts[2] === 'me' && req.method === 'GET') {
        const auth = authorize(req, { kind: 'user' });
        if (!auth.ok) return sendJson(res, auth.status, { error: auth.error });
        const user = state.users[auth.userId];
        if (!user) return sendJson(res, 404, { error: 'User not found' });
        return sendJson(res, 200, { user: sanitizeUser(user), config: state.config });
      }

      // The owner's classes a friend may see: names only, never what's in them, and
      // never hidden ones.
      if (parts[0] === 'v1' && parts[1] === 'classes' && parts[2] === 'directory' && req.method === 'GET') {
        const auth = authorize(req, { kind: 'user' });
        if (!auth.ok) return sendJson(res, auth.status, { error: auth.error });
        const me = auth.userId;
        const visible = Object.values(state.classes)
          .filter((c) => !c.hidden && c.ownerId === state.claimedBy)
          .map((c) => {
            const reqRow = state.joinRequests.find((r) => r.shareId === c.shareId && r.fromId === me);
            return {
              shareId: c.shareId,
              name: c.name,
              color: c.color,
              ownerId: c.ownerId,
              ownerName: c.ownerName,
              alreadyMember: c.ownerId === me || (Array.isArray(c.members) && c.members.includes(me)),
              requestStatus: reqRow?.status || '',
            };
          });
        return sendJson(res, 200, { classes: visible });
      }

      // --- Friend join requests for visible classes ---
      if (parts[0] === 'v1' && parts[1] === 'classes') {
        const auth = authorize(req, { kind: 'user' });
        if (!auth.ok) return sendJson(res, auth.status, { error: auth.error });
        const me = auth.userId;

        if (parts.length === 3 && parts[2] === 'join-requests' && req.method === 'GET') {
          const incoming = state.joinRequests.filter(
            (r) => r.status === 'pending' && (r.classOwnerId === me || auth.role === 'owner'),
          );
          const outgoing = state.joinRequests.filter((r) => r.fromId === me);
          return sendJson(res, 200, { incoming, outgoing });
        }

        if (parts.length === 4 && parts[3] === 'invite' && req.method === 'POST') {
          const shareId = idSegment(parts[2], 'shareId');
          const cls = state.classes[shareId];
          if (!cls) return sendJson(res, 404, { error: 'Shared class not found on this server.' });
          if (auth.role !== 'owner' && cls.ownerId !== me) {
            return sendJson(res, 403, { error: 'Only the class owner can generate a share invite.' });
          }
          const shareToken = createClassToken(state.secret, { shareId: cls.shareId, ownerId: cls.ownerId });
          const invite = encodeClassInvite({
            shareId: cls.shareId,
            name: cls.name,
            color: cls.color,
            ownerId: cls.ownerId,
            ownerName: cls.ownerName,
            storageUrl: effectiveOrigin(req),
            pin: originPin(req),
            shareToken,
          });
          return sendJson(res, 200, { ok: true, shareToken, storageUrl: effectiveOrigin(req), pin: originPin(req), invite });
        }

        if (parts.length === 4 && parts[3] === 'request-join' && req.method === 'POST') {
          const shareId = idSegment(parts[2], 'shareId');
          const cls = state.classes[shareId];
          if (!cls || cls.hidden) {
            return sendJson(res, 403, { error: 'This class is hidden or unavailable. An invite code is required.' });
          }
          if (cls.ownerId !== state.claimedBy || (!isFriend(me) && cls.ownerId !== me)) {
            return sendJson(res, 403, { error: 'Only approved friends can request to join without an invite code.' });
          }
          if (!cls.members) cls.members = [];
          const existing = state.joinRequests.find((r) => r.shareId === shareId && r.fromId === me && r.status === 'pending');
          if (existing) return sendJson(res, 200, { ok: true, status: 'pending', request: existing });

          const myUser = state.users[me];
          const shareToken = createClassToken(state.secret, { shareId, ownerId: cls.ownerId, forUser: me });
          const invite = encodeClassInvite({
            shareId: cls.shareId,
            name: cls.name,
            color: cls.color,
            ownerId: cls.ownerId,
            ownerName: cls.ownerName,
            storageUrl: effectiveOrigin(req),
            pin: originPin(req),
            shareToken,
          });
          if (!state.config.requireJoinApproval) {
            if (!cls.members.includes(me)) cls.members.push(me);
            const approvedReq = {
              id: crypto.randomUUID(),
              shareId,
              className: cls.name,
              classOwnerId: cls.ownerId,
              fromId: me,
              fromName: myUser?.displayName || 'Friend',
              status: 'approved',
              invite,
              createdAt: new Date().toISOString(),
              updatedAt: new Date().toISOString(),
            };
            state.joinRequests.push(approvedReq);
            persistStateSync();
            return sendJson(res, 200, { ok: true, status: 'approved', invite, request: approvedReq });
          }
          const reqEntry = {
            id: crypto.randomUUID(),
            shareId,
            className: cls.name,
            classOwnerId: cls.ownerId,
            fromId: me,
            fromName: myUser?.displayName || 'Friend',
            status: 'pending',
            invite: '',
            createdAt: new Date().toISOString(),
            updatedAt: new Date().toISOString(),
          };
          state.joinRequests.push(reqEntry);
          persistStateSync();
          return sendJson(res, 200, { ok: true, status: 'pending', request: reqEntry });
        }

        if (parts.length === 5 && parts[2] === 'join-requests' && parts[4] === 'respond' && req.method === 'POST') {
          const reqId = idSegment(parts[3], 'request id');
          const body = JSON.parse((await readBody(req, MAX_JSON_BYTES)).toString('utf8'));
          const reqEntry = state.joinRequests.find((r) => r.id === reqId);
          if (!reqEntry) return sendJson(res, 404, { error: 'Join request not found' });
          if (reqEntry.classOwnerId !== me && auth.role !== 'owner') {
            return sendJson(res, 403, { error: 'Only the class owner can approve or decline join requests' });
          }
          const cls = state.classes[reqEntry.shareId];
          if (body.action === 'approve' && cls) {
            cls.members = [...new Set([...(cls.members || []), reqEntry.fromId])];
            const shareToken = createClassToken(state.secret, { shareId: cls.shareId, ownerId: cls.ownerId, forUser: reqEntry.fromId });
            reqEntry.status = 'approved';
            reqEntry.invite = encodeClassInvite({
              shareId: cls.shareId,
              name: cls.name,
              color: cls.color,
              ownerId: cls.ownerId,
              ownerName: cls.ownerName,
              storageUrl: effectiveOrigin(req),
              pin: originPin(req),
              shareToken,
            });
            reqEntry.updatedAt = new Date().toISOString();
          } else {
            reqEntry.status = 'declined';
            reqEntry.updatedAt = new Date().toISOString();
          }
          persistStateSync();
          return sendJson(res, 200, { ok: true, request: reqEntry });
        }

        if (parts.length === 4 && parts[2] === 'join-requests' && req.method === 'DELETE') {
          const reqId = idSegment(parts[3], 'request id');
          state.joinRequests = state.joinRequests.filter((r) => !(r.id === reqId && (r.fromId === me || r.classOwnerId === me || auth.role === 'owner')));
          persistStateSync();
          return sendJson(res, 200, { ok: true });
        }
      }

      // --- Shared class storage ---
      if (parts[0] === 'v1' && parts[1] === 'shared' && parts.length >= 4) {
        const shareId = idSegment(parts[2], 'shareId');
        const auth = authorize(req, { kind: 'shared', shareId });
        if (!auth.ok) return sendJson(res, auth.status, { error: auth.error });

        if (parts.length === 4 && parts[3] === 'class') {
          if (req.method === 'GET') {
            const info = (await folder.getClassInfo(shareId)) || state.classes[shareId];
            if (!info) return sendJson(res, 404, { error: 'Shared class not found' });
            return sendJson(res, 200, info);
          }
          if (req.method === 'PUT') {
            const info = JSON.parse((await readBody(req, MAX_JSON_BYTES)).toString('utf8'));
            const prev = state.classes[shareId];
            if (auth.role !== 'owner' && (!prev || prev.ownerId !== auth.userId)) {
              return sendJson(res, 403, { error: 'Only the server or class owner can create or update shared classes.' });
            }
            const ownerId = prev?.ownerId || (typeof info.ownerId === 'string' && info.ownerId.trim()) || auth.userId || state.claimedBy || 'owner';
            // Only the fields a class has, so server-state.json can't be stuffed.
            const merged = {
              ...(prev || {}),
              name: String(info.name ?? prev?.name ?? '').trim().slice(0, 80) || 'Shared Class',
              color: String(info.color ?? prev?.color ?? 'clay').slice(0, 20),
              ownerName: String(info.ownerName ?? prev?.ownerName ?? '').trim().slice(0, 80),
              shareId,
              ownerId,
              hidden: Boolean(info.hidden),
              members: [...new Set([...(prev?.members || []), ownerId, ...(auth.userId ? [auth.userId] : [])])],
              updatedAt: new Date().toISOString(),
            };
            state.classes[shareId] = merged;
            persistStateSync();
            await folder.putClassInfo(shareId, merged);
            return sendJson(res, 200, merged);
          }
        }

        if (parts.length === 4 && parts[3] === 'lectures' && req.method === 'GET') {
          const lectures = await folder.listSharedLectures(shareId);
          return sendJson(res, 200, { lectures: lectures.map(publicLecture) });
        }

        if (parts.length === 5 && parts[3] === 'lectures') {
          const id = idSegment(parts[4], 'lecture id');
          const existing = await readJsonIfExists(path.join(folder.root, 'shared', shareId, 'lectures', `${id}.json`));
          if (!mayChangeLecture(existing, auth)) {
            return sendJson(res, 403, { error: 'You can only update or remove your own recordings in this shared class.' });
          }
          if (req.method === 'PUT') {
            const meta = JSON.parse((await readBody(req, MAX_JSON_BYTES)).toString('utf8'));
            if (!meta || typeof meta !== 'object' || Array.isArray(meta)) return sendJson(res, 400, { error: 'Bad lecture' });
            if (auth.role !== 'owner' && auth.userId) meta.authorId = auth.userId;
            meta.id = id;
            // Who may change it from now on: kept when the owner edits someone's
            // lecture; otherwise it's the writer now (an older key moves to the newest).
            meta.writer = auth.role === 'owner' ? existing?.writer || writerOf(auth) : writerOf(auth);
            await folder.putSharedLecture(shareId, id, meta);
            return sendJson(res, 200, { ok: true });
          }
          if (req.method === 'DELETE') {
            await folder.deleteSharedLecture(shareId, id);
            return sendJson(res, 200, { ok: true });
          }
        }

        if (parts.length === 6 && parts[3] === 'lectures' && parts[5] === 'body') {
          const id = idSegment(parts[4], 'lecture id');
          if (req.method === 'GET') {
            const buf = await folder.getSharedLectureBody(shareId, id);
            if (!buf) return sendJson(res, 404, { error: 'Lecture body not found' });
            res.writeHead(200, { 'Content-Type': 'application/octet-stream', 'Content-Length': buf.length });
            return res.end(buf);
          }
          if (req.method === 'PUT') {
            const existing = await readJsonIfExists(path.join(folder.root, 'shared', shareId, 'lectures', `${id}.json`));
            if (!mayChangeLecture(existing, auth)) {
              return sendJson(res, 403, { error: 'You can only upload your own recordings in this shared class.' });
            }
            const buf = await readBody(req, MAX_BODY_BYTES);
            const targetFile = path.join(folder.root, 'shared', shareId, 'lectures', `${id}.br`);
            const quota = await checkTotalQuota(targetFile, buf.length);
            if (!quota.ok) return sendJson(res, 413, { error: quota.error });
            await atomicWrite(targetFile, buf);
            return sendJson(res, 200, { ok: true, size: buf.length });
          }
        }
      }

      // --- Personal backups (owner always allowed; friends gated by allowFriendPersonalBackups & quota) ---
      if (parts[0] === 'v1' && parts[1] === 'personal' && parts.length >= 4) {
        const scope = idSegment(parts[2], 'scope');
        const auth = authorize(req, { kind: 'personal', scope });
        if (!auth.ok) return sendJson(res, auth.status, { error: auth.error });

        if (parts.length === 4 && parts[3] === 'lectures' && req.method === 'GET') {
          const lectures = await folder.listPersonalLectures(scope);
          return sendJson(res, 200, { lectures });
        }
        if (parts.length === 5 && parts[3] === 'lectures') {
          const id = idSegment(parts[4], 'lecture id');
          if (req.method === 'PUT') {
            const meta = JSON.parse((await readBody(req, MAX_JSON_BYTES)).toString('utf8'));
            await folder.putPersonalLecture(scope, id, meta);
            return sendJson(res, 200, { ok: true });
          }
          if (req.method === 'DELETE') {
            await folder.deletePersonalLecture(scope, id);
            return sendJson(res, 200, { ok: true });
          }
        }
        if (parts.length === 6 && parts[3] === 'lectures' && parts[5] === 'body') {
          const id = idSegment(parts[4], 'lecture id');
          if (req.method === 'GET') {
            const buf = await folder.getPersonalLectureBody(scope, id);
            if (!buf) return sendJson(res, 404, { error: 'Lecture body not found' });
            res.writeHead(200, { 'Content-Type': 'application/octet-stream', 'Content-Length': buf.length });
            return res.end(buf);
          }
          if (req.method === 'PUT') {
            const buf = await readBody(req, MAX_BODY_BYTES);
            const targetFile = path.join(folder.root, 'personal', scope, 'lectures', `${id}.br`);
            const quota = await checkTotalQuota(targetFile, buf.length);
            if (!quota.ok) return sendJson(res, 413, { error: quota.error });
            if (auth.role !== 'owner' && state.config.maxStoragePerFriendBytes > 0) {
              const prev = (await fs.promises.stat(targetFile).catch(() => null))?.size || 0;
              const used = await folderBytes(path.join(folder.root, 'personal', scope));
              if (used + Math.max(0, buf.length - prev) > state.config.maxStoragePerFriendBytes) {
                return sendJson(res, 413, { error: 'Friend personal backup quota exceeded on this server.' });
              }
            }
            await atomicWrite(targetFile, buf);
            return sendJson(res, 200, { ok: true, size: buf.length });
          }
        }
      }

      return sendJson(res, 404, { error: 'Not found' });
    } catch (err) {
      return sendJson(res, err.status || 400, { error: err.message || 'Bad request' });
    }
  }

  // One port for both: a connection that opens with a TLS handshake (first byte
  // 0x16) goes to the https server, anything else to the http one.
  const plain = http.createServer(handle);
  const secure = tlsOptions ? https.createServer(tlsOptions, handle) : null;
  const server = secure
    ? net.createServer((socket) => {
      socket.setTimeout(30_000, () => socket.destroy());
      socket.once('data', (first) => {
        socket.setTimeout(0);
        socket.pause();
        socket.unshift(first);
        (first[0] === 0x16 ? secure : plain).emit('connection', socket);
        process.nextTick(() => socket.resume());
      });
      socket.on('error', () => {});
    })
    : plain;

  return {
    state: () => state,
    // Hands the server to a new owner: the old owner's key and record go, and a new
    // signing secret means every class invite made before the reset stops working.
    resetClaim() {
      // The old owner's friends go too: the new owner's app sends its own.
      state.users = {};
      state.sessions = {};
      state.claimedBy = '';
      state.ownerKey = '';
      state.secret = crypto.randomBytes(24).toString('base64url');
      state.claimCode = makeClaimCode();
      persistStateSync();
      return state.claimCode;
    },
    updateConfig(next) {
      if (next.rootDir && next.rootDir !== rootDir) {
        rootDir = path.resolve(String(next.rootDir));
        folder = createFolderStore(rootDir);
        state = loadInitialState();
      }
      // The signed-in account owns the server now. Its classes are the ones a friend
      // sees; another account's classes stay that account's (hidden until it signs in
      // here again). Only a stand-in id from before anyone signed in (`adoptFrom`)
      // hands its classes over.
      if (typeof next.claimedBy === 'string' && next.claimedBy) {
        const owner = next.claimedBy.toLowerCase();
        const standIns = new Set((Array.isArray(next.adoptFrom) ? next.adoptFrom : [])
          .map((v) => String(v || '').toLowerCase())
          .filter((v) => v && v !== owner));
        const before = state.claimedBy;
        state.claimedBy = owner;
        const named = typeof next.ownerName === 'string' && next.ownerName.trim();
        if (named) state.ownerName = named.slice(0, 60);
        if (before && before !== owner && !standIns.has(before)) {
          if (!named) state.ownerName = 'Owner'; // (not the last account's name)
          // Another account owned it: its friends aren't this one's. They're out, sessions
          // and all, until this account's app sends its own friends.
          for (const [id, u] of Object.entries(state.users)) if (u?.role === 'member') delete state.users[id];
          state.sessions = {};
        }
        // (As when a server is claimed after a reset.)
        for (const [shareId, cls] of Object.entries(state.classes || {})) {
          const was = String(cls?.ownerId || '').toLowerCase();
          if (!standIns.has(was)) continue;
          cls.ownerId = owner;
          cls.members = [...new Set([...(cls.members || []).filter((m) => m !== was), owner])];
          for (const r of state.joinRequests) if (r.shareId === shareId) r.classOwnerId = owner;
          folder.putClassInfo(shareId, cls).catch(() => {});
        }
        for (const id of standIns) {
          if (state.users[id]?.role === 'owner') delete state.users[id];
        }
        if (state.users[owner]?.role !== 'owner') {
          // (A friend here before: as the owner it signs in with the owner key, not as a friend.)
          state.users[owner] = {
            userId: owner,
            displayName: state.ownerName || 'Owner',
            role: 'owner',
            createdAt: state.users[owner]?.createdAt || new Date().toISOString(),
          };
          for (const [hash, sess] of Object.entries(state.sessions)) {
            if (sess?.userId === owner) delete state.sessions[hash];
          }
        } else if (state.ownerName) {
          state.users[owner].displayName = state.ownerName;
        }
      }
      if (typeof next.ownerKey === 'string' && next.ownerKey) state.ownerKey = next.ownerKey;
      if (typeof next.secret === 'string' && next.secret) state.secret = next.secret;
      if (SHARE_POLICIES.includes(next.sharePolicy)) state.config.sharePolicy = next.sharePolicy;
      if (next.allowedShareIds !== undefined) {
        allowedShareIds = next.allowedShareIds ? new Set(next.allowedShareIds) : null;
      }
      if (typeof next.publicUrl === 'string') publicUrl = next.publicUrl.replace(/\/+$/, '');
      persistStateSync();
    },
    listen(port = 47832, host = '0.0.0.0') {
      return new Promise((resolve, reject) => {
        server.once('error', reject);
        server.listen(port, host, () => {
          server.removeListener('error', reject);
          resolve(server.address());
        });
      });
    },
    close() {
      return new Promise((resolve) => {
        plain.closeIdleConnections?.();
        secure?.closeIdleConnections?.();
        server.close(() => resolve());
      });
    },
    address() {
      return server.address();
    },
    // The certificate's SHA-256 (tls.js fingerprintOf), or '' without https.
    fingerprint: () => fingerprint,
  };
}

// Suggest a LAN-reachable URL for classmates on the same Wi-Fi / Tailscale / VPN.
function suggestServerUrl(port) {
  const nets = os.networkInterfaces();
  let fallback = '';
  for (const list of Object.values(nets)) {
    for (const info of list || []) {
      if (info.family !== 'IPv4' || info.internal) continue;
      if (info.address.startsWith('100.')) return `http://${info.address}:${port}`; // Tailscale IP first
      if (!fallback) fallback = `http://${info.address}:${port}`;
    }
  }
  return fallback || `http://127.0.0.1:${port}`;
}

function createStorageBackend(prefs = {}) {
  if (prefs.storageMode === 'folder' && prefs.storageFolder) {
    return createFolderStore(prefs.storageFolder);
  }
  if (prefs.storageMode === 'remote' && prefs.storageUrl) {
    return createRemoteStore(prefs.storageUrl, { token: prefs.storageKey || '', pin: prefs.storagePin || '' });
  }
  return null;
}

module.exports = {
  INVITE_PREFIX,
  CLAIM_PREFIX,
  SHARE_POLICIES,
  safeSegment,
  createClassToken,
  verifyClassToken,
  encodeClassInvite,
  decodeClassInvite,
  encodeClaimLink,
  decodeClaimLink,
  makeDeviceKey,
  isDeviceKey,
  urlIdentity,
  signWithDevice,
  verifyDevice,
  probeCertificate,
  createFolderStore,
  createRemoteStore,
  createStorageServer,
  createStorageBackend,
  suggestServerUrl,
};
