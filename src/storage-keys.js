'use strict';

// Which server a storage key may be sent to. Kept apart from main.js so it can be
// tested without Electron.

// A storage key belongs to the server it was given for, and only goes to that
// one: another URL with the old key would hand the key to that server. The key is
// tied to the URL when it's typed in its own field (a patch with the key and no
// URL), when it's new, or when main says so (`bindKey`: a claim, a sign-up, the
// account's own key). The same key coming back with another URL (the Test button
// sending a field the window didn't clear) stays tied to its old URL. A key typed
// before any URL is for the first URL typed after it.
function mergeStoragePrefs(before, cleaned, { bindKey = false } = {}) {
  const { storageKeyUrl: _fromWindow, ...patch } = cleaned;
  const next = { ...before, ...patch };
  if (patch.storageKey !== undefined) {
    const typed = patch.storageUrl === undefined;
    const fresh = patch.storageKey !== (before?.storageKey || '');
    if (bindKey || typed || fresh) next.storageKeyUrl = patch.storageKey ? next.storageUrl || '' : '';
  }
  const waiting = before?.storageKey && !before.storageUrl && !before.storageKeyUrl;
  if (waiting && patch.storageUrl && next.storageKey === before.storageKey && next.storageKeyUrl === '') {
    next.storageKeyUrl = patch.storageUrl;
  }
  return next;
}

// The storage key, only while the URL is the one it was given for.
function storageKeyFor(p) {
  return p?.storageKey && p.storageKeyUrl === p.storageUrl ? p.storageKey : '';
}

module.exports = { mergeStoragePrefs, storageKeyFor };
