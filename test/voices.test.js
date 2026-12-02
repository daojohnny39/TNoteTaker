'use strict';

// Tests for src/renderer/voices.js. Voice prints are made up: each voice is a
// random direction, and each utterance is that direction plus a little noise, so
// one voice's prints are ~0.9 alike and different voices' are ~0.

const test = require('node:test');
const assert = require('node:assert/strict');
const { VoiceFilter, answers, isQuestion, similarity, splitLabel, terms, topicScore } = require('../src/renderer/voices.js');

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
  assert.deepEqual(filter.view(turns[0]), {
    id: 1,
    speaker: 1,
    label: 'Instructor',
    role: 'instructor',
    status: 'kept',
    reason: '',
    auto: 'kept',
    overridden: false,
  });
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

test('other voices are students, numbered in the order their tags first show', () => {
  const filter = new VoiceFilter();
  play(filter, [
    ['ann', 'Did you go to the game on Saturday?', 3],
    ['bob', 'Yeah, we lost in overtime.', 3],
  ]);
  play(filter, LECTURE);
  play(filter, [
    ['cat', 'Sorry, does glycolysis need oxygen?', 3],
    ['prof', 'No, glycolysis does not need oxygen.', 4],
    ['ann', 'Is pyruvate made in the cytoplasm?', 3],
  ]);
  assert.equal(filter.instructor, 3); // the third voice heard
  assert.deepEqual(
    filter.turns.map((t) => filter.view(t).label),
    ['Student 1', 'Student 2', 'Instructor', 'Student 3', 'Instructor', 'Student 1'],
  );
});

