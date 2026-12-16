'use strict';

// Whether a connection to a storage server can be read by others: plain http
// is, unless it stays on this computer or goes over Tailscale (which encrypts it
// itself). And whether this computer is on an open Wi-Fi network (no password),
// where anyone nearby can read plain http as it goes by.

const { execFile } = require('node:child_process');
const net = require('node:net');

// 100.64.0.0/10: the addresses Tailscale gives out.
function isTailscaleIp(host) {
  if (net.isIPv4(host)) {
    const [a, b] = host.split('.').map(Number);
    return a === 100 && b >= 64 && b <= 127;
  }
  return /^fd7a:115c:a1e0:/i.test(host);
}

const isLoopback = (host) => host === 'localhost' || /^127\./.test(host) || host === '::1' || host === '[::1]';

// What reading `url` means for its privacy. `encrypted`: https, or over Tailscale
// or this computer only.
function connectionSecurity(url) {
  let u;
  try {
    u = new URL(String(url || ''));
  } catch {
    return { scheme: '', host: '', encrypted: true, tailscale: false, loopback: false };
  }
  const host = u.hostname.replace(/^\[|\]$/g, '');
  // By address only: a *.ts.net name could be answered by anyone on an open Wi-Fi
  // while Tailscale is off, and then it's plain http.
  const tailscale = isTailscaleIp(host);
  const loopback = isLoopback(host);
  const https = u.protocol === 'https:';
  return { scheme: u.protocol.replace(':', ''), host, https, tailscale, loopback, encrypted: https || tailscale || loopback };
}

function run(cmd, args) {
  return new Promise((resolve) => {
    execFile(cmd, args, { timeout: 8000, windowsHide: true, maxBuffer: 4 * 1024 * 1024 }, (err, stdout) => resolve(err ? '' : String(stdout)));
  });
}

// Reads the Wi-Fi this computer is on. `open`: true for no password, false for a
// password, null when it can't tell (wired, no Wi-Fi, or the system won't say).
async function readWifi(platform = process.platform) {
  if (platform === 'win32') return parseNetsh(await run('netsh', ['wlan', 'show', 'interfaces']));
  if (platform === 'darwin') return parseAirport(await run('system_profiler', ['SPAirPortDataType', '-json']));
  return parseNmcli(await run('nmcli', ['-t', '-f', 'ACTIVE,SSID,SECURITY', 'dev', 'wifi']));
}

function parseNetsh(out) {
  // One block per interface; the connected one has "State : connected".
  for (const block of String(out).split(/\r?\n\s*\r?\n/)) {
    const field = (name) => new RegExp(`^\\s*${name}\\s*:\\s*(.*)$`, 'im').exec(block)?.[1]?.trim() || '';
    if (!/^connected$/i.test(field('State'))) continue;
    const auth = field('Authentication');
    return { wifi: true, name: field('SSID'), open: auth ? /^open$/i.test(auth) : null };
  }
  return { wifi: false, name: '', open: null };
}

function parseAirport(out) {
  try {
    const data = JSON.parse(out);
    for (const item of data?.SPAirPortDataType || []) {
      for (const iface of item?.spairport_airport_interfaces || []) {
        const current = iface?.spairport_current_network_information;
        if (!current) continue;
        const mode = String(current.spairport_security_mode || '');
        return { wifi: true, name: String(current._name || ''), open: mode ? /none|open/i.test(mode) : null };
      }
    }
  } catch {
    // Not JSON: can't tell.
  }
  return { wifi: false, name: '', open: null };
}

function parseNmcli(out) {
  for (const line of String(out).split('\n')) {
    // ACTIVE:SSID:SECURITY, with ":" in names escaped as "\:".
    const parts = line.split(/(?<!\\):/);
    if (parts[0] !== 'yes') continue;
    const security = (parts[2] || '').trim();
    return { wifi: true, name: (parts[1] || '').replace(/\\:/g, ':'), open: security === '' || security === '--' };
  }
  return { wifi: false, name: '', open: null };
}

let cached = null;
// The Wi-Fi status, read at most once a minute.
async function openNetworkStatus({ fresh = false } = {}) {
  if (!fresh && cached && Date.now() - cached.at < 60_000) return cached.value;
  const value = await readWifi().catch(() => ({ wifi: false, name: '', open: null }));
  cached = { at: Date.now(), value };
  return value;
}

module.exports = { connectionSecurity, openNetworkStatus, parseNetsh, parseAirport, parseNmcli, isTailscaleIp };
