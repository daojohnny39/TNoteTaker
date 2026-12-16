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
  // A drawing meant to take a text note's place says which one.
  const [redrawn, plain] = new core.BlockStream().push('<note type="diagram" redraw=" n3 "><node id="a">A</node></note><note type="tip">x</note>');
  assert.deepEqual([redrawn.kind, redrawn.redraw, plain.kind, 'redraw' in plain], ['note', 'n3', 'note', false]);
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
  const described = core.describeOutline(many, 800);
  assert.ok(described.length <= 800);
  assert.doesNotMatch(described, /Topic 0\n/);
  assert.match(described, /^…\n/);
  assert.match(described, /Topic 39 {3}← current section\n {2}\[n39\] summary "t": x{200}$/);
  // A long current section: first the section before it says less, then its own
  // older notes, and its title and newest notes stay.
  const notes = (s, n, gist) => Array.from({ length: n }, (_, i) => ({ id: `${s}${i}`, type: i % 2 ? 'diagram' : 'summary', title: `${s} note ${i}`, gist }));
  const big = [
    { title: 'Old', current: false, notes: notes('o', 3, 'old stuff') },
    { title: 'Before', current: false, notes: notes('b', 6, 'y'.repeat(150)) },
    { title: 'Now', current: true, notes: notes('c', 18, 'z'.repeat(150)) },
  ];
  const roomy = core.describeOutline(big);
  assert.match(roomy, /\[b0\] summary "b note 0": y{150}/);
  assert.match(roomy, /\[c0\] summary "c note 0": z{150}/);
  const tight = core.describeOutline(big, 2400);
  assert.ok(tight.length <= 2400, `${tight.length}`);
  assert.match(tight, /§ Before\n {2}\(6 notes: b note 0; /);
  assert.match(tight, /\[c0\] summary "c note 0"\n/);
  assert.match(tight, /\[c17\] diagram "c note 17": z{150}$/);
  assert.match(tight, /\[c14\] summary "c note 14": z{150}/);
  assert.doesNotMatch(tight, /\[c13\] diagram "c note 13": z/);
  // A big diagram's boxes are never cut; its arrows are.
  const huge = { id: 'n1', type: 'diagram', title: 'Big', gist: `boxes: ${Array.from({ length: 24 }, (_, i) => `x${i}=Label number ${i}`).join(', ')}; arrows: ${'x0→x1 (step), '.repeat(60)}` };
  const hugeLine = core.describeOutline([{ title: 'T', current: true, notes: [huge] }]);
  assert.match(hugeLine, /x23=Label number 23; arrows: x0→x1/);
  assert.ok(hugeLine.length < huge.gist.length);
  // Said in short, a diagram keeps its boxes.
  const boxy = big.map((section) => ({ ...section, notes: section.notes.map((n) => (n.type === 'diagram' ? { ...n, gist: `boxes: a=One, b=Two; arrows: a→b ${'w'.repeat(140)}` } : n)) }));
  const tightBoxes = core.describeOutline(boxy, 2400);
  assert.match(tightBoxes, /\[c1\] diagram "c note 1": boxes: a=One, b=Two\n/);
  const tiny = core.describeOutline(big, 300);
  assert.ok(tiny.length <= 300, `${tiny.length}`);
  assert.match(tiny, /^…\n§ Now {3}← current section\n {2}…\n/);
  assert.match(tiny, /\[c17\]/);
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

function engineWith({ answers = [], fail = 0, outline = [], date = null } = {}) {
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
    getOutline: () => outline,
    getDate: date && (() => date),
    onBlock: (block, source) => blocks.push({ block, source }),
    onState: (s) => states.push(s.state),
    timers,
  });
  return { engine, items, blocks, requests, states, timers };
}

const settle = () => new Promise((resolve) => setImmediate(resolve));

test('a redraw comes with the outline the model was sent', async () => {
  const outline = [{ title: 'Testing', current: true, notes: [{ id: 'n1', type: 'definition', title: 'Test automation', gist: 'Software that tests.' }] }];
  const answer = '<note type="diagram" title="Test automation" redraw="n1"><node id="a">A</node></note><note type="tip" title="T"><p>x</p></note>';
  const { engine, items, blocks, requests } = engineWith({ answers: [answer], outline });
  engine.setEnabled(true);
  for (let i = 0; i < 5; i++) {
    items.push(sentence(i));
    engine.poke(0);
  }
  requests[0].finish();
  await settle();
  assert.equal(blocks[0].block.seen, core.describeOutline(outline));
  assert.ok(requests[0].prompt.includes(blocks[0].block.seen), 'the same outline the prompt has');
  assert.match(blocks[0].block.seen, /\[n1\] definition "Test automation": Software that tests\./);
  assert.ok(!('seen' in blocks[1].block), 'only a redraw carries it');
});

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

// Places arrow labels the way the notes page does: strokes drawn first, then
// each label beside its own arrow. Label sizes come from `size(edge)`.
function placeLabels(result, size, seed = 'n1:1') {
  const r = core.createRandom(seed);
  const drawn = result.edges.map((e) => {
    const line = core.roughConnector(r, e.points, { curved: e.back || e.self });
    const head = core.arrowHead(r, e.points.at(-2), e.points.at(-1));
    return { edge: e, stroke: [...core.pathPoints(line), ...core.pathPoints(head)] };
  });
  const labeled = drawn.filter((a) => a.edge.label);
  const spots = core.placeEdgeLabels({
    labels: labeled.map((a) => ({ points: a.edge.points, outward: Boolean(a.edge.back || a.edge.self), ...size(a.edge) })),
    strokes: labeled.map((a) => a.stroke),
    others: drawn.filter((a) => !a.edge.label).map((a) => a.stroke),
    boxes: [...result.nodes.values()],
    width: result.width,
    height: result.height,
  });
  return { drawn, labeled, spots };
}

