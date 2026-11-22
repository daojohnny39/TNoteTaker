'use strict';

// Tests for src/renderer/notes-core.js: prompts, picking blocks out of a streamed
// answer, when notes are asked for, LaTeX, diagram layout and hand-drawn strokes.

const assert = require('node:assert/strict');
const { test } = require('node:test');
const core = require('../src/renderer/notes-core.js');

test('picks finished blocks out of an answer as it streams in, however it is split', () => {
  const answer =
    'Sure.<section>Cyclomatic complexity</section>\n<note type="equation" title="C number"><eq>C = E - N + 2</eq></note>' +
    '<add to="n4"><li>One more</li></add><note type="summary" title="Unfinished"><ul><li>cut off';
  // Every way of cutting the answer into two pieces gives the same blocks.
  for (let cut = 0; cut <= answer.length; cut += 7) {
    const stream = new core.BlockStream();
    const blocks = [...stream.push(answer.slice(0, cut)), ...stream.push(answer.slice(cut)), ...stream.end()];
    assert.deepEqual(
      blocks.map((b) => b.kind),
      ['section', 'note', 'add', 'note'],
      `cut at ${cut}`,
    );
    assert.equal(blocks[0].title, 'Cyclomatic complexity');
    assert.match(blocks[1].markup, /^<note type="equation".*<\/note>$/);
    assert.equal(blocks[2].to, 'n4');
    // The note whose closing tag never came is still handed over at the end.
    assert.match(blocks[3].markup, /cut off<\/note>$/);
  }
  // A block is handed over as soon as it closes, not at the end.
  const stream = new core.BlockStream();
  assert.deepEqual(stream.push('<note type="tip">Exam'), []);
  assert.equal(stream.push(' hint</note><no').length, 1);
  assert.deepEqual(stream.end(), []);
  assert.equal(new core.BlockStream().push('<section></section>').length, 0, 'an empty section is no section');
});

test('fixes what an HTML parser would get wrong in a note', () => {
  const fixed = core.prepareMarkup('<note type="diagram"><node id="a">A</node><edge from="a" to="b"/><edge from="b" to="c" label="x"/></note>');
  assert.equal(fixed, '<note type="diagram"><node id="a">A</node><edge from="a" to="b"></edge><edge from="b" to="c" label="x"></edge></note>');
  // Bare < and & in formulas and code become text; ones already written as entities stay.
  assert.equal(core.prepareMarkup('<eq>x < 5 & y &lt; 2</eq>'), '<eq>x &lt; 5 &amp; y &lt; 2</eq>');
  assert.equal(core.prepareMarkup('<pre>if (a < b && c) {}</pre>'), '<pre>if (a &lt; b &amp;&amp; c) {}</pre>');
  // A code note without <pre> gets one around its body.
  assert.equal(core.prepareMarkup('<note type="code" lang="c">int x = a<b;</note>'), '<note type="code" lang="c"><pre>int x = a&lt;b;</pre></note>');
  assert.equal(core.decodeEntities('a &lt; b &amp;&amp; &#x3c0; &#960; &bogus;'), 'a < b && π π &bogus;');
});

test('counts sentences the way the transcript ends them', () => {
  assert.equal(core.countSentences('One. Two? Three! "Four." Not five'), 4);
  assert.equal(core.countSentences('Version 3.14 is out'), 0);
  assert.equal(core.countSentences(''), 0);
});

