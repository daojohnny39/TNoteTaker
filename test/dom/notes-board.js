'use strict';

// Checks of the notes page that need a real DOM: what an <add> from the model
// does to a note, which parts the pen draws again, undo, and saving. main.js
// runs runChecks() in a hidden Electron window (`npm run test:dom`).

async function runChecks() {
  const fails = [];
  let checks = 0;
  const check = (ok, message) => {
    checks++;
    if (!ok) fails.push(message);
  };

  const board = new Notes.Board({
    scroller: document.getElementById('notes-scroll'),
    page: document.getElementById('page'),
    layer: document.getElementById('notes-pane'),
    onChange() {},
    onShowSource() {},
    onHoverSource() {},
    getDay: () => '2026-10-01', // the lecture day announcements' days are checked against
    requestEdit: () => Promise.reject(new Error('not in this test')),
    toast() {},
    announce() {},
    onFollowChange() {},
  });
  let t = 0;
  const block = (kind, markup, extra = {}) => board.addBlock({ kind, markup, ...extra }, { start: t, end: t + 5, text: `said at ${t++}`, parts: [] });
  const note = (markup) => block('note', markup).then(() => board.notes.at(-1));
  const add = (target, inner) => block('add', `<add to="${target.id}">${inner}</add>`, { to: target.id });
  const settle = () => board.pen.finishAll();

  // What the pen is about to draw: words not yet written, strokes not yet drawn.
  const hidden = (el) =>
    el.classList.contains('unwritten') || el.classList.contains('unmarked') || (el.style.strokeDashoffset !== '' && el.style.strokeDashoffset !== '0');
  const words = (el) => [...el.querySelectorAll('.w')];
  const drawn = (el) => words(el).every(hidden); // all of it about to be drawn
  const kept = (el) => !words(el).some(hidden); // none of it drawn again
  const strokes = (el) => (el.tagName === 'path' ? [el] : [...el.querySelectorAll('path')]);
  const boxParts = (n, id) => [...n.el.querySelectorAll(`[data-node="${CSS.escape(id)}"]`)];
  const boxDrawn = (n, id) => boxParts(n, id).length === 2 && boxParts(n, id).every((p) => (p.tagName === 'path' ? hidden(p) : drawn(p)));
  const boxKept = (n, id) => boxParts(n, id).every((p) => (p.tagName === 'path' ? !hidden(p) : kept(p)));
  const arrowParts = (n, at) => [...n.el.querySelectorAll(`[data-edge="${at}"]`)];
  const arrowDrawn = (n, at) => arrowParts(n, at).every((p) => (p.tagName === 'g' ? strokes(p).every(hidden) : drawn(p)));
  const arrowKept = (n, at) => arrowParts(n, at).every((p) => (p.tagName === 'g' ? !strokes(p).some(hidden) : kept(p)));
  const captionLines = (n) => [...n.el.querySelectorAll('.note-caption p, .note-text p')].map((p) => p.textContent.trim());
  const edgeAt = (n, from, to) => n.data.diagram.edges.findIndex((e) => e.from === from && e.to === to);

  await block('section', '', { title: 'Threads' });
  settle();

  // --- A diagram grows ------------------------------------------------------
  const d = await note(
    '<note type="diagram" title="Thread states" direction="right"><node id="n" shape="round">New</node><node id="r" shape="round">Ready</node>' +
      '<node id="u" shape="round">Running</node><edge from="n" to="r" label="created"/><edge from="r" to="u" label="scheduled"/>' +
      '<p>A thread is in <mark>one state</mark> at a time.</p></note>',
  );
  settle();
  // A step of the student's on this note: the AI's additions must reach it too.
  board.undoStack.push({ note: d, before: { x: d.x, y: d.y + 80, data: d.data }, after: { x: d.x, y: d.y, data: d.data } });
  await add(d, '<node id="b" shape="round">Blocked</node><edge from="u" to="b" label="waits for I/O"/><edge from="b" to="r" label="I/O done"/><edge from="n" to="r"/><p>Blocked threads wait.</p>');
  check(d.data.diagram.nodes.map((n) => n.id).join() === 'n,r,u,b', `boxes after an addition: ${d.data.diagram.nodes.map((n) => n.id)}`);
  check(d.data.diagram.edges.length === 4, `arrows after an addition: ${d.data.diagram.edges.length}`);
  check(boxDrawn(d, 'b'), 'the new box is drawn');
  check(['n', 'r', 'u'].every((id) => boxKept(d, id)), 'the old boxes are not drawn again');
  check(arrowDrawn(d, edgeAt(d, 'u', 'b')) && arrowDrawn(d, edgeAt(d, 'b', 'r')), 'the new arrows are drawn');
  check(arrowKept(d, edgeAt(d, 'n', 'r')) && arrowKept(d, edgeAt(d, 'r', 'u')), 'the old arrows are not drawn again');
  const caption = words(d.el.querySelector('.note-caption'));
  check(caption.slice(0, 9).every((w) => !hidden(w)) && caption.slice(9).every(hidden), `only the new caption words are drawn: ${caption.map((w) => w.textContent + (hidden(w) ? '*' : '')).join(' ')}`);
  check(!d.el.querySelector('.note-caption mark').classList.contains('unmarked'), 'an old highlight is not drawn again');
  check(kept(d.el.querySelector('.note-title')), 'the title is not written again');
  const entry = board.undoStack.at(-1);
  check(entry.before.data.diagram.nodes.some((n) => n.id === 'b') && entry.after.data.diagram.nodes.some((n) => n.id === 'b'), 'undo and redo keep the addition');
  board.undoStack.pop();
  settle();

  // An addition that arrives while the note is dragged waits, then lands.
  board.dragging = d;
  await add(d, '<node id="t">Terminated</node><edge from="u" to="t" label="finishes"/>');
  check(!d.data.diagram.nodes.some((n) => n.id === 't') && d.pendingAdds?.length === 1, 'an addition waits while the note is dragged');
  board.dragging = null;
  board.flushAdds(d);
  check(d.data.diagram.nodes.some((n) => n.id === 't'), 'a waiting addition lands afterwards');
  settle();

  // The outline shows the diagram's boxes by id.
  const gist = board.outline().at(-1).notes[0].gist;
  check(gist.startsWith('boxes: n=New, r=Ready, u=Running, b=Blocked, t=Terminated; arrows: n→r (created)'), `outline: ${gist}`);

  // A label for an arrow that's there goes on it, and only that arrow is drawn.
  await add(d, '<edge from="r" to="u" label="picked"/>');
  const ru = edgeAt(d, 'r', 'u');
  check(d.data.diagram.edges[ru].label === 'scheduled / picked', `merged label: ${d.data.diagram.edges[ru].label}`);
  check(arrowDrawn(d, ru) && arrowKept(d, edgeAt(d, 'n', 'r')) && ['n', 'r', 'u', 'b', 't'].every((id) => boxKept(d, id)), 'only the relabeled arrow is drawn');
  settle();

  // What can't be drawn is written under the diagram, whole, and only once.
  const long = 'only after the scheduler has checked every waiting thread';
  const unplaceable = `<edge from="n" to="r" label="${long}"/><edge from="u" to="elsewhere" label="${long} twice"/>`;
  await add(d, `${unplaceable}<node id="u">Zapped</node><edge from="b" to="u" label="zap"/>`);
  const lines = captionLines(d);
  check(lines.includes(`New → Ready: ${long}`), `a long label for an arrow that's there: ${JSON.stringify(lines)}`);
  check(lines.includes(`${long} twice`), 'the label of an arrow to a box the diagram lacks');
  check(!d.data.diagram.nodes.some((n) => n.id === 'elsewhere'), 'no box for an id the diagram lacks');
  const zapped = d.data.diagram.nodes.find((n) => n.label === 'Zapped');
  check(zapped?.id === "u'" && d.data.diagram.edges.some((e) => e.from === 'b' && e.to === "u'"), 'a new box reusing an id gets its own, with its arrow');
  check(d.data.diagram.nodes.find((n) => n.id === 'u').label === 'Running', 'the old box keeps its label');
  settle();
  await add(d, unplaceable);
  check(captionLines(d).length === lines.length, 'the same sentences are not written twice');
  settle();

  // Bullets and a sentence that can't be drawn, in one addition: both stay.
  await add(d, '<edge from="t" to="nowhere" label="important fact kept"/><li>a bullet</li>');
  check(captionLines(d).includes('important fact kept') && [...d.el.querySelectorAll('.note-caption li')].some((li) => li.textContent.includes('a bullet')), 'a sentence and a bullet in one addition');
  settle();

  // A new bullet before old text that shares its words: only the bullet is drawn.
  const shared = await note('<note type="diagram" title="Shared"><node id="a">A</node><node id="b">B</node><node id="c">C</node><edge from="a" to="b"/><edge from="b" to="c"/><ul><li>The first</li></ul><p>The end.</p></note>');
  settle();
  await add(shared, '<edge from="c" to="zz" label="The loose one"/><li>The second</li>');
  const sharedItems = shared.el.querySelectorAll('.note-caption li');
  const sharedParas = [...shared.el.querySelectorAll('.note-caption p')];
  check(kept(sharedItems[0]) && drawn(sharedItems[1]) && strokes(sharedItems[1].querySelector('.bullet')).every(hidden), 'a new bullet is drawn with its stroke, the old one is not');
  check(kept(sharedParas[0]) && drawn(sharedParas[1]), `the old paragraph is not drawn again, the new sentence is: ${sharedParas.map((p) => p.textContent).join(' / ')}`);
  settle();

  // Bare rows in an addition with boxes become a table, not run-together words.
  await add(shared, '<node id="x">X</node><edge from="c" to="x"/><tr><td>Mitosis</td><td>2 cells</td></tr><tr><td>Meiosis</td><td>4 cells</td></tr>');
  check(shared.el.querySelectorAll('.note-caption .hand-table tr').length === 2 && !captionLines(shared).some((l) => l.includes('Mitosis2')), 'rows sent with boxes make a table under the diagram');
  check(boxDrawn(shared, 'x'), 'and the box is drawn');
  settle();

  // A formula in a box label is written out.
  const f = await note('<note type="diagram" title="Decision"><node id="q" shape="diamond"><m>p \\le \\alpha</m>?</node><node id="y">Reject</node><node id="k">Keep</node><edge from="q" to="y" label="yes"/><edge from="q" to="k" label="no"/></note>');
  check(f.data.diagram.nodes[0].label === 'p ≤ α?', `formula in a box: ${f.data.diagram.nodes[0].label}`);
  settle();

  // --- A table grows --------------------------------------------------------
  const tb = await note('<note type="table" title="Mitosis vs meiosis"><table><tr><th></th><th>Mitosis</th><th>Meiosis</th></tr><tr><td>Cells</td><td>2</td><td>4</td></tr></table></note>');
  settle();
  await add(tb, '<p>Both start from one cell.</p>');
  settle();
  await add(tb, '<tr><td>Chromosomes</td><td>Diploid</td><td>Haploid</td></tr><table><tr><td>Purpose</td><td>Growth</td><td>Gametes</td></tr></table><tr><td> </td></tr><p>Meiosis has two divisions.</p>');
  let rows = [...tb.el.querySelectorAll('.hand-table tr')];
  check(rows.length === 4 && (tb.data.html.match(/<table/g) || []).length === 1, `rows go into the one table: ${rows.length}`);
  check(rows.slice(0, 2).every(kept) && rows.slice(2).every((r) => words(r).length && drawn(r)), 'only the new rows are drawn');
  const paras = [...tb.el.querySelectorAll('.note-text p')];
  check(paras.length === 2 && kept(paras[0]) && drawn(paras[1]), 'the new sentence goes after the old one, and only it is drawn');
  check(![...tb.el.querySelectorAll('.hand-table svg path')].some(hidden), 'the grid is not drawn again');
  settle();
  await add(tb, '<tr><td>cells</td><td>2</td><td>4</td></tr><tr><td>Divisions</td><td>1</td></tr>');
  rows = [...tb.el.querySelectorAll('.hand-table tr')];
  check(rows.length === 5 && rows[4].children.length === 3 && drawn(rows[4]), 'a row it has is left out, and a short one is padded');
  settle();
  await add(tb, '<tr><td>Divisions</td><td>1</td><td>2</td></tr>');
  rows = [...tb.el.querySelectorAll('.hand-table tr')];
  check(rows.length === 5 && rows[4].children[2].textContent.trim() === '2', 'a row named again fills its blank cell');
  check(drawn(rows[4].children[2]) && kept(rows[4].children[0]) && kept(rows[4].children[1]), 'only the filled cell is drawn');
  settle();
  await add(tb, '<tr><td>Divisions</td><td>3</td><td>2</td></tr>');
  check(tb.el.querySelectorAll('.hand-table tr').length === 6, 'a row that disagrees is a row of its own');
  settle();

  // A short row on the page is padded before it's filled.
  const sp = await note('<note type="table" title="Speeds"><table><tr><th></th><th>A</th><th>B</th></tr><tr><td>Speed</td><td>fast</td></tr></table></note>');
  settle();
  await add(sp, '<tr><td>Speed</td><td>fast</td><td>slow</td></tr>');
  rows = [...sp.el.querySelectorAll('.hand-table tr')];
  check(rows.length === 2 && rows[1].children[2]?.textContent.trim() === 'slow' && drawn(rows[1].children[2]) && kept(rows[1].children[1]), 'a short row on the page is filled');
  settle();

  // Merged cells don't line up with columns: the row is added as its own.
  const mg = await note('<note type="table" title="Merged"><table><tr><th></th><th>A</th><th>B</th></tr><tr><td>Speed</td><td colspan="2"></td></tr></table></note>');
  settle();
  await add(mg, '<tr><td>Speed</td><td>fast</td><td>slow</td></tr>');
  rows = [...mg.el.querySelectorAll('.hand-table tr')];
  check(rows.length === 3 && rows[2].textContent.includes('fast') && rows[2].textContent.includes('slow'), `a row next to merged cells is its own: ${rows.map((r) => r.textContent).join(' / ')}`);
  settle();

  // A row named twice: the fill goes to the first one it doesn't disagree with.
  const two = await note('<note type="table" title="Two"><table><tr><th></th><th>A</th><th>B</th></tr><tr><td>Div</td><td>1</td><td>2</td></tr><tr><td>Div</td><td>3</td><td></td></tr></table></note>');
  settle();
  await add(two, '<tr><td>Div</td><td>3</td><td>9</td></tr>');
  rows = [...two.el.querySelectorAll('.hand-table tr')];
  check(rows.length === 3 && rows[2].children[2].textContent.trim() === '9' && drawn(rows[2].children[2]), 'the second row of that name is filled');
  settle();

  // A row wider than a table draws is written under it.
  await add(two, `<tr>${Array.from({ length: 9 }, (_, i) => `<td>Cell${i}</td>`).join('')}</tr>`);
  check(two.el.querySelectorAll('.hand-table tr').length === 3 && captionLines(two).includes(Array.from({ length: 9 }, (_, i) => `Cell${i}`).join(' | ')), 'a row of 9 cells is kept as a line');
  settle();

  // Past the row limit, rows are written under the table.
  const many = await note(`<note type="table" title="Many"><table>${Array.from({ length: 20 }, (_, i) => `<tr><td>Row ${i}</td><td>${i}</td></tr>`).join('')}</table></note>`);
  settle();
  await add(many, '<tr><td>Row 20</td><td>20</td></tr>');
  check(many.el.querySelectorAll('.hand-table tr').length === 20 && captionLines(many).includes('Row 20 | 20'), 'a row past the limit is kept as a line');
  settle();

  // Rows for a note without a table start one, drawn whole.
  const def = await note('<note type="definition" title="Mitosis">Cell division that keeps the full set of chromosomes.</note>');
  settle();
  await add(def, '<tr><td>Mitosis</td><td>2 cells</td></tr><tr><td>Meiosis</td><td>4 cells</td></tr>');
  const started = def.el.querySelector('.hand-table');
  check(started && started.querySelectorAll('tr').length === 2 && drawn(started) && [...started.querySelectorAll('svg path')].every(hidden), 'rows start a table, drawn whole');
  check(kept(def.el.querySelector('.note-text p')), 'the definition is not written again');
  settle();

  // An addition for a note that isn't there becomes a note of its own.
  await block('add', '<add to="n999"><tr><td>Chromosomes</td><td>Diploid</td></tr><tr><td>Purpose</td><td>Growth</td></tr></add>', { to: 'n999' });
  const lostRows = board.notes.at(-1);
  check(lostRows.data.type === 'table' && lostRows.el.querySelectorAll('.hand-table tr').length === 2, `rows for a missing note make a table: ${lostRows.data.type}`);
  settle();
  await block('add', '<add to="n998"><node id="p">Parser</node><node id="c">Checker</node><edge from="p" to="c" label="tree"/></add>', { to: 'n998' });
  const lostBoxes = board.notes.at(-1);
  check(lostBoxes.data.type === 'diagram' && lostBoxes.data.diagram.nodes.length === 2 && lostBoxes.data.diagram.edges.length === 1, 'boxes for a missing note make a diagram');
  settle();
  await block('add', '<add to="n997"><edge from="p" to="q" label="an arrow with nowhere to go"/></add>', { to: 'n997' });
  const lostArrow = board.notes.at(-1);
  check(lostArrow.data.type === 'summary' && lostArrow.el.textContent.includes('an arrow with nowhere to go'), 'an arrow alone for a missing note keeps its words');
  settle();

  // --- Plain text additions ---------------------------------------------------
  const s = await note('<note type="summary" title="Facts"><ul><li>One</li></ul></note>');
  settle();
  await add(s, '<li>Two</li>');
  const items = s.el.querySelectorAll('li');
  check(items.length === 2 && kept(items[0]) && drawn(items[1]) && strokes(items[1].querySelector('.bullet')).every(hidden), 'a bullet is added, and only it is drawn');
  settle();
  check(board.outline().at(-1).notes.find((n) => n.id === s.id).gist === '• One • Two', `bullets are apart in the outline: ${board.outline().at(-1).notes.find((n) => n.id === s.id).gist}`);
  // A new step whose words the paragraph after it shares: only the step is drawn.
  const steps = await note('<note type="steps" title="Bread"><ol><li>Mix the flour</li><li>Add water</li></ol><p>Mix the dough well.</p></note>');
  settle();
  await add(steps, '<li>Mix the dough</li>');
  const stepItems = steps.el.querySelectorAll('li');
  check(stepItems.length === 3 && drawn(stepItems[2]) && kept(stepItems[0]) && kept(stepItems[1]) && kept(steps.el.querySelector('.note-text > p')), 'a new step, not the paragraph after it, is drawn');
  settle();
  // A new bullet with the same words as a paragraph after it: only the bullet is drawn.
  const twin = await note('<note type="summary" title="Twin"><ul><li>Alpha</li></ul><p>Beta gamma</p></note>');
  settle();
  await add(twin, '<li>Beta gamma</li>');
  const twinItems = twin.el.querySelectorAll('li');
  check(drawn(twinItems[1]) && kept(twin.el.querySelector('.note-text > p')), 'a bullet like a later paragraph: only the bullet is drawn');
  settle();
  // Boxes and arrows for a note that isn't a diagram are kept as sentences.
  await add(twin, '<node id="p">Parser</node><node id="c">Checker</node><node id="z">Lexer</node><edge from="p" to="c" label="tree"/>');
  check(captionLines(twin).includes('Parser → Checker: tree') && captionLines(twin).includes('Lexer'), `boxes for a summary: ${JSON.stringify(captionLines(twin))}`);
  settle();
  // A row left open keeps the text after it; a "row" without cells is text.
  const open = await note('<note type="table" title="Open"><table><tr><th>X</th><th>Y</th></tr></table></note>');
  settle();
  await add(open, '<tr><td>y</td><td>2</td><p>Kept sentence.</p>');
  check(open.el.querySelectorAll('.hand-table tr').length === 2 && captionLines(open).includes('Kept sentence.'), 'text after a row left open is kept');
  settle();
  await add(open, '<tr><td>Fast</td><td><p>Quick</p></td></tr><tr><td>k</td><td><ul><li>a</li><li>b</li></ul></td></tr>');
  const count = (text) => open.data.html.split(text).length - 1;
  check(open.el.querySelectorAll('.hand-table tr').length === 4 && count('Quick') === 1 && count('<li>a</li>') === 1 && open.data.html.indexOf('Quick') < open.data.html.indexOf('</table>'), `blocks inside a cell stay in the cell, once: ${open.data.html}`);
  settle();
  await add(open, '<tr>Speed | fast</tr>');
  check(captionLines(open).includes('Speed | fast'), `a row without cells is kept as text: ${JSON.stringify(captionLines(open))}`);
  settle();
  // A bullet joins the first list even when text follows it: only it is drawn.
  const mix = await note('<note type="summary" title="Mixed"><ul><li>First</li></ul><p>Words here.</p></note>');
  settle();
  await add(mix, '<li>New bullet</li>');
  const mixItems = mix.el.querySelectorAll('li');
  check(mixItems.length === 2 && drawn(mixItems[1]) && kept(mixItems[0]) && kept(mix.el.querySelector('.note-text > p')), 'a bullet before other text: only it is drawn');
  settle();

  // --- The prompt's examples draw as written -----------------------------------
  // Its notes (not its addition, whose note isn't on this page) go on the page
  // with every box, arrow and row they have, and a diagram's <p> under it. Its
  // redraw takes the place of the example note before it.
  await block('section', '', { title: 'Examples' });
  settle();
  const replies = NotesCore.SYSTEM_PROMPT.split('\nReply:\n').slice(1).map((rest) => rest.split('\n\n')[0]);
  let last = null;
  for (const reply of replies) {
    const stream = new NotesCore.BlockStream();
    for (const b of [...stream.push(reply), ...stream.end()].filter((b) => b.kind === 'note')) {
      const count = board.notes.length;
      const tags = (tag) => (b.markup.match(new RegExp(`<${tag}\\b`, 'g')) || []).length;
      const title = /\btitle="([^"]*)"/.exec(b.markup)[1];
      const type = /\btype="([^"]*)"/.exec(b.markup)[1];
      let n;
      if (b.redraw) {
        await block('note', b.markup, { redraw: last.id });
        n = board.notes.find((x) => x.id === last.id);
        check(board.notes.length === count && n === last, `example "${title}" takes the place of the note before it`);
      } else n = await note(b.markup);
      settle();
      check(n.data.type === type && n.data.title === title, `example "${title}" keeps its type and title`);
      if (type === 'diagram') {
        check(n.data.diagram.nodes.length === tags('node') && n.data.diagram.edges.length === tags('edge'), `example "${title}" has every box and arrow`);
        check(n.el.querySelectorAll('[data-node]').length >= tags('node') && n.el.querySelectorAll('[data-edge]').length >= tags('edge'), `example "${title}" draws every box and arrow`);
      }
      if (type === 'table') check(n.el.querySelectorAll('.hand-table tr').length === tags('tr'), `example "${title}" draws every row`);
      for (const p of b.markup.match(/<p>[^<]*<\/p>/g) || []) {
        const text = p.replace(/<\/?p>/g, '');
        check(captionLines(n).includes(text), `example "${title}" writes "${text}": ${JSON.stringify(captionLines(n))}`);
      }
      last = n;
    }
  }
  check(board.notes.some((n) => n.data.title === 'Compiler' && n.data.type === 'diagram' && n.el.querySelector('.note-caption p')), 'the compiler example ends as a drawing with its meaning under it');

  // --- Redrawing a note ---------------------------------------------------------
  await block('section', '', { title: 'Redraws' });
  settle();
  const redraw = (target, markup) => block('note', markup, { redraw: target.id }).then(() => board.notes.at(-1));
  const flow = (title) =>
    `<note type="diagram" title="${title}" direction="down" redraw="x"><node id="g">Generate inputs</node><node id="r">Run tests</node>` +
    `<node id="c">Check pass or fail</node><edge from="g" to="r"/><edge from="r" to="c"/><p>Software that tests for you.</p></note>`;
  const overlapping = () => {
    const placed = board.notes.filter((n) => n.el && !n.moved);
    return placed.some((a, i) => placed.slice(i + 1).some((b) => a.x < b.x + b.w && a.x + a.w > b.x && a.y < b.y + b.h && a.y + a.h > b.y));
  };
  // In place: same note, same spot, drawn again in full, a step to undo; later
  // additions grow it.
  const term = await note('<note type="definition" title="Test automation"><p>Software that tests for you.</p></note>');
  settle();
  const spot = { x: term.x, y: term.y, count: board.notes.length, undo: board.undoStack.length };
  await redraw(term, flow('Test automation'));
  check(board.notes.length === spot.count && term.data.type === 'diagram' && term.x === spot.x && term.y === spot.y, 'a redraw takes the note’s place');
  check(boxDrawn(term, 'g') && boxDrawn(term, 'c') && drawn(term.el.querySelector('.note-caption p')), 'the pen draws all of the redrawn note');
  check(term.aiMarkup === Notes.toMarkup(term.data), 'a redrawn note is still the AI’s own');
  check(board.undoStack.length === spot.undo + 1 && board.undoStack.at(-1).label === 'Redrawn by AI', 'a redraw is a step to undo');
  settle();
  await add(term, '<node id="f">Report bugs</node><edge from="c" to="f"/>');
  check(term.data.diagram.nodes.length === 4 && boxDrawn(term, 'f') && boxKept(term, 'g'), 'a redrawn diagram grows like any other');
  check(term.aiMarkup === Notes.toMarkup(term.data), 'the AI’s additions keep it the AI’s own');
  settle();
  // Undo brings the definition back, Redo the drawing (with what was added).
  board.undo();
  check(term.data.type === 'definition' && term.el.textContent.includes('Software that tests for you.'), 'Undo brings the old note back');
  check(captionLines(term).includes('Check pass or fail → Report bugs'), `what was added to the drawing is said in full: ${JSON.stringify(captionLines(term))}`);
  board.redo();
  check(term.data.type === 'diagram' && term.data.diagram.nodes.length === 4, 'Redo brings the drawing back');
  settle();
  // A redraw doesn't throw away what Redo had.
  const other = await note('<note type="summary" title="Other"><ul><li>Kept</li></ul></note>');
  settle();
  board.select(other);
  board.nudge(other, [16, 0]);
  board.select(null);
  board.undo();
  const redoable = board.redoStack.length;
  const comparison = await note('<note type="summary" title="Manual GUI testing"><ul><li>A person clicks every step</li></ul></note>');
  settle();
  await redraw(comparison, '<note type="table" title="Manual vs automated GUI testing"><table><tr><th></th><th>Manual</th><th>Automated</th></tr><tr><td>Who clicks</td><td>A person</td><td>A test program</td></tr></table></note>');
  check(comparison.data.type === 'table' && comparison.el.querySelectorAll('.hand-table tr').length === 2, 'a summary is redrawn as a table');
  check(board.redoStack.length === redoable, 'a redraw keeps what Redo had');
  settle();
  // A drawing wider than a column, for a note in the right column: at the left
  // margin (MARGIN in notes.js), below the note beside it, overlapping nothing.
  await block('section', '', { title: 'Wide' });
  settle();
  const leftOne = await note('<note type="summary" title="Left one"><ul><li>Beside it</li></ul></note>');
  const rightOne = await note('<note type="definition" title="Pipeline stages"><p>Work passes through stages.</p></note>');
  settle();
  const wasRight = rightOne.x > leftOne.x;
  const stages = ['Fetch', 'Decode', 'Execute', 'Memory access', 'Write back'];
  await redraw(rightOne, `<note type="diagram" title="Pipeline stages" direction="right">${stages.map((s, i) => `<node id="s${i}">${s}</node>`).join('')}${stages.slice(1).map((_, i) => `<edge from="s${i}" to="s${i + 1}"/>`).join('')}</note>`);
  settle();
  check(wasRight && rightOne.data.type === 'diagram' && rightOne.x === 36 && rightOne.y >= leftOne.y + leftOne.h && !overlapping(), `a wide redraw goes to the margin: x ${rightOne.x}, y ${rightOne.y}`);
  // Not replaced, but written as a note of its own:
  const notReplaced = async (target, markup, message) => {
    const count = board.notes.length;
    const was = JSON.stringify(target.data);
    const added = await redraw(target, markup);
    settle();
    check(board.notes.length === count + 1 && added !== target && JSON.stringify(target.data) === was, message);
  };
  const forget = (n) => {
    board.undoStack = board.undoStack.filter((e) => e.note !== n);
    board.redoStack = board.redoStack.filter((e) => e.note !== n);
  };
  // ...a note the student moved, also once that step is gone (Undo keeps 100);
  const moved = await note('<note type="definition" title="Oracle"><p>Gives the expected result.</p></note>');
  settle();
  board.select(moved);
  board.nudge(moved, [16, 0]);
  board.select(null);
  await notReplaced(moved, flow('Oracle'), 'a note the student moved is not redrawn');
  forget(moved);
  await notReplaced(moved, flow('Oracle'), 'a moved note is not redrawn once its step is gone');
  // ...a note whose words the student changed, also once that step is gone;
  const changed = await note('<note type="definition" title="Fixture"><p>Set up before a test.</p></note>');
  settle();
  board.startEdit(changed);
  changed.editEls.body.innerHTML = '<p>My own words.</p>';
  board.finishEdit();
  board.select(null);
  await notReplaced(changed, flow('Fixture'), 'a note the student changed is not redrawn');
  forget(changed);
  await notReplaced(changed, flow('Fixture'), 'a changed note is not redrawn once its step is gone');
  // ...a note the model didn't see whole ("Notes so far" cut it short);
  const cutShort = await note(`<note type="summary" title="Long tests"><ul>${[1, 2, 3, 4].map((i) => `<li>Point ${i}: ${'a fairly long sentence about the tests '.repeat(3)}</li>`).join('')}</ul></note>`);
  settle();
  await notReplaced(cutShort, flow('Long tests'), 'a note the model saw cut short is not redrawn');
  // ...one about something else, a steps note, a selected note, a drawing, a
  // tip, a text-only "redraw", a note in an earlier section, or a missing one.
  // ...a note the model wasn't sent whole, even if the page shows it whole now;
  const unseen = await note('<note type="definition" title="Mock"><p>A fake part with checks.</p></note>');
  settle();
  {
    const count = board.notes.length;
    await block('note', flow('Mock'), { redraw: unseen.id, seen: '§ Redraws   ← current section\n  [' + unseen.id + '] definition "Mock"' });
    settle();
    check(board.notes.length === count + 1 && unseen.data.type === 'definition', 'a note the model saw by title only is not redrawn');
  }
  const unrelated = await note('<note type="definition" title="Stub"><p>Stands in for a part.</p></note>');
  settle();
  await notReplaced(unrelated, flow('Garbage collection'), 'a drawing about something else is not a redraw of the note');
  const collection = await note('<note type="definition" title="Garbage collection"><p>Frees memory nobody uses.</p></note>');
  settle();
  await notReplaced(collection, flow('Stamp collecting process'), 'a title that only looks alike is not the same topic');
  const gc = await note('<note type="definition" title="GC"><p>Frees memory nobody uses.</p></note>');
  settle();
  await redraw(gc, flow('GC phases'));
  check(gc.data.type === 'diagram', 'a short word like GC is enough to tell it is the same topic');
  settle();
  const howTo = await note('<note type="steps" title="Run the tests"><ol><li>Build</li><li>Run</li></ol></note>');
  settle();
  await notReplaced(howTo, flow('Run the tests'), 'a steps note is not redrawn');
  board.select(unrelated);
  await notReplaced(unrelated, flow('Stub'), 'a selected note is not redrawn');
  board.select(null);
  await notReplaced(rightOne, flow('Pipeline stages'), 'a diagram is not redrawn');
  const tip = await note('<note type="tip" title="Green isn’t proof"><p>Passing tests can still miss bugs.</p></note>');
  settle();
  await notReplaced(tip, flow('Green isn’t proof'), 'a tip is not redrawn');
  const plain = await note('<note type="summary" title="Plain words"><ul><li>Just words</li></ul></note>');
  settle();
  await notReplaced(plain, '<note type="summary" title="Plain words again" redraw="x"><ul><li>Other words</li></ul></note>', 'text is not a redraw');
  await block('section', '', { title: 'Later topic' });
  settle();
  await notReplaced(plain, flow('Plain words'), 'a note in an earlier section is not redrawn');
  const before404 = board.notes.length;
  await block('note', flow('Nowhere'), { redraw: 'n9999' });
  settle();
  check(board.notes.length === before404 + 1 && board.notes.at(-1).data.title === 'Nowhere', 'a redraw of a note that isn’t there is a note of its own');
  check(!overlapping(), 'no notes overlap after the redraws');

  // --- Announcements (an exam, quiz or project) --------------------------------
  await block('section', '', { title: 'Housekeeping' });
  settle();
  const heard = (lines) => ({ start: lines[0].start, end: lines.at(-1).start + 5, text: lines.map((l) => l.text).join(' '), parts: [], lines });
  const announce = (markup, lines, extra = {}) => board.addBlock({ kind: 'note', markup, ...extra }, heard(lines)).then(() => board.notes.at(-1));
  const atQuiz = [
    { start: 1830, text: 'So that is reference counting.' },
    { start: 1848, text: 'Short quiz on Friday on garbage collection, mark and sweep and reference counting.' },
    { start: 1865, text: 'And the final is Wednesday the 16th at 10:30, in this room. You can bring one page of notes, both sides.' },
  ];
  const quizMarkup = (attrs, text = 'Mark and sweep, reference counting.') =>
    `<note type="announcement" kind="quiz" ${attrs} title="Quiz: garbage collection"><p>${text}</p></note>`;
  const quiz = await announce(quizMarkup('date="2026-12-11" at="30:48"').replace('<p>', '<said at="1">Made up by the AI</said><p>'), atQuiz);
  settle();
  const leafText = (n) => [...n.el.querySelectorAll('.ann-leaf > span')].map((x) => x.textContent).join(' ');
  const label = (n) => n.el.querySelector('.note-kind').textContent;
  check(quiz.data.type === 'announcement' && label(quiz) === 'Quiz' && leafText(quiz) === 'Dec 11 Fri', `an announcement: ${label(quiz)}, leaf "${leafText(quiz)}"`);
  check(
    quiz.data.announce.said.length === 1 && quiz.data.announce.said[0].at === 1848 && quiz.data.announce.said[0].text.startsWith('Short quiz on Friday'),
    `the quote is the transcript's, at the time the model gave, not one the model wrote: ${JSON.stringify(quiz.data.announce.said)}`,
  );
  check(!('at' in quiz.data.announce), 'the pointer to the quote is used once');
  const quizTime = quiz.el.querySelector('button.ann-time');
  check(quizTime?.dataset.at === '1848' && quizTime.textContent === '30:48' && quizTime.getAttribute('aria-label') === 'Play the recording from 30:48', 'the quote comes with its time, a button');
  const boxSvg = quiz.el.querySelector('.ann-box');
  check(boxSvg?.querySelector('path').getAttribute('d') && Number(boxSvg.getAttribute('width')) === quiz.el.offsetWidth && Number(boxSvg.getAttribute('height')) === quiz.el.offsetHeight, 'the box goes around the whole note');
  check(!overlapping(), 'an announcement takes its own place on the page');
  // Its time plays the recording from there, without selecting or dragging the note.
  const played = [];
  board.onPlayAt = (seconds) => played.push(seconds);
  board.select(null);
  quizTime.dispatchEvent(new PointerEvent('pointerdown', { bubbles: true, button: 0, clientX: 5, clientY: 5 }));
  window.dispatchEvent(new PointerEvent('pointerup', { bubbles: true }));
  quizTime.click();
  check(played.join() === '1848' && board.selected === null, `a quote's time plays the recording: ${played}, selected ${board.selected?.id}`);
  // Enter on it is the button's own, not "edit this note".
  board.select(quiz);
  quizTime.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true }));
  check(board.editing === null, 'Enter on a quote’s time doesn’t open the note for editing');
  check(quizTime.tabIndex === 0, 'the selected note’s quote times are in the tab order');
  // What the model is shown of it, the way the prompt's example shows one.
  const gistOf = (n) => board.outline().flatMap((sec) => sec.notes).find((x) => x.id === n.id).gist;
  check(gistOf(quiz) === 'quiz, 2026-12-11: Mark and sweep, reference counting.', `gist: ${gistOf(quiz)}`);
  const midterm = await announce('<note type="announcement" kind="exam" date="2026-10-15" title="Midterm"><ul><li>Here, at the usual class time</li><li>Chapters 3 to 6</li><li>Calculator allowed</li></ul></note>', atQuiz);
  settle();
  check(gistOf(midterm) === 'exam, 2026-10-15: • Here, at the usual class time • Chapters 3 to 6 • Calculator allowed', `what the model is shown of a list: ${gistOf(midterm)}`);
  check(quizTime.isConnected && quiz.el.querySelector('button.ann-time').tabIndex === 0 && midterm.el.querySelector('button.ann-time').tabIndex === -1, 'other notes’ quote times wait for their note');

  // The day changes: the same note is drawn again with the new day, the old one as "was", and both quotes.
  const atMove = [{ start: 1900, text: "Actually, let's move that quiz to Monday." }];
  board.select(null);
  const countBefore = board.notes.length;
  const quizSpot = { x: quiz.x, y: quiz.y };
  await announce(quizMarkup('date="2026-12-14" at="31:40"'), atMove, { update: quiz.id });
  settle();
  const wasText = () => quiz.el.querySelector('.ann-was')?.textContent.replace(/\s+/g, ' ').trim();
  check(board.notes.length === countBefore && quiz.x === quizSpot.x && quiz.y === quizSpot.y, 'an update replaces the announcement where it is');
  check(quiz.data.announce.date === '2026-12-14' && quiz.data.announce.was === '2026-12-11' && label(quiz) === 'Quiz · moved' && wasText() === 'was Fri, Dec 11' && leafText(quiz) === 'Dec 14 Mon', `moved: ${label(quiz)}, ${wasText()}, ${leafText(quiz)}`);
  check(quiz.data.announce.said.map((x) => x.at).join() === '1848,1900' && quiz.el.querySelectorAll('button.ann-time').length === 2, `both quotes: ${JSON.stringify(quiz.data.announce.said)}`);
  check(quiz.el.querySelector('.ann-strike path')?.getAttribute('d'), 'the old day is struck through');
  check(board.undoStack.at(-1)?.label === 'Updated by AI', 'the update is a step to undo');
  board.undo();
  check(quiz.data.announce.date === '2026-12-11' && label(quiz) === 'Quiz' && !quiz.el.querySelector('.ann-was'), 'Undo brings back the day before');
  board.redo();
  check(quiz.data.announce.date === '2026-12-14' && label(quiz) === 'Quiz · moved', 'Redo moves it again');
  // An update without a day keeps the day; the same words aren't quoted twice.
  await announce(quizMarkup('at="31:40"', 'Mark and sweep, reference counting. Open book.'), atMove, { update: quiz.id });
  settle();
  check(quiz.data.announce.date === '2026-12-14' && quiz.data.announce.was === '2026-12-11' && quiz.data.announce.said.length === 2 && /Open book/.test(quiz.data.html), `an update with no day keeps it: ${JSON.stringify(quiz.data.announce)}`);
  // Moved back: no "was" that equals the day.
  await announce(quizMarkup('date="2026-12-11"'), atMove, { update: quiz.id });
  settle();
  check(quiz.data.announce.was === '2026-12-14' && quiz.data.announce.date === '2026-12-11', `moved back: was ${quiz.data.announce.was}`);

  // No day given yet.
  const review = await announce('<note type="announcement" kind="exam" title="Review session for the final"><p>At least one before the final.</p></note>', atQuiz);
  settle();
  check(label(review) === 'Exam · no date yet' && leafText(review) === '? no date' && review.el.querySelector('.ann-leaf.unknown'), `no day: ${label(review)} / ${leafText(review)}`);
  check(review.data.announce.said[0]?.text.includes('final'), `with no time given, the quote is the sentence about it: ${JSON.stringify(review.data.announce.said)}`);
  // A project with a day is due then; a kind the model didn't give comes from the title.
  const project = await announce('<note type="announcement" kind="homework" date="2026-12-13" title="Project 4: the interpreter"><p>Due at 11:59 pm on Canvas.</p></note>', atQuiz);
  settle();
  check(project.data.announce.kind === 'project' && label(project) === 'Project · due', `a project: ${project.data.announce.kind}, ${label(project)}`);

  // Edited by the student: an update is a note of its own, saying what changed.
  board.startEdit(review);
  check(review.editEls?.body.classList.contains('note-text') && !review.editEls.body.closest('.ann-said'), 'editing an announcement edits its text, not its quotes');
  review.editEls.body.innerHTML = '<p>My own words.</p>';
  board.finishEdit();
  board.select(null);
  check(review.data.html === '<p>My own words.</p>' && review.data.announce.kind === 'exam' && review.data.announce.said.length === 1 && review.el.querySelector('.ann-leaf'), 'an edited announcement keeps its kind, day and quotes');
  const countEdited = board.notes.length;
  await announce('<note type="announcement" kind="exam" date="2026-12-09" title="Review session for the final"><p>Wednesday, here.</p></note>', atQuiz, { update: review.id });
  settle();
  const newer = board.notes.at(-1);
  check(board.notes.length === countEdited + 1 && review.data.html === '<p>My own words.</p>' && newer.data.announce.date === '2026-12-09' && newer.data.announce.said.length >= 1, 'an update of an announcement the student changed is a note of its own');
  // An update of something that isn't an announcement, or isn't there: a note of its own.
  const countOther = board.notes.length;
  await announce(quizMarkup('date="2026-12-14"'), atMove, { update: tip.id });
  await announce(quizMarkup('date="2026-12-14"'), atMove, { update: 'n9999' });
  settle();
  check(board.notes.length === countOther + 2 && tip.data.type === 'tip', 'an update of a note that isn’t an announcement is a note of its own');
  check(!overlapping(), 'no notes overlap after the announcements');

  check(quiz.el.getAttribute('aria-label') === 'Quiz · moved: Quiz: garbage collection', `its name says what it is: ${quiz.el.getAttribute('aria-label')}`);
  // "was" is the app's: one the AI writes is ignored, on a new note and on an update.
  const faked = await announce('<note type="announcement" kind="quiz" date="2026-12-11" was="2026-12-01" title="Lab quiz"><p>Pipettes.</p></note>', atQuiz);
  settle();
  check(faked.data.announce.was === '' && label(faked) === 'Quiz', `a "was" the AI wrote is ignored: ${label(faked)}`);
  const undated = await announce('<note type="announcement" kind="project" title="Essay"><p>Soon.</p></note>', atQuiz);
  settle();
  await announce('<note type="announcement" kind="project" date="2026-12-18" was="2026-12-02" title="Essay"><p>Friday the 18th.</p></note>', atQuiz, { update: undated.id });
  settle();
  check(undated.data.announce.date === '2026-12-18' && undated.data.announce.was === '', `a first day isn't a move: was "${undated.data.announce.was}"`);
  // An update with no title or no text keeps the old ones.
  await announce('<note type="announcement" kind="project" date="2026-12-19"></note>', atQuiz, { update: undated.id });
  settle();
  check(undated.data.title === 'Essay' && /Friday the 18th/.test(undated.data.html) && undated.data.announce.date === '2026-12-19', `an update without a title or text keeps them: "${undated.data.title}"`);
  // The same again (the instructor repeats it): no step to undo, no redraw; just the new quote.
  const undoSteps = board.undoStack.length;
  await announce('<note type="announcement" kind="project" date="2026-12-19" title="Essay"><p>Friday the 18th.</p></note>', [{ start: 2000, text: 'Remember the essay, due Saturday the 19th.' }], { update: undated.id });
  settle();
  check(board.undoStack.length === undoSteps && undated.data.announce.said.some((q) => q.at === 2000), `a repeat only adds its quote: ${board.undoStack.length - undoSteps} steps, ${JSON.stringify(undated.data.announce.said.map((q) => q.at))}`);
  // A day that can't be right for this lecture (before it, or a wrong year) is no day.
  const dated = (day) => ({ ...heard(atQuiz), day });
  await board.addBlock({ kind: 'note', markup: '<note type="announcement" kind="exam" date="2025-12-16" title="Final exam"><p>Wednesday.</p></note>' }, dated('2026-12-07'));
  settle();
  const wrongYear = board.notes.at(-1);
  check(wrongYear.data.announce.date === '' && label(wrongYear) === 'Exam · no date yet', `a wrong year becomes no day: ${wrongYear.data.announce.date}`);
  await board.addBlock({ kind: 'note', markup: '<note type="announcement" kind="exam" date="2026-12-16" title="Final exam"><p>Wednesday.</p></note>', update: wrongYear.id }, dated('2026-12-07'));
  settle();
  check(wrongYear.data.announce.date === '2026-12-16' && wrongYear.data.announce.was === '', 'the right day then comes in as an update, not a move');
  // A change of the student's that Redo would bring back: an update is a note of its own.
  const quiz3 = await announce('<note type="announcement" kind="quiz" date="2026-12-11" title="Quiz 3"><p>Chapter 3.</p></note>', atQuiz);
  settle();
  board.startEdit(quiz3);
  quiz3.editEls.body.innerHTML = '<p>Mine.</p>';
  board.finishEdit();
  board.select(null);
  board.undo();
  const countRedo = board.notes.length;
  await announce('<note type="announcement" kind="quiz" date="2026-12-14" title="Quiz 3"><p>Chapter 3.</p></note>', atMove, { update: quiz3.id });
  settle();
  check(board.notes.length === countRedo + 1 && quiz3.data.announce.date === '2026-12-11' && board.notes.at(-1).data.announce.was === '2026-12-11', 'an update doesn’t go under a change Redo would bring back');
  board.redo();
  check(/Mine/.test(quiz3.data.html), 'Redo still brings back the student’s change');
  // Saved and opened again, an announcement still as the AI wrote it can still be updated in place.
  const reopened = new Notes.Board({
    scroller: document.createElement('div'), page: document.createElement('div'), layer: document.body,
    onChange() {}, onShowSource() {}, onHoverSource() {}, getDay: () => '2026-10-01', toast() {}, announce() {}, onFollowChange() {},
  });
  await reopened.load(JSON.parse(JSON.stringify(board.toData(new Map()))));
  const again = reopened.notes.find((n) => n.id === wrongYear.id);
  const edited = reopened.notes.find((n) => n.id === review.id);
  const countReopened = reopened.notes.length;
  await reopened.addBlock({ kind: 'note', markup: `<note type="announcement" kind="exam" date="2026-12-17" title="Final exam" update="${again.id}"><p>Thursday now.</p></note>`, update: again.id }, heard(atMove));
  await reopened.addBlock({ kind: 'note', markup: `<note type="announcement" kind="exam" date="2026-12-10" title="Review session for the final" update="${edited.id}"><p>Thursday.</p></note>`, update: edited.id }, heard(atMove));
  reopened.pen.finishAll();
  check(reopened.notes.length === countReopened + 1 && again.data.announce.date === '2026-12-17' && again.data.announce.was === '2026-12-16', 'after reopening, an untouched announcement is updated in place');
  check(edited.data.html === '<p>My own words.</p>', 'after reopening, one the student changed still isn’t');
  reopened.clear();

  // The lecture day the AI was given stays with the note through an update.
  check(wrongYear.source.day === '2026-12-07', `an update keeps the lecture day: ${wrongYear.source.day}`);
  // A repeat at four quotes still keeps the newest.
  for (let i = 0; i < 4; i++) {
    await announce('<note type="announcement" kind="project" date="2026-12-19" title="Essay"><p>Friday the 18th.</p></note>', [{ start: 2100 + i * 10, text: `About the essay, try number ${i}.` }], { update: undated.id });
  }
  settle();
  check(undated.data.announce.said.length === 4 && undated.data.announce.said.at(-1).at === 2130, `a fifth quote replaces the oldest: ${JSON.stringify(undated.data.announce.said.map((q) => q.at))}`);
  // With no lecture day (a file whose name gives none), a day the AI writes is a guess: dropped.
  const keptDay = board.getDay;
  board.getDay = () => '';
  const guessed = await announce('<note type="announcement" kind="quiz" date="2026-12-11" title="Quiz 9"><p>Friday.</p></note>', atQuiz);
  settle();
  check(guessed.data.announce.date === '' && label(guessed) === 'Quiz · no date yet', `no lecture day, no day: ${guessed.data.announce.date}`);
  board.getDay = keptDay;

  // Rewritten by the AI: the quotes stay the app's, and the prompt leaves them out.
  let editPrompt = '';
  const rewritten = '<note type="announcement" kind="quiz" date="2026-12-11" title="Quiz: GC"><said at="2">Invented</said><p>Mark and sweep.</p></note>';
  board.requestEdit = async ({ prompt, onText }) => {
    editPrompt = prompt;
    onText(rewritten);
    return rewritten;
  };
  board.select(quiz);
  const quotesBefore = JSON.stringify(quiz.data.announce.said);
  await board.ask('Shorter');
  settle();
  check(!editPrompt.includes('<said') && editPrompt.includes('kind="quiz"'), 'the rewrite prompt has the announcement without its quotes');
  check(editPrompt.includes('Lecture date: Thursday, 2026-10-01') && editPrompt.includes(NotesCore.ANNOUNCEMENT_FORMAT), 'and its format, with the lecture date');
  check(quiz.data.title === 'Quiz: GC' && JSON.stringify(quiz.data.announce.said) === quotesBefore && quiz.data.announce.was === '2026-12-14', `a rewrite keeps the quotes and "was": ${JSON.stringify(quiz.data.announce)}`);
  // Sent back as a tip: it stays an announcement, with its kind, day and quotes.
  const asTip = '<note type="tip" title="Quiz: GC"><p>Mark and sweep only.</p></note>';
  board.requestEdit = async ({ onText }) => {
    onText(asTip);
    return asTip;
  };
  board.select(quiz);
  await board.ask('Shorter');
  settle();
  check(quiz.data.type === 'announcement' && quiz.data.announce.kind === 'quiz' && quiz.data.announce.date === '2026-12-11' && /Mark and sweep only/.test(quiz.data.html), `a rewrite sent back as a tip stays an announcement: ${quiz.data.type}`);
  // A reply without a day keeps the day it had, and its "was".
  const noDay = '<note type="announcement" kind="quiz" title="Quiz: GC"><p>Mark and sweep only.</p></note>';
  board.requestEdit = async ({ onText }) => {
    onText(noDay);
    return noDay;
  };
  board.select(quiz);
  await board.ask('Shorter');
  settle();
  check(quiz.data.announce.date === '2026-12-11' && quiz.data.announce.was === '2026-12-14', `a rewrite without a day keeps it: ${JSON.stringify(quiz.data.announce)}`);
  // "Two bullets" is about its text: a reply that comes back as a plain summary stays an announcement.
  const asBullets = '<note type="summary" title="Quiz: GC"><ul><li>Mark and sweep</li><li>Closed book</li></ul></note>';
  board.requestEdit = async ({ onText }) => {
    onText(asBullets);
    return asBullets;
  };
  board.select(quiz);
  await board.ask('Make it two bullets');
  settle();
  check(quiz.data.type === 'announcement' && quiz.data.announce.date === '2026-12-11' && quiz.el.querySelectorAll('.note-text li').length === 2, `"two bullets" keeps it an announcement: ${quiz.data.type}`);
  // Typed, not a chip: "make it a tip" is respected.
  board.requestEdit = async ({ onText }) => {
    onText(asTip);
    return asTip;
  };
  board.select(quiz);
  await board.ask('Make it a tip');
  settle();
  check(quiz.data.type === 'tip', `a type typed by the student is respected: ${quiz.data.type}`);
  board.undo();
  check(quiz.data.type === 'announcement', 'Undo brings it back');
  // With no lecture day, a day the student asks for is still kept.
  const dayBefore = board.getDay;
  board.getDay = () => '';
  const withDay = '<note type="announcement" kind="quiz" date="2026-12-18" title="Quiz: GC"><p>Mark and sweep only.</p></note>';
  board.requestEdit = async ({ onText }) => {
    onText(withDay);
    return withDay;
  };
  board.select(guessed);
  await board.ask("It's on the 18th");
  settle();
  check(guessed.data.announce.date === '2026-12-18' && guessed.data.announce.was === '', `a day asked for by the student is kept: ${guessed.data.announce.date}`);
  // ...but one the AI adds on its own then is a guess.
  const guessedDay = '<note type="announcement" kind="quiz" date="2026-12-20" title="Quiz 9"><p>Friday.</p></note>';
  const quiz10 = await announce('<note type="announcement" kind="quiz" title="Quiz 10"><p>Soon.</p></note>', atQuiz);
  settle();
  board.requestEdit = async ({ onText }) => {
    onText(guessedDay);
    return guessedDay;
  };
  board.select(quiz10);
  await board.ask('Shorter');
  settle();
  check(quiz10.data.announce.date === '', `a day the AI guessed on a Rewrite is dropped: ${quiz10.data.announce.date}`);
  // Asked to drop the day: the reply without one isn't given the old one back.
  const noDayNow = '<note type="announcement" kind="quiz" title="Quiz 9"><p>Day not set yet.</p></note>';
  board.requestEdit = async ({ onText }) => {
    onText(noDayNow);
    return noDayNow;
  };
  board.select(guessed);
  await board.ask("The day isn't set yet, remove the date");
  settle();
  check(guessed.data.announce.date === '', `asked to remove the day, it goes: ${guessed.data.announce.date}`);
  board.getDay = dayBefore;
  // Turned into bullets on purpose: it becomes them. (Undo brings the announcement back.)
  const asList = '<note type="summary" title="Quiz: GC"><ul><li>Mark and sweep</li></ul></note>';
  board.requestEdit = async ({ onText }) => {
    onText(asList);
    return asList;
  };
  board.select(quiz);
  await board.ask('Turn it into a summary note (type="summary"), keeping what it says.');
  settle();
  check(quiz.data.type === 'summary' && !quiz.data.announce, `"Turn into" changes its type: ${quiz.data.type}`);
  board.undo();
  check(quiz.data.type === 'announcement', 'Undo brings the announcement back');
  board.requestEdit = () => Promise.reject(new Error('not in this test'));
  board.select(null);

  // Copied as text, and saved as a page (no recording there: the times are just text).
  const text = board.plainText();
  check(text.includes('! Quiz: GC (Quiz, Fri, Dec 11, was Mon, Dec 14)') && text.includes('30:48 “Short quiz on Friday') && text.includes('! Review session for the final (Exam, no date yet)'), `copied text: ${text.split('\n').filter((l) => l.startsWith('!')).join(' | ')}`);
  const page = board.toHTML({ title: 'Notes', css: '' });
  check(!page.includes('<button') && page.includes('<span class="ann-time">'), 'a saved page has the quote times as text');
  const announcements = () => JSON.stringify(board.notes.filter((n) => n.data.announce).map((n) => [n.id, n.data.title, n.data.announce]));
  const announcedBefore = announcements();

  // --- Saved and opened again ------------------------------------------------
  const before = JSON.stringify(board.notes.map((n) => [n.data.diagram?.nodes.length, n.data.diagram?.edges.length, n.data.html]));
  await board.load(JSON.parse(JSON.stringify(board.toData(new Map()))));
  settle();
  const after = JSON.stringify(board.notes.map((n) => [n.data.diagram?.nodes.length, n.data.diagram?.edges.length, n.data.html]));
  check(before === after, 'a saved page opens again the same');
  check(announcements() === announcedBefore, `announcements open again with their kind, days and quotes: ${announcements() === announcedBefore ? '' : `${announcedBefore} → ${announcements()}`}`);

  // --- Notes written while the page isn't on screen ---------------------------
  // A lecture recording behind the home screen keeps getting notes. Its page is
  // kept laid out but unseen there (home.css: visibility hidden), so new notes
  // still measure themselves and find a free place, not on top of another.
  const pane = document.getElementById('notes-pane');
  const overlaps = (a) => board.notes.some((n) => n !== a && n.el && a.x < n.x + n.w && n.x < a.x + a.w && a.y < n.y + n.h && n.y < a.y + a.h);
  const addAway = async (style) => {
    pane.style.visibility = style === 'hidden' ? 'hidden' : '';
    pane.style.display = style === 'gone' ? 'none' : '';
    const added = await note('<note type="summary" title="While away"><ul><li>One</li><li>Two</li></ul></note>');
    settle();
    pane.style.visibility = '';
    pane.style.display = '';
    return added;
  };
  const away = await addAway('hidden');
  check(away.h > 20, `a note added while the page is unseen is measured: h=${away.h}`);
  check(!overlaps(away), `and sits clear of the other notes: ${away.x},${away.y} ${away.w}×${away.h}`);
  // What display: none would have done: no height at all. (Last on purpose: it
  // leaves a note with no height on the page. If notes.js ever measures
  // such notes later, this check can go, and home.css could use display: none.)
  const gone = await addAway('gone');
  check(gone.h === 0, `a note added while the page isn't laid out gets no height (why home.css keeps it laid out): h=${gone.h}`);

  return { checks, fails };
}