// How close any stroke comes to a label, and whether labels touch boxes or each other.
function labelTrouble({ drawn, spots }, boxes) {
  let nearest = Infinity;
  for (const spot of spots) {
    for (const { stroke } of drawn) {
      for (const p of stroke) {
        nearest = Math.min(nearest, Math.hypot(Math.max(spot.x - p.x, 0, p.x - spot.x - spot.w), Math.max(spot.y - p.y, 0, p.y - spot.y - spot.h)));
      }
    }
  }
  const onBox = spots.some((s) => boxes.some((b) => overlap(s, b)));
  const onLabel = spots.some((s, i) => spots.some((t, j) => i !== j && overlap(s, t)));
  return { nearest, onBox, onLabel };
}

test('arrow labels sit beside their arrows, clear of every line, box and other label', () => {
  for (const direction of ['down', 'right']) {
    // As the notes page does: spread the boxes out while labels have nowhere clear to go.
    const lay = (more) =>
      core.layoutGraph({
        nodes: POWER.nodes.map((id) => ({ id, w: 60, h: 30 })),
        edges: POWER.edges.map(([from, to]) => ({ from, to, label: `${from} to ${to}` })),
        direction,
        layerGap: (direction === 'right' ? 90 : 54) + more * (direction === 'right' ? 30 : 40),
        nodeGap: 30 + more * 16,
      });
    const size = () => ({ w: 64, h: 19 });
    const tries = [0, 1, 2].map(lay);
    const crowded = tries.map((l) => core.crowdedLabels(l, size));
    if (direction === 'down') assert.ok(crowded[0] > 0, 'packed tight, a label has nowhere to go');
    const result = tries[crowded.indexOf(0)];
    assert.ok(result, `${direction}: spreading out makes room (${crowded})`);
    const placed = placeLabels(result, size);
    assert.equal(placed.spots.length, POWER.edges.length);
    assert.ok(placed.spots.every((s) => s.clear), `${direction}: every label found a clear spot`);
    const trouble = labelTrouble(placed, [...result.nodes.values()]);
    assert.ok(trouble.nearest >= 3, `${direction}: a line comes within ${trouble.nearest.toFixed(1)}px of a label`);
    assert.ok(!trouble.onBox && !trouble.onLabel, `${direction}: a label covers a box or another label`);
  }

  // One level arrow between two boxes: the label goes above it, between the boxes.
  const pair = core.layoutGraph({ nodes: [{ id: 'a', w: 80, h: 40 }, { id: 'b', w: 80, h: 40 }], edges: [{ from: 'a', to: 'b', label: 'fractions combined' }], direction: 'right', layerGap: 160 });
  const level = placeLabels(pair, () => ({ w: 134, h: 19 }));
  const [above] = level.spots;
  const a = pair.nodes.get('a');
  const b = pair.nodes.get('b');
  assert.ok(above.y + above.h < a.y + a.h / 2 - 3, 'above the line');
  assert.ok(above.x >= a.x + a.w && above.x + above.w <= b.x, 'between the boxes');
  // An upright arrow: the label goes to its right.
  const upright = core.layoutGraph({ nodes: [{ id: 'a', w: 80, h: 40 }, { id: 'b', w: 80, h: 40 }], edges: [{ from: 'a', to: 'b', label: 'then' }], layerGap: 54 });
  const [right] = placeLabels(upright, () => ({ w: 40, h: 19 })).spots;
  assert.ok(right.x > upright.nodes.get('a').x + 40 + 3, 'right of the line');
  // A loop back goes around the side; its label sits right beside that side.
  const loop = core.layoutGraph({ nodes: ['a', 'b', 'c'].map((id) => ({ id, w: 80, h: 40 })), edges: [{ from: 'a', to: 'b' }, { from: 'b', to: 'c' }, { from: 'c', to: 'a', label: 'again' }], layerGap: 54 });
  const back = loop.edges.find((e) => e.back);
  const looped = placeLabels(loop, () => ({ w: 44, h: 19 }));
  const [beside] = looped.spots;
  const lane = back.points[1].x;
  assert.ok(beside.clear && Math.min(Math.abs(beside.x - lane), Math.abs(beside.x + beside.w - lane)) < 12, 'beside the loop');
  assert.ok(beside.y + beside.h > back.points[2].y && beside.y < back.points[1].y, 'along its side');
  // The same note always puts its labels in the same places.
  assert.deepEqual(placeLabels(loop, () => ({ w: 44, h: 19 })).spots, placeLabels(loop, () => ({ w: 44, h: 19 })).spots);
});

test('a crowded diagram still keeps every label off the other arrows when it can', () => {
  // Four arrows out of one box, all labeled: they fan out through one gap.
  const ids = ['hub', 'a', 'b', 'c', 'd'];
  for (const direction of ['down', 'right']) {
    const lay = (more) =>
      core.layoutGraph({
        nodes: ids.map((id) => ({ id, w: 70, h: 32 })),
        edges: ids.slice(1).map((to) => ({ from: 'hub', to, label: `goes to ${to}` })),
        direction,
        layerGap: (direction === 'right' ? 26 + 60 : 54) + more * (direction === 'right' ? 30 : 40),
        nodeGap: 30 + more * 16,
      });
    const size = () => ({ w: 62, h: 19 });
    const result = [0, 1, 2].map(lay).find((l) => !core.crowdedLabels(l, size));
    assert.ok(result, `${direction}: spreading out makes room`);
    const placed = placeLabels(result, size);
    const trouble = labelTrouble(placed, [...result.nodes.values()]);
    assert.ok(!trouble.onLabel, `${direction}: labels overlap`);
    assert.ok(!trouble.onBox, `${direction}: a label covers a box`);
    assert.ok(trouble.nearest >= 3, `${direction}: a line comes within ${trouble.nearest.toFixed(1)}px of a label`);
  }
});