test('tells the model what is on the page and what is new', () => {
  const outline = [
    { title: 'Paths', current: false, notes: [{ id: 'n1', type: 'definition', title: 'Path', gist: 'A route from start to end.' }] },
    { title: 'Cyclomatic complexity', current: true, notes: [{ id: 'n2', type: 'equation', title: 'C', gist: 'C = E - N + 2' }] },
  ];
  const prompt = core.buildUpdatePrompt({
    outline,
    before: 'what came before',
    items: [{ start: 374, end: 380, text: 'So C is four.', speaker: '' }, { start: 381, end: 383, text: 'Why four?', speaker: 'Student 1' }],
    final: true,
  });
  assert.match(prompt, /§ Cyclomatic complexity {3}← current section/);
  assert.match(prompt, /\[n2\] equation "C": C = E - N \+ 2/);
  assert.match(prompt, /\[06:14\] So C is four\.\n\[06:21\] Student 1: Why four\?/);
  assert.match(prompt, /already covered by the notes/);
  assert.match(prompt, /recording stopped/);
  assert.equal(core.describeOutline([]), '(nothing yet)');
  // Long outlines lose their oldest lines first.
  const many = Array.from({ length: 40 }, (_, i) => ({ title: `Topic ${i}`, current: i === 39, notes: [{ id: `n${i}`, type: 'summary', title: 't', gist: 'x'.repeat(200) }] }));
  const described = core.describeOutline(many, 1500);
  assert.ok(described.length <= 1600);
  assert.match(described, /Topic 39 {3}← current section/);
  const edit = core.buildEditPrompt({ instruction: 'Make it a diagram', note: '<note type="summary">x</note>', section: 'Paths', source: 'the words' });
  assert.match(edit, /"Make it a diagram"/);
  assert.match(edit, /the words/);
  assert.ok(core.SYSTEM_PROMPT.includes('<add to="n4">'));
  const question = core.buildQuestionPrompt({ question: 'Why four?', note: '<note type="equation">x</note>', section: 'C', source: 'the words' });
  assert.match(question, /question about this note: "Why four\?"/);
  assert.match(question, /the words/);
  assert.ok(core.SYSTEM_PROMPT.includes('Answering a question'));
});

// A clock and timers the tests control.
function fakeTimers() {
  let now = 0;
  let next = 1;
  const timers = new Map();
  return {
    now: () => now,
    setTimeout: (fn, ms) => {
      const id = next++;
      timers.set(id, { at: now + ms, fn });
      return id;
    },
    clearTimeout: (id) => timers.delete(id),
    advance(ms) {
      now += ms;
      for (const [id, t] of [...timers]) {
        if (t.at <= now) {
          timers.delete(id);
          t.fn();
        }
      }
    },
  };
}

const sentence = (i) => ({ start: i * 5, end: i * 5 + 4, text: `This is sentence number ${i} of the lecture, which talks about control flow.`, speaker: '' });

function engineWith({ answers = [], fail = 0 } = {}) {
  const items = [];
  const blocks = [];
  const requests = [];
  const states = [];
  const timers = fakeTimers();
  let failures = fail;
  const engine = new core.NotesEngine({
    request: ({ prompt, onText, signal }) => {
      const answer = answers.shift() ?? '';
      const request = { prompt, signal };
      requests.push(request);
      return new Promise((resolve, reject) => {
        request.finish = () => {
          if (failures > 0) {
            failures--;
            reject(new Error('offline'));
            return;
          }
          // The answer streams in two pieces.
          onText(answer.slice(0, 5));
          onText(answer.slice(5));
          resolve(answer);
        };
      });
    },
    getItems: () => items,
    getOutline: () => [],
    onBlock: (block, source) => blocks.push({ block, source }),
    onState: (s) => states.push(s.state),
    timers,
  });
  return { engine, items, blocks, requests, states, timers };
}

const settle = () => new Promise((resolve) => setImmediate(resolve));

test('asks for notes every few sentences, one request at a time', async () => {
  const { engine, items, blocks, requests } = engineWith({ answers: ['<note type="summary" title="A"><p>x</p></note>', ''] });
  engine.setEnabled(true);
  // Three sentences aren't enough yet.
  for (let i = 0; i < 3; i++) {
    items.push(sentence(i));
    engine.poke(0);
  }
  assert.equal(requests.length, 0);
  for (let i = 3; i < 5; i++) {
    items.push(sentence(i));
    engine.poke(0);
  }
  assert.equal(requests.length, 1);
  assert.match(requests[0].prompt, /sentence number 0/);
  assert.match(requests[0].prompt, /sentence number 4/);
  // More speech while the request is out waits for it.
  for (let i = 5; i < 11; i++) {
    items.push(sentence(i));
    engine.poke(0);
  }
  assert.equal(requests.length, 1);
  requests[0].finish();
  await settle();
  assert.equal(blocks.length, 1);
  assert.deepEqual(blocks[0].source.start, 0);
  assert.equal(blocks[0].source.end, sentence(4).end);
  // The waiting text goes next, and it says what came before.
  assert.equal(requests.length, 2);
  assert.doesNotMatch(requests[1].prompt.split('New transcript')[1], /sentence number 4 /);
  assert.match(requests[1].prompt, /sentence number 5/);
  assert.match(requests[1].prompt, /already covered/);
  requests[1].finish();
  await settle();
  assert.equal(engine.state, 'idle');
});

