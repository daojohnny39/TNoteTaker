'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const {
  createClassToken,
  verifyClassToken,
  encodeClassInvite,
  decodeClassInvite,
  encodeClaimLink,
  decodeClaimLink,
  makeDeviceKey,
  signWithDevice,
  createFolderStore,
  createRemoteStore,
  createStorageServer,
} = require('../src/storage.js');

const { makeCertificate, fingerprintOf } = require('../src/tls.js');

function tempDir() {
  return fs.mkdtempSync(path.join(os.tmpdir(), 'tnt-storage-'));
}

// One certificate for every https test here (making one takes a moment).
const TLS = makeCertificate();
const PIN = fingerprintOf(TLS.cert);

// A friend of the owner's: their account id, and one device's key.
function friendDevice(userId) {
  const key = makeDeviceKey();
  return {
    userId,
    key,
    entry: { userId, displayName: userId, keys: [key.publicKey] },
    signIn: (store) => store.signIn({ userId, publicKey: key.publicKey, sign: (m) => signWithDevice(key.privateKey, m) }),
  };
}

test('class invite tokens round-trip and reject tampering', () => {
  const secret = 'super-secret-host-key';
  const token = createClassToken(secret, { shareId: 'share-bio101', ownerId: 'u-1', issuedAt: 1000 });
  assert.equal(verifyClassToken(secret, token)?.shareId, 'share-bio101');
  assert.equal(verifyClassToken('wrong-secret', token), null);
  assert.equal(verifyClassToken(secret, `${token}x`), null);

  const invite = encodeClassInvite({
    shareId: 'share-bio101',
    name: 'Biology 101',
    color: 'moss',
    ownerId: 'u-1',
    ownerName: 'Jack',
    storageUrl: 'http://192.168.1.50:47832/',
    shareToken: token,
  });
  const parsed = decodeClassInvite(invite);
  assert.equal(parsed.shareId, 'share-bio101');
  assert.equal(parsed.name, 'Biology 101');
  assert.equal(parsed.storageUrl, 'http://192.168.1.50:47832');
  assert.equal(parsed.shareToken, token);
  assert.equal(decodeClassInvite('not-an-invite'), null);
});

