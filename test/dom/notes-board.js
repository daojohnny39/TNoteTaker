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

  // --- Saved and opened again ------------------------------------------------
  const before = JSON.stringify(board.notes.map((n) => [n.data.diagram?.nodes.length, n.data.diagram?.edges.length, n.data.html]));
  await board.load(JSON.parse(JSON.stringify(board.toData(new Map()))));
  settle();
  const after = JSON.stringify(board.notes.map((n) => [n.data.diagram?.nodes.length, n.data.diagram?.edges.length, n.data.html]));
  check(before === after, 'a saved page opens again the same');

  return { checks, fails };
}