test('a quiet spell or the end of the recording sends what is left', async () => {
  const { engine, items, requests, timers } = engineWith({ answers: ['', ''] });
  engine.setEnabled(true);
  items.push(sentence(0), sentence(1));
  engine.poke(timers.now());
  assert.equal(requests.length, 0);
  timers.advance(core.tuning.QUIET_MS + 10);
  // poke() on the timer uses the real clock; give it the fake one.
  engine.poke(timers.now());
  assert.equal(requests.length, 1, 'quiet spell');
  requests[0].finish();
  await settle();
  items.push({ start: 100, end: 101, text: 'Short.', speaker: '' });
  engine.poke(timers.now());
  assert.equal(requests.length, 1);
  engine.finish();
  assert.equal(requests.length, 2, 'end of the recording');
  assert.match(requests[1].prompt, /recording stopped/);
});

test('a failed request is tried again, and blocks from before a reset are dropped', async () => {
  const { engine, items, blocks, requests, states } = engineWith({ answers: ['<note type="tip">One</note>', '<note type="tip">Two</note>'], fail: 1 });
  engine.setEnabled(true);
  for (let i = 0; i < 6; i++) items.push(sentence(i));
  engine.poke(0);
  requests[0].finish();
  await settle();
  assert.equal(engine.state, 'error');
  assert.equal(engine.message, 'offline');
  assert.equal(blocks.length, 0);
  // Try again: the same stretch goes again.
  engine.retry();
  assert.equal(requests.length, 2);
  assert.match(requests[1].prompt, /sentence number 0/);
  // Cleared while that request is out: its answer goes nowhere.
  engine.reset();
  assert.ok(requests[1].signal.aborted);
  requests[1].finish();
  await settle();
  assert.equal(blocks.length, 0);
  assert.ok(states.includes('error'));
});

test('turned off, it asks for nothing; turned on, it catches up', async () => {
  const { engine, items, requests } = engineWith({ answers: [''] });
  for (let i = 0; i < 8; i++) items.push(sentence(i));
  engine.poke(0);
  assert.equal(requests.length, 0);
  assert.equal(engine.state, 'off');
  engine.setEnabled(true);
  assert.equal(requests.length, 1);
  // Progress put back (an undone Clear): what already has notes isn't asked for again.
  const other = engineWith();
  other.items.push(...items);
  other.engine.restoreProgress(new WeakSet(items));
  other.engine.setEnabled(true);
  assert.equal(other.requests.length, 0);
});

test('a long backlog goes out in pieces of whole sentences', () => {
  const { engine, items, requests } = engineWith({ answers: [''] });
  for (let i = 0; i < 60; i++) items.push(sentence(i));
  engine.setEnabled(true);
  const sent = requests[0].prompt.split('New transcript (write notes on this):\n')[1];
  assert.ok(sent.length <= core.tuning.MAX_CHARS + 200, `sent ${sent.length} characters`);
  assert.match(sent, /^\[00:00\] This is sentence number 0/);
});

