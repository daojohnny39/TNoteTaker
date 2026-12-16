#!/usr/bin/env node
'use strict';

// Standalone headless Ubuntu / Linux storage server for TNoteTaker.
// Uses only Node.js built-ins + ./storage.js and ./tls.js (zero Electron/GUI dependencies).
//
// It answers https only: with the certificate given (--cert/--key, say from
// `tailscale cert`), or one it makes itself the first time, kept in --dir. The app
// trusts a self-made one by its fingerprint, which this prints with the claim link.

const net = require('node:net');
const os = require('node:os');
const path = require('node:path');
const { createStorageServer, suggestServerUrl, encodeClaimLink } = require('./storage.js');
const { loadOrMakeCertificate, showFingerprint } = require('./tls.js');

function argValue(flag) {
  const i = process.argv.indexOf(flag);
  return i !== -1 ? process.argv[i + 1] : undefined;
}

function hasFlag(flag) {
  return process.argv.includes(flag);
}

if (hasFlag('--help') || hasFlag('-h')) {
  console.log(`TNoteTaker Headless Storage Server

Usage:
  node src/server.js [options]

Options:
  --dir <path>         Archive directory (default: ~/.tnote-server or $TNT_SERVER_DIR)
  --port <port>        Listen port (default: 47832 or $TNT_SERVER_PORT)
  --host <addr>        Bind address (default: 0.0.0.0 or $TNT_SERVER_HOST)
  --public-url <url>   Advertised URL for invites (default: LAN/Tailscale IP)
  --cert <file>        TLS certificate (PEM), with --key; default: one it makes itself
  --key <file>         Its private key (PEM)          ($TNT_TLS_CERT / $TNT_TLS_KEY)
  --allow-http         Also take plain http (only behind something that adds TLS,
                       or on Tailscale); the app warns people using it
  --reset-claim        Clear the current owner claim and generate a new claim code
  --help               Show this help
`);
  process.exit(0);
}

const rootDir = path.resolve(
  argValue('--dir') || process.env.TNT_SERVER_DIR || path.join(os.homedir(), '.tnote-server'),
);
const port = Number(argValue('--port') || process.env.TNT_SERVER_PORT || 47832);
const host = argValue('--host') || process.env.TNT_SERVER_HOST || '0.0.0.0';
const publicUrl = argValue('--public-url') || process.env.TNT_PUBLIC_URL || '';
const certFile = argValue('--cert') || process.env.TNT_TLS_CERT || '';
const keyFile = argValue('--key') || process.env.TNT_TLS_KEY || '';
const allowHttp = hasFlag('--allow-http') || process.env.TNT_ALLOW_HTTP === '1';

// Whether a server already answers on this port (the systemd service, say).
function portInUse() {
  return new Promise((resolve) => {
    const probe = host === '0.0.0.0' || host === '::' ? '127.0.0.1' : host;
    const socket = net.connect({ port, host: probe });
    socket.once('connect', () => {
      socket.destroy();
      resolve(true);
    });
    socket.once('error', () => resolve(false));
  });
}

async function resetClaim() {
  // A running server keeps its state in memory and would write the old owner back.
  if (await portInUse()) {
    console.error(`A server is running on port ${port}. Stop it first (sudo systemctl stop tnote-server), reset, then start it again.`);
    process.exit(1);
  }
  const tls = loadOrMakeCertificate(rootDir, { certFile, keyFile });
  const server = createStorageServer({ rootDir, publicUrl, tls });
  const code = server.resetClaim();
  const url = publicUrl || suggestServerUrl(port).replace(/^http:/, 'https:');
  console.log('Claim reset. The old owner key, its friends\' sign-ins and all earlier class invites no longer work.');
  console.log(`Start the server again, then claim it in TNoteTaker with:\n\n  ${encodeClaimLink({ url, code, pin: certFile ? '' : server.fingerprint() })}\n`);
  console.log(`(Claim Code ${code}, fingerprint ${showFingerprint(server.fingerprint())})`);
  process.exit(0);
}

if (hasFlag('--reset-claim')) {
  resetClaim();
} else {
  start();
}

function start() {
  let tls;
  try {
    tls = loadOrMakeCertificate(rootDir, { certFile, keyFile });
  } catch (err) {
    console.error(`Couldn't load the TLS certificate: ${err.message}`);
    process.exit(1);
  }
  // A certificate given to it is from an authority (no pin); a self-made one is pinned.
  const server = createStorageServer({ rootDir, publicUrl, tls, tlsTrusted: Boolean(certFile), httpsOnly: !allowHttp });
  server.listen(port, host).then((addr) => {
    const snap = server.state();
    const url = publicUrl || suggestServerUrl(addr.port).replace(/^http:/, 'https:');
    // A given certificate (from a real authority) needs no pin; a self-made one does.
    const pin = certFile ? '' : server.fingerprint();
    console.log(`\nTNoteTaker Storage Server running`);
    console.log(`  URL:         ${url} (listening on ${host}:${addr.port}${allowHttp ? ', http too' : ', https only'})`);
    console.log(`  Directory:   ${rootDir}`);
    console.log(`  Certificate: ${certFile || `${path.join(rootDir, 'tls-cert.pem')} (made by this server)`}`);
    console.log(`  Fingerprint: ${showFingerprint(server.fingerprint())}`);
    if (snap.claimedBy) {
      console.log(`  Status:      Claimed by ${snap.ownerName || snap.claimedBy}`);
    } else {
      console.log('  Status:      UNCLAIMED. In TNoteTaker: Settings → Storage → Claim server, and paste:');
      console.log(`\n  ${encodeClaimLink({ url, code: snap.claimCode, pin })}\n`);
      console.log(`  (or type the address above and Claim Code ${snap.claimCode}, then check the fingerprint)`);
    }
    console.log('');
  }).catch((err) => {
    console.error(`Failed to start server: ${err.message}`);
    process.exit(1);
  });

  for (const sig of ['SIGINT', 'SIGTERM']) {
    process.on(sig, () => {
      server.close().then(() => process.exit(0));
    });
  }
}
