'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { mergeStoragePrefs, storageKeyFor } = require('../src/storage-keys.js');

const start = { storageMode: 'remote', storageUrl: 'http://a:1', storageKey: 'KEY-A', storageKeyUrl: 'http://a:1' };

test('a storage key only goes to the URL it was given for', () => {
  // A new URL: the old key isn't sent there.
  const moved = mergeStoragePrefs(start, { storageUrl: 'http://b:1' });
  assert.equal(storageKeyFor(moved), '');
  // The Test button sends the stale key field with the new URL: still not sent.
  const tested = mergeStoragePrefs(moved, { storageUrl: 'http://b:1', storageKey: 'KEY-A' });
  assert.equal(storageKeyFor(tested), '');
  // The window can't tie it itself.
  assert.equal(storageKeyFor(mergeStoragePrefs(moved, { storageUrl: 'http://b:1', storageKey: 'KEY-A', storageKeyUrl: 'http://b:1' })), '');
  // Typed into the key field (no URL with it): it's for the URL there now.
  assert.equal(storageKeyFor(mergeStoragePrefs(moved, { storageKey: 'KEY-A' })), 'KEY-A');
  // A different key with a URL is for that URL.
  assert.equal(storageKeyFor(mergeStoragePrefs(moved, { storageUrl: 'http://b:1', storageKey: 'KEY-B' })), 'KEY-B');
  // Main's own (a claim, the account's key) ties it even when it's the same key.
  assert.equal(storageKeyFor(mergeStoragePrefs(moved, { storageUrl: 'http://b:1', storageKey: 'KEY-A' }, { bindKey: true })), 'KEY-A');
  // Pasted before any URL: it's for the first URL typed after it.
  const early = mergeStoragePrefs({ storageUrl: '', storageKey: '', storageKeyUrl: '' }, { storageKey: 'KEY-C' });
  assert.equal(storageKeyFor(mergeStoragePrefs(early, { storageUrl: 'http://c:1' })), 'KEY-C');
  // But a URL cleared and retyped doesn't take the old URL's key along.
  const cleared = mergeStoragePrefs(start, { storageUrl: '' });
  assert.equal(storageKeyFor(mergeStoragePrefs(cleared, { storageUrl: 'http://evil:1' })), '');
});
