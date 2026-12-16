'use strict';

// Long-term storage backends (NAS/mounted folder, WebDAV, and TNoteTaker's own
// remote HTTP storage host) plus signed class-sharing invites and access policy.

const crypto = require('node:crypto');
const fs = require('node:fs');
const http = require('node:http');
const os = require('node:os');
const path = require('node:path');

const INVITE_PREFIX = 'tnt-class:';
const TOKEN_PREFIX = 'tnt-tok:';
const SHARE_POLICIES = ['owner-only', 'shared-classes', 'anyone-with-key'];
const MAX_JSON_BYTES = 1024 * 1024;
const MAX_BODY_BYTES = 64 * 1024 * 1024;

function safeSegment(value, label = 'segment') {
  const s = String(value || '').trim();
  if (!s || s.length > 120 || s === '.' || s === '..' || !/^[a-zA-Z0-9._-]+$/.test(s)) {
    throw new Error(`Invalid ${label}: "${s}"`);
  }
  return s;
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
  const payload = b64uEncode(JSON.stringify({ shareId: safeSegment(shareId, 'shareId'), ownerId, iat: issuedAt }));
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
    safeSegment(parsed.shareId, 'shareId');
    return parsed;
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

  const personalDir = (scope) => path.join(root, 'personal', safeSegment(scope || 'default', 'scope'), 'lectures');
  const sharedRoot = (shareId) => path.join(root, 'shared', safeSegment(shareId, 'shareId'));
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
        const meta = await readJsonIfExists(path.join(dir, entry.name));
        if (meta && meta.id) items.push(meta);
      }
      return items;
    },

    async putSharedLecture(shareId, id, meta, bodyBuffer) {
      const dir = sharedLectures(shareId);
      const safeId = safeSegment(id, 'lecture id');
      if (bodyBuffer) {
        await atomicWrite(path.join(dir, `${safeId}.br`), bodyBuffer);
      }
      await atomicWrite(path.join(dir, `${safeId}.json`), JSON.stringify(meta));
    },

    async getSharedLectureBody(shareId, id) {
      const safeId = safeSegment(id, 'lecture id');
      return readBufferIfExists(path.join(sharedLectures(shareId), `${safeId}.br`));
    },

    async deleteSharedLecture(shareId, id) {
      const dir = sharedLectures(shareId);
      const safeId = safeSegment(id, 'lecture id');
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
        const meta = await readJsonIfExists(path.join(dir, entry.name));
        if (meta && meta.id) items.push(meta);
      }
      return items;
    },

    async putPersonalLecture(scope, id, meta, bodyBuffer) {
      const dir = personalDir(scope);
      const safeId = safeSegment(id, 'lecture id');
      if (bodyBuffer) {
        await atomicWrite(path.join(dir, `${safeId}.br`), bodyBuffer);
      }
      await atomicWrite(path.join(dir, `${safeId}.json`), JSON.stringify(meta));
    },

    async getPersonalLectureBody(scope, id) {
      const safeId = safeSegment(id, 'lecture id');
      return readBufferIfExists(path.join(personalDir(scope), `${safeId}.br`));
    },

    async deletePersonalLecture(scope, id) {
      const dir = personalDir(scope);
      const safeId = safeSegment(id, 'lecture id');
      await Promise.all([
        removeIfExists(path.join(dir, `${safeId}.json`)),
        removeIfExists(path.join(dir, `${safeId}.br`)),
      ]);
    },
  };
}

