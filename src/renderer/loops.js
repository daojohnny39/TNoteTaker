'use strict';

// Whisper sometimes gets stuck saying one thing over and over: "Okay. Okay.
// Okay. …" or "Computer Computer Computer …" until it runs out of room, a few
// hundred words from a few seconds of audio. Music, noise, or an earlier loop in
// the prompt sets it off, and a loop that gets into the transcript goes into the
// next prompt, which makes the next pass loop too. passWithoutLoops() keeps
// loops out of the prompt, runs a pass that loops again without the prompt,
// and cuts the loop that's left down to a single copy.
//
// A loop is a phrase repeated back to back more often than people do: one word
// 5 times, or a longer phrase 4 times. In the lectures in test-audio, people
// said a word up to 4 times ("Okay. Okay. Okay. Okay. So…") and a phrase up to
// 3 times, while Whisper's loops ran 6 to 220 copies. Case and the sentence
// punctuation around words don't matter ("Okay." and "okay," are the same).
//
// That's enough to try a pass again, to keep a loop out of the prompt, and to
// not take a preview with one as the final text. Cutting words out of the
// transcript needs more, since people do say "1 1 1 1 1 0 0 0", "0, 0, 0, 0,
// 0, 0." or "push push push push push and then pop": a loop of 20 words or
// more, or 10 copies. Whisper's loops in test-audio covered 21 to 220 words,
// except one of 6 "..."s. A loop inside one word ("hahahaha…",
// "Okay.Okay.Okay.…") is cut once it's 8 copies and 30 letters.
//
// No DOM here: main.js runs the passes with it, app.js checks what another
// computer sends back, and test/loops.test.js runs it under Node.

