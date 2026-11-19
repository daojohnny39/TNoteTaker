'use strict';

// Tests for src/renderer/voices.js. Voice prints are made up: each voice is a
// random direction, and each utterance is that direction plus a little noise, so
// one voice's prints are ~0.9 alike and different voices' are ~0.

const test = require('node:test');
const assert = require('node:assert/strict');
const { VoiceFilter, answers, isQuestion, similarity, terms, topicScore } = require('../src/renderer/voices.js');

const DIM = 192;

function random(seed) {
  let x = seed >>> 0;
  return () => {
    x = (x * 1664525 + 1013904223) >>> 0;
    return x / 2 ** 32 - 0.5;
  };
}

function unit(vector) {
  const length = Math.hypot(...vector);
  return Float32Array.from(vector, (x) => x / length);
}

const voiceBase = new Map();
let noiseSeed = 1;
function print(voice, noise = 0.25) {
  if (!voiceBase.has(voice)) {
    const rand = random(voice.length * 7919 + voice.charCodeAt(0));
    voiceBase.set(voice, unit(Array.from({ length: DIM }, rand)));
  }
  const base = voiceBase.get(voice);
  const rand = random(noiseSeed++);
  return unit(Array.from(base, (x) => x + rand() * noise * 0.25));
}

// Feeds utterances in order; each is [voice, text, seconds of speech, gap before it].
function play(filter, utterances, { clock = 0 } = {}) {
  let time = clock;
  const turns = [];
  for (const [voice, text, seconds = 4, gap = 1] of utterances) {
    time += gap;
    const embedding = voice ? print(voice) : null;
    const { turn } = filter.add({ text, start: time, end: time + seconds, embedding, seconds });
    turns.push(turn);
    time += seconds;
  }
  return { turns, time };
}

const LECTURE = [
  ['prof', 'Today we are talking about cellular respiration and the mitochondria.', 8],
  ['prof', 'Cellular respiration has three stages: glycolysis, the Krebs cycle and the electron transport chain.', 8],
  ['prof', 'Glycolysis happens in the cytoplasm and splits glucose into pyruvate.', 8],
];

const statusOf = (filter, turn) => filter.view(turn).status;

test('made-up prints behave like real ones', () => {
  assert.ok(similarity(print('prof'), print('prof')) > 0.85);
  assert.ok(Math.abs(similarity(print('prof'), print('ann'))) < 0.3);
});

test('a single voice is kept, and named instructor once it has talked enough', () => {
  const filter = new VoiceFilter();
  const { turns } = play(filter, [['prof', 'Good morning everyone.', 5]]);
  assert.equal(filter.view(turns[0]).role, 'unknown');
  play(filter, LECTURE);
  assert.equal(filter.turns.length, 1);
  assert.deepEqual(filter.view(turns[0]), { id: 1, speaker: 1, label: 'Instructor', role: 'instructor', status: 'kept', reason: '' });
});

test('side talk before the lecture is folded away once the instructor is known', () => {
  const filter = new VoiceFilter();
  const { turns } = play(filter, [
    ['ann', 'Did you go to the game on Saturday?', 3],
    ['bob', 'Yeah, we lost in overtime.', 3],
  ]);
  assert.equal(statusOf(filter, turns[0]), 'kept'); // nobody is the instructor yet
  play(filter, LECTURE);
  assert.equal(filter.view(turns[0]).role, 'other');
  assert.equal(statusOf(filter, turns[0]), 'ignored');
  assert.equal(statusOf(filter, turns[1]), 'ignored');
});

test('a question about the material is kept right away', () => {
  const filter = new VoiceFilter();
  play(filter, LECTURE);
  const { turns } = play(filter, [['ann', 'Sorry, does glycolysis need oxygen?', 3]]);
  assert.deepEqual([statusOf(filter, turns[0]), filter.view(turns[0]).reason], ['kept', 'topic']);
});

