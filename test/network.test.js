'use strict';

// Tests for src/network.js: what counts as readable by others, and reading the
// Wi-Fi's security from each system's own tool.

const test = require('node:test');
const assert = require('node:assert/strict');
const { connectionSecurity, parseNetsh, parseAirport, parseNmcli } = require('../src/network.js');

test('plain http is readable unless it stays on this computer or goes over Tailscale', () => {
  assert.equal(connectionSecurity('http://192.168.1.20:47832').encrypted, false);
  assert.equal(connectionSecurity('http://my-nas.local:47832').encrypted, false);
  assert.equal(connectionSecurity('https://192.168.1.20:47832').encrypted, true);
  assert.equal(connectionSecurity('http://100.94.189.39:47832').tailscale, true);
  assert.equal(connectionSecurity('http://100.94.189.39:47832').encrypted, true);
  assert.equal(connectionSecurity('http://100.128.0.1:47832').tailscale, false, 'outside 100.64.0.0/10');
  assert.equal(connectionSecurity('http://box.tail073a44.ts.net:47832').encrypted, false, 'a name could be anyone’s on open Wi-Fi');
  assert.equal(connectionSecurity('http://127.0.0.1:47832').encrypted, true);
  assert.equal(connectionSecurity('http://[::1]:47832').encrypted, true);
});

test('reads whether the Wi-Fi is open, on Windows, macOS and Linux', () => {
  const netsh = (state, auth) => `
There is 1 interface on the system:

    Name                   : Wi-Fi
    State                  : ${state}
    SSID                   : Campus Guest
    Authentication         : ${auth}
    Cipher                 : None
`;
  assert.deepEqual(parseNetsh(netsh('connected', 'Open')), { wifi: true, name: 'Campus Guest', open: true });
  assert.deepEqual(parseNetsh(netsh('connected', 'WPA2-Personal')), { wifi: true, name: 'Campus Guest', open: false });
  assert.equal(parseNetsh(netsh('disconnected', 'Open')).wifi, false);
  assert.equal(parseNetsh('').wifi, false);

  const airport = (mode) => JSON.stringify({
    SPAirPortDataType: [{ spairport_airport_interfaces: [{ _name: 'en0', spairport_current_network_information: { _name: 'Cafe', spairport_security_mode: mode } }] }],
  });
  assert.deepEqual(parseAirport(airport('spairport_security_mode_none')), { wifi: true, name: 'Cafe', open: true });
  assert.deepEqual(parseAirport(airport('spairport_security_mode_wpa2_personal')), { wifi: true, name: 'Cafe', open: false });
  assert.equal(parseAirport('not json').wifi, false);

  assert.deepEqual(parseNmcli('no:Home:WPA2\nyes:Library\\:Guest:\n'), { wifi: true, name: 'Library:Guest', open: true });
  assert.deepEqual(parseNmcli('yes:Home:WPA2 WPA3\n'), { wifi: true, name: 'Home', open: false });
  assert.equal(parseNmcli('no:Home:WPA2\n').wifi, false);
});
