'use strict';

// Long-term storage backends (NAS/mounted folder, WebDAV, and TNoteTaker's own
// remote HTTP storage host) plus signed class-sharing invites and access policy.

const crypto = require('node:crypto');
const fs = require('node:fs');
const http = require('node:http');
const os = require('node:os');
const path = require('node:path');

const INVITE_PREFIX = 'tnt-class:';
const FRIEND_PREFIX = 'tnt-friend:';
const TOKEN_PREFIX = 'tnt-tok:';
const USER_TOKEN_PREFIX = 'tnt-usr:';
const SHARE_POLICIES = ['owner-only', 'shared-classes', 'anyone-with-key'];
const MAX_JSON_BYTES = 1024 * 1024;
const MAX_BODY_BYTES = 64 * 1024 * 1024;

function makeFriendCode() {
  const bytes = crypto.randomBytes(4).toString('hex').toUpperCase();
  return `FR-${bytes.slice(0, 4)}-${bytes.slice(4, 8)}`;
}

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
function createClassToken(secret, { shareId, ownerId = '', issuedAt = Date.now() }) {
  if (!secret) throw new Error('Storage server secret is required to mint a class token');
  const payload = b64uEncode(JSON.stringify({ shareId: idSegment(shareId, 'shareId'), ownerId, iat: issuedAt }));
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
  };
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
  return {
    v: 1,
    shareId: parsed.shareId,
    name: String(parsed.name || '').trim().slice(0, 80) || 'Shared Class',
    color: String(parsed.color || 'clay'),
    ownerId: String(parsed.ownerId || ''),
    ownerName: String(parsed.ownerName || '').trim().slice(0, 80),
    storageUrl: String(parsed.storageUrl || '').trim().replace(/\/+$/, ''),
    shareToken: String(parsed.shareToken || '').trim(),
  };
}

function encodeFriendCard(card) {
  const clean = {
    v: 1,
    storageUrl: String(card.storageUrl || '').trim().replace(/\/+$/, ''),
    userId: String(card.userId || '').trim(),
    displayName: String(card.displayName || '').trim().slice(0, 60),
    friendCode: String(card.friendCode || '').trim().toUpperCase(),
  };
  return `${FRIEND_PREFIX}${b64uEncode(JSON.stringify(clean))}`;
}

