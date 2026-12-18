'use strict';

const assert = require('node:assert/strict');
const { execFileSync } = require('node:child_process');
const { createHash } = require('node:crypto');
const fs = require('node:fs');
const http = require('node:http');
const os = require('node:os');
const path = require('node:path');
const { test } = require('node:test');
const agy = require('../src/agy');
const { createAi, programFor } = require('../src/ai');

const sha512 = (data) => createHash('sha512').update(data).digest('hex');
const tempDir = (name) => fs.mkdtempSync(path.join(os.tmpdir(), `tnt-agy-${name}-`));
const until = async (check, what) => {
  for (let i = 0; i < 200 && !check(); i++) await new Promise((r) => setTimeout(r, 25));
  assert.ok(check(), `timed out waiting for ${what}`);
};

// A local stand-in for Google's storage. `routes` maps a path to a handler (req, res).
async function server(routes) {
  const hits = [];
  const srv = http.createServer((req, res) => {
    hits.push(req.url);
    const route = routes[req.url];
    if (route) route(req, res);
    else res.writeHead(404).end();
  });
  await new Promise((resolve) => srv.listen(0, '127.0.0.1', resolve));
  const close = () => {
    srv.closeAllConnections();
    return new Promise((resolve) => srv.close(resolve));
  };
  return { url: (p) => `http://127.0.0.1:${srv.address().port}${p}`, hits, close };
}

const serve = (body) => (_req, res) => res.writeHead(200, { 'content-length': body.length }).end(body);

test('pins a build for every platform Electron runs on', () => {
  for (const key of ['win32-x64', 'win32-arm64', 'darwin-arm64', 'darwin-x64', 'linux-x64', 'linux-arm64']) {
    const build = agy.buildFor(key);
    assert.ok(build, key);
    assert.match(build.sha512, /^[0-9a-f]{128}$/, key);
    assert.ok(build.size > 50e6, key);
    assert.equal(build.file.endsWith('.exe'), key.startsWith('win32'), key);
  }
  assert.equal(agy.buildFor('linux-ia32'), null);
  // An Intel copy under Rosetta gets the Apple silicon build, as Google's installer picks.
  assert.equal(agy.platformKey({ platform: 'darwin', arch: 'x64', translated: true }), 'darwin-arm64');
  assert.equal(agy.platformKey({ platform: 'darwin', arch: 'x64', translated: false }), 'darwin-x64');
  assert.equal(agy.platformKey({ platform: 'win32', arch: 'arm64', translated: false }), 'win32-arm64');
  assert.equal(agy.ENV.AGY_CLI_DISABLE_AUTO_UPDATE, 'true');
});

test('finds the pinned download first, else the newest earlier one, never an unfinished one', () => {
  const bin = tempDir('find');
  const exe = agy.exeName();
  const put = (dir) => {
    fs.mkdirSync(path.join(bin, dir), { recursive: true });
    fs.writeFileSync(path.join(bin, dir, exe), 'x');
    return path.join(bin, dir, exe);
  };
  assert.equal(agy.findBundled(bin), null);
  assert.equal(agy.findBundled(path.join(bin, 'nowhere')), null);
  put(`antigravity-${agy.VERSION}-123.part`);
  fs.mkdirSync(path.join(bin, 'antigravity-9.9.9')); // a folder without the program
  assert.equal(agy.findBundled(bin), null);
  put('antigravity-1.5.9');
  const newer = put('antigravity-1.5.10');
  assert.equal(agy.findBundled(bin), newer);
  const pinned = put(`antigravity-${agy.VERSION}`);
  assert.equal(agy.findBundled(bin), pinned);
});

