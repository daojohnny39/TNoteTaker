'use strict';

// Tests for src/renderer/loops.js: finding the loops Whisper sometimes gets
// stuck in, cutting them short, and the retry that keeps them out of the transcript.

const test = require('node:test');
const assert = require('node:assert/strict');
const { collapseLoops, findLoops, hasLoop, passWithoutLoops } = require('../src/renderer/loops.js');

const times = (phrase, n, sep = ' ') => Array(n).fill(phrase).join(sep);

test('finds the loops from the bug reports and cuts each to one copy', () => {
  // Mac, 2026-12-09: a sentence, then "Okay." until Whisper ran out of room.
  const okay = `We'd like to have a normal blanket set. ${times('Okay.', 115)} Okay`;
  assert.ok(hasLoop(okay));
  assert.equal(collapseLoops(okay), "We'd like to have a normal blanket set. Okay.");

  // A file playing, 11 s in.
  assert.equal(collapseLoops(` ${times('Computer', 220)}`), ' Computer');

  // test-audio/lecture-2026-12-04-lazy-evaluation: a phrase, stopped partway through a copy.
  assert.equal(collapseLoops(`${times('go ahead and', 7)} go ahead`), 'go ahead and');
});

test('keeps the copy that leads into the words after a loop', () => {
  // test-audio/lecture-2026-12-02-continuations, [03:50].
  const text = `Okay. Typically, the more common form will set all this together. ${times('Okay.', 220)} Okay but we can set that up`;
  assert.equal(collapseLoops(text), 'Okay. Typically, the more common form will set all this together. Okay but we can set that up');
  // A part of the phrase that isn't at the end is the next words, not a cut-off copy.
  assert.equal(collapseLoops(`${times('go ahead and', 8)} go to the board.`), 'go ahead and go to the board.');
});

test('cuts every loop in a pass, and loops of punctuation', () => {
  const text = `First. ${times("It's odd.", 55)} what we're seeing. ${times('...', 14)} Then this.`;
  assert.equal(findLoops(text).length, 2);
  assert.equal(collapseLoops(text), "First. It's odd. what we're seeing. ... Then this.");
  assert.equal(collapseLoops(`${times('Okay.', 10)} ${times('Yeah.', 10)}`), 'Okay. Yeah.');
});

test('compares words without case or the sentence punctuation around them', () => {
  assert.equal(collapseLoops('okay, Okay. OKAY okay! Okay? "Okay," (okay) okay… «Okay» ¿okay? so then'), '¿okay? so then');
  assert.deepEqual(findLoops('a b A, b. a B a b!'), [{ start: 0, end: 8, words: 2, copies: 4, cut: false }]);
  // Words that are only punctuation are compared as they are, so these differ.
  assert.equal(hasLoop('... — ... — ...'), false);
  // Other symbols are part of the word.
  for (const text of ['The languages are C, C++, C#, C, C++.', 'Then *p, p, &p, p, *p.', 'It costs $5, 5, 5%, $5, 5.']) {
    assert.equal(hasLoop(text), false, text);
    assert.equal(collapseLoops(text), text);
  }
});

test('finds a loop with no spaces in it', () => {
  // 220 tokens of "ha" come back as one word.
  assert.equal(collapseLoops(`Funny. ${'ha'.repeat(200)}`), 'Funny. ha');
  assert.equal(collapseLoops(` ${'Okay.'.repeat(40)} so`), ' Okay. so');
  assert.ok(hasLoop('HaHaHahahaHAHAhahahahaHahahaha'));
  // Laughter and long numbers people say are left alone.
  for (const text of ['Hahahaha, that one.', 'a 1000000000 byte file', 'the mask is 11111111']) {
    assert.equal(hasLoop(text), false, text);
    assert.equal(collapseLoops(text), text);
  }
});