(function (root) {
  const MAX_PHRASE = 50; // words in the longest phrase checked; 4 copies of more don't fit in one pass
  const CUT_WORDS = 20; // a loop this many words long is cut out of the transcript...
  const CUT_COPIES = 10; // ...and so is one of this many copies
  const IN_WORD = /(\S{1,20}?)\1{7,}/giu; // a piece repeated 8 times or more inside one word...
  const IN_WORD_CHARS = 30; // ...that's at least this long
  // Stripped from around a word before comparing. Other symbols count, so "C",
  // "C++" and "C#" are different words.
  const AROUND = /^[.,!?;:…"'“”‘’()[\]{}«»¿¡]+|[.,!?;:…"'“”‘’()[\]{}«»¿¡]+$/gu;

  // How many times in a row a phrase of `words` words must come to be a loop.
  const loopRepeats = (words) => (words === 1 ? 5 : 4);

  // What a word is compared by. A word that's all punctuation ("...") is compared as it is.
  const key = (word) => word.toLowerCase().replace(AROUND, '') || word;

  // Whether keys[a, a + n) and keys[b, b + n) are the same words.
  function same(keys, a, b, n) {
    for (let i = 0; i < n; i++) if (keys[a + i] !== keys[b + i]) return false;
    return true;
  }

  // The widest loop starting at word `at` that `wanted(loop)` takes, as
  // { start, end, words, copies, cut }: the phrase is keys[at, at + words), and
  // the loop takes up keys[at, end). `cut` says it's long enough to take out of
  // the transcript. Widest, so a loop of loops is found whole; of those, the
  // shortest phrase, so "Okay. Okay. …" is one word repeated, not two. null if
  // there's none.
  function loopAt(keys, at, wanted) {
    let best = null;
    for (let words = 1; words <= MAX_PHRASE && at + words * loopRepeats(words) <= keys.length; words++) {
      let copies = 1;
      while (at + (copies + 1) * words <= keys.length && same(keys, at, at + copies * words, words)) copies++;
      if (copies < loopRepeats(words)) continue;
      let end = at + copies * words;
      // A loop Whisper stopped partway through a copy ends the text with part of the phrase.
      const left = keys.length - end;
      if (left < words && same(keys, at, end, left)) end = keys.length;
      const loop = { start: at, end, words, copies, cut: end - at >= CUT_WORDS || copies >= CUT_COPIES };
      if (wanted(loop) && (!best || end > best.end)) best = loop;
    }
    return best;
  }

  // The loops of whole words in `text` that `wanted(loop)` takes, from the left
  // and not overlapping, in word positions. One it doesn't take doesn't hide the
  // ones that start inside it.
  function findLoops(text, wanted = () => true) {
    const keys = (String(text).match(/\S+/g) || []).map(key);
    const loops = [];
    for (let at = 0; at < keys.length; ) {
      const loop = loopAt(keys, at, wanted);
      if (!loop) {
        at++;
        continue;
      }
      loops.push(loop);
      at = loop.end;
    }
    return loops;
  }

  const loopsInWords = (text) => [...String(text).matchAll(IN_WORD)].some(([run]) => run.length >= IN_WORD_CHARS);

  // Whether `text` has a loop of any length (worth another try).
  const hasLoop = (text) => findLoops(text).length > 0 || loopsInWords(text);

  // One round of collapseLoops().
  function collapseOnce(text, every) {
    text = text.replace(IN_WORD, (run, piece) => (run.length >= IN_WORD_CHARS ? piece : run));
    const loops = findLoops(text, every ? undefined : (loop) => loop.cut);
    if (!loops.length) return text;
    const words = [...text.matchAll(/\S+/g)];
    const after = (i) => words[i].index + words[i][0].length; // where word i ends
    let out = '';
    let from = 0; // where in `text` the next piece to keep starts
    for (const { start, end, words: n } of loops) {
      const keep = end < words.length ? end - n : start; // the copy that stays
      // It's part of Whisper's loop too, so a smaller loop inside it goes as well:
      // ("Okay. × 9 Next.") × 4 → "Okay. Next.", not "Okay. × 9 Next."
      out += text.slice(from, words[start].index) + collapseLoops(text.slice(words[keep].index, after(keep + n - 1)), { every: true });
      from = end < words.length ? after(end - 1) : text.length;
    }
    return out + text.slice(from);
  }

  // `text` with each loop long enough to cut (or, with `every`, each loop at
  // all) down to one copy. Before more text, that's the last copy, which leads
  // into what follows ("Okay. Okay. … Okay but we can" → "Okay but we can"). At
  // the end it's the first, since Whisper may have stopped partway through the
  // last. Cutting one loop can leave a bigger one ("a a a a a b a a a a a b …"
  // → "a b a b …"), so it goes again until nothing changes. Text without a loop
  // comes back as it was.
  function collapseLoops(text, { every = false } = {}) {
    text = String(text);
    for (;;) {
      const next = collapseOnce(text, every);
      if (next === text) return text;
      text = next; // shorter every time, so this ends
    }
  }

  // One pass, run by `run(prompt, retries)`, which resolves to Whisper's text.
  // `retries` lets whisper.cpp try again at higher temperatures when it sees a
  // loop or garbled output. Only final passes over an utterance ask for that,
  // since it costs time and live previews should stay fast. Resolves to
  // { text, looped }, where `looped` says Whisper's text had a loop, cut out or
  // not, so a final pass could do better (app.js doesn't keep such a preview).
  async function passWithoutLoops(run, prompt, final) {
    const context = collapseLoops(prompt, { every: true });
    let text = await run(context, final);
    // Stuck in a loop: the prompt often holds Whisper there, so it goes once
    // more without one. An empty answer keeps the first, which may have had
    // words before the loop.
    if (context && hasLoop(text)) {
      const again = await run('', final);
      if (again.trim()) text = again;
    }
    return { text: collapseLoops(text), looped: hasLoop(text) };
  }

  const api = { collapseLoops, findLoops, hasLoop, passWithoutLoops };
  if (typeof module === 'object' && module.exports) module.exports = api;
  else root.Loops = api;
})(typeof globalThis !== 'undefined' ? globalThis : this);