test('downloads, checks and keeps the build, then clears older versions and abandoned downloads', async () => {
  const body = Buffer.from('pretend agy program');
  const srv = await server({ '/agy.exe': serve(body) });
  const bin = tempDir('ensure');
  try {
    fs.mkdirSync(path.join(bin, 'antigravity-1.0.0'));
    fs.writeFileSync(path.join(bin, 'antigravity-1.0.0', agy.exeName()), 'old');
    // A download cut short by a process that's gone (no process has a pid this high).
    fs.mkdirSync(path.join(bin, `antigravity-${agy.VERSION}-4294967.part`));
    const progress = [];
    const got = await agy.ensure({
      binDir: bin,
      build: { file: 'x/agy.exe', sha512: sha512(body) },
      url: srv.url('/agy.exe'),
      onProgress: (p) => progress.push(p),
    });
    assert.equal(got, path.join(bin, `antigravity-${agy.VERSION}`, agy.exeName()));
    assert.deepEqual(fs.readFileSync(got), body);
    if (process.platform !== 'win32') assert.equal(fs.statSync(got).mode & 0o111, 0o111);
    assert.deepEqual(progress.at(-1), { received: body.length, total: body.length });
    assert.deepEqual(fs.readdirSync(bin), [`antigravity-${agy.VERSION}`]);
    assert.deepEqual(fs.readdirSync(path.dirname(got)), [agy.exeName()]);

    // Already there: nothing is downloaded again.
    const hits = srv.hits.length;
    assert.equal(await agy.ensure({ binDir: bin, build: { file: 'x/agy.exe', sha512: 'f'.repeat(128) }, url: srv.url('/agy.exe') }), got);
    assert.equal(srv.hits.length, hits);
  } finally {
    await srv.close();
  }
});

test('a version folder that lost its program (antivirus, say) is replaced', async () => {
  const body = Buffer.from('pretend agy program');
  const srv = await server({ '/agy.exe': serve(body) });
  const bin = tempDir('broken');
  try {
    const broken = path.join(bin, `antigravity-${agy.VERSION}`);
    fs.mkdirSync(broken);
    fs.writeFileSync(path.join(broken, 'leftover.txt'), 'x');
    assert.equal(agy.findBundled(bin), null);
    const got = await agy.ensure({ binDir: bin, build: { file: 'x/agy.exe', sha512: sha512(body) }, url: srv.url('/agy.exe') });
    assert.equal(got, path.join(broken, agy.exeName()));
    assert.deepEqual(fs.readFileSync(got), body);
    assert.deepEqual(fs.readdirSync(broken).sort(), [agy.exeName(), 'leftover.txt'].sort());
    assert.deepEqual(fs.readdirSync(bin), [`antigravity-${agy.VERSION}`]);
  } finally {
    await srv.close();
  }
});

test('a copy another download finished meanwhile is kept, never deleted', async () => {
  const bin = tempDir('race');
  const theirs = path.join(bin, `antigravity-${agy.VERSION}`, agy.exeName());
  const body = Buffer.from('pretend agy program');
  // While this download is under way, another one (npm install, say) finishes.
  const srv = await server({
    '/agy.exe': (_req, res) => {
      fs.mkdirSync(path.dirname(theirs), { recursive: true });
      fs.writeFileSync(theirs, 'theirs');
      serve(body)(_req, res);
    },
  });
  try {
    const got = await agy.ensure({ binDir: bin, build: { file: 'x/agy.exe', sha512: sha512(body) }, url: srv.url('/agy.exe') });
    assert.equal(got, theirs);
    assert.equal(fs.readFileSync(got, 'utf8'), 'theirs');
    assert.deepEqual(fs.readdirSync(bin), [`antigravity-${agy.VERSION}`]);
  } finally {
    await srv.close();
  }
});