test('cuts a loop out of the text only when it covers 20 words or 10 copies', () => {
  // People say these. They're worth another try, but they stay.
  const said = [
    'The mask is 1 1 1 1 1 0 0 0 in binary.',
    'So the pattern is 0 1 0 1 0 1 0 1 and it repeats.',
    'cons of 1, cons of 1, cons of 1, cons of 1, nil',
    'x plus x plus x plus x plus x',
    'A, A, A, A, A minus',
    'we push push push push push and then pop',
    'No, no, no, no, no.',
    // Fable, round 2: an utterance that ends in a repeat.
    'The low bits are 0, 0, 0, 0, 0, 0.',
    'So all ones is 1, 1, 1, 1, 1, 1, 1, 1 which is 255.',
  ];
  for (const text of said) {
    assert.ok(hasLoop(text), text);
    assert.equal(collapseLoops(text), text);
    // The prompt doesn't need them.
    assert.notEqual(collapseLoops(text, { every: true }), text);
  }
  assert.equal(collapseLoops(`So ${times('Okay.', 9)} so`), `So ${times('Okay.', 9)} so`);
  assert.equal(collapseLoops(`So ${times('Okay.', 10)} so`), 'So Okay. so');
  assert.equal(collapseLoops(`So ${times('go ahead and', 6)} go`), `So ${times('go ahead and', 6)} go`);
  assert.equal(collapseLoops(`So ${times('go ahead and', 7)} go`), 'So go ahead and');
  assert.equal(collapseLoops(`${times('we need to go back', 4)} now`), 'we need to go back now');
});

test('a long loop inside a shorter repeat is cut too', () => {
  // Sol, round 2. The copy of the long loop that stays loses its own "Okay." × 9 too.
  const text = `${times(`${times('Okay.', 9)} Next.`, 4)} Then we continue.`;
  assert.equal(collapseLoops(text), 'Okay. Next. Then we continue.');
  assert.equal(collapseLoops(text, { every: true }), 'Okay. Next. Then we continue.');
  assert.equal(collapseLoops(`Next. ${times(`${times('Okay.', 10)} Next.`, 4)} Then.`), 'Next. Okay. Next. Then.');
  // Fable, round 2.
  assert.equal(collapseLoops(`${times(`${times('Okay.', 10)} So,`, 7)} we move on.`), 'Okay. So, we move on.');
  // But a short repeat by itself stays.
  assert.equal(collapseLoops(`So ${times('Okay.', 9)} Next.`), `So ${times('Okay.', 9)} Next.`);
  // One that starts partway into a repeat too short to cut: "b" 10 times from the last "a b".
  assert.equal(collapseLoops(`a b a b a b a ${times('b', 10)}`), 'a b a b a b a b');
});

test('a cut that leaves a bigger loop goes again', () => {
  const nested = times(`${times('a', 10)} b`, 8);
  assert.equal(collapseLoops(nested), 'a b');
  assert.equal(collapseLoops(times(`${times('a', 5)} b`, 4), { every: true }), 'a b');
});

test('leaves repeats people really say alone', () => {
  // All from the lectures in test-audio.
  const said = [
    'Okay. Okay. Okay. Okay. So I think, you know, this random machine program.',
    'No, no, no, that one.',
    'Blah, blah, blah, blah.',
    'Thank you. Thank you. Thank you.',
    'That might be a tree which has a couple of pointers, and each of those have a couple of pointers, and each of those have a couple of pointers, and each of those have a couple of pointers. How deep can that go?',
    "It's very hard, it's very hard, to get right.",
    '',
    '   ',
  ];
  for (const text of said) {
    assert.equal(hasLoop(text), false, text);
    assert.equal(collapseLoops(text), text);
    assert.equal(collapseLoops(text, { every: true }), text);
  }
  // Text without a loop keeps its exact spacing, newlines included.
  const segments = ' We show that you are due.\n And we don\'t have a renewal.';
  assert.equal(collapseLoops(segments), segments);
});

test('the bar: one word 5 times, a longer phrase 4 times, up to 50 words', () => {
  assert.equal(hasLoop(times('Okay.', 4)), false);
  assert.equal(hasLoop(times('Okay.', 5)), true);
  assert.equal(hasLoop(times('thank you', 3)), false);
  assert.equal(hasLoop(times('thank you', 4)), true);
  const words = (n) => Array.from({ length: n }, (_, i) => `w${i}`).join(' ');
  assert.equal(hasLoop(times(words(10), 3)), false);
  assert.equal(hasLoop(times(words(10), 4)), true);
  assert.equal(collapseLoops(times(words(50), 6)), words(50));
  assert.equal(hasLoop(times(words(51), 6)), false);
});

// A stand-in for whisper-server: answers by prompt, and records each call.
function fakeWhisper(answer) {
  const calls = [];
  const run = async (prompt, retries) => {
    calls.push({ prompt, retries });
    return answer(prompt, retries, calls.length);
  };
  return { run, calls };
}