function decodeFriendCard(raw) {
  const text = String(raw || '').trim();
  if (!text) return null;
  if (!text.startsWith(FRIEND_PREFIX) && !text.startsWith('{')) {
    // Allow pasting just a raw friend code like FR-1A2B-3C4D.
    return { v: 1, storageUrl: '', userId: '', displayName: '', friendCode: text.toUpperCase() };
  }
  try {
    const parsed = JSON.parse(
      text.startsWith(FRIEND_PREFIX) ? b64uDecode(text.slice(FRIEND_PREFIX.length)).toString('utf8') : text,
    );
    if (!parsed || typeof parsed !== 'object') return null;
    return {
      v: 1,
      storageUrl: String(parsed.storageUrl || '').trim().replace(/\/+$/, ''),
      userId: String(parsed.userId || '').trim(),
      displayName: String(parsed.displayName || '').trim().slice(0, 60),
      friendCode: String(parsed.friendCode || '').trim().toUpperCase(),
    };
  } catch {
    return null;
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

// Remote HTTP client speaking TNoteTaker's Storage Server API (/v1/...).
// How long a request may take before it's given up: a server that's off or
// unreachable shouldn't hold up anything waiting on it.
const REQUEST_TIMEOUT = 20_000;
const BODY_TIMEOUT = 5 * 60_000;

// `writerKey` is the app's own secret for its lectures in classes joined by invite:
// one invite is often shared by a whole class, so the invite alone can't say whose
// lecture is whose. The server keeps only a hash of it. It may be a list, newest
// first: an older key still opens lectures sent with it (and moves them to the newest).
function createRemoteStore(baseUrl, { token = '', writerKey = '', onFetch = globalThis.fetch } = {}) {
  const writerKeys = (Array.isArray(writerKey) ? writerKey : [writerKey]).filter(Boolean).slice(0, 5);
  const origin = String(baseUrl || '').trim().replace(/\/+$/, '');
  if (!origin) throw new Error('Remote storage URL is required');
  if (typeof onFetch !== 'function') throw new Error('fetch is unavailable in this runtime');

  async function request(method, pathname, { json, buffer, headers = {}, tokenOverride } = {}) {
    const authToken = tokenOverride ?? token;
    const reqHeaders = { ...headers };
    if (authToken) reqHeaders.Authorization = `Bearer ${authToken}`;
    // Only with changes: reading needs no writer key.
    if (writerKeys.length && method !== 'GET') reqHeaders['X-TNT-Writer'] = writerKeys.join(',');
    let body;
    if (json !== undefined) {
      reqHeaders['Content-Type'] = 'application/json';
      body = JSON.stringify(json);
    } else if (buffer !== undefined) {
      reqHeaders['Content-Type'] = 'application/octet-stream';
      body = buffer;
    }
    const timeout = buffer !== undefined || pathname.endsWith('/body') ? BODY_TIMEOUT : REQUEST_TIMEOUT;
    const res = await onFetch(`${origin}${pathname}`, { method, headers: reqHeaders, body, signal: AbortSignal.timeout(timeout) });
    if (res.status === 404) return null;
    if (!res.ok) {
      let message = `${method} ${pathname} failed (${res.status})`;
      try {
        const errJson = await res.json();
        if (errJson?.error) message = errJson.error;
      } catch {
        // Ignore parse error on non-JSON error responses.
      }
      const err = new Error(message);
      err.status = res.status;
      throw err;
    }
    const ct = res.headers.get('content-type') || '';
    if (ct.includes('application/json')) return res.json();
    return Buffer.from(await res.arrayBuffer());
  }

  return {
    kind: 'remote',
    origin,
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

    async registerUser({ userId, displayName }, tokenOverride) {
      return request('POST', '/v1/users/register', { json: { userId, displayName }, tokenOverride });
    },

    async getMe(tokenOverride) {
      return request('GET', '/v1/users/me', { tokenOverride });
    },

    async listFriends(tokenOverride) {
      return request('GET', '/v1/friends', { tokenOverride });
    },

    async requestFriend(target, tokenOverride) {
      return request('POST', '/v1/friends/request', { json: target, tokenOverride });
    },

    async respondFriend(id, action, tokenOverride) {
      return request('POST', `/v1/friends/${safeSegment(id, 'friend request')}/respond`, {
        json: { action },
        tokenOverride,
      });
    },

    async removeFriend(id, tokenOverride) {
      return request('DELETE', `/v1/friends/${safeSegment(id, 'friend id')}`, { tokenOverride });
    },

    async getFriendClasses(friendId, tokenOverride) {
      return request('GET', `/v1/friends/${safeSegment(friendId, 'friend id')}/classes`, { tokenOverride });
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
    allowFriendRegistration: options.allowFriendRegistration !== false,
    allowFriendSharedClasses: options.allowFriendSharedClasses !== false,
    allowFriendPersonalBackups: Boolean(options.allowFriendPersonalBackups),
    maxStoragePerFriendBytes: Math.max(0, Number(options.maxStoragePerFriendBytes) || 0),
    maxServerStorageBytes: Math.max(0, Number(options.maxServerStorageBytes) || 0),
    requireJoinApproval: options.requireJoinApproval !== false,
    requireFriendApproval: options.requireFriendApproval !== false,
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
function createStorageServer(options = {}) {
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
      friendships: Array.isArray(saved?.friendships) ? saved.friendships : [],
      classes: saved?.classes && typeof saved.classes === 'object' ? saved.classes : {},
      joinRequests: Array.isArray(saved?.joinRequests) ? saved.joinRequests : [],
    };
    if (SHARE_POLICIES.includes(options.sharePolicy)) state.config.sharePolicy = options.sharePolicy;
    lowercaseIds(state);
    // Ensure pre-claimed owner has a user record so friend requests with owner work cleanly.
    if (state.claimedBy && !state.users[state.claimedBy]) {
      state.users[state.claimedBy] = {
        userId: state.claimedBy,
        displayName: state.ownerName || 'Owner',
        friendCode: makeFriendCode(),
        token: state.ownerKey,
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
    st.friendships = st.friendships
      .map((f) => ({ ...f, fromId: lower(f.fromId), toId: lower(f.toId) }))
      .filter((f) => users[f.fromId] && users[f.toId]);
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

  function areFriends(a, b) {
    if (!a || !b || a === b) return false;
    return state.friendships.some(
      (f) => f.status === 'approved' && ((f.fromId === a && f.toId === b) || (f.fromId === b && f.toId === a)),
    );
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

    // Owner records sign in with the owner key above only, so a rotated or reset
    // owner key stops working everywhere.
    const matchedUser = Object.values(state.users).find(
      (u) => u.role !== 'owner' && u.token && timingSafeEqualStr(bearer, u.token),
    );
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
    if (target.kind === 'user') return { ok: false, status: 403, error: 'Registered user token required' };
    if (target.kind === 'personal') return { ok: false, status: 403, error: 'Personal backups require the owner key' };

    if (target.kind === 'health') {
      const parsed = verifyClassToken(state.secret, bearer);
      if (parsed && state.config.sharePolicy !== 'owner-only') return { ok: true, role: 'classmate', shareId: parsed.shareId };
      return { ok: false, status: 403, error: 'Invalid storage key' };
    }

    const claims = verifyClassToken(state.secret, bearer);
    if (!claims) return { ok: false, status: 403, error: 'Invalid or expired class share token' };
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
      friendCode: u.friendCode,
      role: u.role || 'member',
    };
  }

  function effectiveOrigin(req) {
    if (publicUrl) return publicUrl;
    const host = req.headers.host;
    if (host) return `http://${host}`;
    const port = server.address()?.port || 47832;
    return suggestServerUrl(port);
  }

  const server = http.createServer(async (req, res) => {
    try {
      const url = new URL(req.url || '/', 'http://localhost');
      const parts = url.pathname.split('/').filter(Boolean);

      // --- Server discovery, claiming, and owner rule configuration ---
      if (parts[0] === 'v1' && parts[1] === 'server') {
        if (parts[2] === 'status' && req.method === 'GET') {
          return sendJson(res, 200, {
            ok: true,
            claimed: Boolean(state.claimedBy),
            serverName: state.config.serverName,
            sharePolicy: state.config.sharePolicy,
            allowFriendRegistration: state.config.allowFriendRegistration,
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
            friendCode: makeFriendCode(),
            token: ownerKey,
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
                friendships: state.friendships.filter((f) => f.status === 'approved').length,
              },
            });
          }
          if (req.method === 'PUT') {
            const patch = JSON.parse((await readBody(req, MAX_JSON_BYTES)).toString('utf8'));
            if (typeof patch.serverName === 'string' && patch.serverName.trim()) {
              state.config.serverName = patch.serverName.trim().slice(0, 80);
            }
            if (SHARE_POLICIES.includes(patch.sharePolicy)) state.config.sharePolicy = patch.sharePolicy;
            for (const key of [
              'allowFriendRegistration',
              'allowFriendSharedClasses',
              'allowFriendPersonalBackups',
              'requireJoinApproval',
              'requireFriendApproval',
            ]) {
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

      // --- Users & identity on this server ---
      if (parts[0] === 'v1' && parts[1] === 'users') {
        if (parts[2] === 'register' && req.method === 'POST') {
          if (!state.claimedBy) return sendJson(res, 409, { error: 'Server must be claimed before users register.' });
          const auth = authorize(req, { kind: 'health' });
          const body = JSON.parse((await readBody(req, MAX_JSON_BYTES)).toString('utf8'));
          if (!auth.ok && !state.config.allowFriendRegistration) {
            return sendJson(res, 403, { error: 'The server owner has disabled new friend registrations.' });
          }
          const userId = idSegment(body.userId || crypto.randomUUID(), 'userId');
          const displayName = String(body.displayName || '').trim().slice(0, 60) || 'Student';
          let existing = state.users[userId];
          if (existing) {
            if (!auth.ok || (auth.userId !== userId && auth.role !== 'owner')) {
              return sendJson(res, 403, { error: 'User account already exists; use your saved token.' });
            }
            existing.displayName = displayName;
            persistStateSync();
            return sendJson(res, 200, { ok: true, token: existing.token, user: sanitizeUser(existing) });
          }
          // An id that was someone's here before (the owner before a reset, say) still
          // owns their classes and backups, so it can't be signed up for again.
          const ownsClasses = Object.values(state.classes).some((c) => c.ownerId === userId);
          if (ownsClasses || fs.existsSync(path.join(folder.root, 'personal', userId))) {
            return sendJson(res, 403, { error: 'That account was used on this server before and can’t be registered again.' });
          }
          const user = {
            userId,
            displayName,
            friendCode: makeFriendCode(),
            token: `${USER_TOKEN_PREFIX}${crypto.randomBytes(24).toString('base64url')}`,
            role: 'member',
            createdAt: new Date().toISOString(),
          };
          state.users[userId] = user;
          persistStateSync();
          return sendJson(res, 200, { ok: true, token: user.token, user: sanitizeUser(user) });
        }
        if (parts[2] === 'me' && req.method === 'GET') {
          const auth = authorize(req, { kind: 'user' });
          if (!auth.ok) return sendJson(res, auth.status, { error: auth.error });
          const user = state.users[auth.userId];
          if (!user) return sendJson(res, 404, { error: 'User not registered' });
          return sendJson(res, 200, { user: sanitizeUser(user), config: state.config });
        }
      }

      // --- Friends, visible class directory, and join requests ---
      if (parts[0] === 'v1' && parts[1] === 'friends') {
        const auth = authorize(req, { kind: 'user' });
        if (!auth.ok) return sendJson(res, auth.status, { error: auth.error });
        const me = auth.userId;

        if (parts.length === 2 && req.method === 'GET') {
          const friends = [];
          const incoming = [];
          const outgoing = [];
          for (const f of state.friendships) {
            if (f.fromId !== me && f.toId !== me) continue;
            const otherId = f.fromId === me ? f.toId : f.fromId;
            const otherUser = state.users[otherId];
            const entry = {
              id: f.id,
              userId: otherId,
              displayName: otherUser?.displayName || (f.fromId === me ? f.toName : f.fromName),
              friendCode: otherUser?.friendCode || '',
              peerServerUrl: f.fromId === me ? (f.toServerUrl || '') : (f.fromServerUrl || ''),
              status: f.status,
              createdAt: f.createdAt,
            };
            if (f.status === 'approved') friends.push(entry);
            else if (f.toId === me) incoming.push(entry);
            else outgoing.push(entry);
          }
          return sendJson(res, 200, { me: sanitizeUser(state.users[me]), friends, incoming, outgoing });
        }

        if (parts.length === 3 && parts[2] === 'request' && req.method === 'POST') {
          const body = JSON.parse((await readBody(req, MAX_JSON_BYTES)).toString('utf8'));
          const code = String(body.friendCode || body.targetFriendCode || '').trim().toUpperCase();
          const targetId = String(body.targetUserId || '').trim().toLowerCase();
          const target = Object.values(state.users).find(
            (u) => (code && u.friendCode === code) || (targetId && u.userId === targetId),
          );
          if (!target) return sendJson(res, 404, { error: 'Friend code or user not found on this server.' });
          if (target.userId === me) return sendJson(res, 400, { error: 'Cannot add yourself as a friend.' });
          const existing = state.friendships.find(
            (f) => (f.fromId === me && f.toId === target.userId) || (f.fromId === target.userId && f.toId === me),
          );
          if (existing) {
            // Mutual request automatically approves.
            if (existing.status === 'pending' && existing.toId === me) {
              existing.status = 'approved';
              existing.updatedAt = new Date().toISOString();
              persistStateSync();
            }
            return sendJson(res, 200, { ok: true, friendship: existing });
          }
          const myUser = state.users[me];
          const fromServerUrl = String(body.fromServerUrl || '').trim().replace(/\/+$/, '');
          const friendship = {
            id: crypto.randomUUID(),
            fromId: me,
            fromName: myUser?.displayName || 'Student',
            fromServerUrl,
            toId: target.userId,
            toName: target.displayName,
            toServerUrl: '',
            status: state.config.requireFriendApproval ? 'pending' : 'approved',
            createdAt: new Date().toISOString(),
            updatedAt: new Date().toISOString(),
          };
          state.friendships.push(friendship);
          persistStateSync();
          return sendJson(res, 200, { ok: true, friendship });
        }

        if (parts.length === 4 && parts[3] === 'respond' && req.method === 'POST') {
          const reqId = idSegment(parts[2], 'friend request');
          const body = JSON.parse((await readBody(req, MAX_JSON_BYTES)).toString('utf8'));
          const f = state.friendships.find((item) => item.id === reqId);
          if (!f) return sendJson(res, 404, { error: 'Friend request not found' });
          if (f.toId !== me) return sendJson(res, 403, { error: 'Only the recipient can respond to this request' });
          if (body.action === 'approve') {
            f.status = 'approved';
            f.updatedAt = new Date().toISOString();
          } else {
            state.friendships = state.friendships.filter((item) => item.id !== reqId);
          }
          persistStateSync();
          return sendJson(res, 200, { ok: true });
        }

        if (parts.length === 3 && req.method === 'DELETE') {
          const targetId = idSegment(parts[2], 'friend id');
          // Only friendships you're part of, found by their id or by the other person's id.
          state.friendships = state.friendships.filter((f) => {
            const mine = f.fromId === me || f.toId === me;
            return !(mine && (f.id === targetId || f.fromId === targetId || f.toId === targetId));
          });
          persistStateSync();
          return sendJson(res, 200, { ok: true });
        }

        // List ONLY non-hidden classes belonging to an approved friend — NEVER contents!
        if (parts.length === 4 && parts[3] === 'classes' && req.method === 'GET') {
          const friendId = idSegment(parts[2], 'friend id');
          if (!areFriends(me, friendId)) {
            return sendJson(res, 403, { error: 'You must be approved friends to see their classes.' });
          }
          const visible = Object.values(state.classes)
            .filter((c) => !c.hidden && (c.ownerId === friendId || (Array.isArray(c.members) && c.members.includes(friendId))))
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
            shareToken,
          });
          return sendJson(res, 200, { ok: true, shareToken, storageUrl: effectiveOrigin(req), invite });
        }

        if (parts.length === 4 && parts[3] === 'request-join' && req.method === 'POST') {
          const shareId = idSegment(parts[2], 'shareId');
          const cls = state.classes[shareId];
          if (!cls || cls.hidden) {
            return sendJson(res, 403, { error: 'This class is hidden or unavailable. An invite code is required.' });
          }
          if (!areFriends(me, cls.ownerId) && cls.ownerId !== me) {
            return sendJson(res, 403, { error: 'Only approved friends can request to join without an invite code.' });
          }
          if (!cls.members) cls.members = [];
          const existing = state.joinRequests.find((r) => r.shareId === shareId && r.fromId === me && r.status === 'pending');
          if (existing) return sendJson(res, 200, { ok: true, status: 'pending', request: existing });

          const myUser = state.users[me];
          const shareToken = createClassToken(state.secret, { shareId, ownerId: cls.ownerId });
          const invite = encodeClassInvite({
            shareId: cls.shareId,
            name: cls.name,
            color: cls.color,
            ownerId: cls.ownerId,
            ownerName: cls.ownerName,
            storageUrl: effectiveOrigin(req),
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
            const shareToken = createClassToken(state.secret, { shareId: cls.shareId, ownerId: cls.ownerId });
            reqEntry.status = 'approved';
            reqEntry.invite = encodeClassInvite({
              shareId: cls.shareId,
              name: cls.name,
              color: cls.color,
              ownerId: cls.ownerId,
              ownerName: cls.ownerName,
              storageUrl: effectiveOrigin(req),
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
  });

  return {
    state: () => state,
    // Hands the server to a new owner: the old owner's key and record go, and a new
    // signing secret means every class invite made before the reset stops working.
    resetClaim() {
      for (const [id, u] of Object.entries(state.users)) {
        if (u.role === 'owner' || id === state.claimedBy) delete state.users[id];
      }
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
        server.closeIdleConnections?.();
        server.close(() => resolve());
      });
    },
    address() {
      return server.address();
    },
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
    return createRemoteStore(prefs.storageUrl, { token: prefs.storageKey || '' });
  }
  return null;
}

module.exports = {
  INVITE_PREFIX,
  FRIEND_PREFIX,
  SHARE_POLICIES,
  safeSegment,
  createClassToken,
  verifyClassToken,
  encodeClassInvite,
  decodeClassInvite,
  encodeFriendCard,
  decodeFriendCard,
  createFolderStore,
  createRemoteStore,
  createStorageServer,
  createStorageBackend,
  suggestServerUrl,
};
