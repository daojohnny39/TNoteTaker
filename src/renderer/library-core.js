'use strict';

// The lecture list on the home screen, without the DOM: how much storage is
// left, how lectures are grouped by date, the words on each card, and the
// classes' tiles. app.js draws it; src/library.js keeps the lectures themselves.
//
// No DOM here, so it also runs under Node for the tests in test/.

(function (root) {
  // What an hour of lecture takes once saved (transcript, notes and voices,
  // compressed), until the account's own lectures say otherwise.
  const DEFAULT_BYTES_PER_HOUR = 60 * 1024;
  const WARN_AT = 0.8; // the bar turns amber...
  const FULL_AT = 0.95; // ...and red

  const plural = (n, word) => `${n.toLocaleString('en-US')} ${word}${n === 1 ? '' : /(s|sh|ch|x)$/.test(word) ? 'es' : 's'}`;

  // 0 KB, 850 KB, 14.2 MB, 50 MB.
  function formatBytes(bytes) {
    const n = Math.max(0, Number(bytes) || 0);
    if (n < 1024 * 1024) return `${Math.ceil(n / 1024)} KB`;
    const mb = n / (1024 * 1024);
    return `${mb >= 10 || Number.isInteger(mb) ? Math.round(mb) : mb.toFixed(1)} MB`;
  }

  // 45 s, 52 min, 1 h 5 min.
  function formatDuration(seconds) {
    const s = Math.max(0, Math.round(Number(seconds) || 0));
    if (s < 60) return s ? `${s} s` : '';
    const minutes = Math.round(s / 60);
    if (minutes < 60) return `${minutes} min`;
    const h = Math.floor(minutes / 60);
    const m = minutes % 60;
    return m ? `${h} h ${m} min` : `${h} h`;
  }

  // How much an hour of lecture takes, from the lectures saved so far.
  function bytesPerHour(lectures) {
    let size = 0;
    let seconds = 0;
    for (const lecture of lectures) {
      if (!(lecture.size > 0 && lecture.duration > 0)) continue;
      size += lecture.size;
      seconds += lecture.duration;
    }
    // Half an hour of lectures before trusting them over the default.
    return seconds >= 1800 ? (size / seconds) * 3600 : DEFAULT_BYTES_PER_HOUR;
  }

  // The storage bar: how full, in what color, and the words around it.
  function storage({ used, quota, lectures = [] }) {
    const total = Math.max(1, Number(quota) || 1);
    const taken = Math.max(0, Number(used) || 0);
    const fraction = Math.min(1, taken / total);
    const level = fraction >= FULL_AT ? 'full' : fraction >= WARN_AT ? 'warn' : 'ok';
    const hours = Math.max(0, total - taken) / bytesPerHour(lectures);
    let left;
    if (taken >= total) left = 'No room left for more lectures';
    else if (hours < 1) left = 'Room for less than an hour of lectures';
    else if (hours >= 1000) left = 'Room for over 1,000 hours of lectures';
    else left = `Room for about ${plural(Math.floor(hours), 'more hour')} of lectures`;
    return {
      fraction,
      level,
      percent: Math.round(fraction * 100),
      text: `${formatBytes(taken)} of ${formatBytes(total)} used`,
      left,
    };
  }

  const DAY = 24 * 60 * 60 * 1000;
  const startOfDay = (date) => new Date(date.getFullYear(), date.getMonth(), date.getDate()).getTime();

  // Newest first, in groups: the last seven days, then each month. Each card
  // says its own day, so a week of lectures sits together in one grid.
  function groupLectures(lectures, now = new Date()) {
    const today = startOfDay(now);
    const sorted = [...lectures].sort((a, b) => timeOf(b) - timeOf(a));
    const groups = [];
    for (const lecture of sorted) {
      const when = new Date(timeOf(lecture));
      const label = startOfDay(when) >= today - 6 * DAY ? 'This week' : when.toLocaleDateString('en-US', { month: 'long', year: 'numeric' });
      if (groups.at(-1)?.label !== label) groups.push({ label, lectures: [] });
      groups.at(-1).lectures.push(lecture);
    }
    return groups;
  }

  function timeOf(lecture) {
    const t = Date.parse(lecture.startedAt || lecture.editedAt || '');
    return Number.isFinite(t) ? t : 0;
  }

  // "Tue, Dec 2"
  const shortDate = (time) => new Date(time).toLocaleDateString('en-US', { weekday: 'short', month: 'short', day: 'numeric' });

  // "Tue, Dec 2 · 10:14 AM · 52 min · 18 notes"
  function cardMeta(lecture) {
    const when = new Date(timeOf(lecture));
    const parts = [shortDate(when), when.toLocaleTimeString('en-US', { hour: 'numeric', minute: '2-digit' })];
    const length = formatDuration(lecture.duration);
    if (length) parts.push(length);
    if (lecture.noteCount > 0) parts.push(plural(lecture.noteCount, 'note'));
    return parts.join(' · ');
  }

  // Whether a lecture matches what's typed in the search box. `className`: the
  // class it's in, so typing a class's name finds its lectures.
  function matches(lecture, query, className = '') {
    const words = String(query || '').toLowerCase().split(/\s+/).filter(Boolean);
    if (!words.length) return true;
    const text = `${lecture.title || ''} ${lecture.preview || ''} ${cardMeta(lecture)} ${className || ''}`.toLowerCase();
    return words.every((word) => text.includes(word));
  }

  // --- Classes ---------------------------------------------------------------

  // The swatches a class can have, in the order the New class dialog shows
  // them. styles in home.css; src/library.js keeps any short word, so a color
  // added here later survives an older version.
  const CLASS_COLORS = [
    { id: 'clay', name: 'Clay' },
    { id: 'ochre', name: 'Ochre' },
    { id: 'moss', name: 'Moss' },
    { id: 'teal', name: 'Teal' },
    { id: 'indigo', name: 'Indigo' },
    { id: 'plum', name: 'Plum' },
  ];
  const MAX_CLASS_NAME = 60;

  // The color a new class starts with: the first one no class has, or else
  // the one the fewest have.
  function nextColor(classes) {
    const used = new Map(CLASS_COLORS.map((c) => [c.id, 0]));
    for (const c of classes) if (used.has(c.color)) used.set(c.color, used.get(c.color) + 1);
    let best = CLASS_COLORS[0].id;
    for (const [id, count] of used) if (count < used.get(best)) best = id;
    return best;
  }

  // How many lectures each class has, how long they run, and when the newest
  // was. `classOf(lecture)` says which class a lecture is in (an id, or null).
  function classStats(classes, lectures, classOf) {
    const stats = new Map(classes.map((c) => [c.id, { count: 0, duration: 0, last: 0 }]));
    const none = { count: 0, duration: 0, last: 0 };
    for (const lecture of lectures) {
      const entry = stats.get(classOf(lecture)) || none;
      entry.count++;
      entry.duration += Math.max(0, Number(lecture.duration) || 0);
      entry.last = Math.max(entry.last, timeOf(lecture));
    }
    return { stats, none };
  }

  // The order of the class tiles: the class with the newest lecture first, so
  // this term's classes lead and old ones sink. A class made after its newest
  // lecture (or with none yet) counts from when it was made.
  function sortClasses(classes, stats) {
    const made = (c) => {
      const t = Date.parse(c.createdAt || '');
      return Number.isFinite(t) ? t : 0;
    };
    const key = (c) => Math.max(stats.get(c.id)?.last || 0, made(c));
    return [...classes].sort((a, b) => key(b) - key(a) || a.name.localeCompare(b.name));
  }

  // Under a class tile's name: "3 lectures · last one Mon, Dec 7".
  function tileMeta({ count, last }) {
    if (!count) return 'No lectures yet';
    return `${plural(count, 'lecture')} · last one ${shortDate(last)}`;
  }

  // Under a class screen's name: "3 lectures · 1 h 16 min".
  function classMeta({ count, duration }) {
    if (!count) return 'No lectures yet';
    const length = formatDuration(duration);
    return length ? `${plural(count, 'lecture')} · ${length}` : plural(count, 'lecture');
  }

  // A class with this name, whatever its case and spacing, or null.
  function sameName(classes, name) {
    const key = String(name || '').replace(/\s+/g, ' ').trim().toLowerCase();
    return (key && classes.find((c) => c.name.toLowerCase() === key)) || null;
  }

  const api = {
    formatBytes,
    formatDuration,
    bytesPerHour,
    storage,
    groupLectures,
    shortDate,
    cardMeta,
    matches,
    CLASS_COLORS,
    MAX_CLASS_NAME,
    nextColor,
    classStats,
    sortClasses,
    tileMeta,
    classMeta,
    sameName,
    plural,
    DEFAULT_BYTES_PER_HOUR,
  };
  if (typeof module === 'object' && module.exports) module.exports = api;
  else root.LibraryCore = api;
})(typeof globalThis !== 'undefined' ? globalThis : this);