test('a stroke is read back as points along it', () => {
  const r = core.createRandom('s');
  const points = core.pathPoints(core.roughLine(r, 0, 0, 100, 0));
  assert.ok(points.length > 40);
  assert.ok(points.every((p) => p.x > -3 && p.x < 103 && Math.abs(p.y) < 5));
  assert.ok(Math.abs(points[0].x) < 2 && Math.abs(points.at(-1).x - 100) < 2);
  assert.deepEqual(core.pathPoints('M1 2C1 2 1 2 1 2M-3.5 .5'), [{ x: 1, y: 2 }, { x: 1, y: 2 }, { x: -3.5, y: 0.5 }]);
  assert.deepEqual(core.pathPoints(''), []);
});

test('the model sees a diagram by its box ids, as the prompt says it will', () => {
  const states = {
    direction: 'right',
    nodes: ['n=New', 'r=Ready', 'u=Running', 'b=Blocked', 't=Terminated'].map((s) => ({ id: s.split('=')[0], label: s.split('=')[1], shape: 'round' })),
    edges: [{ from: 'n', to: 'r', label: 'created' }, { from: 'r', to: 'u', label: '' }],
  };
  const described = core.describeDiagram(states);
  assert.equal(described, 'boxes: n=New, r=Ready, u=Running, b=Blocked, t=Terminated; arrows: n→r (created), r→u');
  // The prompt's example of adding to a diagram shows it the same way.
  assert.ok(core.SYSTEM_PROMPT.includes(`[n7] diagram "Thread states": ${described.split('; arrows')[0]}; arrows: …`));
  assert.equal(core.describeDiagram({ ...states, edges: [] }), 'boxes: n=New, r=Ready, u=Running, b=Blocked, t=Terminated');
  // Diagrams and tables get more of the outline than other notes.
  const outline = (type) => core.describeOutline([{ title: 'T', current: true, notes: [{ id: 'n1', type, title: 't', gist: 'x'.repeat(600) }] }]);
  assert.ok(outline('diagram').length > outline('summary').length + 100);
  assert.equal(outline('table').length - 'table'.length, outline('diagram').length - 'diagram'.length);
});

test("the prompt's example replies are whole blocks the app reads", () => {
  const replies = core.SYSTEM_PROMPT.split('\nReply:\n').slice(1).map((rest) => rest.split('\n\n')[0]);
  assert.equal(replies.length, 6);
  for (const reply of replies) {
    const stream = new core.BlockStream();
    const blocks = [...stream.push(reply), ...stream.end()];
    assert.equal(blocks.map((b) => b.markup).join('\n'), reply, 'nothing in a reply is lost between blocks');
    for (const block of blocks.filter((b) => b.kind === 'note')) {
      const type = /^<note\b[^>]*\btype="([^"]+)"/.exec(block.markup)?.[1];
      assert.ok(core.NOTE_TYPES.includes(type), `a known type: ${type}`);
      assert.ok((block.markup.match(/<node\b/g) || []).length <= 12, 'at most 12 boxes, as the prompt says');
      if (type !== 'diagram') continue;
      // Every box has its own id, every arrow joins two of them, and the
      // diagram is one piece.
      const ids = [...block.markup.matchAll(/<node id="([^"]+)"/g)].map((m) => m[1]);
      const edges = [...block.markup.matchAll(/<edge from="([^"]+)" to="([^"]+)"/g)].map((m) => [m[1], m[2]]);
      assert.equal(new Set(ids).size, ids.length, 'box ids are unique');
      assert.equal(edges.length, (block.markup.match(/<edge\b/g) || []).length, 'every arrow says where it goes');
      for (const [from, to] of edges) assert.ok(ids.includes(from) && ids.includes(to), `arrow ${from}→${to} joins two boxes`);
      const reached = new Set([ids[0]]);
      for (let grew = true; grew; ) {
        grew = false;
        for (const [from, to] of edges) {
          if (reached.has(from) !== reached.has(to)) {
            reached.add(from).add(to);
            grew = true;
          }
        }
      }
      assert.equal(reached.size, ids.length, 'every box is connected');
    }
  }
  // A term explained by its steps is drawn in place of its definition, with its
  // meaning under the drawing.
  const [definition, drawing] = replies.filter((r) => r.includes('title="Compiler"'));
  assert.match(definition, /^<note type="definition"/);
  const [block] = new core.BlockStream().push(drawing);
  assert.equal(block.redraw, 'n12');
  assert.ok(core.SYSTEM_PROMPT.includes('as [n12] definition "Compiler": A program that translates source code into machine code.'));
  assert.match(drawing, /^<note type="diagram"[^>]*>(<node\b[^>]*>[^<]*<\/node>){5}(<edge\b[^>]*\/>){4}<p>[^<]+<\/p><\/note>$/);
});

test('an announcement update is its own kind of block', () => {
  const stream = new core.BlockStream();
  const [block] = stream.push('<note type="announcement" kind="quiz" date="2026-12-14" title="Quiz" update=" n5 " redraw="n2"><p>Monday.</p></note>');
  assert.equal(block.update, 'n5');
  assert.ok(!('redraw' in block), 'an update is never a redraw');
  const [plain] = new core.BlockStream().push('<note type="announcement" kind="quiz" title="Quiz"><p>Soon.</p></note>');
  assert.ok(!('update' in plain));
});

