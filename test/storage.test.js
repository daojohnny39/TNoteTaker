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