test('a pass without a loop runs once, with the prompt as it was', async () => {
  const preview = fakeWhisper(() => ' So we pull it in directly.');
  assert.deepEqual(await passWithoutLoops(preview.run, 'Earlier words.', false), { text: ' So we pull it in directly.', looped: false });
  assert.deepEqual(preview.calls, [{ prompt: 'Earlier words.', retries: false }]);

  const final = fakeWhisper(() => ' So we pull it in directly.');
  await passWithoutLoops(final.run, 'Earlier words.', true);
  assert.deepEqual(final.calls, [{ prompt: 'Earlier words.', retries: true }]);
});

test('a loop in the prompt never reaches Whisper, even a short one', async () => {
  const whisper = fakeWhisper(() => ' Next words.');
  await passWithoutLoops(whisper.run, `Set. ${times('Okay.', 5)} ${'ha'.repeat(20)}`, false);
  assert.deepEqual(whisper.calls, [{ prompt: 'Set. Okay. ha', retries: false }]);
});

test('a pass that loops goes again without the prompt; only a final pass gets retries', async () => {
  // What whisper-server did with "Okay." in the prompt (2026-12-09, RTX 5070):
  // it looped on plain speech, and got it right with no prompt.
  const answer = (prompt) => (prompt ? ` ${times('Okay.', 110)}` : ' We go to the tombstone to get where it really is.');
  for (const final of [false, true]) {
    const whisper = fakeWhisper(answer);
    assert.deepEqual(await passWithoutLoops(whisper.run, 'Okay. We talked about tombstones.', final), {
      text: ' We go to the tombstone to get where it really is.',
      looped: false,
    });
    assert.deepEqual(whisper.calls, [
      { prompt: 'Okay. We talked about tombstones.', retries: final },
      { prompt: '', retries: final },
    ]);
  }
});

test('a loop Whisper is still stuck in is cut short, and says so', async () => {
  const whisper = fakeWhisper(() => ` Welcome. ${times('Computer', 220)}`);
  assert.deepEqual(await passWithoutLoops(whisper.run, 'Hi.', true), { text: ' Welcome. Computer', looped: true });
  assert.equal(whisper.calls.length, 2);
});

test('with no prompt, a loop gets no second try, since it would be the same', async () => {
  for (const final of [false, true]) {
    const whisper = fakeWhisper(() => times('Okay.', 50));
    assert.deepEqual(await passWithoutLoops(whisper.run, '', final), { text: 'Okay.', looped: true });
    assert.deepEqual(whisper.calls, [{ prompt: '', retries: final }]);
  }
});

test('an empty second try keeps the words from the first', async () => {
  const whisper = fakeWhisper((prompt) => (prompt ? ` We'd like a blanket set. ${times('Okay.', 110)}` : ' '));
  assert.deepEqual(await passWithoutLoops(whisper.run, 'Hi.', false), { text: " We'd like a blanket set. Okay.", looped: true });
});

test('repeats people say get a second try and stay, but the pass says it looped', async () => {
  // So app.js runs a final pass for the utterance rather than keep the preview.
  const whisper = fakeWhisper(() => ' The mask is 1 1 1 1 1 0 0 0 in binary.');
  assert.deepEqual(await passWithoutLoops(whisper.run, 'Masks.', false), { text: ' The mask is 1 1 1 1 1 0 0 0 in binary.', looped: true });
  assert.equal(whisper.calls.length, 2);
  // Fable, round 2: a loop too short to cut still counts.
  const short = fakeWhisper(() => `${times('go ahead and', 5)} open the file.`);
  assert.deepEqual(await passWithoutLoops(short.run, 'Files.', false), { text: `${times('go ahead and', 5)} open the file.`, looped: true });
});

test('a failed pass fails, whichever try it was', async () => {
  const first = fakeWhisper(() => {
    throw new Error('whisper-server error 500');
  });
  await assert.rejects(passWithoutLoops(first.run, 'Hi.', false), /500/);

  const second = fakeWhisper((prompt) => {
    if (!prompt) throw new Error('whisper-server is not ready.');
    return times('Okay.', 9);
  });
  await assert.rejects(passWithoutLoops(second.run, 'Hi.', false), /not ready/);
});