test('how to write an announcement goes only with a stretch that may have one', () => {
  const prompt = (text) => core.buildUpdatePrompt({ outline: [], items: [{ start: 5, text }], date: '2026-12-07' });
  for (const text of ['The quiz is Friday.', 'Your homework is due Monday.', 'The final covers chapters 1 to 5.', 'Midterm grades are up.', 'Project 4 is posted.', 'Problem sets two and three.', "We'll have a review session.", 'The test is Friday; bring a calculator.', 'Turn in your paper by Friday.', 'Submit it on Canvas by midnight.', 'Presentations start next Tuesday.',
    // a first one dated by the calendar, not a weekday
    'The final is December 16 at 10:30.', 'The test is on December 16.', 'Presentations start December 16.', 'The final is on the 17th.', 'The final is December 17th at 9 a.m.',
    'The test is in two weeks.', 'Second test is March 3rd.', 'Presentations begin on the 24th.', 'Assignment three is out, you have two weeks.',
    'HW 4 is out.', 'The take-home goes out today.', 'Your papers must be uploaded to Gradescope by 5.', 'Hand your lab reports in at the start of lab.', 'Finals week is coming.']) {
    assert.ok(prompt(text).endsWith(core.ANNOUNCEMENT_NOTE), text);
  }
  // Words lectures also use for other things count only with a day or logistics beside them.
  for (const text of ['Finally, the heap.', 'We test the program.', 'Garbage collection sweeps the heap.', 'Do you finalize it?', 'The project structure has three modules.', 'The assignment transfers ownership.', 'Due to the cache, it is slow.', 'This paper shows the final result.', 'You may notice the heap.', 'In March the paper came out.', 'The test fails due to the cache.', 'This will turn out to be in chapter 5.', 'Take home what you learned.']) {
    assert.ok(!prompt(text).includes(core.ANNOUNCEMENT_NOTE), text);
  }
  // An announcement that starts at the end of the last stretch ("Okay, about the quiz.").
  assert.ok(core.buildUpdatePrompt({ outline: [], before: 'So that is the heap. Okay, about the quiz.', items: [{ start: 5, text: "It'll be next Friday in room 204." }] }).endsWith(core.ANNOUNCEMENT_NOTE));
  assert.ok(!core.buildUpdatePrompt({ outline: [], before: `The quiz. ${'And the heap grows. '.repeat(20)}`, items: [{ start: 5, text: 'More heap.' }] }).includes(core.ANNOUNCEMENT_NOTE), 'only its end');
  // Before "the recording stopped", which stays last.
  const last = core.buildUpdatePrompt({ outline: [], items: [{ start: 5, text: 'The exam is Friday.' }], final: true });
  assert.ok(last.endsWith(`${core.ANNOUNCEMENT_NOTE}\n\nThe recording stopped here, so this is the end of the lecture so far.`));
  // The instructions' sample is a note the app reads as an announcement, and it
  // never mentions a note type the app doesn't know.
  const [sample] = new core.BlockStream().push(core.ANNOUNCEMENT_NOTE.match(/<note[\s\S]*?<\/note>/)[0]);
  assert.match(sample.markup, /^<note type="announcement" kind="exam" date="YYYY-MM-DD" at="mm:ss"/);
  assert.ok(core.NOTE_TYPES.includes('announcement'));
  // The system prompt doesn't change (it keeps such news "as a tip", which this overrides).
  assert.match(core.SYSTEM_PROMPT, /an exam's date, room or topics, a due date\) as a tip\./);
  assert.match(core.ANNOUNCEMENT_NOTE, /write an announcement note for it, not a tip/);
  assert.ok(!core.SYSTEM_PROMPT.includes('announcement'));
  // Once one is on the page, a word that can move it is enough.
  const listed = [{ title: 'S', current: true, notes: [{ id: 'n5', type: 'announcement', title: 'Quiz', gist: 'quiz, 2026-12-11: x' }] }];
  const later = (text) => core.buildUpdatePrompt({ outline: listed, items: [{ start: 5, text }] });
  for (const text of ["Let's push that to Monday.", "We're moving it.", 'It got postponed.', "It's in room 120 now.", "Let's make that the 18th instead.", "Let's do it on December 16th."]) {
    assert.ok(later(text).endsWith(core.ANNOUNCEMENT_NOTE), text);
    assert.ok(!prompt(text).includes(core.ANNOUNCEMENT_NOTE), `not before there's one: ${text}`);
  }
  assert.ok(!later('The collector walks the heap.').includes(core.ANNOUNCEMENT_NOTE));
  assert.ok(!later('You may notice the heap grows.').includes(core.ANNOUNCEMENT_NOTE), '"may" is a verb, not a month');
  for (const text of ['Different time, 3:30.', 'Now it is at noon.', 'Pushed back a day.', 'It moved a day later.']) assert.ok(later(text).endsWith(core.ANNOUNCEMENT_NOTE), `a change of time: ${text}`);
  // The end of the stretch before counts as a change too ("Oh, and about Friday." then "Scratch that, it's off.").
  assert.ok(core.buildUpdatePrompt({ outline: listed, before: 'Oh, and about Friday.', items: [{ start: 5, text: "Scratch that, it's off." }] }).endsWith(core.ANNOUNCEMENT_NOTE));
});

test('the model gets the lecture date and every announcement on the page', () => {
  const ann = (id, title, gist) => ({ id, type: 'announcement', title, gist });
  const outline = [
    { title: 'Intro', current: false, notes: [ann('n1', 'Final exam', 'exam, 2026-12-16: • 10:30 am, in this room')] },
    { title: 'Pointers', current: false, notes: [{ id: 'n2', type: 'summary', title: 'Pointers', gist: 'x' }] },
    { title: 'Garbage collection', current: true, notes: [ann('n3', 'Quiz: garbage collection', 'quiz, 2026-12-11: Mark and sweep')] },
  ];
  const prompt = core.buildUpdatePrompt({ outline, items: [{ start: 1848, text: 'Quiz moves to Monday.' }], date: new Date(2026, 11, 7, 23, 30) });
  assert.ok(prompt.startsWith('Lecture date: Monday, 2026-12-07\n\nNotes so far'), prompt.slice(0, 60));
  // The outline lists only titles for the first section; the announcements list has them all.
  assert.match(prompt, /\(1 notes: Final exam\)/);
  assert.match(prompt, /Announcements so far:\n {2}\[n1\] announcement "Final exam": exam, 2026-12-16: • 10:30 am, in this room\n {2}\[n3\] announcement "Quiz: garbage collection": quiz, 2026-12-11: Mark and sweep\n\nNew transcript/);
  // No date, or nothing announced: neither line.
  const plain = core.buildUpdatePrompt({ outline: [outline[1]], items: [{ start: 0, text: 'Hi.' }] });
  assert.ok(!plain.includes('Lecture date') && !plain.includes('Announcements so far'));
  assert.equal(core.buildUpdatePrompt({ outline: [], items: [{ start: 0, text: 'Hi.' }], date: '2026-12-08' }).split('\n')[0], 'Lecture date: Tuesday, 2026-12-08');
  assert.ok(!core.buildUpdatePrompt({ outline: [], items: [{ start: 0, text: 'Hi.' }], date: 'soon' }).includes('Lecture date'));
});

test('days and times as announcements read them', () => {
  assert.equal(core.parseDay('2026-12-16'), '2026-12-16');
  assert.equal(core.parseDay(' 2026-12-16 10:30'), '2026-12-16');
  assert.equal(core.parseDay('2026-12-16T10:30'), '2026-12-16');
  assert.equal(core.parseDay('2026-1-5'), '2026-01-05');
  for (const bad of ['2026-02-30', '2026-13-01', '12/16/2026', 'Wednesday', '', null, undefined, '2026-12-160']) assert.equal(core.parseDay(bad), '', String(bad));
  assert.deepEqual(core.dayParts('2026-12-16'), { weekday: 'Wed', month: 'Dec', day: 16 });
  assert.equal(core.dayParts('nope'), null);
  assert.equal(core.formatDay('2027-01-01'), 'Fri, Jan 1');
  assert.equal(core.formatDay(''), '');
  assert.equal(core.describeDay('2028-02-29'), 'Tuesday, 2028-02-29');
  assert.equal(core.describeDay(new Date(NaN)), '');
  assert.equal(core.parseClock('31:05'), 1865);
  assert.equal(core.parseClock('[1:02:33]'), 3753);
  assert.equal(core.parseClock('31'), null);
  assert.equal(core.parseClock(''), null);
});

test("an announcement quotes the instructor's own words, near where the model pointed", () => {
  const words = core.announcementWords({ title: 'Final exam', text: '10:30 am, in this room. Everything since the midterm. One page of notes, both sides.', kind: 'exam', date: '2026-12-16' });
  assert.match(words, /Wednesday December 16/);
  const lines = [
    { start: 1830, text: 'So that is reference counting.' },
    { start: 1865, text: 'Okay, here is the plan. The final is Wednesday the 16th at 10:30, in this room. Let me find my coffee. You can bring one page of notes, both sides. Any questions?' },
    { start: 1902, text: 'It covers everything since the midterm.' },
    { start: 1950, text: 'Back to the heap. The final step of the collector sweeps.' },
  ];
  // The line at "31:05" and the one after: the sentences about the exam, with "…" for the one left out.
  assert.deepEqual(core.quoteFor(lines, { at: '31:05', words }), {
    at: 1865,
    text: 'The final is Wednesday the 16th at 10:30, in this room. … You can bring one page of notes, both sides. … It covers everything since the midterm.',
  });
  // A time between lines means the line before it; none at all, every line.
  assert.equal(core.quoteFor(lines, { at: '31:20', words }).at, 1865);
  assert.equal(core.quoteFor(lines, { words: 'quiz' }), null, 'nothing in common: no quote rather than the wrong words');
  assert.match(core.quoteFor(lines, { at: '', words }).text, /^The final is Wednesday/);
  // Too long for `max`: the best sentences that fit, then cut with "…".
  assert.equal(core.quoteFor(lines, { at: '31:05', words, max: 60 }).text, 'The final is Wednesday the 16th at 10:30, in this room.');
  const long = core.quoteFor([{ start: 5, text: `The final is long ${'and long '.repeat(40)}.` }], { words, max: 50 }).text;
  assert.ok(long.length <= 50 && long.endsWith('…'), long);
  // A student's line isn't the instructor's words, unless it's all there is.
  const asked = [
    { start: 140, text: 'And the midterm is next Tuesday. Bring a pencil.' },
    { start: 161, text: 'Is the midterm multiple choice?', speaker: 'Student 5' },
    { start: 164, text: 'Mostly multiple choice on the midterm.' },
  ];
  const midterm = core.announcementWords({ title: 'Midterm', text: 'Next Tuesday. Mostly multiple choice. Bring a pencil.', kind: 'exam', date: '2026-10-13' });
  assert.equal(core.quoteFor(asked, { at: '02:20', words: midterm }).text, 'And the midterm is next Tuesday. Bring a pencil. Mostly multiple choice on the midterm.');
  assert.equal(core.quoteFor(asked.slice(1, 2), { words: midterm }).text, 'Is the midterm multiple choice?');
  assert.equal(core.quoteFor([], { words }), null);
  assert.equal(core.quoteFor(undefined, { words }), null);
  assert.equal(core.quoteFor([{ start: 5, text: '   ' }], { words }), null);
  // Whisper's noise ("...") has no sentences: no quote, and nothing thrown.
  assert.equal(core.quoteFor([{ start: 5, text: '...' }, { start: 9, text: '… …' }], { at: '00:05', words }), null);
  assert.equal(core.quoteFor([{ start: 5, text: '...' }, { start: 9, text: 'The final is Wednesday.' }], { at: '00:05', words }).text, 'The final is Wednesday.');
  // A time past the stretch, or one that points away from the announcement: the whole stretch is searched.
  const gc = [
    { start: 1800, text: 'Okay so the heap.' },
    { start: 1848, text: 'Short quiz on Friday on garbage collection.' },
    { start: 1900, text: 'Back to pointers now. Pointers are addresses.' },
  ];
  const quizWords = core.announcementWords({ title: 'Quiz: garbage collection', text: 'Friday.', kind: 'quiz', date: '2026-12-11' });
  for (const at of ['59:00', '30:00', '31:40']) assert.equal(core.quoteFor(gc, { at, words: quizWords })?.text, 'Short quiz on Friday on garbage collection.', at);
});

test('an announcement being rewritten comes with its format and the lecture date', () => {
  const edit = core.buildEditPrompt({ instruction: "It's the 18th", note: '<note type="announcement" kind="quiz" date="2026-12-11" title="Quiz 3"><p>x</p></note>', section: 'GC', announcement: true, date: '2026-12-07' });
  assert.match(edit, /^The student wants this note changed: "It's the 18th"\n\nLecture date: Monday, 2026-12-07\n\nSection: GC/);
  assert.ok(edit.includes(core.ANNOUNCEMENT_FORMAT));
  const plain = core.buildEditPrompt({ instruction: 'Shorter', note: '<note type="tip" title="T"><p>x</p></note>', section: 'GC', date: '2026-12-07' });
  assert.ok(!plain.includes('Lecture date') && !plain.includes('announcement'));
  assert.ok(!core.buildEditPrompt({ instruction: 'x', note: 'n', section: 's', announcement: true }).includes('Lecture date'), 'no lecture date: none');
});

test('a quote keeps whole sentences: times, numbers and abbreviations', () => {
  assert.deepEqual(core.splitSentences('Project 4 is due Sunday at 11:59 p.m. on Canvas. It is worth 12.5 percent of your grade.'), [
    'Project 4 is due Sunday at 11:59 p.m. on Canvas.',
    'It is worth 12.5 percent of your grade.',
  ]);
  assert.deepEqual(core.splitSentences('The midterm covers chapters 3.1 to 6.4, e.g. hashing. Dr. Smith will proctor it on Oct. 15 in room 2.104.'), [
    'The midterm covers chapters 3.1 to 6.4, e.g. hashing.',
    'Dr. Smith will proctor it on Oct. 15 in room 2.104.',
  ]);
  assert.deepEqual(core.splitSentences('Due at 11:59 p.m. Submit it on Canvas! Okay... “Next” one? ...'), ['Due at 11:59 p.m. Submit it on Canvas!', 'Okay...', '“Next” one? ...']);
  // A lone letter ends a sentence ("row A."); a dotted abbreviation doesn't ("U.S.").
  assert.deepEqual(core.splitSentences('T1 locks row A and waits for row B. T2 locks row B and waits for row A. Neither can move. The U.S. History exam is Monday.'), [
    'T1 locks row A and waits for row B.',
    'T2 locks row B and waits for row A.',
    'Neither can move.',
    'The U.S. History exam is Monday.',
  ]);
  assert.deepEqual(core.splitSentences('There is no. Of course. I am. Here at 2 pm. Then more.'), ['There is no.', 'Of course.', 'I am.', 'Here at 2 pm.', 'Then more.']);
  assert.deepEqual(core.splitSentences('The exam is on the 1st. Bring a pencil. Then he sat. Then the sun. Okay.'), ['The exam is on the 1st.', 'Bring a pencil.', 'Then he sat.', 'Then the sun.', 'Okay.']);
  assert.deepEqual(core.splitSentences('Final is on Mar. 3. Be there.'), ['Final is on Mar. 3.', 'Be there.'], '"Mar." before a number is March');
  const words = core.announcementWords({ title: 'Project 4', text: 'Due Sunday at 11:59 pm on Canvas. Worth 12.5%.', kind: 'project', date: '2026-12-13' });
  assert.equal(
    core.quoteFor([{ start: 1830, text: 'Project 4 is due Sunday at 11:59 p.m. on Canvas. It is worth 12.5 percent of your grade.' }], { at: '30:30', words }).text,
    'Project 4 is due Sunday at 11:59 p.m. on Canvas. It is worth 12.5 percent of your grade.',
  );
});

test("an announcement's day must fit the lecture's", () => {
  assert.equal(core.isoDay(new Date(2026, 11, 7, 23, 59)), '2026-12-07');
  assert.equal(core.isoDay('2026-12-07'), '2026-12-07');
  assert.equal(core.isoDay('nope'), '');
  assert.ok(core.plausibleDay('2026-12-11', '2026-12-07'));
  assert.ok(core.plausibleDay('2026-12-06', '2026-12-07'), 'a day of slack');
  assert.ok(!core.plausibleDay('2026-12-05', '2026-12-07'), 'before the lecture');
  assert.ok(!core.plausibleDay('2025-12-11', '2026-12-07'), 'a wrong year');
  assert.ok(core.plausibleDay('2027-05-01', '2026-12-07'), 'next semester');
  assert.ok(!core.plausibleDay('2028-02-01', '2026-12-07'), 'more than about a year on');
  assert.ok(core.plausibleDay('2026-12-11', ''), 'no lecture day: any real day');
  assert.ok(!core.plausibleDay('', '2026-12-07'));
});

test('attributes are read in order, so a title holding "update=" is just a title', () => {
  const [a, b] = new core.BlockStream().push('<note type="announcement" title="How to update=n9 your code" kind="quiz"><p>x</p></note><note title=\'Final\' update=n3><p>y</p></note>');
  assert.ok(!('update' in a));
  assert.equal(b.update, 'n3');
  const [c] = new core.BlockStream().push('<note type="diagram" title="redraw=&quot;n2&quot; vs repaint"><node id="a">A</node></note>');
  assert.ok(!('redraw' in c));
});

test('a request says the lecture date, and its blocks say what each line said', async () => {
  const { engine, items, blocks, requests } = engineWith({ answers: ['<note type="tip" title="T"><p>x</p></note>'], date: '2026-12-07' });
  engine.setEnabled(true);
  for (let i = 0; i < 5; i++) {
    items.push(sentence(i));
    engine.poke(0);
  }
  assert.ok(requests[0].prompt.startsWith('Lecture date: Monday, 2026-12-07\n'));
  requests[0].finish();
  await settle();
  assert.deepEqual(blocks[0].source.lines, items.map((item) => ({ start: item.start, text: item.text, speaker: '' })));
  assert.equal(blocks[0].source.day, '2026-12-07', 'the day the model was given, to check its dates against');
});

test('a diagram grows with the boxes and arrows the model adds to it', () => {
  const box = (id, label = id.toUpperCase()) => ({ id, label, shape: 'box' });
  const diagram = { direction: 'down', nodes: [box('a', 'Start'), box('b')], edges: [{ from: 'a', to: 'b', label: '' }] };
  const { diagram: grown, added, loose } = core.mergeDiagram(diagram, {
    // "a" is named again to connect to it; its label stays as it was.
    nodes: [box('a', 'start'), box('c'), box('c', 'twice')],
    edges: [
      { from: 'b', to: 'c', label: 'then' },
      { from: 'a', to: 'b', label: 'first' }, // already there: its label goes on that arrow
      { from: 'c', to: 'gone', label: '' }, // a box that doesn't exist, and nothing to say
      { from: 'c', to: 'gone', label: 'Aug 3: war on France' }, // its label is kept, under the drawing
      { from: 'c', to: 'a', label: 'loop' },
      { from: 'b', to: 'c', label: 'or else' }, // a second way from b to c
      { from: 'b', to: 'c', label: 'Then' }, // nothing new
    ],
  });
  assert.deepEqual(grown.nodes.map((n) => `${n.id}:${n.label}`), ['a:Start', 'b:B', 'c:C']);
  assert.deepEqual(grown.edges.map((e) => `${e.from}>${e.to}:${e.label}`), ['a>b:first', 'b>c:then / or else', 'c>a:loop']);
  assert.deepEqual([...added.nodes], ['c']);
  assert.deepEqual([...added.edges].sort(), [0, 1, 2]);
  assert.deepEqual(loose, ['Aug 3: war on France']);
  // A new box that reuses an id gets its own, and this addition's arrows follow it.
  const reused = core.mergeDiagram(grown, { nodes: [box('c', 'Optimizer'), box('b')], edges: [{ from: 'b', to: 'c', label: 'next' }] });
  assert.deepEqual(reused.diagram.nodes.map((n) => `${n.id}:${n.label}`), ['a:Start', 'b:B', 'c:C', "c':Optimizer"]);
  assert.deepEqual(reused.diagram.edges.at(-1), { from: 'b', to: "c'", label: 'next' });
  assert.deepEqual([...reused.added.nodes], ["c'"]);
  // A short label isn't the same box as any label with that letter in it.
  const short = core.mergeDiagram({ direction: 'down', nodes: [box('x', 'x'), box('k', 'Cost')], edges: [] }, {
    nodes: [box('x', 'Max output'), box('k', 'Costs of production')],
    edges: [],
  });
  assert.deepEqual(short.diagram.nodes.map((n) => `${n.id}:${n.label}`), ['x:x', 'k:Cost', "x':Max output"]);
  // A label too long for a new arrow is cut on it and kept whole underneath.
  const longNew = core.mergeDiagram(grown, { nodes: [box('d', 'Done')], edges: [{ from: 'c', to: 'd', label: 'goes to the optimizer next when the types all check out' }] });
  assert.equal(longNew.diagram.edges.at(-1).label.length, core.MAX_EDGE_LABEL);
  assert.deepEqual(longNew.loose, ['C → Done: goes to the optimizer next when the types all check out']);
  // Sent again (in any case), the arrow stays as it is.
  const again = core.mergeDiagram(longNew.diagram, { nodes: [], edges: [{ from: 'c', to: 'd', label: 'GOES to the optimizer next when the types all check out' }] });
  assert.equal(again.added.edges.size, 0);
  assert.deepEqual(again.loose, []);
  assert.equal(diagram.edges[0].label, '', 'the arrow in the original is left as it was');
  // A label that won't fit on its arrow goes under the drawing, whole, as a sentence.
  const long = core.mergeDiagram(grown, { nodes: [], edges: [{ from: 'c', to: 'a', label: 'only when the exam condition holds' }] });
  assert.equal(long.diagram.edges[2].label, 'loop');
  assert.deepEqual(long.loose, ['C → Start: only when the exam condition holds']);
  assert.equal(long.added.edges.size, 0);
  assert.equal(grown.direction, 'down');
  // The original is left alone (Undo keeps it).
  assert.equal(diagram.nodes.length, 2);
  assert.equal(diagram.edges.length, 1);
  // It stops at the same limits as a new diagram.
  const full = { direction: 'down', nodes: Array.from({ length: core.MAX_NODES }, (_, i) => box(`x${i}`)), edges: [] };
  const over = core.mergeDiagram(full, { nodes: [box('new')], edges: [{ from: 'x0', to: 'new', label: '' }, { from: 'x0', to: 'x1', label: '' }] });
  assert.equal(over.diagram.nodes.length, core.MAX_NODES);
  assert.deepEqual(over.diagram.edges.map((e) => `${e.from}>${e.to}`), ['x0>x1']);
  assert.equal(over.added.nodes.size, 0);
  assert.deepEqual(over.loose, ['X0 → NEW'], 'a box past the limit is kept as text, with its arrow');
  // Full, a new box that reuses an id doesn't send its arrow to the old box.
  const reusedFull = core.mergeDiagram(full, { nodes: [box('x1', 'Optimizer')], edges: [{ from: 'x0', to: 'x1', label: '' }] });
  assert.equal(reusedFull.diagram.edges.length, 0);
  assert.deepEqual(reusedFull.loose, ['X0 → Optimizer']);
  const lonely = core.mergeDiagram(full, { nodes: [box('x2', 'Optimizer')], edges: [] });
  assert.deepEqual(lonely.loose, ['Optimizer']);
  // The model's own ids and the ones made for reused ids don't mix: a box the
  // model calls a' (that didn't fit) isn't the a' made for its new "a".
  const nearlyFull = { direction: 'down', nodes: [...full.nodes.slice(0, core.MAX_NODES - 2), box('a', 'Original')], edges: [] };
  const mixed = core.mergeDiagram(nearlyFull, { nodes: [box('a', 'Optimizer'), box("a'", 'Output')], edges: [{ from: 'x1', to: 'a', label: 'next' }, { from: 'x1', to: "a'", label: 'later' }] });
  assert.deepEqual(mixed.diagram.nodes.slice(-2).map((n) => `${n.id}:${n.label}`), ['a:Original', "a':Optimizer"]);
  assert.deepEqual(mixed.diagram.edges, [{ from: 'x1', to: "a'", label: 'next' }]);
  assert.deepEqual(mixed.loose, ['X1 → Output: later']);
  // A box that didn't fit is kept even when a longer label has its letters; a
  // sentence isn't kept twice.
  const twice = core.mergeDiagram(full, {
    nodes: [box('z', 'a'), box('y', 'Banana')],
    edges: [{ from: 'x0', to: 'y', label: '' }, { from: 'x0', to: 'y', label: '' }],
  });
  assert.deepEqual(twice.loose, ['X0 → Banana', 'a']);
  // "Not ready" isn't "Ready", for a box or an arrow's label.
  const states = { direction: 'down', nodes: [box('r', 'Ready'), box('q', 'Queue')], edges: [{ from: 'r', to: 'q', label: 'not ready' }] };
  const negated = core.mergeDiagram(states, { nodes: [box('r', 'Not ready')], edges: [{ from: 'r', to: 'q', label: 'ready' }] });
  assert.deepEqual(negated.diagram.nodes.map((n) => `${n.id}:${n.label}`), ['r:Ready', 'q:Queue', "r':Not ready"]);
  assert.equal(negated.diagram.edges[0].label, 'not ready');
  assert.deepEqual(negated.diagram.edges[1], { from: "r'", to: 'q', label: 'ready' });
  const same = core.mergeDiagram(states, { nodes: [], edges: [{ from: 'r', to: 'q', label: 'Ready' }] });
  assert.equal(same.diagram.edges[0].label, 'not ready / Ready');
  // A word inside another word isn't the same box or label ("Elastic", "Inelastic").
  const elastic = { direction: 'down', nodes: [box('d', 'Demand'), box('e', 'Elastic')], edges: [{ from: 'd', to: 'e', label: 'inelastic' }] };
  const prefixed = core.mergeDiagram(elastic, { nodes: [box('e', 'Inelastic')], edges: [{ from: 'd', to: 'e', label: 'few substitutes' }] });
  assert.deepEqual(prefixed.diagram.nodes.map((n) => `${n.id}:${n.label}`), ['d:Demand', 'e:Elastic', "e':Inelastic"]);
  assert.deepEqual(prefixed.diagram.edges.at(-1), { from: 'd', to: "e'", label: 'few substitutes' });
  assert.equal(core.mergeDiagram(elastic, { nodes: [], edges: [{ from: 'd', to: 'e', label: 'elastic' }] }).diagram.edges[0].label, 'inelastic / elastic');
    // Symbols aren't the same box as other symbols.
  const ops = core.mergeDiagram({ direction: 'down', nodes: [box('p', '+')], edges: [] }, { nodes: [box('p', '×')], edges: [] });
  assert.deepEqual(ops.diagram.nodes.map((n) => n.label), ['+', '×']);
  const wired = { ...full, edges: Array.from({ length: core.MAX_EDGES }, (_, i) => ({ from: `x${i % 24}`, to: `x${(i + 1 + Math.floor(i / 24)) % 24}`, label: '' })) };
  const tooMany = core.mergeDiagram(wired, { nodes: [], edges: [{ from: 'x0', to: 'x5', label: 'late' }] });
  assert.equal(tooMany.diagram.edges.length, core.MAX_EDGES);
  assert.deepEqual(tooMany.loose, ['X0 → X5: late']);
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