test('if Google no longer has the pinned build, takes the one its manifest names now', async () => {
  const body = Buffer.from('newer agy program');
  let manifest = null;
  const srv = await server({
    '/manifest.json': (_req, res) => res.writeHead(200, { 'content-type': 'application/json' }).end(typeof manifest === 'string' ? manifest : JSON.stringify(manifest)),
    '/new/agy.exe': serve(body),
  });
  const bin = tempDir('gone');
  const options = {
    binDir: bin,
    build: { file: 'x/agy.exe', sha512: sha512(body) },
    url: srv.url('/old/agy.exe'),
    manifestUrl: srv.url('/manifest.json'),
    storage: srv.url('/new/'),
  };
  try {
    // A manifest that points outside Google's storage, or at another kind of file, isn't used.
    for (const bad of [
      { version: '1.6.0', url: srv.url('/elsewhere/agy.exe'), sha512: sha512(body) },
      // These start with the right folder, but fetch would read them from another.
      { version: '1.6.0', url: srv.url('/new/../elsewhere/agy.exe'), sha512: sha512(body) },
      { version: '1.6.0', url: srv.url('/new/%2e%2e/elsewhere/agy.exe'), sha512: sha512(body) },
      { version: '1.6.0', url: srv.url('/new/agy.exe?from=elsewhere'), sha512: sha512(body) },
      { version: '1.6.0', url: srv.url('/new/agy.exe?'), sha512: sha512(body) },
      { version: '1.6.0', url: srv.url('/new/agy.exe#'), sha512: sha512(body) },
      { version: '1.6.0', url: 'not a url', sha512: sha512(body) },
      { version: '1.6.0', url: srv.url('/new/agy.tar.gz'), sha512: sha512(body) },
      { version: '../1.6.0', url: srv.url('/new/agy.exe'), sha512: sha512(body) },
      { version: '1.6.0', url: srv.url('/new/agy.exe'), sha512: 'abc' },
      null,
    ]) {
      manifest = bad;
      await assert.rejects(agy.ensure(options), /Google no longer has version .* doesn't name a build the app can use/);
    }
    assert.ok(!srv.hits.some((hit) => /^\/(new|elsewhere)\//.test(hit)), srv.hits.join(' '));

    // A manifest that can't be read says so.
    manifest = 'not json';
    await assert.rejects(agy.ensure(options), /^Error: Couldn’t read Google’s list of builds \(.+\)\. Check your internet connection$/);
    const closed = await server({});
    const closedUrl = closed.url('/manifest.json');
    await closed.close();
    await assert.rejects(agy.ensure({ ...options, manifestUrl: closedUrl }), /Couldn’t read Google’s list of builds \(ECONNREFUSED\)/);

    manifest = { version: '1.6.0', url: srv.url('/new/agy.exe'), sha512: sha512(body).toUpperCase() };
    const got = await agy.ensure(options);
    assert.equal(got, path.join(bin, 'antigravity-1.6.0', agy.exeName()));
    assert.deepEqual(fs.readFileSync(got), body);
    assert.equal(agy.findBundled(bin), got);
    // Next time it's already there: only the manifest is read again.
    const downloads = srv.hits.filter((hit) => hit === '/new/agy.exe').length;
    assert.equal(await agy.ensure(options), got);
    assert.equal(srv.hits.filter((hit) => hit === '/new/agy.exe').length, downloads);

    // A manifest whose build doesn't match its own checksum is still refused.
    fs.rmSync(path.join(bin, 'antigravity-1.6.0'), { recursive: true });
    manifest = { version: '1.6.0', url: srv.url('/new/agy.exe'), sha512: 'f'.repeat(128) };
    await assert.rejects(agy.ensure(options), /doesn't match Google's checksum/);
    assert.deepEqual(fs.readdirSync(bin), []);
  } finally {
    await srv.close();
  }
});

// Runs `fn` with only `own` as a place the student may have installed agy.
function withOwnAgyIn(own, fn) {
  const home = tempDir('home');
  const saved = Object.fromEntries(['PATH', 'LOCALAPPDATA', 'HOME', 'USERPROFILE'].map((k) => [k, process.env[k]]));
  Object.assign(process.env, { PATH: own, LOCALAPPDATA: home, HOME: home, USERPROFILE: home });
  try {
    return fn();
  } finally {
    for (const [k, v] of Object.entries(saved)) {
      if (v === undefined) delete process.env[k];
      else process.env[k] = v;
    }
  }
}

test('the postinstall script skips the download for a student who has their own agy', () => {
  const own = tempDir('own-agy');
  fs.writeFileSync(path.join(own, agy.exeName()), 'x');
  const out = withOwnAgyIn(own, () =>
    execFileSync(process.execPath, [path.join(__dirname, '..', 'scripts', 'get-agy.js')], { env: process.env, encoding: 'utf8' }),
  );
  assert.equal(out, `Antigravity CLI: the app uses yours, ${path.join(own, agy.exeName())}\n`);
});

test('the postinstall script never fails npm install, even with no time left', () => {
  const out = execFileSync(process.execPath, [path.join(__dirname, '..', 'scripts', 'get-agy.js')], {
    env: { ...process.env, TNT_NPM_DEADLINE: String(Date.now()) },
    encoding: 'utf8',
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  // Either it was already downloaded, or it gave up at once (stderr isn't captured on success).
  assert.ok(out === '' || /^Antigravity CLI: /.test(out), out);
});

test('unpacks the program from a .tar.gz build', { skip: process.platform === 'win32' && 'Windows builds are .exe files' }, async () => {
  const src = tempDir('tar-src');
  fs.writeFileSync(path.join(src, 'antigravity'), '#!/bin/sh\necho agy\n');
  fs.writeFileSync(path.join(src, 'README'), 'not this');
  execFileSync('tar', ['-czf', 'build.tar.gz', 'antigravity', 'README'], { cwd: src });
  const body = fs.readFileSync(path.join(src, 'build.tar.gz'));
  const srv = await server({ '/build.tar.gz': serve(body) });
  const bin = tempDir('tar');
  try {
    const got = await agy.ensure({ binDir: bin, build: { file: 'x/build.tar.gz', sha512: sha512(body) }, url: srv.url('/build.tar.gz') });
    assert.equal(execFileSync(got, { encoding: 'utf8' }), 'agy\n');
    assert.deepEqual(fs.readdirSync(path.dirname(got)), ['agy']);
  } finally {
    await srv.close();
  }
});

test('a wrong checksum, an error, a stall, a timeout or a stop leaves nothing behind', async () => {
  const body = Buffer.from('pretend agy program');
  const hang = (req, res) => res.writeHead(200, { 'content-length': 100 }).write('partial');
  const srv = await server({ '/agy.exe': serve(body), '/hang': hang, '/broken': (_req, res) => res.writeHead(500).end() });
  const closed = await server({});
  const closedPort = new URL(closed.url('/')).port;
  await closed.close();
  const bin = tempDir('fail');
  const tries = [
    [{ url: srv.url('/agy.exe'), build: { file: 'x/agy.exe', sha512: 'f'.repeat(128) } }, /doesn't match Google's checksum/],
    [{ url: srv.url('/gone'), build: { file: 'x/agy.exe', sha512: sha512(body) } }, /answered 404/],
    [{ url: srv.url('/hang'), build: { file: 'x/agy.exe', sha512: sha512(body) }, stall: 200 }, /nothing arrived for 0 s/],
    [{ url: srv.url('/hang'), build: { file: 'x/agy.exe', sha512: sha512(body) }, timeout: 300 }, /took too long/],
    // Not gone, so Google's manifest isn't asked.
    [{ url: srv.url('/broken'), build: { file: 'x/agy.exe', sha512: sha512(body) }, manifestUrl: srv.url('/manifest.json') }, /answered 500/],
    [{ url: `http://127.0.0.1:${closedPort}/agy.exe`, build: { file: 'x/agy.exe', sha512: sha512(body) } }, /Couldn’t reach Google \(ECONNREFUSED\)\. Check your internet connection/],
    // Stopped part-way, and before it started.
    [() => ({ url: srv.url('/hang'), build: { file: 'x/agy.exe', sha512: sha512(body) }, signal: AbortSignal.timeout(200) }), /Stopped\./],
    [() => ({ url: srv.url('/agy.exe'), build: { file: 'x/agy.exe', sha512: sha512(body) }, signal: AbortSignal.abort() }), /Stopped\./],
  ];
  try {
    for (const [options, error] of tries) {
      await assert.rejects(agy.ensure({ binDir: bin, ...(typeof options === 'function' ? options() : options) }), error);
      assert.deepEqual(fs.readdirSync(bin), []);
    }
    assert.ok(!srv.hits.includes('/manifest.json'));
  } finally {
    await srv.close();
  }
});

test('an agy the student installed comes first and may update itself; the downloaded one runs pinned', () => {
  const bin = tempDir('program');
  const own = tempDir('own');
  withOwnAgyIn(own, () => {
    const none = programFor('antigravity', os.tmpdir(), { binDir: bin });
    assert.equal(none.bin, null);
    assert.equal(typeof none.download, 'function');
    assert.equal(none.downloadSize, agy.buildFor().size);

    fs.mkdirSync(path.join(bin, `antigravity-${agy.VERSION}`));
    fs.writeFileSync(path.join(bin, `antigravity-${agy.VERSION}`, agy.exeName()), 'x');
    const bundled = programFor('antigravity', os.tmpdir(), { binDir: bin });
    assert.equal(bundled.bin, path.join(bin, `antigravity-${agy.VERSION}`, agy.exeName()));
    assert.equal(bundled.update, null);
    assert.deepEqual(bundled.env, { AGY_CLI_DISABLE_AUTO_UPDATE: 'true' });

    // Theirs shares the same home folder, so it's the one that runs.
    fs.writeFileSync(path.join(own, agy.exeName()), 'x');
    const installed = programFor('antigravity', os.tmpdir(), { binDir: bin });
    assert.equal(installed.bin, path.join(own, agy.exeName()));
    assert.deepEqual(installed.update, ['update']);
    assert.deepEqual(installed.env, {});
  });
});

test('refresh picks up an agy installed after the app started', async () => {
  const dir = tempDir('late-install');
  const bin = tempDir('late-bin');
  const own = tempDir('late-own');
  let available = false;
  const program = {
    bin: null,
    home: path.join(dir, 'home'),
    workDir: path.join(dir, 'work'),
    env: {},
    downloadSize: 1234,
    download: async () => assert.fail('should not download once agy is installed'),
    locate: () => (available ? { bin: process.execPath, env: {}, update: ['update'] } : { bin: null, env: {}, update: null }),
    status: ['-e', 'process.exit(0)'],
    signIn: () => ['-e', 'process.exit(0)'],
    signInMethods: ['plan'],
    signOut: ['-e', 'process.exit(0)'],
    complete: () => ['-e', 'process.exit(0)'],
    parseStatus: (out) => (out.code === 0 ? { signedIn: true, account: '', plan: '', via: '' } : { signedIn: false }),
    parseResult: () => ({ text: '', model: '' }),
  };
  const ai = createAi({ dataDir: dir, openExternal: async () => {}, programs: { antigravity: program } });
  try {
    await ai.refresh('antigravity');
    assert.equal(ai.status().antigravity.state, 'missing');
    available = true;
    await ai.refresh('antigravity');
    assert.equal(ai.status().antigravity.state, 'signed-in');
    assert.equal(program.bin, process.execPath);
  } finally {
    ai.stopAll();
    fs.rmSync(bin, { recursive: true, force: true });
    fs.rmSync(own, { recursive: true, force: true });
  }
});

// A stand-in agy that isn't on the computer until `download` puts it there.
function missingAgy(dir, { download, signedIn = false }) {
  const program = {
    bin: null,
    home: path.join(dir, 'home'),
    workDir: path.join(dir, 'work'),
    env: {},
    downloadSize: 1234,
    download,
    status: ['-e', `console.error(${JSON.stringify(signedIn ? '' : 'Error: not signed in')}); process.exit(${signedIn ? 0 : 1})`],
    signIn: () => ['-e', 'console.log("https://accounts.google.com/o/oauth2/auth?state=1"); setTimeout(() => process.exit(0), 100)'],
    signInMethods: ['plan'],
    signOut: ['-e', 'process.exit(0)'],
    complete: () => ['-e', 'process.exit(0)'],
    parseStatus: (out) => (out.code === 0 ? { signedIn: true, account: '', plan: '', via: '' } : { signedIn: false }),
    parseResult: () => ({ text: '', model: '' }),
  };
  return program;
}

test('Sign in downloads a missing agy first, then signs in with it', async () => {
  const dir = tempDir('ai');
  let finish;
  const calls = [];
  const program = missingAgy(dir, {
    download: ({ signal, onProgress }) => {
      calls.push(signal);
      onProgress({ received: 10, total: 1234 });
      return new Promise((resolve) => {
        finish = () => resolve({ bin: process.execPath, env: {}, update: null });
      });
    },
  });
  const ai = createAi({ dataDir: dir, openExternal: async () => {}, programs: { antigravity: program } });
  try {
    await ai.refresh('antigravity');
    let account = ai.status().antigravity;
    assert.equal(account.state, 'missing');
    assert.equal(account.message, '');
    assert.equal(account.downloadSize, 1234);

    ai.signIn('antigravity');
    assert.equal(ai.status().antigravity.state, 'downloading');
    assert.deepEqual(ai.status().antigravity.download, { received: 10, total: 1234 });
    // Clicking again, or a status check, doesn't start another download or end this one.
    ai.signIn('antigravity');
    await ai.refresh('antigravity');
    assert.equal(calls.length, 1);
    assert.equal(ai.status().antigravity.state, 'downloading');

    finish();
    await until(() => ['signing-in', 'signed-in'].includes(ai.status().antigravity.state), 'sign-in to start');
    account = ai.status().antigravity;
    assert.equal(account.download, null);
    assert.equal(program.bin, process.execPath);
  } finally {
    ai.stopAll();
  }
});

test('a download that fails or is cancelled leaves the card ready to try again', async () => {
  const dir = tempDir('ai-fail');
  const failing = missingAgy(dir, { download: async () => Promise.reject(new Error('Google said no')) });
  const ai = createAi({ dataDir: dir, openExternal: async () => {}, programs: { antigravity: failing } });
  const waiting = missingAgy(dir, {
    download: ({ signal }) =>
      new Promise((_resolve, reject) => signal.addEventListener('abort', () => reject(new Error('Stopped.')), { once: true })),
  });
  const ai2 = createAi({ dataDir: dir, openExternal: async () => {}, programs: { antigravity: waiting } });
  let quitSignal = null;
  const quitting = missingAgy(dir, {
    download: (options) => {
      quitSignal = options.signal;
      return waiting.download(options);
    },
  });
  const ai3 = createAi({ dataDir: dir, openExternal: async () => {}, programs: { antigravity: quitting } });
  try {
    ai.signIn('antigravity');
    await until(() => ai.status().antigravity.state === 'missing' && ai.status().antigravity.message, 'the failure');
    assert.equal(ai.status().antigravity.message, 'Couldn’t download the Antigravity CLI: Google said no');
    assert.equal(ai.submitCode('antigravity', 'code').ok, false);

    ai2.signIn('antigravity');
    assert.equal(ai2.submitCode('antigravity', 'code').ok, false);
    assert.equal((await ai2.openSignInPage('antigravity')).ok, false);
    ai2.cancelSignIn('antigravity');
    await until(() => ai2.status().antigravity.state === 'missing', 'the cancel');
    assert.equal(ai2.status().antigravity.message, '');

    // Quitting stops a download too.
    ai3.signIn('antigravity');
    ai3.stopAll();
    assert.equal(quitSignal.aborted, true);
  } finally {
    ai.stopAll();
    ai2.stopAll();
  }
});

test('a downloaded agy that is already signed in (it shares the student’s own) skips sign-in', async () => {
  const dir = tempDir('ai-signed');
  const program = missingAgy(dir, { signedIn: true, download: async () => ({ bin: process.execPath, env: {}, update: null }) });
  const ai = createAi({ dataDir: dir, openExternal: async () => assert.fail('no sign-in page'), programs: { antigravity: program } });
  try {
    ai.signIn('antigravity');
    await until(() => ai.status().antigravity.state === 'signed-in', 'the status');
  } finally {
    ai.stopAll();
  }
});
