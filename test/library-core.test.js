'use strict';

// Tests for src/renderer/library-core.js: the words and numbers on the home screen.

const test = require('node:test');
const assert = require('node:assert/strict');
const {
  formatBytes,
  formatDuration,
  bytesPerHour,
  storage,
  groupLectures,
  cardMeta,
  matches,
  CLASS_COLORS,
  nextColor,
  classStats,
  sortClasses,
  tileMeta,
  classMeta,
  sameName,
  authorLabel,
  transcriptionScore,
  groupSharedSessions,
  DEFAULT_BYTES_PER_HOUR,
} = require('../src/renderer/library-core.js');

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

test('search finds a lecture by the name of its class too', () => {
  const lecture = { title: 'Garbage collection', preview: 'Reference counting', startedAt: '2026-12-07T17:12:00Z', duration: 1920, noteCount: 51 };
  assert.equal(matches(lecture, 'testing'), false);
  assert.equal(matches(lecture, 'testing', 'Software Testing'), true);
  assert.equal(matches(lecture, 'software garbage', 'Software Testing'), true);
});

test('a new class gets a color no class has yet, or the one fewest have', () => {
  assert.equal(CLASS_COLORS.length, 6);
  assert.equal(nextColor([]), 'clay');
  assert.equal(nextColor([{ color: 'clay' }, { color: 'moss' }]), 'ochre');
  const all = CLASS_COLORS.map((c) => ({ color: c.id }));
  assert.equal(nextColor(all), 'clay');
  assert.equal(nextColor([...all, { color: 'clay' }, { color: 'ochre' }]), 'moss');
  // A color this version doesn't know doesn't count.
  assert.equal(nextColor([{ color: 'saffron' }]), 'clay');
});

test('class tiles lead with the class whose lecture is newest, or the one made since', () => {
  const classes = [
    { id: 'pl', name: 'Programming Languages', createdAt: '2026-11-01T00:00:00Z' },
    { id: 'st', name: 'Software Testing', createdAt: '2026-11-01T00:00:00Z' },
    { id: 'new', name: 'Biology', createdAt: '2026-12-08T09:00:00Z' },
    { id: 'old', name: 'Art', createdAt: '2026-09-01T00:00:00Z' },
  ];
  const lectures = [
    { id: 'a', classId: 'pl', startedAt: '2026-12-07T17:12:00Z', duration: 1920 },
    { id: 'b', classId: 'pl', startedAt: '2026-12-04T17:18:00Z', duration: 900 },
    { id: 'c', classId: 'st', startedAt: '2026-11-19T16:00:00Z', duration: 2400 },
    { id: 'd', classId: null, startedAt: '2026-12-02T18:00:00Z', duration: 3660 },
    { id: 'e', classId: 'gone', startedAt: '2026-12-01T18:00:00Z', duration: 60 },
  ];
  // A lecture whose class is gone is in none.
  const known = new Set(classes.map((c) => c.id));
  const { stats, none } = classStats(classes, lectures, (l) => (known.has(l.classId) ? l.classId : null));
  assert.deepEqual(stats.get('pl'), { count: 2, duration: 2820, last: Date.parse('2026-12-07T17:12:00Z') });
  assert.equal(none.count, 2);
  assert.deepEqual(sortClasses(classes, stats).map((c) => c.id), ['new', 'pl', 'st', 'old']);
  assert.equal(tileMeta(stats.get('pl')), `2 lectures · last one ${new Date('2026-12-07T17:12:00Z').toLocaleDateString('en-US', { weekday: 'short', month: 'short', day: 'numeric' })}`);
  assert.equal(tileMeta(stats.get('old')), 'No lectures yet');
  assert.equal(classMeta(stats.get('pl')), '2 lectures · 47 min');
  assert.equal(classMeta({ count: 3, duration: 4560 }), '3 lectures · 1 h 16 min');
  assert.equal(classMeta({ count: 1, duration: 0 }), '1 lecture');
  assert.equal(classMeta({ count: 0, duration: 0 }), 'No lectures yet');
});

test('class names match whatever their case and spacing', () => {
  const classes = [{ id: 'pl', name: 'Programming Languages' }];
  assert.equal(sameName(classes, '  programming   languages ')?.id, 'pl');
  assert.equal(sameName(classes, 'Programming'), null);
  assert.equal(sameName(classes, '   '), null);
});

test('shared class sessions pick the best transcription and keep alternatives', () => {
  const bio = 'bio-101';
  const missed = {
    id: 'a',
    classId: bio,
    authorId: 'u-alex',
    authorName: 'Alex',
    startedAt: '2026-12-07T10:02:00Z',
    duration: 900,
    wordCount: 1100,
    noteCount: 5,
    size: 18_000,
  };
  const complete = {
    id: 'b',
    classId: bio,
    authorId: 'u-sam',
    authorName: 'Sam',
    startedAt: '2026-12-07T10:00:00Z',
    duration: 3100,
    wordCount: 5400,
    noteCount: 24,
    size: 92_000,
    preview: 'Cellular respiration',
  };
  const nextDay = {
    id: 'c',
    classId: bio,
    authorId: 'u-alex',
    authorName: 'Alex',
    startedAt: '2026-12-09T10:00:00Z',
    duration: 2800,
    wordCount: 4100,
    noteCount: 16,
  };

  assert.ok(transcriptionScore(complete) > transcriptionScore(missed));
  assert.equal(authorLabel(complete, 'u-alex'), 'Sam');
  assert.equal(authorLabel(missed, 'u-alex'), 'You');

  const sessions = groupSharedSessions([missed, complete, nextDay], { sharedClassIds: new Set([bio]) });
  assert.equal(sessions.length, 2);
  assert.equal(sessions[0].primary.id, 'c');
  assert.equal(sessions[0].others.length, 0);
  assert.equal(sessions[1].primary.id, 'b');
  assert.equal(sessions[1].best.id, 'b');
  assert.deepEqual(sessions[1].others.map((o) => o.id), ['a']);

  // A manual override promotes the classmate's version without losing the automatic best reference.
  const overridden = groupSharedSessions([missed, complete], {
    sharedClassIds: new Set([bio]),
    preferredIds: new Set(['a']),
  });
  assert.equal(overridden[0].primary.id, 'a');
  assert.equal(overridden[0].best.id, 'b');
  assert.deepEqual(overridden[0].others.map((o) => o.id), ['b']);
  // Your own recording is the card you see, even when a classmate's scores higher.
  const mine = groupSharedSessions([missed, complete], { sharedClassIds: new Set([bio]), selfId: 'u-alex' });
  assert.equal(mine[0].primary.id, 'a');
  assert.equal(mine[0].best.id, 'b');
  // The lecture recording right now stays on top of a choice made earlier.
  const live = groupSharedSessions([missed, complete], { sharedClassIds: new Set([bio]), selfId: 'u-alex', preferredIds: ['b'], pinnedIds: ['a'] });
  assert.equal(live[0].primary.id, 'a');
});