test('saved transcripts name students, and older ones voices', () => {
  assert.deepEqual(splitLabel('Student 2: Why four?'), { label: 'Student 2', text: 'Why four?' });
  assert.deepEqual(splitLabel('Voice 4: Will this be on the exam?'), { label: 'Voice 4', text: 'Will this be on the exam?' });
  assert.deepEqual(splitLabel('Instructor: Dr. Lee, office hours Tuesday.'), { label: '', text: 'Instructor: Dr. Lee, office hours Tuesday.' });
  assert.deepEqual(splitLabel('So C is four.'), { label: '', text: 'So C is four.' });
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

test('a voice that talks much more takes over as instructor, from then on only', () => {
  const filter = new VoiceFilter();
  const { turns: first } = play(filter, LECTURE);
  assert.equal(filter.instructor, 1);
  const { turns: guest } = play(
    filter,
    Array.from({ length: 8 }, () => ['guest', 'Thanks for having me. Let me talk about chloroplasts and sunlight.', 6]),
  );
  assert.equal(filter.instructor, 2);
  // What the first instructor said stays lecture, and so does all the guest said.
  assert.equal(filter.view(first[0]).role, 'instructor');
  assert.equal(statusOf(filter, first[0]), 'kept');
  assert.ok(guest.every((t) => filter.view(t).role === 'instructor'));
  // Later, the first instructor is just another voice, judged like one.
  const { turns: later } = play(filter, [
    ['prof', 'Do you want to grab pizza after this?', 2],
    ['guest', 'Back to sunlight.', 4],
  ]);
  assert.equal(filter.view(later[0]).role, 'other');
  assert.equal(statusOf(filter, later[0]), 'ignored');
  // Tagged as a student too: without knowing what's said, they sound like a
  // student who talked first and was briefly taken for the instructor.
  assert.equal(filter.view(later[0]).label, 'Student 1');
});

test('a student who talked first and was taken for the instructor is a student again', () => {
  const filter = new VoiceFilter();
  play(filter, [['ann', 'So this weekend we drove up to the lake, and the car broke down twice on the way there.', 24]]);
  assert.equal(filter.instructor, 1);
  play(filter, [...LECTURE, ...LECTURE]);
  assert.equal(filter.instructor, 2);
  const { turns } = play(filter, [['ann', 'Sorry, does glycolysis need oxygen?', 3]]);
  assert.deepEqual([filter.view(turns[0]).role, filter.view(turns[0]).label], ['other', 'Student 1']);
});

test("turns with no tag don't use up student numbers", () => {
  // Between the instructor's last turn and a guest's lecture, nobody is the
  // instructor, so turns there have no tag, unless the user overrode one.
  const takeover = (overrideBob) => {
    const filter = new VoiceFilter();
    play(filter, LECTURE);
    const { turns: bob } = play(filter, [['bob', 'Does glycolysis need oxygen?', 3]]);
    if (overrideBob) filter.override(bob[0].id, 'ignored');
    const { turns: ann } = play(filter, [['ann', 'Did you see the game on Saturday?', 3]]);
    play(filter, Array.from({ length: 5 }, () => ['guest', 'Chloroplasts turn sunlight into sugar.', 9]));
    const { turns: later } = play(filter, [['ann', 'Is that the reverse of cellular respiration?', 3]]);
    assert.deepEqual([filter.view(bob[0]).role, filter.view(ann[0]).role], ['unknown', 'unknown']);
    return [bob[0], ann[0], later[0]].map((t) => filter.view(t).label);
  };
  assert.deepEqual(takeover(false), [null, null, 'Student 1']);
  assert.deepEqual(takeover(true), ['Student 1', null, 'Student 2']);
});

test('a voice that takes over stops being a student, and the numbers close up', () => {
  const filter = new VoiceFilter();
  play(filter, LECTURE);
  const { turns: hello } = play(filter, [['guest', 'Hello everyone, I am visiting today to talk about photosynthesis in plants.', 9]]);
  const { turns: ann } = play(filter, [['ann', 'Is photosynthesis the reverse of cellular respiration?', 3]]);
  assert.deepEqual([filter.view(hello[0]).label, filter.view(ann[0]).label], ['Student 1', 'Student 2']);
  play(filter, Array.from({ length: 8 }, () => ['guest', 'Chloroplasts turn sunlight into sugar.', 6]));
  assert.equal(filter.instructor, filter.resolve(filter.turns.at(-1).speaker));
  assert.deepEqual([filter.view(hello[0]).label, filter.view(ann[0]).label], ['Instructor', 'Student 1']);
});

test('when two students turn out to be one voice, the numbers close up', () => {
  const filter = new VoiceFilter();
  play(filter, LECTURE);
  const { turns: first } = play(filter, [['ann', 'Does glycolysis need oxygen?', 3]]);
  const ann = voiceBase.get('ann');
  const other = print('drift3', 0);
  const half = unit(Array.from(ann, (x, i) => x + other[i] * 1.5)); // too unlike Ann to be her, at first
  const { turn: second } = filter.add({ text: 'Is pyruvate made in the cytoplasm?', start: 40, end: 43, embedding: half, seconds: 3 });
  const { turns: bob } = play(filter, [['bob', 'What does the Krebs cycle make?', 3]], { clock: 44 });
  const labels = () => [first[0], second, bob[0]].map((t) => filter.view(t).label);
  assert.deepEqual(labels(), ['Student 1', 'Student 2', 'Student 3']);
  const between = unit(Array.from(ann, (x, i) => x + half[i] * 1.2));
  filter.add({ text: 'And what about the electron transport chain?', start: 52, end: 58, embedding: between, seconds: 6 });
  assert.equal(filter.resolve(first[0].speaker), filter.resolve(second.speaker));
  assert.deepEqual(labels(), ['Student 1', 'Student 1', 'Student 2']);
});

test('when the voice model stops before an instructor is known, later words are all kept', () => {
  const filter = new VoiceFilter();
  play(filter, [
    ['prof', 'Today we are talking about cellular respiration.', 4],
    ['prof', 'It happens in the mitochondria.', 4],
    ['prof', 'There are three stages.', 4],
    ['ann', 'Did you go to the game?', 3],
  ]);
  // The voice model stops: no more prints, so nobody can be told apart.
  const later = ['First, glycolysis splits glucose.', 'Then the Krebs cycle.', 'Then the electron transport chain.'].map(
    (text, i) => filter.add({ text, start: 20 + i * 5, end: 24 + i * 5, voiceless: true }).turn,
  );
  filter.finish();
  assert.ok(later.every((t) => statusOf(filter, t) === 'kept' && filter.view(t).role === 'unknown'));
  assert.ok(later.every((t) => filter.view(t).label === null)); // no voice, no name
  assert.equal(statusOf(filter, filter.turns[1]), 'ignored'); // the chatter before it still goes
});

test("a host's quick interjection doesn't cut a guest lecturer's opening out", () => {
  const filter = new VoiceFilter();
  const { time } = play(filter, [
    ['host', 'Today we are talking about cellular respiration and the mitochondria.', 12],
    ['host', 'Glycolysis splits glucose into pyruvate in the cytoplasm.', 12, 5],
  ]);
  const { turns: opening, time: t2 } = play(
    filter,
    [['guest', 'Thanks. I study photosynthesis: chloroplasts turn sunlight into sugar.', 12, 5]],
    { clock: time },
  );
  const { turns: aside, time: t3 } = play(filter, [['host', 'Please continue.', 1.5, 5]], { clock: t2 });
  play(filter, Array.from({ length: 6 }, (_, i) => ['guest', 'Chlorophyll absorbs red and blue light.', 6, i ? 1 : 5]), { clock: t3 });
  assert.equal(filter.instructor, filter.resolve(filter.turns.at(-1).speaker));
  assert.equal(filter.view(opening[0]).role, 'instructor');
  assert.equal(statusOf(filter, opening[0]), 'kept');
  assert.equal(filter.view(aside[0]).role, 'instructor'); // the host's words stay the host's
  assert.equal(filter.view(filter.turns[0]).role, 'instructor');
});

test('a long silence ends a turn, so a good question does not carry later side talk', () => {
  const filter = new VoiceFilter();
  play(filter, LECTURE);
  const { turns } = play(filter, [
    ['ann', 'Does glycolysis need oxygen?', 2],
    ['ann', "Hey Mom, I can't talk right now. I'll call you back in an hour.", 4, 20],
    ['prof', 'Moving on to the Krebs cycle.', 4],
  ]);
  assert.notEqual(turns[0], turns[1]);
  assert.equal(statusOf(filter, turns[0]), 'kept');
  assert.equal(statusOf(filter, turns[1]), 'ignored');
});

test("the user's call survives the voice becoming the instructor, and can be undone", () => {
  const filter = new VoiceFilter();
  play(filter, LECTURE);
  const { turns } = play(filter, [
    ['ann', 'Do you want to grab pizza after this?', 2],
    ['prof', 'Moving on to the Krebs cycle.', 4],
  ]);
  filter.override(turns[0].id, 'ignored'); // what the filter decided anyway: nothing to remember
  assert.equal(turns[0].override, null);
  filter.override(turns[0].id, 'kept');
  // Ann goes on to talk far more than anyone and becomes the instructor.
  play(filter, Array.from({ length: 8 }, () => ['ann', 'Let me explain chloroplasts and sunlight.', 6]));
  filter.override(turns[0].id, 'ignored');
  assert.equal(filter.view(turns[0]).role, 'other'); // she took over after this
  assert.equal(filter.view(turns[0]).label, 'Student 1'); // and was a student when she said it
  const { turns: hers } = play(filter, [['ann', 'One more thing about sunlight.', 4]]);
  filter.override(hers[0].id, 'ignored');
  assert.deepEqual([filter.view(hers[0]).role, statusOf(filter, hers[0]), filter.view(hers[0]).overridden], ['instructor', 'ignored', true]);
  filter.override(hers[0].id, 'kept');
  assert.deepEqual([statusOf(filter, hers[0]), filter.view(hers[0]).overridden], ['kept', false]);
});

test('a merge into the instructor keeps the user\'s call', () => {
  const filter = new VoiceFilter();
  play(filter, LECTURE);
  const prof = voiceBase.get('prof');
  const other = print('drift2', 0);
  const half = unit(Array.from(prof, (x, i) => x + other[i] * 1.5));
  const { turn } = filter.add({ text: 'Pizza later?', start: 50, end: 54, embedding: half, seconds: 4 });
  filter.add({ text: 'So, the Krebs cycle.', start: 56, end: 60, embedding: print('prof'), seconds: 4 });
  assert.equal(filter.view(turn).role, 'other');
  filter.override(turn.id, filter.view(turn).status === 'ignored' ? 'kept' : 'ignored');
  const chosen = filter.view(turn).status;
  const between = unit(Array.from(prof, (x, k) => x + half[k] * 1.2));
  filter.add({ text: 'More about glycolysis.', start: 62, end: 66, embedding: between, seconds: 4 });
  assert.equal(filter.speakers.length, 1);
  assert.equal(filter.view(turn).role, 'instructor');
  assert.equal(filter.view(turn).status, chosen);
});

test('only turns whose view changed are reported', () => {
  const filter = new VoiceFilter();
  play(filter, LECTURE);
  const { turn, changed } = filter.add({ text: 'Moving on.', start: 28, end: 31, embedding: print('prof'), seconds: 3 });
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

test('a saved filter comes back with the same views, and keeps going like the original', () => {
  const filter = new VoiceFilter();
  play(filter, [['ann', 'Did you go to the game on Saturday?', 3]]);
  play(filter, LECTURE);
  const { turns } = play(filter, [['cat', 'Sorry, does glycolysis need oxygen?', 3], ['prof', 'No, glycolysis does not need oxygen.', 4]]);
  filter.override(turns[0].id, 'ignored');
  const saved = JSON.parse(JSON.stringify(filter.toJSON()));
  const copy = VoiceFilter.fromJSON(saved);
  assert.deepEqual(
    copy.turns.map((t) => copy.view(t)),
    filter.turns.map((t) => filter.view(t)),
  );
  // The same voices are recognized afterwards: the professor stays the instructor.
  const next = ['prof', 'The Krebs cycle happens in the mitochondria and makes carbon dioxide.', 8];
  const a = filter.add({ text: next[1], start: 200, end: 208, embedding: print('prof'), seconds: 8 });
  const b = copy.add({ text: next[1], start: 200, end: 208, embedding: print('prof'), seconds: 8 });
  assert.equal(copy.view(b.turn).role, 'instructor');
  assert.equal(copy.view(b.turn).role, filter.view(a.turn).role);
  assert.equal(copy.nextTurn, filter.nextTurn);
});

test('a saved filter with a guest lecturer keeps both reigns', () => {
  const filter = new VoiceFilter();
  play(filter, LECTURE);
  play(filter, Array.from({ length: 6 }, (_, i) => ['guest', `Guest lecture part ${i} about enzymes and their substrates.`, 9]));
  const saved = JSON.parse(JSON.stringify(filter.toJSON()));
  assert.ok(saved.reigns.some((r) => r.to === null));
  const copy = VoiceFilter.fromJSON(saved);
  assert.deepEqual(copy.reigns, filter.reigns);
  assert.equal(copy.instructor, filter.instructor);
});

test('malformed saved voices are dropped instead of trusted', () => {
  const copy = VoiceFilter.fromJSON({
    speakers: [{ id: 'x', sum: [1] }, { id: 2, sum: [] }, { id: 3, sum: [1, 0, 'no'], seconds: -4 }],
    alias: [[5, 5], [6, 3], 'bad'],
    instructor: 3,
    turns: [{ id: 1, speaker: 3, segments: [{ text: 'Hello', start: 0, end: 1 }], override: 'maybe' }, { id: 1, segments: [{ text: 'dup' }] }, { id: 2, segments: [] }],
    nextTurn: -1,
  });
  assert.deepEqual(copy.speakers.map((s) => [s.id, s.seconds, s.sum.length]), [[3, 0, 3]]);
  assert.deepEqual([...copy.alias], [[6, 3]]);
  // Aliases that loop are dropped, so nothing hangs.
  const looped = VoiceFilter.fromJSON({ alias: [[1, 2], [2, 3], [3, 1]], turns: [{ id: 1, speaker: 1, segments: [{ text: 'Hi', start: 0, end: 1 }] }] });
  assert.deepEqual([...looped.alias], [[1, 2], [2, 3]]);
  assert.equal(looped.resolve(1), 3);
  assert.equal(copy.turns.length, 1);
  assert.equal(copy.turns[0].override, null);
  assert.equal(copy.nextTurn, 2);
  assert.ok(copy.nextSpeaker >= 7);
  assert.ok(copy.view(copy.turns[0]));
  assert.equal(VoiceFilter.fromJSON(null).turns.length, 0);
});