// Remote HTTP client speaking TNoteTaker's Storage Server API (/v1/...).
function createRemoteStore(baseUrl, { token = '', onFetch = globalThis.fetch } = {}) {
  const origin = String(baseUrl || '').trim().replace(/\/+$/, '');
  if (!origin) throw new Error('Remote storage URL is required');
  if (typeof onFetch !== 'function') throw new Error('fetch is unavailable in this runtime');

  async function request(method, pathname, { json, buffer, headers = {}, tokenOverride } = {}) {
    const authToken = tokenOverride ?? token;
    const reqHeaders = { ...headers };
    if (authToken) reqHeaders.Authorization = `Bearer ${authToken}`;
    let body;
    if (json !== undefined) {
      reqHeaders['Content-Type'] = 'application/json';
      body = JSON.stringify(json);
    } else if (buffer !== undefined) {
      reqHeaders['Content-Type'] = 'application/octet-stream';
      body = buffer;
    }
    const res = await onFetch(`${origin}${pathname}`, { method, headers: reqHeaders, body });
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

    async testConnection(tokenOverride) {
      const health = await request('GET', '/v1/health', { tokenOverride });
      return { ok: true, mode: 'remote', origin, ...(health || {}) };
    },

    async getClassInfo(shareId, tokenOverride) {
      return request('GET', `/v1/shared/${safeSegment(shareId, 'shareId')}/class`, { tokenOverride });
    },

    async putClassInfo(shareId, info, tokenOverride) {
      return request('PUT', `/v1/shared/${safeSegment(shareId, 'shareId')}/class`, { json: info, tokenOverride });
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

// Built-in HTTP Storage Server so any always-on machine or NAS-attached desktop
// can host long-term storage and optionally share specific classes with friends.
function createStorageServer(options = {}) {
  let config = {
    rootDir: options.rootDir,
    ownerKey: String(options.ownerKey || ''),
    secret: String(options.secret || options.ownerKey || ''),
    sharePolicy: SHARE_POLICIES.includes(options.sharePolicy) ? options.sharePolicy : 'shared-classes',
    allowedShareIds: options.allowedShareIds ? new Set(options.allowedShareIds) : null,
  };
  let folder = createFolderStore(config.rootDir);

  function authorize(req, target) {
    const auth = String(req.headers.authorization || '');
    const bearer = auth.startsWith('Bearer ') ? auth.slice(7).trim() : '';
    if (!bearer) return { ok: false, status: 401, error: 'Missing storage access token' };

    if (config.ownerKey && timingSafeEqualStr(bearer, config.ownerKey)) {
      return { ok: true, role: 'owner' };
    }
    if (target.kind === 'personal') {
      return { ok: false, status: 403, error: 'Personal backups require the owner key' };
    }
    if (target.kind === 'health') {
      const parsed = verifyClassToken(config.secret, bearer);
      if (parsed && config.sharePolicy !== 'owner-only') return { ok: true, role: 'classmate', shareId: parsed.shareId };
      return { ok: false, status: 403, error: 'Invalid storage key' };
    }
    if (config.sharePolicy === 'owner-only') {
      return { ok: false, status: 403, error: 'Server owner disabled shared drive access' };
    }
    const claims = verifyClassToken(config.secret, bearer);
    if (!claims) return { ok: false, status: 403, error: 'Invalid or expired class share token' };

    if (config.sharePolicy === 'shared-classes') {
      if (claims.shareId !== target.shareId) {
        return { ok: false, status: 403, error: 'Token only grants access to its own shared class' };
      }
      if (config.allowedShareIds && !config.allowedShareIds.has(target.shareId)) {
        return { ok: false, status: 403, error: 'This shared class is no longer hosted on this drive' };
      }
    }
    return { ok: true, role: 'classmate', shareId: claims.shareId };
  }

  const server = http.createServer(async (req, res) => {
    try {
      const url = new URL(req.url || '/', 'http://localhost');
      const parts = url.pathname.split('/').filter(Boolean);

      if (req.method === 'GET' && parts.length === 2 && parts[0] === 'v1' && parts[1] === 'health') {
        const auth = authorize(req, { kind: 'health' });
        if (!auth.ok) return sendJson(res, auth.status, { error: auth.error });
        return sendJson(res, 200, { ok: true, policy: config.sharePolicy, role: auth.role });
      }

      if (parts[0] === 'v1' && parts[1] === 'shared' && parts.length >= 4) {
        const shareId = safeSegment(parts[2], 'shareId');
        const auth = authorize(req, { kind: 'shared', shareId });
        if (!auth.ok) return sendJson(res, auth.status, { error: auth.error });

        if (parts.length === 4 && parts[3] === 'class') {
          if (req.method === 'GET') {
            const info = await folder.getClassInfo(shareId);
            if (!info) return sendJson(res, 404, { error: 'Shared class not found' });
            return sendJson(res, 200, info);
          }
          if (req.method === 'PUT') {
            const info = JSON.parse((await readBody(req, MAX_JSON_BYTES)).toString('utf8'));
            await folder.putClassInfo(shareId, info);
            return sendJson(res, 200, info);
          }
        }

        if (parts.length === 4 && parts[3] === 'lectures' && req.method === 'GET') {
          const lectures = await folder.listSharedLectures(shareId);
          return sendJson(res, 200, { lectures });
        }

        if (parts.length === 5 && parts[3] === 'lectures') {
          const id = safeSegment(parts[4], 'lecture id');
          if (req.method === 'PUT') {
            const meta = JSON.parse((await readBody(req, MAX_JSON_BYTES)).toString('utf8'));
            await folder.putSharedLecture(shareId, id, meta);
            return sendJson(res, 200, { ok: true });
          }
          if (req.method === 'DELETE') {
            await folder.deleteSharedLecture(shareId, id);
            return sendJson(res, 200, { ok: true });
          }
        }

        if (parts.length === 6 && parts[3] === 'lectures' && parts[5] === 'body') {
          const id = safeSegment(parts[4], 'lecture id');
          if (req.method === 'GET') {
            const buf = await folder.getSharedLectureBody(shareId, id);
            if (!buf) return sendJson(res, 404, { error: 'Lecture body not found' });
            res.writeHead(200, { 'Content-Type': 'application/octet-stream', 'Content-Length': buf.length });
            return res.end(buf);
          }
          if (req.method === 'PUT') {
            const buf = await readBody(req, MAX_BODY_BYTES);
            await atomicWrite(path.join(folder.root, 'shared', shareId, 'lectures', `${id}.br`), buf);
            return sendJson(res, 200, { ok: true, size: buf.length });
          }
        }
      }

      if (parts[0] === 'v1' && parts[1] === 'personal' && parts.length >= 4) {
        const scope = safeSegment(parts[2], 'scope');
        const auth = authorize(req, { kind: 'personal', scope });
        if (!auth.ok) return sendJson(res, auth.status, { error: auth.error });

        if (parts.length === 4 && parts[3] === 'lectures' && req.method === 'GET') {
          const lectures = await folder.listPersonalLectures(scope);
          return sendJson(res, 200, { lectures });
        }
        if (parts.length === 5 && parts[3] === 'lectures') {
          const id = safeSegment(parts[4], 'lecture id');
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
          const id = safeSegment(parts[4], 'lecture id');
          if (req.method === 'GET') {
            const buf = await folder.getPersonalLectureBody(scope, id);
            if (!buf) return sendJson(res, 404, { error: 'Lecture body not found' });
            res.writeHead(200, { 'Content-Type': 'application/octet-stream', 'Content-Length': buf.length });
            return res.end(buf);
          }
          if (req.method === 'PUT') {
            const buf = await readBody(req, MAX_BODY_BYTES);
            await atomicWrite(path.join(folder.root, 'personal', scope, 'lectures', `${id}.br`), buf);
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
    updateConfig(next) {
      if (next.rootDir && next.rootDir !== config.rootDir) {
        config.rootDir = next.rootDir;
        folder = createFolderStore(config.rootDir);
      }
      if (typeof next.ownerKey === 'string') config.ownerKey = next.ownerKey;
      if (typeof next.secret === 'string') config.secret = next.secret || config.ownerKey;
      if (SHARE_POLICIES.includes(next.sharePolicy)) config.sharePolicy = next.sharePolicy;
      if (next.allowedShareIds !== undefined) {
        config.allowedShareIds = next.allowedShareIds ? new Set(next.allowedShareIds) : null;
      }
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
  SHARE_POLICIES,
  safeSegment,
  createClassToken,
  verifyClassToken,
  encodeClassInvite,
  decodeClassInvite,
  createFolderStore,
  createRemoteStore,
  createStorageServer,
  createStorageBackend,
  suggestServerUrl,
};