test('a question the instructor answers is kept', () => {
  const filter = new VoiceFilter();
  play(filter, LECTURE);
  const { turns } = play(filter, [['ann', 'Will this be on the exam?', 2]]);
  assert.equal(statusOf(filter, turns[0]), 'pending');
  play(filter, [['prof', 'Yes, know the totals for each stage.', 4, 0.8]]);
  assert.deepEqual([statusOf(filter, turns[0]), filter.view(turns[0]).reason], ['kept', 'answered']);
});

test('an answer that starts by echoing the question counts', () => {
  const filter = new VoiceFilter();
  play(filter, LECTURE);
  const { turns } = play(filter, [
    ['ann', 'Could you go back to the last slide?', 2],
    ['prof', 'Here is that slide again.', 3, 0.8],
  ]);
  assert.equal(statusOf(filter, turns[0]), 'kept');
});

test('side talk during the lecture is left out', () => {
  const filter = new VoiceFilter();
  play(filter, LECTURE);
  const { turns } = play(filter, [
    ['ann', 'Do you want to grab pizza after this?', 2],
    ['bob', 'Sure, the place on Main Street? I am starving.', 3, 0.5],
    ['prof', "Let's look at the numbers for each stage.", 5, 1],
  ]);
  assert.equal(statusOf(filter, turns[0]), 'ignored'); // answered by another student
  assert.equal(statusOf(filter, turns[1]), 'ignored'); // the instructor just carries on
});

test('a phone call ending in "okay?" is left out even though the instructor speaks next', () => {
  const filter = new VoiceFilter();
  play(filter, LECTURE);
  const { turns } = play(filter, [
    ['cal', "Hey Mom, I can't talk right now. I'll call you back in an hour, okay?", 4],
    ['prof', 'Now, back to the electron transport chain.', 4, 1],
  ]);
  assert.equal(statusOf(filter, turns[0]), 'ignored');
});

test('a question answered too late does not count as answered', () => {
  const filter = new VoiceFilter();
  play(filter, LECTURE);
  const { turns } = play(filter, [
    ['ann', 'Will this be on the exam?', 2],
    ['prof', 'Yes.', 1.5, 12],
  ]);
  assert.equal(statusOf(filter, turns[0]), 'ignored');
});

test('an unanswered question is decided when the input stops', () => {
  const filter = new VoiceFilter();
  play(filter, LECTURE);
  const { turns } = play(filter, [['ann', 'Is anyone sitting here?', 2]]);
  assert.equal(statusOf(filter, turns[0]), 'pending');
  const changed = filter.finish();
  assert.deepEqual(changed, [turns[0]]);
  assert.equal(statusOf(filter, turns[0]), 'ignored');
});

test('the user can keep or leave out a turn, and that sticks', () => {
  const filter = new VoiceFilter();
  play(filter, LECTURE);
  const { turns } = play(filter, [
    ['ann', 'Do you want to grab pizza after this?', 2],
    ['prof', 'Moving on to the Krebs cycle.', 4],
  ]);
  assert.equal(statusOf(filter, turns[0]), 'ignored');
  assert.deepEqual(filter.override(turns[0].id, 'kept'), [turns[0]]);
  assert.deepEqual([statusOf(filter, turns[0]), filter.view(turns[0]).reason], ['kept', 'yours']);
  play(filter, [['bob', 'Totally unrelated.', 2]]);
  assert.equal(statusOf(filter, turns[0]), 'kept');
});

test('turning the filter off keeps everything', () => {
  const filter = new VoiceFilter();
  play(filter, LECTURE);
  const { turns } = play(filter, [
    ['ann', 'Do you want to grab pizza after this?', 2],
    ['prof', 'Moving on to the Krebs cycle.', 4],
  ]);
  assert.equal(statusOf(filter, turns[0]), 'ignored');
  filter.setEnabled(false);
  assert.equal(statusOf(filter, turns[0]), 'kept');
  filter.setEnabled(true);
  assert.equal(statusOf(filter, turns[0]), 'ignored');
});

