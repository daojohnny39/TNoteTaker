#!/usr/bin/env node
'use strict';

// Standalone headless Ubuntu / Linux storage server for TNoteTaker.
// Uses only Node.js built-ins + ./storage.js (zero Electron/GUI dependencies).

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

const server = createStorageServer({ rootDir, publicUrl });

if (hasFlag('--reset-claim')) {
  const code = server.resetClaim();
  console.log(`Claim reset cleanly.\nNew Claim Code: ${code}`);
  process.exit(0);
}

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
