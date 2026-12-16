'use strict';

// HTTPS for TNoteTaker's storage servers, with nothing but Node built in (the
// headless Ubuntu server has no packages).
//
// A server uses a certificate it's given (say from `tailscale cert`), or makes
// itself one the first time it starts. A self-made one isn't signed by anyone a
// computer already trusts, so the app trusts it by its fingerprint instead: the
// SHA-256 of the certificate, which the server prints, puts in its claim link and
// in class invites, and which the app then insists on (see storage.js `pin`).
//
// Node can read certificates but not make them, so makeCertificate() writes the
// few bytes of DER an X.509 certificate needs and signs them with the key.

const crypto = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');

// --- DER: just the pieces a certificate needs ---------------------------------

function der(tag, content) {
  const len = content.length;
  let head;
  if (len < 0x80) head = Buffer.from([tag, len]);
  else if (len < 0x100) head = Buffer.from([tag, 0x81, len]);
  else if (len < 0x10000) head = Buffer.from([tag, 0x82, len >> 8, len & 0xff]);
  else throw new Error('DER value too long');
  return Buffer.concat([head, content]);
}

const seq = (...items) => der(0x30, Buffer.concat(items));
const set = (...items) => der(0x31, Buffer.concat(items));

function int(buf) {
  // A positive INTEGER: no leading zero bytes, and a 0x00 first if the top bit is set.
  let b = buf;
  while (b.length > 1 && b[0] === 0 && !(b[1] & 0x80)) b = b.subarray(1);
  if (b[0] & 0x80) b = Buffer.concat([Buffer.from([0]), b]);
  return der(0x02, b);
}

function oid(text) {
  const parts = text.split('.').map(Number);
  const bytes = [parts[0] * 40 + parts[1]];
  for (const part of parts.slice(2)) {
    const chunk = [];
    let n = part;
    do {
      chunk.unshift(n & 0x7f);
      n = Math.floor(n / 128);
    } while (n > 0);
    for (let i = 0; i < chunk.length - 1; i++) chunk[i] |= 0x80;
    bytes.push(...chunk);
  }
  return der(0x06, Buffer.from(bytes));
}

const utf8 = (text) => der(0x0c, Buffer.from(text, 'utf8'));

function time(date) {
  // UTCTime until 2049, GeneralizedTime after (RFC 5280).
  const iso = date.toISOString().replace(/[-:T]/g, '').slice(0, 14);
  return date.getUTCFullYear() < 2050 ? der(0x17, Buffer.from(`${iso.slice(2)}Z`)) : der(0x18, Buffer.from(`${iso}Z`));
}

const ECDSA_SHA256 = '1.2.840.10045.4.3.2';
const COMMON_NAME = '2.5.4.3';

// A self-signed certificate for `commonName`, valid for `days`, on a new P-256 key.
// Returns PEM strings.
function makeCertificate({ commonName = 'TNoteTaker Storage Server', days = 3650 } = {}) {
  const { publicKey, privateKey } = crypto.generateKeyPairSync('ec', { namedCurve: 'prime256v1' });
  const name = seq(set(seq(oid(COMMON_NAME), utf8(commonName.slice(0, 64)))));
  const algorithm = seq(oid(ECDSA_SHA256));
  const now = Date.now();
  const tbs = seq(
    der(0xa0, int(Buffer.from([2]))), // version 3
    int(crypto.randomBytes(16)), // serial
    algorithm,
    name, // issuer: itself
    seq(time(new Date(now - 60 * 60 * 1000)), time(new Date(now + days * 24 * 60 * 60 * 1000))),
    name, // subject
    publicKey.export({ type: 'spki', format: 'der' }),
  );
  const signature = crypto.sign('sha256', tbs, privateKey); // DER ECDSA-Sig-Value
  const cert = seq(tbs, algorithm, der(0x03, Buffer.concat([Buffer.from([0]), signature])));
  const pem = (label, body) => `-----BEGIN ${label}-----\n${body.toString('base64').match(/.{1,64}/g).join('\n')}\n-----END ${label}-----\n`;
  return {
    cert: pem('CERTIFICATE', cert),
    key: privateKey.export({ type: 'pkcs8', format: 'pem' }),
  };
}

// --- fingerprints ------------------------------------------------------------------

// A certificate's SHA-256 as 64 uppercase hex digits, from PEM or a peer
// certificate's `raw` DER. Empty if it can't be read.
function fingerprintOf(cert) {
  try {
    if (Buffer.isBuffer(cert)) return crypto.createHash('sha256').update(cert).digest('hex').toUpperCase();
    return new crypto.X509Certificate(cert).fingerprint256.replace(/:/g, '').toUpperCase();
  } catch {
    return '';
  }
}

// A fingerprint as given (with colons, spaces, lowercase...), or '' if it isn't one.
function cleanFingerprint(value) {
  const hex = String(value || '').replace(/^sha256[:/]?/i, '').replace(/[\s:-]/g, '').toUpperCase();
  return /^[0-9A-F]{64}$/.test(hex) ? hex : '';
}

// For people to compare by eye: 16 groups of 4.
const showFingerprint = (fp) => (cleanFingerprint(fp).match(/.{4}/g) || []).join(' ');

// The server's certificate and key: `certFile`/`keyFile` if given, else the ones it
// made before in `dir`, else new ones (saved there, the key readable by its owner only).
function loadOrMakeCertificate(dir, { certFile = '', keyFile = '' } = {}) {
  if (certFile || keyFile) {
    if (!certFile || !keyFile) throw new Error('Give both a certificate and its key.');
    const cert = fs.readFileSync(certFile, 'utf8');
    const key = fs.readFileSync(keyFile, 'utf8');
    if (!fingerprintOf(cert)) throw new Error(`${certFile} isn't a PEM certificate.`);
    return { cert, key, made: false };
  }
  const certPath = path.join(dir, 'tls-cert.pem');
  const keyPath = path.join(dir, 'tls-key.pem');
  try {
    const cert = fs.readFileSync(certPath, 'utf8');
    const key = fs.readFileSync(keyPath, 'utf8');
    if (fingerprintOf(cert)) return { cert, key, made: false };
  } catch {
    // None yet.
  }
  const made = makeCertificate();
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(keyPath, made.key, { mode: 0o600 });
  fs.writeFileSync(certPath, made.cert);
  return { ...made, made: true };
}

module.exports = { makeCertificate, fingerprintOf, cleanFingerprint, showFingerprint, loadOrMakeCertificate };