test('utterances too short to recognize go to the instructor', () => {
  const filter = new VoiceFilter();
  play(filter, LECTURE);
  play(filter, [['ann', 'Will this be on the exam?', 2]]);
  const { turns } = play(filter, [[null, 'Yes.', 0.4, 0.5]]);
  assert.equal(filter.view(turns[0]).role, 'instructor');
  assert.equal(filter.speakers.length, 2);
});

test('a short print only joins a voice it clearly matches', () => {
  const filter = new VoiceFilter();
  play(filter, LECTURE);
  const { turn } = filter.add({ text: 'Right.', start: 100, end: 101, embedding: print('zed'), seconds: 0.9 });
  assert.equal(filter.view(turn).role, 'instructor'); // too short to start a new voice
  assert.equal(filter.speakers.length, 1);
});

test('two voices that turn out to be one person are merged', () => {
  const filter = new VoiceFilter();
  play(filter, LECTURE);
  const prof = voiceBase.get('prof');
  const other = print('drift', 0);
  // Halfway between the instructor's voice and another one: unlike enough to start a voice...
  const half = unit(Array.from(prof, (x, i) => x + other[i] * 1.5));
  filter.add({ text: 'And so on.', start: 50, end: 54, embedding: half, seconds: 4 });
  assert.equal(filter.speakers.length, 2);
  // ...but then the instructor sounds like something between the two, and the two voices merge.
  const between = unit(Array.from(prof, (x, k) => x + half[k] * 1.2));
  filter.add({ text: 'More about glycolysis.', start: 60, end: 64, embedding: between, seconds: 4 });
  assert.equal(filter.speakers.length, 1);
  assert.ok(filter.turns.every((t) => filter.view(t).role === 'instructor'));
});

test('a voice that talks much more takes over as instructor', () => {
  const filter = new VoiceFilter();
  play(filter, LECTURE);
  assert.equal(filter.instructor, 1);
  play(filter, Array.from({ length: 8 }, () => ['guest', 'Thanks for having me. Let me talk about photosynthesis.', 6]));
  assert.equal(filter.instructor, 2);
});

test('only turns whose view changed are reported', () => {
  const filter = new VoiceFilter();
  play(filter, LECTURE);
  const { turn, changed } = filter.add({ text: 'Moving on.', start: 40, end: 43, embedding: print('prof'), seconds: 3 });
  assert.equal(turn, filter.turns[0]);
  assert.deepEqual(changed, []);
});

test('answers() reads the start of the reply and a reply stuck to the question', () => {
  assert.ok(answers('Yes, know the totals.', 'Is this on the exam?'));
  assert.ok(answers('Um, good question. It depends.', 'Why?'));
  assert.ok(answers('Know the totals for each stage.', 'Will we need to memorize those numbers for the exam? Yes.'));
  assert.ok(!answers('Okay, so moving on.', 'Is anyone sitting here?'));
  assert.ok(!answers('For next time, read chapter 9.', "Sure, the place on Main Street? I'm starving."));
});

test('isQuestion() spots questions with or without a question mark', () => {
  assert.ok(isQuestion('Does it need oxygen?'));
  assert.ok(isQuestion('Sorry, does it need oxygen'));
  assert.ok(!isQuestion('My shift starts at six.'));
});

test('terms() and topicScore() ignore everyday words', () => {
  assert.deepEqual(terms("The cell's three stages were labeled"), ['cell', 'thre', 'stag', 'label']);
  const lecture = new Map(terms('the main product, the main stages, glycolysis and more glycolysis').map((w) => [w, 2]));
  assert.equal(topicScore(terms('the place on Main Street'), lecture), 0);
  assert.equal(topicScore(terms('does glycolysis need oxygen'), lecture), 1);
});
