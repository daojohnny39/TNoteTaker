'use strict';

// Tests for src/renderer/library-core.js: the words and numbers on the home screen.

const test = require('node:test');
const assert = require('node:assert/strict');
const { formatBytes, formatDuration, bytesPerHour, storage, groupLectures, cardMeta, matches, DEFAULT_BYTES_PER_HOUR } = require('../src/renderer/library-core.js');

const MB = 1024 * 1024;

test('sizes read like a person would say them', () => {
  assert.equal(formatBytes(0), '0 KB');
  assert.equal(formatBytes(300), '1 KB');
  assert.equal(formatBytes(850 * 1024), '850 KB');
  assert.equal(formatBytes(14.23 * MB), '14 MB');
  assert.equal(formatBytes(4.26 * MB), '4.3 MB');
  assert.equal(formatBytes(50 * MB), '50 MB');
  assert.equal(formatBytes(-5), '0 KB');
});

test('lengths drop the parts that are zero', () => {
  assert.equal(formatDuration(0), '');
  assert.equal(formatDuration(45), '45 s');
  assert.equal(formatDuration(52 * 60 + 10), '52 min');
  assert.equal(formatDuration(3600), '1 h');
  assert.equal(formatDuration(3900), '1 h 5 min');
});

test('the hours left come from the lectures saved so far, once there are enough', () => {
  assert.equal(bytesPerHour([]), DEFAULT_BYTES_PER_HOUR);
  // Twenty minutes isn't enough to go by.
  assert.equal(bytesPerHour([{ size: 100_000, duration: 1200 }]), DEFAULT_BYTES_PER_HOUR);
  assert.equal(bytesPerHour([{ size: 40_000, duration: 3600 }, { size: 20_000, duration: 1800 }, { size: 5, duration: 0 }]), 40_000);
});

test('the storage bar turns amber, then red, and says how much room is left', () => {
  const lectures = [{ size: 40 * 1024, duration: 3600 }];
  const roomy = storage({ used: 5 * MB, quota: 30 * MB, lectures });
  assert.equal(roomy.level, 'ok');
  assert.equal(roomy.percent, 17);
  assert.equal(roomy.text, '5 MB of 30 MB used');
  assert.equal(roomy.left, 'Room for about 640 more hours of lectures');
  assert.equal(storage({ used: 41 * MB, quota: 50 * MB, lectures }).level, 'warn');
  const tight = storage({ used: 49.99 * MB, quota: 50 * MB, lectures });
  assert.equal(tight.level, 'full');
  assert.equal(tight.left, 'Room for less than an hour of lectures');
  const over = storage({ used: 60 * MB, quota: 50 * MB, lectures });
  assert.equal(over.fraction, 1);
  assert.equal(over.left, 'No room left for more lectures');
  assert.equal(storage({ used: 0, quota: 200 * MB, lectures }).left, 'Room for over 1,000 hours of lectures');
  assert.equal(storage({ used: 50 * MB - 80 * 1024, quota: 50 * MB, lectures }).left, 'Room for about 2 more hours of lectures');
});

test('lectures are grouped newest first: the last seven days, then by month', () => {
  const now = new Date(2026, 11, 2, 15, 0);
  const at = (...args) => new Date(...args).toISOString();
  const lectures = [
    { id: 'a', startedAt: at(2026, 11, 2, 9, 0) },
    { id: 'b', startedAt: at(2026, 11, 1, 23, 30) },
    { id: 'c', startedAt: at(2026, 10, 28, 10, 0) },
    { id: 'd', startedAt: at(2026, 10, 3, 10, 0) },
    { id: 'e', startedAt: at(2026, 9, 30, 10, 0) },
    { id: 'f', startedAt: at(2026, 11, 2, 14, 0) },
  ];
  const groups = groupLectures(lectures, now);
  assert.deepEqual(
    groups.map((g) => [g.label, g.lectures.map((l) => l.id).join('')]),
    [
      ['This week', 'fabc'],
      ['November 2026', 'd'],
      ['October 2026', 'e'],
    ],
  );
});

test('a card says when, how long, and how many notes', () => {
  const lecture = { startedAt: new Date(2026, 11, 2, 10, 14).toISOString(), duration: 52 * 60, noteCount: 18 };
  assert.equal(cardMeta(lecture), 'Wed, Dec 2 · 10:14 AM · 52 min · 18 notes');
  assert.equal(cardMeta({ ...lecture, duration: 0, noteCount: 1 }), 'Wed, Dec 2 · 10:14 AM · 1 note');
});

test('search matches every word, in the title, the topics or the date', () => {
  const lecture = { title: 'Biology 101', preview: 'Glycolysis · Krebs cycle', startedAt: new Date(2026, 11, 2, 10, 14).toISOString() };
  assert.ok(matches(lecture, ''));
  assert.ok(matches(lecture, 'krebs bio'));
  assert.ok(matches(lecture, 'dec 2'));
  assert.ok(!matches(lecture, 'krebs chemistry'));
});