test('parses the LaTeX notes use', () => {
  const tree = core.parseTex('C = \\frac{E - N}{2} + x^{2}_i \\le \\sqrt[3]{y} \\cdot \\alpha');
  const kinds = tree.items.map((n) => n.t);
  assert.deepEqual(kinds, ['sym', 'sym', 'frac', 'sym', 'scripts', 'sym', 'sqrt', 'sym', 'sym']);
  assert.equal(tree.items[4].sup.items[0].v, '2');
  assert.equal(tree.items[4].sub.v, 'i');
  assert.equal(tree.items[6].index.items[0].v, '3');
  assert.equal(tree.items[8].v, 'α');
  assert.equal(core.texToText(core.parseTex('\\sum_{i=1}^{n} i')), '∑_(i = 1)^n i');
  assert.equal(core.texToText(core.parseTex('\\text{Throughput} \\approx \\frac{W}{RTT}')), 'Throughput ≈ (W)/(RTT)');
  const cases = core.parseTex('f(x) = \\begin{cases} 1 & x > 0 \\\\ 0 & \\text{otherwise} \\end{cases}');
  const matrix = cases.items.find((n) => n.t === 'matrix');
  assert.equal(matrix.rows.length, 2);
  assert.equal(matrix.rows[0].length, 2);
  assert.equal(matrix.open, '{');
  // Unknown commands show their name instead of disappearing; broken input doesn't throw.
  assert.equal(core.parseTex('\\weird{x}').items[0].v, 'weird');
  for (const broken of ['\\frac{1', '}}}', 'x^', '\\left( x', '\\begin{pmatrix} 1 & 2', '\\', '^2', '\\sqrt[']) assert.doesNotThrow(() => core.parseTex(broken), broken);
  assert.equal(core.parseTex('^2').items[0].t, 'scripts');
  assert.equal(core.parseTex('x < 5').items[1].kind, 'rel');
});

// The control flow graph of power(x, y) from the sample lecture's slides.
const POWER = {
  nodes: ['start', '1', '2', '3', '4', '5', '6', '7', '8', '9', 'end'],
  edges: [['start', '1'], ['1', '2'], ['1', '3'], ['2', '4'], ['3', '4'], ['4', '5'], ['5', '6'], ['6', '5'], ['5', '7'], ['7', '8'], ['7', '9'], ['8', '9'], ['9', 'end']],
};

function layout(direction = 'down') {
  return core.layoutGraph({
    nodes: POWER.nodes.map((id) => ({ id, w: 60, h: 30 })),
    edges: POWER.edges.map(([from, to]) => ({ from, to })),
    direction,
  });
}

const overlap = (a, b) => a.x < b.x + b.w && a.x + a.w > b.x && a.y < b.y + b.h && a.y + a.h > b.y;

test('lays out a control flow graph top to bottom, with the loop going back around the side', () => {
  const result = layout();
  const boxes = [...result.nodes.values()];
  for (let i = 0; i < boxes.length; i++) for (let j = i + 1; j < boxes.length; j++) assert.ok(!overlap(boxes[i], boxes[j]), 'nodes overlap');
  const y = (id) => result.nodes.get(id).y;
  // Every forward edge goes down.
  for (const [from, to] of POWER.edges) if (!(from === '6' && to === '5')) assert.ok(y(to) > y(from), `${from} → ${to} goes up`);
  assert.equal(y('2'), y('3'), 'the two branches sit side by side');
  const back = result.edges.filter((e) => e.back);
  assert.equal(back.length, 1);
  assert.deepEqual([back[0].from, back[0].to], ['6', '5']);
  assert.equal(back[0].points.length, 4);
  // Everything fits in the reported size.
  for (const b of boxes) assert.ok(b.x >= -0.01 && b.x + b.w <= result.width + 0.01 && b.y + b.h <= result.height + 0.01);
  // Ends of forward edges touch the node outlines, not their centers.
  const edge = result.edges.find((e) => e.from === 'start' && e.to === '1');
  const start = result.nodes.get('start');
  assert.ok(Math.abs(edge.points[0].y - (start.y + start.h)) < 0.5);
});

