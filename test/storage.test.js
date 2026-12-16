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
  encodeFriendCard,
  decodeFriendCard,
  createFolderStore,
  createRemoteStore,
  createStorageServer,
} = require('../src/storage.js');

function tempDir() {
  return fs.mkdtempSync(path.join(os.tmpdir(), 'tnt-storage-'));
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

test('unclaimed headless server supports claim, owner rules, friends, hidden classes, and invite codes', async () => {
  const dir = tempDir();
  const server = createStorageServer({ rootDir: dir });
  try {
    const addr = await server.listen(0, '127.0.0.1');
    const url = `http://127.0.0.1:${addr.port}`;
    const anon = createRemoteStore(url);

    // 1. Starts unclaimed and rejects wrong claim codes; claims once cleanly.
    const status0 = await anon.serverStatus();
    assert.equal(status0.claimed, false);
    const claimCode = server.state().claimCode;
    assert.ok(claimCode.startsWith('TNT-CLAIM-'));
    await assert.rejects(() => anon.claimServer({ claimCode: 'WRONG', ownerId: 'u-jack' }), (err) => err.status === 403);

    const claimed = await anon.claimServer({ claimCode, ownerId: 'u-jack', ownerName: 'Jack', serverName: 'Ubuntu Box' });
    assert.equal(claimed.ok, true);
    assert.ok(claimed.ownerKey);
    assert.equal(claimed.config.serverName, 'Ubuntu Box');
    await assert.rejects(() => anon.claimServer({ claimCode, ownerId: 'u-jack' }), (err) => err.status === 409);

    const owner = createRemoteStore(url, { token: claimed.ownerKey });

    // 2. Owner publishes one visible class and one hidden class with lecture contents.
    const body = Buffer.from('secret-class-notes');
    await owner.putClassInfo('vis-class', { shareId: 'vis-class', name: 'Biology 101', color: 'moss', hidden: false, ownerId: 'u-jack', ownerName: 'Jack' });
    await owner.putSharedLecture('vis-class', 'lec-1', { id: 'lec-1', title: 'Mitosis', authorId: 'u-jack', authorName: 'Jack' }, body);

    await owner.putClassInfo('hid-class', { shareId: 'hid-class', name: 'Secret Research', color: 'clay', hidden: true, ownerId: 'u-jack', ownerName: 'Jack' });
    await owner.putSharedLecture('hid-class', 'lec-2', { id: 'lec-2', title: 'Hidden Topic', authorId: 'u-jack', authorName: 'Jack' }, body);

    // 3. Friend registers -> non-owners cannot change server rules.
    const samReg = await anon.registerUser({ userId: 'u-sam', displayName: 'Sam' });
    const sam = createRemoteStore(url, { token: samReg.token });
    await assert.rejects(() => sam.updateServerConfig({ sharePolicy: 'owner-only' }), (err) => err.status === 403);

    // 4. Before friend approval, Sam cannot see Jack's class list or lecture contents.
    await assert.rejects(() => sam.getFriendClasses('u-jack'), (err) => err.status === 403);
    await assert.rejects(() => sam.listSharedLectures('vis-class'), (err) => err.status === 403);

    // 5. Sam sends friend request -> still blocked until Jack approves.
    const fr = await sam.requestFriend({ friendCode: claimed.user.friendCode });
    assert.equal(fr.friendship.status, 'pending');
    await assert.rejects(() => sam.getFriendClasses('u-jack'), (err) => err.status === 403);

    // 6. Jack approves friend -> Sam sees ONLY visible class names (NOT contents, and NEVER hidden classes).
    await owner.respondFriend(fr.friendship.id, 'approve');
    const jackClasses = await sam.getFriendClasses('u-jack');
    assert.deepEqual(jackClasses.classes.map((c) => [c.shareId, c.name]), [['vis-class', 'Biology 101']]);
    await assert.rejects(() => sam.listSharedLectures('vis-class'), (err) => err.status === 403);

    // 7. Hidden classes cannot be requested via friend directory — require invite code.
    await assert.rejects(() => sam.requestJoinClass('hid-class'), (err) => err.status === 403);

    // 8. Sam requests to join Biology 101 -> pending until Jack approves -> then Sam accesses lectures.
    const jr = await sam.requestJoinClass('vis-class');
    assert.equal(jr.status, 'pending');
    await assert.rejects(() => sam.listSharedLectures('vis-class'), (err) => err.status === 403);

    const ownerJoins = await owner.listJoinRequests();
    assert.equal(ownerJoins.incoming.length, 1);
    const approvedJoin = await owner.respondJoinRequest(ownerJoins.incoming[0].id, 'approve');
    assert.ok(approvedJoin.request.invite.startsWith('tnt-class:'));
    assert.equal((await sam.listSharedLectures('vis-class')).length, 1);

    // 9. A stranger who is NOT friends can join a hidden class using only its invite token.
    const hiddenToken = createClassToken(server.state().secret, { shareId: 'hid-class', ownerId: 'u-jack' });
    const stranger = createRemoteStore(url, { token: hiddenToken });
    assert.equal((await stranger.listSharedLectures('hid-class')).length, 1);

    // 10. Owner enables friend personal backups with a tight quota and verifies enforcement.
    await assert.rejects(() => sam.putPersonalLecture('u-sam', 'p1', { id: 'p1' }, Buffer.from('tiny')), (err) => err.status === 403);
    await owner.updateServerConfig({ allowFriendPersonalBackups: true, maxStoragePerFriendBytes: 10 });
    await sam.putPersonalLecture('u-sam', 'p1', { id: 'p1' }, Buffer.from('small'));
    await assert.rejects(() => sam.putPersonalLecture('u-sam', 'p2', { id: 'p2' }, Buffer.from('way-too-large-for-quota')), (err) => err.status === 413);
  } finally {
    await server.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('friends connect across separate storage servers and account-auth unlocks claimed server on any instance', async () => {
  const dirA = tempDir();
  const dirB = tempDir();
  const verifyAccountToken = async (token) => (token === 'jwt-jack' ? { id: 'acct-jack' } : { id: 'acct-other' });
  const serverA = createStorageServer({ rootDir: dirA, verifyAccountToken });
  const serverB = createStorageServer({ rootDir: dirB });

  try {
    const [addrA, addrB] = await Promise.all([serverA.listen(0, '127.0.0.1'), serverB.listen(0, '127.0.0.1')]);
    const urlA = `http://127.0.0.1:${addrA.port}`;
    const urlB = `http://127.0.0.1:${addrB.port}`;

    // Instance 1 claims Server A on Jack's account and creates a class on Server A.
    const claimA = await createRemoteStore(urlA).claimServer({
      claimCode: serverA.state().claimCode,
      ownerId: 'acct-jack',
      ownerName: 'Jack',
      serverName: 'Jack Ubuntu Server',
    });
    const jackOnA = createRemoteStore(urlA, { token: claimA.ownerKey });
    await jackOnA.putClassInfo('chem-1', {
      shareId: 'chem-1',
      name: 'Chemistry 101',
      color: 'ochre',
      hidden: false,
      ownerId: 'acct-jack',
      ownerName: 'Jack',
    });

    // Instance 2 (different laptop on same account) authenticates via Supabase JWT and configures rules.
    await assert.rejects(() => createRemoteStore(urlA).accountAuth('jwt-other'), (err) => err.status === 403);
    const unlocked = await createRemoteStore(urlA).accountAuth('jwt-jack');
    assert.equal(unlocked.ok, true);
    const secondLaptop = createRemoteStore(urlA, { token: unlocked.ownerKey });
    const cfg = await secondLaptop.updateServerConfig({ serverName: 'Jack Multi-Device Server' });
    assert.equal(cfg.config.serverName, 'Jack Multi-Device Server');

    // Sam has his OWN separate Server B.
    const claimB = await createRemoteStore(urlB).claimServer({
      claimCode: serverB.state().claimCode,
      ownerId: 'acct-sam',
      ownerName: 'Sam',
      serverName: 'Sam Home NAS',
    });

    // Jack shares his friend card; Sam uses his own Server B URL as `fromServerUrl` on Server A.
    const jackCard = encodeFriendCard({
      storageUrl: urlA,
      userId: 'acct-jack',
      displayName: 'Jack',
      friendCode: claimA.user.friendCode,
    });
    const parsedCard = decodeFriendCard(jackCard);
    const samOnA = await createRemoteStore(parsedCard.storageUrl).registerUser({ userId: 'acct-sam', displayName: 'Sam' });
    const samPeerA = createRemoteStore(parsedCard.storageUrl, { token: samOnA.token });
    const fr = await samPeerA.requestFriend({
      friendCode: parsedCard.friendCode,
      targetUserId: parsedCard.userId,
      fromServerUrl: urlB,
    });
    await secondLaptop.respondFriend(fr.friendship.id, 'approve');

    // Sam still keeps his own Server B storage untouched while viewing Jack's non-hidden class on Server A.
    assert.equal((await createRemoteStore(urlB, { token: claimB.ownerKey }).getServerConfig()).config.serverName, 'Sam Home NAS');
    const visibleOnA = await samPeerA.getFriendClasses('acct-jack');
    assert.deepEqual(visibleOnA.classes.map((c) => c.name), ['Chemistry 101']);
  } finally {
    await Promise.all([serverA.close(), serverB.close()]);
    fs.rmSync(dirA, { recursive: true, force: true });
    fs.rmSync(dirB, { recursive: true, force: true });
  }
});

test('pre-owned host gives owner a friend code and restricts friends to adding own lectures in owner-shared classes', async () => {
  const dir = tempDir();
  const srv = createStorageServer({
    rootDir: dir,
    claimedBy: 'owner-uid',
    ownerName: 'Owner',
    ownerKey: 'host-owner-key',
    secret: 'host-secret',
    sharePolicy: 'shared-classes',
    allowFriendPersonalBackups: false,
    requireFriendApproval: false,
    requireJoinApproval: false,
  });
  try {
    const addr = await srv.listen(0, '127.0.0.1');
    const url = `http://127.0.0.1:${addr.port}`;
    const owner = createRemoteStore(url, { token: 'host-owner-key' });

    const ownerFriends = await owner.listFriends();
    assert.match(ownerFriends.me.friendCode, /^FR-[A-Z0-9]{4}-[A-Z0-9]{4}$/);

    await owner.putClassInfo('shared-bio', {
      shareId: 'shared-bio',
      name: 'Bio 101',
      color: 'moss',
      hidden: false,
      ownerId: 'owner-uid',
      ownerName: 'Owner',
    });
    await owner.putSharedLecture('shared-bio', 'owner-lec-1', {
      id: 'owner-lec-1',
      title: 'Owner Lecture',
      authorId: 'owner-uid',
      authorName: 'Owner',
    }, Buffer.from('owner-audio'));

    const minted = await owner.createClassInvite('shared-bio');
    assert.ok(minted.shareToken);
    assert.ok(minted.invite.startsWith('tnt-class:'));

    // Friend registers and requests friendship + class join.
    const friendReg = await createRemoteStore(url).registerUser({ userId: 'friend-uid', displayName: 'Friend' });
    const friend = createRemoteStore(url, { token: friendReg.token });
    await friend.requestFriend({ friendCode: ownerFriends.me.friendCode });
    await friend.requestJoinClass('shared-bio');

    // Friend cannot create a new class on owner's server or overwrite owner's class/lecture.
    await assert.rejects(
      () => friend.putClassInfo('friend-new-class', { shareId: 'friend-new-class', name: 'Spam Class' }),
      (err) => err.status === 403,
    );
    await assert.rejects(
      () => friend.putClassInfo('shared-bio', { shareId: 'shared-bio', name: 'Hijacked', ownerId: 'friend-uid' }),
      (err) => err.status === 403,
    );
    await assert.rejects(
      () => friend.putSharedLecture('shared-bio', 'owner-lec-1', { id: 'owner-lec-1', title: 'Hijack' }, Buffer.from('bad')),
      (err) => err.status === 403,
    );

    // Friend CAN add their own recording into the owner-shared class!
    await friend.putSharedLecture('shared-bio', 'friend-lec-1', {
      id: 'friend-lec-1',
      title: 'Friend Lecture',
      authorId: 'friend-uid',
      authorName: 'Friend',
    }, Buffer.from('friend-audio'));
    const list = await owner.listSharedLectures('shared-bio');
    assert.equal(list.length, 2);

    // Server reports disk & TNoteTaker storage metrics and enforces maxServerStorageBytes.
    const cfgBefore = await owner.getServerConfig();
    assert.equal(typeof cfgBefore.storage.tntUsedBytes, 'number');
    assert.equal(typeof cfgBefore.storage.diskTotalBytes, 'number');
    assert.equal(typeof cfgBefore.storage.diskFreeBytes, 'number');
    assert.equal(typeof cfgBefore.storage.otherAppsBytes, 'number');
    assert.equal(typeof cfgBefore.storage.tntFreeBytes, 'number');

    const capped = await owner.updateServerConfig({ maxServerStorageBytes: cfgBefore.storage.tntUsedBytes + 10 });
    assert.equal(capped.config.maxServerStorageBytes, cfgBefore.storage.tntUsedBytes + 10);
    assert.ok(capped.storage.tntFreeBytes <= 10);

    await assert.rejects(
      () => owner.putSharedLecture('shared-bio', 'owner-lec-too-big', { id: 'owner-lec-too-big', title: 'Big' }, Buffer.alloc(200, 1)),
      (err) => err.status === 413,
    );
  } finally {
    await srv.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
