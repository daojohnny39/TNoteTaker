#!/usr/bin/env node
'use strict';

// Standalone headless Ubuntu / Linux storage server for TNoteTaker.
// Uses only Node.js built-ins + ./storage.js (zero Electron/GUI dependencies).

const net = require('node:net');
const os = require('node:os');
const path = require('node:path');
const { createStorageServer, suggestServerUrl } = require('./storage.js');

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
  const code = createStorageServer({ rootDir, publicUrl }).resetClaim();
  console.log(`Claim reset. The old owner key and all earlier class invites no longer work.\nNew Claim Code: ${code}`);
  process.exit(0);
}

if (hasFlag('--reset-claim')) {
  resetClaim();
} else {
  start();
}

function start() {
  const server = createStorageServer({ rootDir, publicUrl });
  server.listen(port, host).then((addr) => {
    const snap = server.state();
    const url = publicUrl || suggestServerUrl(addr.port);
    console.log(`\nTNoteTaker Storage Server running`);
    console.log(`  URL:        ${url} (listening on ${host}:${addr.port})`);
    console.log(`  Directory:  ${rootDir}`);
    if (snap.claimedBy) {
      console.log(`  Status:     Claimed by ${snap.ownerName || snap.claimedBy}`);
    } else {
      console.log(`  Status:     UNCLAIMED — open TNoteTaker → Settings → Storage and claim with:`);
      console.log(`  Claim Code: ${snap.claimCode}`);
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