test('a diagram can run left to right, and copes with odd input', () => {
  const across = layout('right');
  const x = (id) => across.nodes.get(id).x;
  assert.ok(x('end') > x('start'));
  assert.ok(across.width > across.height);
  const odd = core.layoutGraph({
    nodes: [{ id: 'a', w: 40, h: 20 }, { id: 'b', w: 40, h: 20 }, { id: 'c', w: 40, h: 20 }],
    edges: [{ from: 'a', to: 'a' }, { from: 'a', to: 'b' }, { from: 'a', to: 'b' }, { from: 'b', to: 'missing' }, { from: 'b', to: 'a' }],
  });
  assert.equal(odd.nodes.size, 3);
  assert.equal(odd.edges.filter((e) => e.self).length, 1);
  assert.equal(odd.edges.filter((e) => !e.self).length, 2, 'duplicate and dangling edges are dropped');
  assert.deepEqual(core.layoutGraph({ nodes: [], edges: [] }).nodes.size, 0);
});

test('hand-drawn strokes look the same every time for the same note', () => {
  const draw = (seed) => {
    const r = core.createRandom(seed);
    return [core.roughRect(r, 0, 0, 100, 40, 6), core.roughEllipse(r, 50, 50, 30, 20), core.roughDiamond(r, 0, 0, 60, 40), core.arrowHead(r, { x: 0, y: 0 }, { x: 50, y: 0 })].join('');
  };
  assert.equal(draw('n1:1'), draw('n1:1'));
  assert.notEqual(draw('n1:1'), draw('n2:1'));
  assert.match(draw('n1:1'), /^M[-\d.]+ [-\d.]+C/);
  assert.doesNotMatch(draw('x'), /NaN|undefined/);
  const r = core.createRandom(1);
  assert.equal(core.hatch(r, 0, 0, 0, 0), '');
  assert.ok(core.hatch(r, 0, 0, 40, 100).split('M').length > 10);
  const mid = core.pointAlong([{ x: 0, y: 0 }, { x: 10, y: 0 }, { x: 10, y: 10 }], 0.5);
  assert.deepEqual([mid.x, mid.y], [10, 0]);
  assert.deepEqual(core.wrapText('one two three four', 30, (t) => t.length * 4), ['one two', 'three', 'four']);
});

test('remembers what has notes by utterance, not by time', async () => {
  const { engine, items, requests } = engineWith({ answers: ['', ''] });
  engine.setEnabled(true);
  // A transcript opened from a file, up to 40 minutes in.
  for (let i = 0; i < 6; i++) items.push({ ...sentence(i), start: 2000 + i * 5, end: 2004 + i * 5, ref: { id: `file-${i}` } });
  engine.poke(0);
  requests[0].finish();
  await settle();
  // Then a recording, whose times start again at 0.
  for (let i = 0; i < 6; i++) items.push({ ...sentence(i), ref: { id: `live-${i}` } });
  engine.poke(0);
  assert.equal(requests.length, 2, 'the new recording got no notes');
  assert.match(requests[1].prompt.split('New transcript')[1], /\[00:00\] This is sentence number 0/);
  // Progress survives an undone Clear.
  const saved = engine.progress();
  engine.reset();
  engine.restoreProgress(saved);
  assert.equal(engine.pending().length, 6, 'only the recording is still waiting');
});

test('a request that fails half-way draws nothing cut off', async () => {
  const items = [];
  const blocks = [];
  const engine = new core.NotesEngine({
    request: async ({ onText }) => {
      onText('<note type="tip" title="Done">Whole</note><note type="summary" title="Cut');
      throw new Error('connection dropped');
    },
    getItems: () => items,
    getOutline: () => [],
    onBlock: (block) => blocks.push(block),
    timers: fakeTimers(),
  });
  engine.setEnabled(true);
  for (let i = 0; i < 6; i++) items.push(sentence(i));
  engine.poke(0);
  await settle();
  assert.deepEqual(blocks.map((b) => b.markup), ['<note type="tip" title="Done">Whole</note>']);
  assert.equal(engine.state, 'error');
  assert.equal(engine.pending().length, 6, 'the stretch is asked for again');
});

test('recording again after Stop waits for sentences again', () => {
  const { engine, items, requests } = engineWith({ answers: [''] });
  engine.setEnabled(true);
  engine.finish();
  engine.resume();
  items.push(sentence(0));
  engine.poke(0);
  assert.equal(requests.length, 0, 'sent a single sentence as if the lecture had ended');
});