test('folder NAS store persists personal and shared lectures and guards bad paths', async () => {
  const dir = tempDir();
  try {
    const store = createFolderStore(dir);
    assert.equal((await store.testConnection()).ok, true);

    await store.putClassInfo('share-cs', { shareId: 'share-cs', name: 'Systems' });
    assert.equal((await store.getClassInfo('share-cs')).name, 'Systems');

    const body = Buffer.from('compressed-body');
    await store.putSharedLecture('share-cs', 'lec-1', { id: 'lec-1', title: 'Threads', authorName: 'Alex' }, body);
    const list = await store.listSharedLectures('share-cs');
    assert.equal(list.length, 1);
    assert.equal(list[0].authorName, 'Alex');
    assert.deepEqual(await store.getSharedLectureBody('share-cs', 'lec-1'), body);

    await store.putPersonalLecture('user-1', 'priv-1', { id: 'priv-1', title: 'Private' }, body);
    assert.equal((await store.listPersonalLectures('user-1')).length, 1);

    await assert.rejects(() => store.listSharedLectures('../escape'));
    await store.deleteSharedLecture('share-cs', 'lec-1');
    assert.equal((await store.listSharedLectures('share-cs')).length, 0);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('remote storage server enforces owner-only vs shared-classes permissions', async () => {
  const dir = tempDir();
  const ownerKey = 'owner-master-key';
  const server = createStorageServer({
    rootDir: dir,
    ownerKey,
    secret: 'host-hmac-secret',
    sharePolicy: 'shared-classes',
    allowedShareIds: ['bio-share'],
  });

  try {
    const addr = await server.listen(0, '127.0.0.1');
    const url = `http://127.0.0.1:${addr.port}`;

    const ownerClient = createRemoteStore(url, { token: ownerKey });
    assert.equal((await ownerClient.testConnection()).role, 'owner');

    const body = Buffer.from('lecture-notes-payload');
    await ownerClient.putPersonalLecture('u-owner', 'p1', { id: 'p1', title: 'Private diary' }, body);
    await ownerClient.putClassInfo('bio-share', { shareId: 'bio-share', name: 'Biology' });
    await ownerClient.putSharedLecture('bio-share', 'l1', { id: 'l1', title: 'Cell division', authorName: 'Jack' }, body);

    const bioToken = createClassToken('host-hmac-secret', { shareId: 'bio-share', ownerId: 'u-owner' });
    const otherToken = createClassToken('host-hmac-secret', { shareId: 'chem-share', ownerId: 'u-owner' });

    const classmate = createRemoteStore(url, { token: bioToken });
    const shared = await classmate.listSharedLectures('bio-share');
    assert.equal(shared.length, 1);
    assert.deepEqual(await classmate.getSharedLectureBody('bio-share', 'l1'), body);

    // A classmate can contribute their own recording to the shared class.
    await classmate.putSharedLecture('bio-share', 'l2', { id: 'l2', title: 'Cell division', authorName: 'Sam' }, Buffer.from('sam-notes'));
    assert.equal((await ownerClient.listSharedLectures('bio-share')).length, 2);

    // Classmate tokens cannot access personal backups or another shared class.
    await assert.rejects(() => classmate.listPersonalLectures('u-owner'), (err) => err.status === 403);
    await assert.rejects(() => classmate.listSharedLectures('chem-share'), (err) => err.status === 403);

    // Unlisted shareId is blocked under shared-classes policy.
    const otherClient = createRemoteStore(url, { token: otherToken });
    await assert.rejects(() => otherClient.listSharedLectures('chem-share'), (err) => err.status === 403);

    // Switching server policy to owner-only blocks classmates immediately while keeping owner access.
    server.updateConfig({ sharePolicy: 'owner-only' });
    await assert.rejects(() => classmate.listSharedLectures('bio-share'), (err) => err.status === 403);
    assert.equal((await ownerClient.listSharedLectures('bio-share')).length, 2);
  } finally {
    await server.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('unclaimed headless server: claim over https, owner rules, friends from the owner’s account, hidden classes, invites', async () => {
  const dir = tempDir();
  const server = createStorageServer({ rootDir: dir, tls: TLS, httpsOnly: true });
  try {
    const addr = await server.listen(0, '127.0.0.1');
    const url = `https://127.0.0.1:${addr.port}`;
    const anon = createRemoteStore(url, { pin: PIN });

    // 1. Starts unclaimed and rejects wrong claim codes; claims once cleanly.
    const status0 = await anon.serverStatus();
    assert.equal(status0.claimed, false);
    assert.equal(status0.fingerprint, PIN);
    const claimCode = server.state().claimCode;
    assert.ok(claimCode.startsWith('TNT-CLAIM-'));
    await assert.rejects(() => anon.claimServer({ claimCode: 'WRONG', ownerId: 'u-jack' }), (err) => err.status === 403);
    const claimed = await anon.claimServer({ claimCode, ownerId: 'u-jack', ownerName: 'Jack', serverName: 'Ubuntu Box' });
    assert.equal(claimed.ok, true);
    assert.ok(claimed.ownerKey);
    assert.equal(claimed.config.serverName, 'Ubuntu Box');
    await assert.rejects(() => anon.claimServer({ claimCode, ownerId: 'u-jack' }), (err) => err.status === 409);
    const owner = createRemoteStore(url, { token: claimed.ownerKey, pin: PIN });

    // 2. Owner publishes one visible class and one hidden class with lecture contents.
    const body = Buffer.from('secret-class-notes');
    await owner.putClassInfo('vis-class', { name: 'Biology 101', color: 'moss', hidden: false, ownerId: 'u-jack', ownerName: 'Jack' });
    await owner.putSharedLecture('vis-class', 'lec-1', { id: 'lec-1', title: 'Mitosis', authorId: 'u-jack', authorName: 'Jack' }, body);
    await owner.putClassInfo('hid-class', { name: 'Secret Research', color: 'clay', hidden: true, ownerId: 'u-jack', ownerName: 'Jack' });
    await owner.putSharedLecture('hid-class', 'lec-2', { id: 'lec-2', title: 'Hidden Topic', authorId: 'u-jack', authorName: 'Jack' }, body);

    // 3. Sam isn't Jack's friend yet: signing in is refused.
    const sam = friendDevice('u-sam');
    await assert.rejects(() => sam.signIn(anon), (err) => err.status === 403);

    // 4. Jack's app sends his friends (from his account): now Sam signs in.
    await owner.syncFriends([sam.entry]);
    const samToken = await sam.signIn(anon);
    assert.ok(samToken.startsWith('tnt-ses:'));
    const samStore = createRemoteStore(url, { token: samToken, pin: PIN });
    await assert.rejects(() => samStore.updateServerConfig({ sharePolicy: 'owner-only' }), (err) => err.status === 403);

    // 5. Sam sees only the visible class's name, never its lectures or hidden classes.
    const dirList = await samStore.classDirectory();
    assert.deepEqual(dirList.classes.map((c) => [c.shareId, c.name]), [['vis-class', 'Biology 101']]);
    await assert.rejects(() => samStore.listSharedLectures('vis-class'), (err) => err.status === 403);
    await assert.rejects(() => samStore.requestJoinClass('hid-class'), (err) => err.status === 403);

    // 6. Sam asks to join; once Jack approves, Sam reads the lectures, and the invite is over https with the pin.
    const jr = await samStore.requestJoinClass('vis-class');
    assert.equal(jr.status, 'pending');
    const ownerJoins = await owner.listJoinRequests();
    assert.equal(ownerJoins.incoming.length, 1);
    const approved = await owner.respondJoinRequest(ownerJoins.incoming[0].id, 'approve');
    const invite = decodeClassInvite(approved.request.invite);
    assert.equal(invite.storageUrl, url);
    assert.equal(invite.pin, PIN);
    assert.equal((await samStore.listSharedLectures('vis-class')).length, 1);

    // 7. A stranger with only the hidden class's invite token reads that class only.
    const hiddenToken = createClassToken(server.state().secret, { shareId: 'hid-class', ownerId: 'u-jack' });
    const stranger = createRemoteStore(url, { token: hiddenToken, pin: PIN });
    assert.equal((await stranger.listSharedLectures('hid-class')).length, 1);

    // 8. Friend backups: off by default, then on with a tight quota.
    await assert.rejects(() => samStore.putPersonalLecture('u-sam', 'p1', { id: 'p1' }, Buffer.from('tiny')), (err) => err.status === 403);
    await owner.updateServerConfig({ allowFriendPersonalBackups: true, maxStoragePerFriendBytes: 10 });
    await samStore.putPersonalLecture('u-sam', 'p1', { id: 'p1' }, Buffer.from('small'));
    await assert.rejects(() => samStore.putPersonalLecture('u-sam', 'p2', { id: 'p2' }, Buffer.from('way-too-large-for-quota')), (err) => err.status === 413);

    // 9. Unfriended: Sam's session stops working at once.
    await owner.syncFriends([]);
    await assert.rejects(() => samStore.classDirectory(), (err) => err.status === 401);
  } finally {
    await server.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('a sign-in works only on the server it was made for, and only once', async () => {
  const dirA = tempDir();
  const dirB = tempDir();
  const tlsB = makeCertificate();
  const serverA = createStorageServer({ rootDir: dirA, tls: TLS, httpsOnly: true, ownerKey: 'k-a', claimedBy: 'u-jack' });
  const serverB = createStorageServer({ rootDir: dirB, tls: tlsB, httpsOnly: true, ownerKey: 'k-b', claimedBy: 'u-mallory' });
  try {
    const [addrA, addrB] = await Promise.all([serverA.listen(0, '127.0.0.1'), serverB.listen(0, '127.0.0.1')]);
    const urlA = `https://127.0.0.1:${addrA.port}`;
    const urlB = `https://127.0.0.1:${addrB.port}`;
    const pinB = fingerprintOf(tlsB.cert);
    const sam = friendDevice('u-sam');
    await createRemoteStore(urlA, { token: 'k-a', pin: PIN }).syncFriends([sam.entry]);
    await createRemoteStore(urlB, { token: 'k-b', pin: pinB }).syncFriends([sam.entry]);

    // Mallory's server B asks Sam to sign its challenge, and passes the answer to A: refused.
    const onB = createRemoteStore(urlB, { pin: pinB });
    const challengeB = await (async () => {
      let seen = null;
      await onB.signIn({
        userId: 'u-sam',
        publicKey: sam.key.publicKey,
        sign: (message) => {
          seen = message;
          return signWithDevice(sam.key.privateKey, message);
        },
      });
      return seen;
    })();
    const [, , nonceB] = challengeB.split('\n');
    const onA = createRemoteStore(urlA, { pin: PIN });
    await assert.rejects(
      () => onA.signIn({ userId: 'u-sam', publicKey: sam.key.publicKey, sign: () => signWithDevice(sam.key.privateKey, challengeB) }),
      (err) => err.status === 403,
    );
    assert.ok(nonceB);
    // A key that isn't one of Sam's devices: refused.
    const other = makeDeviceKey();
    await assert.rejects(
      () => onA.signIn({ userId: 'u-sam', publicKey: other.publicKey, sign: (m) => signWithDevice(other.privateKey, m) }),
      (err) => err.status === 403,
    );
    // The real thing works.
    assert.ok(await sam.signIn(onA));
  } finally {
    await Promise.all([serverA.close(), serverB.close()]);
    fs.rmSync(dirA, { recursive: true, force: true });
    fs.rmSync(dirB, { recursive: true, force: true });
  }
});

test('https: the pinned certificate or nothing, and plain http turned away', async () => {
  const dir = tempDir();
  const server = createStorageServer({ rootDir: dir, tls: TLS, httpsOnly: true });
  try {
    const { port } = await server.listen(0, '127.0.0.1');
    const url = `https://127.0.0.1:${port}`;
    // A different pin: refused before anything is sent, so the claim code stays unused.
    const wrong = createRemoteStore(url, { pin: 'AB'.repeat(32) });
    await assert.rejects(() => wrong.claimServer({ claimCode: server.state().claimCode, ownerId: 'u-x' }), (err) => err.code === 'TNT_CERT_MISMATCH' && err.fingerprint === PIN);
    assert.equal(server.state().claimedBy, '');
    // No pin, and a certificate nobody vouches for: says so, with its fingerprint to check.
    await assert.rejects(() => createRemoteStore(url).serverStatus(), (err) => err.code === 'TNT_UNTRUSTED_CERT' && err.fingerprint === PIN);
    // Plain http on the same port: 426, pointing at https.
    const http = createRemoteStore(`http://127.0.0.1:${port}`);
    await assert.rejects(() => http.serverStatus(), (err) => err.status === 426);
    // The right pin works.
    assert.equal((await createRemoteStore(url, { pin: PIN }).serverStatus()).tls, true);
  } finally {
    await server.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('a claim link carries the address, code and fingerprint', () => {
  const link = encodeClaimLink({ url: 'https://100.1.2.3:47832/', code: 'TNT-CLAIM-AAAA-BBBB-CCCC', pin: PIN.toLowerCase() });
  assert.ok(link.startsWith('tnt-claim:'));
  assert.deepEqual(decodeClaimLink(link), { url: 'https://100.1.2.3:47832', code: 'TNT-CLAIM-AAAA-BBBB-CCCC', pin: PIN });
  assert.equal(decodeClaimLink('tnt-claim:nonsense'), null);
  assert.equal(decodeClaimLink('TNT-CLAIM-AAAA'), null);
});

test('pre-owned host: friends add their own lectures to the owner’s shared classes, and nothing else', async () => {
  const dir = tempDir();
  const srv = createStorageServer({
    rootDir: dir,
    claimedBy: 'owner-uid',
    ownerName: 'Owner',
    ownerKey: 'host-owner-key',
    secret: 'host-secret',
    sharePolicy: 'shared-classes',
    allowFriendPersonalBackups: false,
    requireJoinApproval: false,
    tls: TLS,
    httpsOnly: true,
  });
  try {
    const addr = await srv.listen(0, '127.0.0.1');
    const url = `https://127.0.0.1:${addr.port}`;
    const owner = createRemoteStore(url, { token: 'host-owner-key', pin: PIN });

    await owner.putClassInfo('shared-bio', { name: 'Bio 101', color: 'moss', hidden: false, ownerId: 'owner-uid', ownerName: 'Owner' });
    await owner.putSharedLecture('shared-bio', 'owner-lec-1', { id: 'owner-lec-1', title: 'Owner Lecture', authorId: 'owner-uid', authorName: 'Owner' }, Buffer.from('owner-audio'));
    const minted = await owner.createClassInvite('shared-bio');
    assert.ok(minted.shareToken);
    assert.equal(minted.pin, PIN);

    const friendDev = friendDevice('friend-uid');
    await owner.syncFriends([friendDev.entry]);
    const friend = createRemoteStore(url, { token: await friendDev.signIn(createRemoteStore(url, { pin: PIN })), pin: PIN });
    // No approval needed on this host: joins at once.
    assert.equal((await friend.requestJoinClass('shared-bio')).status, 'approved');

    // Friend cannot create a new class on owner's server or overwrite owner's class/lecture.
    await assert.rejects(() => friend.putClassInfo('friend-new-class', { name: 'Spam Class' }), (err) => err.status === 403);
    await assert.rejects(() => friend.putClassInfo('shared-bio', { name: 'Hijacked', ownerId: 'friend-uid' }), (err) => err.status === 403);
    await assert.rejects(() => friend.putSharedLecture('shared-bio', 'owner-lec-1', { id: 'owner-lec-1', title: 'Hijack' }, Buffer.from('bad')), (err) => err.status === 403);

    // Friend CAN add their own recording into the owner-shared class.
    await friend.putSharedLecture('shared-bio', 'friend-lec-1', { id: 'friend-lec-1', title: 'Friend Lecture', authorId: 'friend-uid', authorName: 'Friend' }, Buffer.from('friend-audio'));
    assert.equal((await owner.listSharedLectures('shared-bio')).length, 2);

    // Server reports disk & TNoteTaker storage metrics and enforces maxServerStorageBytes.
    const cfgBefore = await owner.getServerConfig();
    for (const key of ['tntUsedBytes', 'diskTotalBytes', 'diskFreeBytes', 'otherAppsBytes', 'tntFreeBytes']) {
      assert.equal(typeof cfgBefore.storage[key], 'number');
    }
    const capped = await owner.updateServerConfig({ maxServerStorageBytes: cfgBefore.storage.tntUsedBytes + 10 });
    assert.equal(capped.config.maxServerStorageBytes, cfgBefore.storage.tntUsedBytes + 10);
    assert.ok(capped.storage.tntFreeBytes <= 10);
    await assert.rejects(() => owner.putSharedLecture('shared-bio', 'owner-lec-too-big', { id: 'owner-lec-too-big', title: 'Big' }, Buffer.alloc(200, 1)), (err) => err.status === 413);
  } finally {
    await srv.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('an invite opens only its own class, under every policy', async () => {
  const dir = tempDir();
  const server = createStorageServer({ rootDir: dir, ownerKey: 'k-owner', secret: 's-1', sharePolicy: 'anyone-with-key' });
  try {
    const { port } = await server.listen(0, '127.0.0.1');
    const url = `http://127.0.0.1:${port}`;
    const owner = createRemoteStore(url, { token: 'k-owner' });
    await owner.putClassInfo('class-a', { name: 'A' });
    await owner.putClassInfo('class-b', { name: 'B' });
    await owner.putSharedLecture('class-b', 'lec-b', { id: 'lec-b', title: 'Private to B' }, Buffer.from('b'));
    const inviteA = createRemoteStore(url, { token: createClassToken('s-1', { shareId: 'class-a' }) });
    assert.equal((await inviteA.listSharedLectures('class-a')).length, 0);
    await assert.rejects(() => inviteA.listSharedLectures('class-b'), (err) => err.status === 403);
    await assert.rejects(() => inviteA.getSharedLectureBody('class-b', 'lec-b'), (err) => err.status === 403);
    // An invite can't read the server's settings (or where its files are).
    await assert.rejects(() => inviteA.getServerConfig(), (err) => [401, 403].includes(err.status));
  } finally {
    await server.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('a changed or reset owner key stops working', async () => {
  const dir = tempDir();
  const server = createStorageServer({ rootDir: dir });
  try {
    const { port } = await server.listen(0, '127.0.0.1');
    const url = `http://127.0.0.1:${port}`;
    const claimed = await createRemoteStore(url).claimServer({ claimCode: server.state().claimCode, ownerId: 'u-old' });
    const old = createRemoteStore(url, { token: claimed.ownerKey });
    await old.putClassInfo('bio', { name: 'Bio' });
    await old.putSharedLecture('bio', 'l1', { id: 'l1' }, Buffer.from('x'));
    const oldInvite = (await old.createClassInvite('bio')).shareToken;

    // Rotated in the app (the desktop host's "Regenerate key").
    server.updateConfig({ ownerKey: 'k-rotated' });
    await assert.rejects(() => old.listSharedLectures('bio'), (err) => err.status === 403);
    await assert.rejects(() => old.deleteSharedLecture('bio', 'l1'), (err) => err.status === 403);
    await assert.rejects(() => old.listJoinRequests(), (err) => [401, 403].includes(err.status));
    assert.equal((await createRemoteStore(url, { token: 'k-rotated' }).listSharedLectures('bio')).length, 1);

    // --reset-claim: the old owner, and invites made before it, are out.
    const code = server.resetClaim();
    assert.ok(code.startsWith('TNT-CLAIM-'));
    await assert.rejects(() => createRemoteStore(url, { token: 'k-rotated' }).listSharedLectures('bio'), (err) => err.status === 403);
    await assert.rejects(() => createRemoteStore(url, { token: oldInvite }).listSharedLectures('bio'), (err) => err.status === 403);
    assert.equal(server.state().users['u-old'], undefined);
    const fresh = await createRemoteStore(url).claimServer({ claimCode: code, ownerId: 'u-new' });
    assert.equal((await createRemoteStore(url, { token: fresh.ownerKey }).listSharedLectures('bio')).length, 1);
  } finally {
    await server.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('user ids that differ only in case are one user (Windows and Mac folders ignore case)', async () => {
  const dir = tempDir();
  const server = createStorageServer({ rootDir: dir, tls: TLS, ownerKey: 'k-owner', claimedBy: 'owner', allowFriendPersonalBackups: true });
  try {
    const { port } = await server.listen(0, '127.0.0.1');
    const url = `https://127.0.0.1:${port}`;
    const victimDev = friendDevice('victim-id');
    const otherDev = friendDevice('other-id');
    // A friend list with a case twin keeps one user.
    await createRemoteStore(url, { pin: PIN, token: 'k-owner' }).syncFriends([victimDev.entry, { ...otherDev.entry, userId: 'VICTIM-ID' }, otherDev.entry]);
    assert.deepEqual(Object.keys(server.state().users).sort(), ['other-id', 'owner', 'victim-id']);
    const anon = createRemoteStore(url, { pin: PIN });
    const victim = createRemoteStore(url, { pin: PIN, token: await victimDev.signIn(anon) });
    await victim.putPersonalLecture('victim-id', 'p1', { id: 'p1', title: 'Mine' }, Buffer.from('private'));
    const other = createRemoteStore(url, { pin: PIN, token: await otherDev.signIn(anon) });
    await assert.rejects(() => other.listPersonalLectures('VICTIM-ID'), (err) => err.status === 403);
    await assert.rejects(() => other.getPersonalLectureBody('Victim-Id', 'p1'), (err) => err.status === 403);
    assert.equal((await victim.listPersonalLectures('victim-id')).length, 1);
  } finally {
    await server.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('shared lectures can be changed only by whoever added them', async () => {
  const dir = tempDir();
  const server = createStorageServer({ rootDir: dir, ownerKey: 'k-owner', claimedBy: 'owner', secret: 's-2' });
  try {
    const { port } = await server.listen(0, '127.0.0.1');
    const url = `http://127.0.0.1:${port}`;
    const owner = createRemoteStore(url, { token: 'k-owner' });
    await owner.putClassInfo('bio', { name: 'Bio' });
    await owner.putSharedLecture('bio', 'by-owner', { id: 'by-owner', authorId: 'owner' }, Buffer.from('o'));
    // One invite, pasted into a group chat: each app's own writer key tells them apart.
    const groupInvite = createClassToken('s-2', { shareId: 'bio', issuedAt: 1 });
    const alex = createRemoteStore(url, { token: groupInvite, writerKey: 'alex-writer-key-0123456789' });
    const sam = createRemoteStore(url, { token: groupInvite, writerKey: 'sam-writer-key-0123456789' });
    // Alex again, through a newer invite (another computer, an approved join): still Alex.
    const alexAgain = createRemoteStore(url, { token: createClassToken('s-2', { shareId: 'bio', issuedAt: 9 }), writerKey: 'alex-writer-key-0123456789' });
    await alex.putSharedLecture('bio', 'by-alex', { id: 'by-alex', authorId: 'u-alex', title: 'v1' }, Buffer.from('a1'));
    // Alex can update his own; Sam can't touch it, nor the owner's.
    await alexAgain.putSharedLecture('bio', 'by-alex', { id: 'by-alex', authorId: 'u-alex', title: 'v2' }, Buffer.from('a2'));
    await assert.rejects(() => sam.putSharedLecture('bio', 'by-alex', { id: 'by-alex', title: 'hijack' }, Buffer.from('s')), (err) => err.status === 403);
    await assert.rejects(() => sam.deleteSharedLecture('bio', 'by-alex'), (err) => err.status === 403);
    await assert.rejects(() => sam.deleteSharedLecture('bio', 'by-owner'), (err) => err.status === 403);
    await assert.rejects(() => alex.putSharedLecture('bio', 'by-owner', { id: 'by-owner' }, Buffer.from('s')), (err) => err.status === 403);
    const list = await owner.listSharedLectures('bio');
    assert.equal(list.find((l) => l.id === 'by-alex').title, 'v2');
    assert.ok(list.every((l) => !('writer' in l)), 'who wrote a lecture stays on the server');
    assert.deepEqual(await owner.getSharedLectureBody('bio', 'by-alex'), Buffer.from('a2'));
    // The owner can still remove anything.
    await owner.deleteSharedLecture('bio', 'by-alex');
    assert.equal((await owner.listSharedLectures('bio')).length, 1);
  } finally {
    await server.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('only the owner says who the friends are', async () => {
  const dir = tempDir();
  const server = createStorageServer({ rootDir: dir, tls: TLS, ownerKey: 'k-owner', claimedBy: 'owner' });
  try {
    const { port } = await server.listen(0, '127.0.0.1');
    const url = `https://127.0.0.1:${port}`;
    const amy = friendDevice('amy');
    await createRemoteStore(url, { pin: PIN, token: 'k-owner' }).syncFriends([amy.entry]);
    const amyStore = createRemoteStore(url, { pin: PIN, token: await amy.signIn(createRemoteStore(url, { pin: PIN })) });
    // A friend can't change the list (or add themselves a key).
    await assert.rejects(() => amyStore.syncFriends([amy.entry, friendDevice('eve').entry]), (err) => err.status === 403);
    // An invalid key in the list is left out.
    await createRemoteStore(url, { pin: PIN, token: 'k-owner' }).syncFriends([{ userId: 'bob', keys: ['not-a-key'] }]);
    assert.deepEqual(server.state().users.bob.keys, []);
  } finally {
    await server.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('server keys live in stateDir, not in the storage folder', async () => {
  const root = tempDir();
  const stateDir = tempDir();
  try {
    // A host from before stateDir kept its state in the storage folder: it moves.
    fs.writeFileSync(path.join(root, 'server-state.json'), JSON.stringify({ secret: 'old-secret', claimedBy: 'u1', ownerKey: 'k1' }));
    const server = createStorageServer({ rootDir: root, stateDir });
    assert.equal(server.state().secret, 'old-secret');
    assert.equal(fs.existsSync(path.join(root, 'server-state.json')), false);
    assert.equal(JSON.parse(fs.readFileSync(path.join(stateDir, 'server-state.json'), 'utf8')).ownerKey, 'k1');
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
    fs.rmSync(stateDir, { recursive: true, force: true });
  }
});

test('a lecture file only counts for the lecture it is named after', async () => {
  const dir = tempDir();
  try {
    const store = createFolderStore(dir);
    await store.putSharedLecture('bio', 'real', { id: 'real', title: 'Real' }, Buffer.from('r'));
    fs.writeFileSync(path.join(dir, 'shared', 'bio', 'lectures', 'fake.json'), JSON.stringify({ id: 'real', title: 'Fake' }));
    assert.deepEqual((await store.listSharedLectures('bio')).map((l) => l.title), ['Real']);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('state from before: ids lowercased, self-registered members dropped, their files kept for them', async () => {
  const dir = tempDir();
  const write = (rel, data) => {
    fs.mkdirSync(path.dirname(path.join(dir, rel)), { recursive: true });
    fs.writeFileSync(path.join(dir, rel), data);
  };
  write('server-state.json', JSON.stringify({
    secret: 's', claimedBy: 'Owner-Id', ownerKey: 'k-owner',
    users: {
      'Owner-Id': { userId: 'Owner-Id', token: 'k-owner', role: 'owner', createdAt: '2026-01-01' },
      'VICTIM-ID': { userId: 'VICTIM-ID', token: 'tnt-usr:twin', role: 'member', createdAt: '2026-01-02' },
      'victim-id': { userId: 'victim-id', token: 'tnt-usr:real', role: 'member', createdAt: '2026-01-03' },
      'Solo-Id': { userId: 'Solo-Id', token: 'tnt-usr:solo', role: 'member', createdAt: '2026-01-04' },
    },
    classes: { 'BIO': { shareId: 'BIO', ownerId: 'Owner-Id', members: ['Owner-Id', 'Solo-Id'] } },
    config: { allowFriendPersonalBackups: true },
  }));
  write('personal/Solo-Id/lectures/p1.json', JSON.stringify({ id: 'p1' }));
  // Solo's recording from before writers were kept, under the old id's case.
  write('shared/BIO/lectures/solo-lec.json', JSON.stringify({ id: 'solo-lec', authorId: 'Solo-Id' }));
  const server = createStorageServer({ rootDir: dir, tls: TLS });
  try {
    const st = server.state();
    // Members chose their own ids back then: out, until the owner's app sends its friends.
    assert.deepEqual(Object.keys(st.users).sort(), ['owner-id']);
    assert.equal(st.claimedBy, 'owner-id');
    assert.deepEqual(st.classes.bio.members, ['owner-id', 'solo-id']);
    const { port } = await server.listen(0, '127.0.0.1');
    const url = `https://127.0.0.1:${port}`;
    for (const old of ['tnt-usr:twin', 'tnt-usr:real', 'tnt-usr:solo']) {
      await assert.rejects(() => createRemoteStore(url, { pin: PIN, token: old }).getMe(), (err) => err.status === 401);
    }
    // Solo is the owner's friend after all: signed in with a device key, their
    // backups are there under the lowercase id…
    const solo = friendDevice('solo-id');
    await createRemoteStore(url, { pin: PIN, token: 'k-owner' }).syncFriends([solo.entry]);
    const soloStore = createRemoteStore(url, { pin: PIN, token: await solo.signIn(createRemoteStore(url, { pin: PIN })) });
    assert.equal((await soloStore.listPersonalLectures('solo-id')).length, 1);
    // …and their own older recording is still theirs to change.
    await soloStore.putSharedLecture('bio', 'solo-lec', { id: 'solo-lec', title: 'Edited' });
  } finally {
    await server.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('after a reset, the old owner and their friends are out, and the classes go to the new owner', async () => {
  const dir = tempDir();
  const server = createStorageServer({ rootDir: dir, tls: TLS, allowFriendPersonalBackups: true });
  try {
    const { port } = await server.listen(0, '127.0.0.1');
    const url = `https://127.0.0.1:${port}`;
    const anon = createRemoteStore(url, { pin: PIN });
    const first = await anon.claimServer({ claimCode: server.state().claimCode, ownerId: 'u-old' });
    const old = createRemoteStore(url, { pin: PIN, token: first.ownerKey });
    await old.putClassInfo('bio', { name: 'Bio' });
    await old.putPersonalLecture('u-old', 'p1', { id: 'p1' }, Buffer.from('SECRET'));
    const pal = friendDevice('u-pal');
    await old.syncFriends([pal.entry]);
    const palStore = createRemoteStore(url, { pin: PIN, token: await pal.signIn(anon) });
    const code = server.resetClaim();
    await assert.rejects(() => palStore.classDirectory(), (err) => err.status === 401);
    await assert.rejects(() => pal.signIn(anon), (err) => err.status === 403);
    const fresh = await anon.claimServer({ claimCode: code, ownerId: 'u-new' });
    assert.equal(server.state().classes.bio.ownerId, 'u-new');
    assert.equal((await createRemoteStore(url, { pin: PIN, token: fresh.ownerKey }).createClassInvite('bio')).ok, true);
  } finally {
    await server.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('a replaced writer key still opens its lectures and moves them to the new key; reads send no key', async () => {
  const dir = tempDir();
  const server = createStorageServer({ rootDir: dir, ownerKey: 'k-owner', claimedBy: 'owner', secret: 's-3' });
  try {
    const { port } = await server.listen(0, '127.0.0.1');
    const url = `http://127.0.0.1:${port}`;
    await createRemoteStore(url, { token: 'k-owner' }).putClassInfo('bio', { name: 'Bio' });
    const invite = createClassToken('s-3', { shareId: 'bio' });
    const seen = [];
    const spy = (method, _url, headers) => seen.push([method, headers['X-TNT-Writer'] || '']);
    const oldKey = createRemoteStore(url, { token: invite, writerKey: 'key-made-by-laptop-0123456789', onRequest: spy });
    await oldKey.putSharedLecture('bio', 'l1', { id: 'l1', title: 'v1' }, Buffer.from('1'));
    await oldKey.listSharedLectures('bio');
    assert.ok(seen.filter(([m]) => m === 'GET').every(([, w]) => w === ''), 'no writer key on reads');
    // Another computer's key won the race; this one sends both, newest first.
    const both = createRemoteStore(url, { token: invite, writerKey: ['key-made-by-desktop-0123456789', 'key-made-by-laptop-0123456789'] });
    await both.putSharedLecture('bio', 'l1', { id: 'l1', title: 'v2' });
    // Now it's under the new key: the new key alone opens it, the old alone doesn't.
    const newOnly = createRemoteStore(url, { token: invite, writerKey: 'key-made-by-desktop-0123456789' });
    await newOnly.putSharedLecture('bio', 'l1', { id: 'l1', title: 'v3' });
    await assert.rejects(() => oldKey.deleteSharedLecture('bio', 'l1'), (err) => err.status === 403);
  } finally {
    await server.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('a server can’t get a signature meant for another server (relaying a sign-in)', async () => {
  const https = require('node:https');
  const dir = tempDir();
  const victim = createStorageServer({ rootDir: dir, tls: TLS, httpsOnly: true, ownerKey: 'k-v', claimedBy: 'u-carol' });
  const mallory = makeCertificate();
  let relay;
  try {
    const { port } = await victim.listen(0, '127.0.0.1');
    const victimUrl = `https://127.0.0.1:${port}`;
    const alice = friendDevice('u-alice');
    await createRemoteStore(victimUrl, { token: 'k-v', pin: PIN }).syncFriends([alice.entry]);
    // Mallory's server hands Alice a challenge naming the victim's server, as a relay
    // would (with a real nonce from the victim, the signature would sign her in there).
    relay = https.createServer({ cert: mallory.cert, key: mallory.key }, (req, res) => {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ nonce: 'victims-nonce', server: `sha256:${PIN}` }));
    });
    await new Promise((r) => relay.listen(0, '127.0.0.1', r));
    const relayUrl = `https://127.0.0.1:${relay.address().port}`;
    let signed = false;
    await assert.rejects(
      () => createRemoteStore(relayUrl, { pin: fingerprintOf(mallory.cert) }).signIn({
        userId: 'u-alice',
        publicKey: alice.key.publicKey,
        sign: (m) => {
          signed = true;
          return signWithDevice(alice.key.privateKey, m);
        },
      }),
      (err) => err.code === 'TNT_WRONG_SERVER',
    );
    assert.equal(signed, false, 'nothing was signed');
  } finally {
    relay?.close();
    await victim.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('a friend’s join stops working once they’re unfriended; a plain invite doesn’t', async () => {
  const dir = tempDir();
  const server = createStorageServer({ rootDir: dir, tls: TLS, ownerKey: 'k-owner', claimedBy: 'owner', secret: 's-4' });
  try {
    const { port } = await server.listen(0, '127.0.0.1');
    const url = `https://127.0.0.1:${port}`;
    const owner = createRemoteStore(url, { pin: PIN, token: 'k-owner' });
    await owner.putClassInfo('bio', { name: 'Bio', ownerId: 'owner' });
    const pal = friendDevice('u-pal');
    await owner.syncFriends([pal.entry]);
    const palStore = createRemoteStore(url, { pin: PIN, token: await pal.signIn(createRemoteStore(url, { pin: PIN })) });
    await palStore.requestJoinClass('bio');
    const { incoming } = await owner.listJoinRequests();
    const approved = await owner.respondJoinRequest(incoming[0].id, 'approve');
    const joined = createRemoteStore(url, { pin: PIN, token: decodeClassInvite(approved.request.invite).shareToken });
    assert.equal((await joined.listSharedLectures('bio')).length, 0);
    const plain = createRemoteStore(url, { pin: PIN, token: (await owner.createClassInvite('bio')).shareToken });
    await owner.syncFriends([]);
    await assert.rejects(() => joined.listSharedLectures('bio'), (err) => err.status === 403);
    assert.equal((await plain.listSharedLectures('bio')).length, 0, 'an invite you hand out still works');
  } finally {
    await server.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('sign-in challenges: 20 waiting per address', async () => {
  const dir = tempDir();
  const server = createStorageServer({ rootDir: dir, tls: TLS, ownerKey: 'k-owner', claimedBy: 'owner' });
  try {
    const { port } = await server.listen(0, '127.0.0.1');
    const https = require('node:https');
    const ask = () => new Promise((resolve, reject) => {
      const req = https.request({ host: '127.0.0.1', port, path: '/v1/auth/challenge', method: 'POST', rejectUnauthorized: false }, (res) => {
        res.resume();
        resolve(res.statusCode);
      });
      req.on('error', reject);
      req.end();
    });
    for (let i = 0; i < 20; i++) assert.equal(await ask(), 200);
    assert.equal(await ask(), 429);
    // Plain http gets no challenge at all (if the server takes http).
  } finally {
    await server.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('sign-in challenges behind a proxy on this computer: 20 waiting per address it names', async () => {
  const dir = tempDir();
  const server = createStorageServer({ rootDir: dir, tls: TLS, ownerKey: 'k-owner', claimedBy: 'owner' });
  try {
    const { port } = await server.listen(0, '127.0.0.1');
    const https = require('node:https');
    // The proxy adds the address it saw last; what the client wrote comes before it.
    const ask = (forwardedFor) => new Promise((resolve, reject) => {
      const req = https.request({
        host: '127.0.0.1', port, path: '/v1/auth/challenge', method: 'POST', rejectUnauthorized: false,
        headers: { 'X-Forwarded-For': forwardedFor },
      }, (res) => {
        res.resume();
        resolve(res.statusCode);
      });
      req.on('error', reject);
      req.end();
    });
    for (let i = 0; i < 20; i++) assert.equal(await ask(`10.9.9.${i}, 203.0.113.7`), 200);
    assert.equal(await ask('10.9.9.99, 203.0.113.7'), 429, 'one asker, whatever it wrote first');
    assert.equal(await ask('203.0.113.8'), 200, 'everyone else still signs in');
  } finally {
    await server.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('after a server says https only, nothing more goes to its http address', async () => {
  const dir = tempDir();
  const server = createStorageServer({ rootDir: dir, tls: TLS, httpsOnly: true, ownerKey: 'k-owner', claimedBy: 'owner' });
  try {
    const { port } = await server.listen(0, '127.0.0.1');
    const sent = [];
    const store = createRemoteStore(`http://127.0.0.1:${port}`, { token: 'k-owner', onRequest: (m, u) => sent.push(u) });
    await assert.rejects(() => store.getServerConfig(), (err) => err.status === 426);
    await assert.rejects(() => store.listSharedLectures('bio'), (err) => err.code === 'TNT_NEEDS_HTTPS');
    assert.equal(sent.length, 1, 'the key went out once, not again');
  } finally {
    await server.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('invites carry a self-made certificate’s fingerprint, even with a public address; not one from an authority', async () => {
  const dirs = [tempDir(), tempDir()];
  const selfMade = createStorageServer({ rootDir: dirs[0], tls: TLS, httpsOnly: true, ownerKey: 'k1', claimedBy: 'o', publicUrl: 'https://notes.example:47832' });
  const authority = createStorageServer({ rootDir: dirs[1], tls: TLS, tlsTrusted: true, httpsOnly: true, ownerKey: 'k2', claimedBy: 'o' });
  try {
    const [a, b] = await Promise.all([selfMade.listen(0, '127.0.0.1'), authority.listen(0, '127.0.0.1')]);
    const s1 = createRemoteStore(`https://127.0.0.1:${a.port}`, { token: 'k1', pin: PIN });
    await s1.putClassInfo('bio', { name: 'Bio' });
    const m1 = await s1.createClassInvite('bio');
    assert.equal(m1.storageUrl, 'https://notes.example:47832');
    assert.equal(m1.pin, PIN);
    const s2 = createRemoteStore(`https://127.0.0.1:${b.port}`, { token: 'k2', pin: PIN });
    await s2.putClassInfo('bio', { name: 'Bio' });
    assert.equal((await s2.createClassInvite('bio')).pin, '');
  } finally {
    await Promise.all([selfMade.close(), authority.close()]);
    for (const d of dirs) fs.rmSync(d, { recursive: true, force: true });
  }
});

test('no sign-in over plain http: a server’s name there is whatever the request says', async () => {
  const dir = tempDir();
  const server = createStorageServer({ rootDir: dir, tls: TLS, httpsOnly: false, ownerKey: 'k-owner', claimedBy: 'owner' });
  try {
    const { port } = await server.listen(0, '127.0.0.1');
    const sam = friendDevice('u-sam');
    await createRemoteStore(`https://127.0.0.1:${port}`, { token: 'k-owner', pin: PIN }).syncFriends([sam.entry]);
    // The server won't hand out a challenge over http (a relay would ask with a forged Host)…
    const res = await fetch(`http://127.0.0.1:${port}/v1/auth/challenge`, { method: 'POST', headers: { Host: 'mallory.example' } });
    assert.equal(res.status, 403);
    // …and the app won't sign one there.
    await assert.rejects(() => sam.signIn(createRemoteStore(`http://127.0.0.1:${port}`)), (err) => ['TNT_NEEDS_HTTPS'].includes(err.code) || err.status === 403);
    assert.ok(await sam.signIn(createRemoteStore(`https://127.0.0.1:${port}`, { pin: PIN })));
  } finally {
    await server.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

// What a device signs to sign in (storage.js loginMessage), for an app that does it by hand.
const loginText = (server, nonce, userId) => `tnt-login\n${server}\n${nonce}\n${userId}`;

// One https call to 127.0.0.1:`port` with any Host, as an older app or a relay would make it.
function rawPost(port, pathname, body, host) {
  const https = require('node:https');
  return new Promise((resolve, reject) => {
    const data = JSON.stringify(body);
    const req = https.request({
      host: '127.0.0.1', port, path: pathname, method: 'POST', rejectUnauthorized: false, agent: false,
      headers: { Host: host, 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(data) },
    }, (res) => {
      const chunks = [];
      res.on('data', (c) => chunks.push(c));
      res.on('end', () => resolve({ status: res.statusCode, json: JSON.parse(Buffer.concat(chunks).toString('utf8') || '{}') }));
    });
    req.on('error', reject);
    req.end(data);
  });
}

// The computer trusting `cert` (as if from an authority), for the length of `fn`.
async function trusting(cert, fn, { keepAlive = false } = {}) {
  const https = require('node:https');
  const before = https.globalAgent;
  https.globalAgent = new https.Agent({ ca: cert, checkServerIdentity: () => undefined, keepAlive });
  try {
    return await fn(https.globalAgent);
  } finally {
    https.globalAgent.destroy();
    https.globalAgent = before;
  }
}

test('a server with its own certificate and a public address still takes pinned sign-ins, from this app and older ones', async () => {
  const dir = tempDir();
  const server = createStorageServer({ rootDir: dir, tls: TLS, httpsOnly: true, ownerKey: 'k-owner', claimedBy: 'owner' });
  try {
    const { port } = await server.listen(0, '127.0.0.1');
    const url = `https://127.0.0.1:${port}`;
    // As with `node src/server.js --public-url https://<the address friends use>`.
    server.updateConfig({ publicUrl: url });
    const sam = friendDevice('u-sam');
    await createRemoteStore(url, { token: 'k-owner', pin: PIN }).syncFriends([sam.entry]);
    assert.ok(await sam.signIn(createRemoteStore(url, { pin: PIN })));
    // An app from before public addresses signs `server` and doesn't say which it signed.
    const { json: challenge } = await rawPost(port, '/v1/auth/challenge', {}, `127.0.0.1:${port}`);
    assert.equal(challenge.server, `sha256:${PIN}`);
    assert.equal(challenge.publicUrl, url);
    const login = await rawPost(port, '/v1/auth/login', {
      userId: 'u-sam',
      publicKey: sam.key.publicKey,
      nonce: challenge.nonce,
      signature: signWithDevice(sam.key.privateKey, loginText(challenge.server, challenge.nonce, 'u-sam')),
    }, `127.0.0.1:${port}`);
    assert.equal(login.status, 200);
    assert.ok(login.json.token);
  } finally {
    await server.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('sign-in behind a proxy that adds TLS (its own certificate, from an authority) goes by the public address', async () => {
  const https = require('node:https');
  const dir = tempDir();
  const proxyCert = makeCertificate();
  const proxyPin = fingerprintOf(proxyCert.cert);
  const backend = createStorageServer({ rootDir: dir, tls: TLS, httpsOnly: true, ownerKey: 'k-owner', claimedBy: 'owner' });
  const upstreamAgent = new https.Agent({ ca: TLS.cert, checkServerIdentity: () => undefined });
  let proxy;
  try {
    const { port: backendPort } = await backend.listen(0, '127.0.0.1');
    const backendUrl = `https://127.0.0.1:${backendPort}`;
    const sam = friendDevice('u-sam');
    await createRemoteStore(backendUrl, { token: 'k-owner', pin: PIN }).syncFriends([sam.entry]);

    // The proxy (Cloudflare, Apache, nginx) answers with its own certificate. Like
    // nginx by default, it names the server's own address as Host, not the public one.
    proxy = https.createServer({ cert: proxyCert.cert, key: proxyCert.key }, (req, res) => {
      const chunks = [];
      req.on('data', (c) => chunks.push(c));
      req.on('end', () => {
        const headers = { ...req.headers, host: `127.0.0.1:${backendPort}` };
        const up = https.request(`${backendUrl}${req.url}`, { method: req.method, headers, agent: upstreamAgent }, (upRes) => {
          res.writeHead(upRes.statusCode || 502, upRes.headers);
          upRes.pipe(res);
        });
        up.on('error', (err) => {
          res.writeHead(502);
          res.end(err.message);
        });
        up.end(Buffer.concat(chunks));
      });
    });
    await new Promise((r) => proxy.listen(0, '127.0.0.1', r));
    const proxyUrl = `https://127.0.0.1:${proxy.address().port}`;
    backend.updateConfig({ publicUrl: proxyUrl });

    await trusting(proxyCert.cert, async () => {
      const token = await sam.signIn(createRemoteStore(proxyUrl));
      assert.ok(token);
      assert.equal((await createRemoteStore(proxyUrl, { token }).classDirectory()).classes.length, 0);
      // Pinned, only the certificate counts: the proxy's isn't the server's.
      await assert.rejects(() => sam.signIn(createRemoteStore(proxyUrl, { pin: proxyPin })), (err) => err.code === 'TNT_WRONG_SERVER');
    });

    // The server takes a signed address only when the challenge offered it: its own
    // public address, not one the device names.
    const here = `127.0.0.1:${backendPort}`;
    const signed = (c, address) => ({
      userId: 'u-sam',
      publicKey: sam.key.publicKey,
      nonce: c.nonce,
      signature: signWithDevice(sam.key.privateKey, loginText(address, c.nonce, 'u-sam')),
      server: address,
    });
    const offered = (await rawPost(backendPort, '/v1/auth/challenge', {}, here)).json;
    assert.equal(offered.publicUrl, proxyUrl);
    assert.equal((await rawPost(backendPort, '/v1/auth/login', signed(offered, 'https://someone-else.example'), here)).status, 403);
    const again = (await rawPost(backendPort, '/v1/auth/challenge', {}, here)).json;
    assert.equal((await rawPost(backendPort, '/v1/auth/login', signed(again, proxyUrl), here)).status, 200);
    backend.updateConfig({ publicUrl: '' });
    const none = (await rawPost(backendPort, '/v1/auth/challenge', {}, here)).json;
    assert.equal(none.publicUrl, undefined);
    assert.equal((await rawPost(backendPort, '/v1/auth/login', signed(none, proxyUrl), here)).status, 403);
  } finally {
    upstreamAgent.destroy();
    if (proxy) await new Promise((r) => proxy.close(r));
    await backend.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('the app signs no other address: another host, another path on the same host, or any address when pinned', async () => {
  const https = require('node:https');
  const cert = makeCertificate();
  let answer = {};
  const logins = [];
  const fake = https.createServer({ cert: cert.cert, key: cert.key }, (req, res) => {
    const chunks = [];
    req.on('data', (c) => chunks.push(c));
    req.on('end', () => {
      if (req.url.endsWith('/v1/auth/login')) logins.push(JSON.parse(Buffer.concat(chunks).toString('utf8')));
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify(req.url.endsWith('/v1/auth/challenge') ? answer : { token: 't-ok' }));
    });
  });
  try {
    await new Promise((r) => fake.listen(0, '127.0.0.1', r));
    const origin = `https://127.0.0.1:${fake.address().port}`;
    const signed = [];
    const tryAs = (base, pin = '') => createRemoteStore(base, { pin }).signIn({
      userId: 'u-sam',
      publicKey: 'pk',
      sign: (m) => {
        signed.push(m);
        return 'sig';
      },
    });
    await trusting(cert.cert, async () => {
      for (const [publicUrl, base, pin] of [
        ['https://victim.example', `${origin}/bob`, ''],
        [`${origin}/alice`, `${origin}/bob`, ''],
        [origin, `${origin}/bob`, ''],
        [`${origin}/bob`, `${origin}/bob`, fingerprintOf(cert.cert)],
        [`${origin}/bob`, `${origin}/bob?x=1`, ''], // requests would go after the query
      ]) {
        answer = { nonce: 'n1', server: 'sha256:someone-else', publicUrl };
        await assert.rejects(() => tryAs(base, pin), (err) => err.code === 'TNT_WRONG_SERVER', `${publicUrl} for ${base}`);
      }
      assert.deepEqual(signed, [], 'nothing was signed');
      // Its own address (however it was typed) is signed, and the login says so.
      answer = { nonce: 'n2', server: 'sha256:someone-else', publicUrl: `${origin}/bob` };
      assert.equal(await tryAs(`${origin.replace('https', 'HTTPS')}/bob/`), 't-ok');
      assert.deepEqual(signed, [loginText(`${origin}/bob`, 'n2', 'u-sam')]);
      assert.equal(logins.at(-1).server, `${origin}/bob`);
    });
  } finally {
    await new Promise((r) => fake.close(r));
  }
});

test('a server’s address, as a sign-in names it: origin and path, nothing else', () => {
  const { urlIdentity } = require('../src/storage.js');
  assert.equal(urlIdentity('HTTPS://Notes.Example:443/tnt/'), 'https://notes.example/tnt');
  assert.equal(urlIdentity('https://notes.example'), 'https://notes.example');
  assert.equal(urlIdentity('https://notes.example:8443/'), 'https://notes.example:8443');
  assert.notEqual(urlIdentity('https://h/alice'), urlIdentity('https://h/bob'));
  for (const url of ['http://notes.example', 'https://h/a?x=1', 'https://h/a#x', 'https://h/a?', 'not a url', '']) {
    assert.equal(urlIdentity(url), '', url);
  }
});

test('a sign-in sees the server’s certificate even after a resumed connection is left open', async () => {
  const dir = tempDir();
  const server = createStorageServer({ rootDir: dir, tls: TLS, tlsTrusted: true, httpsOnly: true, ownerKey: 'k-owner', claimedBy: 'owner' });
  try {
    const { port } = await server.listen(0, '127.0.0.1');
    const url = `https://127.0.0.1:${port}`;
    const sam = friendDevice('u-sam');
    // An authority's certificate needs no pin; the computer's own agent keeps sockets open.
    await trusting(TLS.cert, async (agent) => {
      const owner = createRemoteStore(url, { token: 'k-owner' });
      await owner.syncFriends([sam.entry]); // a full handshake; the agent keeps the session
      for (const list of Object.values(agent.freeSockets)) for (const s of list) s.destroy();
      await new Promise((r) => setTimeout(r, 50));
      await owner.classDirectory(); // a new socket on the kept session, left open
      assert.deepEqual(Object.values(agent.freeSockets).flat().map((s) => s.isSessionReused()), [true]);
      assert.ok(await sam.signIn(createRemoteStore(url)));
    }, { keepAlive: true });
  } finally {
    await server.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('a built-in server follows the signed-in account, and only a stand-in id hands its classes over', async () => {
  const dir = tempDir();
  // Started before anyone signed in: the computer's stand-in id owns it.
  const make = (claimedBy) => createStorageServer({
    rootDir: dir, tls: TLS, httpsOnly: true, claimedBy, ownerKey: 'k', secret: 's',
    sharePolicy: 'shared-classes', allowFriendSharedClasses: true, requireJoinApproval: true,
  });
  let server = make('stand-in-0001');
  try {
    const addr = await server.listen(0, '127.0.0.1');
    const url = `https://127.0.0.1:${addr.port}`;
    const owner = createRemoteStore(url, { token: 'k', pin: PIN });
    const anon = createRemoteStore(url, { pin: PIN });
    await owner.putClassInfo('early-class', { name: 'Made before sign-in', hidden: false });
    assert.equal(server.state().classes['early-class'].ownerId, 'stand-in-0001');
    // A computer stuck on its stand-in (older versions) already has the account's friends,
    // and here Alice herself is listed as one, signed in.
    const carol = friendDevice('u-carol');
    const alice = friendDevice('u-alice');
    await owner.syncFriends([carol.entry, alice.entry]);
    const aliceAsFriend = createRemoteStore(url, { token: await alice.signIn(anon), pin: PIN });
    await aliceAsFriend.classDirectory();

    // Alice signs in: the stand-in's class becomes hers, and the stand-in's record goes.
    server.updateConfig({ claimedBy: 'U-ALICE', adoptFrom: ['stand-in-0001'] });
    assert.equal(server.state().claimedBy, 'u-alice');
    assert.equal(server.state().classes['early-class'].ownerId, 'u-alice');
    assert.equal(server.state().users['stand-in-0001'], undefined);
    assert.equal(server.state().users['u-alice'].role, 'owner');
    // Her friends stay; her friend session doesn't.
    assert.equal(server.state().users['u-carol'].role, 'member');
    assert.equal(Object.values(server.state().sessions).some((sess) => sess.userId === 'u-alice'), false);
    await assert.rejects(() => aliceAsFriend.classDirectory(), (err) => err.status === 401);
    await owner.putClassInfo('alice-class', { name: 'Alice only', hidden: false, ownerId: 'u-alice' });

    // Bob signs in on the same computer: the server is his now, but Alice's classes stay hers.
    server.updateConfig({ claimedBy: 'u-bob', adoptFrom: ['stand-in-0001'] });
    assert.equal(server.state().classes['alice-class'].ownerId, 'u-alice');
    assert.equal(server.state().classes['early-class'].ownerId, 'u-alice');
    await owner.putClassInfo('bob-class', { name: 'Bob only', hidden: false, ownerId: 'u-bob' });

    // Bob's friend (who is Alice too) sees Bob's classes only, and can't ask to join Alice's.
    await owner.syncFriends([carol.entry, alice.entry]);
    assert.equal(server.state().users['u-alice'].role, 'member', "Alice's old owner record doesn't keep her out");
    const carolStore = createRemoteStore(url, { token: await carol.signIn(anon), pin: PIN });
    assert.deepEqual((await carolStore.classDirectory()).classes.map((c) => c.name), ['Bob only']);
    await assert.rejects(() => carolStore.requestJoinClass('alice-class'), (err) => err.status === 403);
    const aliceStore = createRemoteStore(url, { token: await alice.signIn(anon), pin: PIN });
    assert.deepEqual((await aliceStore.classDirectory()).classes.map((c) => c.name), ['Bob only']);

    // Alice signs in again: her classes are back for her friends. She was Bob's friend
    // here, so her friend record (and its session) gives way to the owner's.
    server.updateConfig({ claimedBy: 'u-alice', ownerName: 'Alice', adoptFrom: ['stand-in-0001'] });
    assert.equal(server.state().users['u-alice'].role, 'owner');
    assert.equal(server.state().users['u-alice'].displayName, 'Alice');
    assert.equal(Object.values(server.state().sessions).some((sess) => sess.userId === 'u-alice'), false);
    await assert.rejects(() => aliceStore.classDirectory(), (err) => err.status === 401);
    // Bob's friends are out too, until Alice's app sends hers.
    await assert.rejects(() => carolStore.classDirectory(), (err) => err.status === 401);
    assert.equal(server.state().users['u-carol'], undefined);
    await owner.syncFriends([carol.entry]);
    assert.equal(server.state().users['u-alice'].role, 'owner');
    const carolAgain = createRemoteStore(url, { token: await carol.signIn(anon), pin: PIN });
    assert.deepEqual((await carolAgain.classDirectory()).classes.map((c) => c.name).sort(), ['Alice only', 'Made before sign-in']);

    // Turned on again later: saved state names Alice until the app says Bob signed in.
    await server.close();
    server = make('u-bob');
    assert.equal(server.state().claimedBy, 'u-alice');
    server.updateConfig({ claimedBy: 'u-bob', adoptFrom: ['stand-in-0001'] });
    assert.equal(server.state().claimedBy, 'u-bob');
    assert.equal(server.state().users['u-bob'].displayName, 'Owner', "not Alice's name");
    assert.equal(server.state().classes['alice-class'].ownerId, 'u-alice');
  } finally {
    await server.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
