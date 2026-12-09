'use strict';

// The parts of note taking that don't need a page, so the tests in test/ cover
// them under Node:
//
//   - the instructions and prompts for the notes model,
//   - NotesEngine, which cuts the transcript into stretches of a few sentences and
//     asks the model for notes on each, one request at a time,
//   - BlockStream, which picks finished <section>, <note> and <add> blocks out of
//     the model's answer while it's still streaming in,
//   - a parser for the small part of LaTeX that notes use,
//   - diagrams: how the model sees one, what its additions do to one, and
//     the layout (layered, like a flowchart), and
//   - the wobbly strokes that make shapes look drawn by hand.
//
// notes.js turns all of this into the handwritten page.

(function (root) {
  // ---------------------------------------------------------------------------
  // What the model is told. It stays the same for every request, so the
  // provider can cache it; everything that changes goes in the prompt.

  const SYSTEM_PROMPT = `You take lecture notes for a student, live, while the lecture happens. Every few sentences you get the newest stretch of the transcript and decide what, if anything, to write down. The app draws your notes on the student's page in handwriting, in the order you write them.

Write the notes a strong student would keep: 3 to 6 notes per topic, each one covering one idea well, organized by topic. Write one new note per new idea, which is usually one per update; a long stretch that covers several ideas can take more. Smaller points (an example, a reason, a number, a name or a date) can go into the note they belong to with <add>: a bullet, a row, a box or a sentence. Add only to a note about the same point, and only what it doesn't say yet; a different method, a correction or something the instructor stresses gets a note of its own. Many updates add nothing: small talk, asides, or a recap of something already on the page. Then reply with nothing at all. Never write two notes about the same idea, such as a definition and a summary of one term, or two diagrams of one process. A method's advantages, drawbacks and limits go with it: in its table, or added to its note. When a diagram or table already explains a term, put its meaning there instead of in a separate definition. A section rarely needs more than 6 notes: once it has that many, add to them unless the instructor moves on to something new.

Lines that start with a name such as "Student 2:" are students, not the instructor. The transcript comes from speech recognition, so it mishears words. When a word makes no sense, think of the technical term that sounds like it (like "cash" for "cache", "sequel" for "SQL") and use that. The instructor often points at slides or the board ("this one", "over here"), which you can't see. Write down only what the words make clear. Never guess at what's on a slide; numbers the instructor reads out (such as "13 edges, 11 nodes") are fine to note as given.

How to write
- Plain, short English, written as facts. Never "the instructor says" or "the lecturer explains". Leave out jokes, housekeeping, asides and repetition, but keep what students must act on (an exam's date, room or topics, a due date) as a tip.
- Never repeat what's already on the page (see "Notes so far").
- A drawing holds only what the lecture says: draw only the links the instructor makes, with each arrow pointing the way the instructor said, and fill each table cell from the lecture (empty rather than a guess or "not stated"). A formula is an equation, not a diagram.
- Draw whenever the idea has a shape. Students remember pictures, and a page of bullets is hard to study from. For each idea, first ask which drawing fits:
  - parts that lead to one another (stages of a process, cause and effect, a sequence of calls, a cycle, a graph the instructor walks through) → diagram
  - a term the instructor explains by what it does, stage by stage, or by parts whose links the instructor gives (a compiler: it scans, then parses, then generates code) → diagram titled with the term, its one-line meaning in a <p> under the drawing, not a definition. What the student does, in order, is steps.
  - events in order (a timeline, a chain of events) → diagram, with the date or time in each box
  - something that is in one state at a time and moves between them → diagram, one arrow per change, labeled with what causes it
  - a hierarchy, a tree, nested calls, a classification → diagram, direction "down"
  - two or more things compared on the same points (X vs Y, two ways of doing the same job, pros and cons, before and after) → table
  - related terms the instructor sets side by side (three kinds of rock, two voting systems) → one table with a row for each term, not a definition each. If one of them is already on the page as a definition, add the others to a table that compares them.
  - several numbers for the same thing (a trend, a breakdown, values to compare) → chart; a single number belongs in the text
  - a formula → equation; a procedure to follow → steps; code → code
  A diagram needs at least three connected parts; a link between just two things is a sentence. In a section with a process, a structure or a comparison, at least one note should be a diagram or table. Not everything is a drawing: a key term with a one-line meaning can be a definition, an exam hint a tip, and a fact that connects to nothing a summary. But when the current section's last 3 notes are all text and this update needs a new note, make it a drawing if anything in the new stretch has a shape.

Formats (title: at most 6 words)
<note type="summary" title="…"> 1 to 3 bullets as <ul><li>…</li></ul>, each at most 12 words. Or one short <p>.
<note type="definition" title="Term"> what the term means, in at most 25 words.
<note type="steps" title="…"> a procedure or algorithm: <ol><li>…</li></ol>
<note type="equation" title="…"> each formula as <eq>LaTeX</eq>, one per line, then a short <p> saying what the symbols stand for.
<note type="diagram" title="…" direction="down"> a flow, process, graph, tree, cycle or structure. direction is "down" or "right".
  <node id="a" shape="box">label, at most 5 words</node> for each part (shape: box, round, diamond for a decision, circle for a small numbered node),
  <edge from="a" to="b" label="optional"/> for each arrow. At most 12 nodes, counting ones you add later. A term's one-line meaning can follow in a <p>.
<note type="chart" title="…" kind="bar" x="x-axis title" y="y-axis title"> numbers the instructor gives (kind: bar, line or pie): <point label="…" value="number"/> for each one.
<note type="table" title="…"> a comparison: <table><tr><th>…</th></tr><tr><td>…</td></tr></table>
<note type="code" title="…" lang="…"> code the instructor shows or dictates, inside <pre>…</pre>.
<note type="example" title="…"> a worked example, briefly.
<note type="tip" title="…"> something the instructor stresses: exam hints, common mistakes, warnings.
<note type="question" title="…"> a student's question and its answer: <p><b>Q:</b> …</p><p><b>A:</b> …</p>

Inside text you may use <b>bold</b>, <mark>the key word</mark> (a highlighter; at most one per note), <i>, <code>, and <m>inline LaTeX</m>.
LaTeX: keep it simple: ^ _ \\frac \\sqrt Greek letters \\le \\ge \\ne \\times \\cdot \\sum \\int \\to \\land \\lor \\text.
Write <, > and & in text and code as &lt; &gt; &amp;.

Continuing a note
<add to="n4">…</add> adds to note n4 when the instructor continues the same idea. Prefer this to a new note on the same idea, and to a second diagram of the same thing. Only for notes in the current section. What goes inside:
- a diagram: just the new parts, as <node> and <edge>. "Notes so far" lists a diagram's boxes as id=label; use those ids to connect to them, and give new boxes new ids.
- a table: new rows, <tr><td>…</td></tr>, with a cell for each of its columns. Something that doesn't fit its columns is a new note.
- a summary or steps note: <li> bullets or steps. An equation note: <eq> lines. Anything else: a <p>.
But if what you would add to a summary, definition or example note in the current section is its stages, its parts or the other side of a comparison, don't add text: redraw that note as a drawing (see below).

Redrawing a note
An idea often comes over several updates: a term's meaning first, then its stages, or one side of a comparison, then the other. When the new stretch shows that a summary, definition or example note in the current section is really a process, a structure or a comparison, redraw it: write the drawing as a new note whose redraw attribute is that note's id from "Notes so far", and it takes that note's place on the page. Put what the note said into the boxes, arrows or cells; only its one-line meaning goes in a <p> under the drawing. A steps note stays steps, and a diagram, table or chart is never redrawn; add to it instead.

Sections
The page is split into sections that follow the lecture's topics. When the lecture clearly moves on to a new topic, put <section>Topic title</section> (at most 6 words) before that topic's notes. Don't start a section for a small subtopic, and never repeat the current section's title. The first notes of a lecture always start with a section.

Examples (from other courses)
New transcript: "[12:40] So water keeps going around in a loop. The sun heats the ocean and the water evaporates. As the vapor rises it cools and condenses into clouds. Then it falls as precipitation, rain or snow, collects in rivers and oceans, and it all starts again. About 86 percent of evaporation comes from the oceans."
Reply:
<note type="diagram" title="The water cycle" direction="right"><node id="e">Evaporation</node><node id="c">Condensation (clouds)</node><node id="p">Precipitation</node><node id="o">Collection (rivers, oceans)</node><edge from="e" to="c"/><edge from="c" to="p"/><edge from="p" to="o"/><edge from="o" to="e" label="sun heats"/></note>
<note type="summary" title="Where evaporation happens"><ul><li><mark>About 86%</mark> comes from the oceans</li></ul></note>

New transcript: "[31:02] Mitosis gives you two daughter cells, meiosis gives you four. Mitosis keeps the full chromosome count, they're diploid, meiosis halves it, haploid. And mitosis is for growth and repair, meiosis is for making gametes."
Reply:
<note type="table" title="Mitosis vs meiosis"><table><tr><th></th><th>Mitosis</th><th>Meiosis</th></tr><tr><td>Daughter cells</td><td>2</td><td>4</td></tr><tr><td>Chromosomes</td><td>Diploid (full set)</td><td>Haploid (half)</td></tr><tr><td>Purpose</td><td>Growth, repair</td><td>Gametes</td></tr></table></note>

New transcript: "[08:15] A thread starts out new. Once it's created it's ready, waiting for the CPU. The scheduler picks it and it runs. If it waits for I/O it's blocked, and when the I/O finishes it goes back to ready, not straight to running. When it finishes it's terminated."
Reply:
<note type="diagram" title="Thread states" direction="right"><node id="n" shape="round">New</node><node id="r" shape="round">Ready</node><node id="u" shape="round">Running</node><node id="b" shape="round">Blocked</node><node id="t" shape="round">Terminated</node><edge from="n" to="r" label="created"/><edge from="r" to="u" label="scheduled"/><edge from="u" to="b" label="waits for I/O"/><edge from="b" to="r" label="I/O done"/><edge from="u" to="t" label="finishes"/></note>

Later, with that note on the page as [n7] diagram "Thread states": boxes: n=New, r=Ready, u=Running, b=Blocked, t=Terminated; arrows: …
New transcript: "[09:02] And if a running thread uses up its time slice, the scheduler preempts it and it goes back to ready."
Reply:
<add to="n7"><edge from="u" to="r" label="time slice ends"/></add>

New transcript: "[22:10] So what's a compiler? It's a program that translates your source code into machine code."
Reply:
<note type="definition" title="Compiler"><p>A program that translates source code into machine code.</p></note>

Later, with that note on the page as [n12] definition "Compiler": A program that translates source code into machine code.
New transcript: "[22:31] First the lexer breaks the text into tokens. The parser turns the tokens into a syntax tree. Then the code generator walks the tree and writes the machine code."
Reply:
<note type="diagram" title="Compiler" direction="right" redraw="n12"><node id="s">Source code</node><node id="l">Lexer</node><node id="p">Parser</node><node id="g">Code generator</node><node id="m">Machine code</node><edge from="s" to="l"/><edge from="l" to="p" label="tokens"/><edge from="p" to="g" label="syntax tree"/><edge from="g" to="m"/><p>Translates source code into machine code.</p></note>

Changing a note
Sometimes the student asks you to change one note. Then reply with the new version of that note only.

Answering a question
Sometimes the student asks a question about one note. Then reply with one question note that answers it: <note type="question" title="…"><p><b>Q:</b> the question, in short</p><p><b>A:</b> the answer</p></note>. Answer from the lecture first; you may add general knowledge to explain, kept short and clearly worded. Lists, formulas and code are fine inside the answer. If the student asks to be quizzed, write 2–3 short practice questions on the note instead (<p><b>Q1:</b> …</p> and so on), then the answers together at the end, under <p><b>Answers</b></p>, so they can try first.

Reply with the markup only: no Markdown, no code fences, no comments.`;

  const NOTE_TYPES = ['summary', 'definition', 'steps', 'equation', 'diagram', 'chart', 'table', 'code', 'example', 'tip', 'question', 'announcement'];

  const pad2 = (n) => String(n).padStart(2, '0');
  function formatTime(seconds) {
    const s = Math.max(0, Math.floor(seconds || 0));
    const h = Math.floor(s / 3600);
    const m = Math.floor((s % 3600) / 60);
    return h ? `${h}:${pad2(m)}:${pad2(s % 60)}` : `${pad2(m)}:${pad2(s % 60)}`;
  }

  const clip = (text, max) => (text.length > max ? `${text.slice(0, max - 1).trimEnd()}…` : text);
  const oneLine = (text) => String(text ?? '').replace(/\s+/g, ' ').trim();

  // The notes on the page, as the model sees them: every section's title, and the
  // notes of the last two sections with a short version of what they say.
  // Diagrams and tables get more room: the model adds to them by box id and by
  // column. `outline` is [{ title, current, notes: [{ id, type, title, gist }] }],
  // the last section being the current one.
  //
  // Too long, it says less, in this order: the section before the current one
  // lists only its notes' titles, then so do the current section's older notes,
  // then the oldest lines go. The current section's title and its newest notes
  // go last, since those are what the model adds to.
  const KEEP_GIST = 4; // the current section's newest notes, which keep what they say
  function describeOutline(outline, maxChars = 5000) {
    if (!outline?.length) return '(nothing yet)';
    const last = outline.length - 1;
    const header = (section) => `§ ${oneLine(section.title) || 'Untitled'}${section.current ? '   ← current section' : ''}`;
    const titles = (section) =>
      section.notes.length ? [`  (${section.notes.length} notes: ${section.notes.map((n) => oneLine(n.title)).filter(Boolean).join('; ')})`] : [];
    const noteLine = (note, withGist) => {
      let gist = oneLine(note.gist);
      const room = note.type === 'diagram' || note.type === 'table' ? 420 : 300;
      // A diagram's boxes are never cut (at most MAX_NODES of them), so arrows can
      // be added to any of them, and said in short, it still lists them.
      if (note.type === 'diagram' && gist.startsWith('boxes:')) {
        const at = gist.indexOf('; arrows:');
        const [boxes, rest] = at === -1 ? [gist, ''] : [gist.slice(0, at), gist.slice(at)];
        gist = withGist ? `${boxes}${clip(rest, room)}` : boxes;
      } else gist = withGist ? clip(gist, room) : '';
      return `  [${note.id}] ${note.type} "${oneLine(note.title)}"${gist ? `: ${gist}` : ''}`;
    };
    const describe = (previousGists, firstGist) => {
      const before = [];
      outline.slice(0, last).forEach((section, i) => {
        before.push(header(section), ...(i === last - 1 && previousGists ? section.notes.map((n) => noteLine(n, true)) : titles(section)));
      });
      const current = outline[last];
      return { before, current: [header(current), ...current.notes.map((n, k) => noteLine(n, k >= firstGist))] };
    };
    const fits = ({ before, current }) => [...before, ...current].join('\n').length <= maxChars;
    const count = outline[last].notes.length;
    let parts = describe(true, 0);
    if (!fits(parts)) parts = describe(false, 0);
    if (!fits(parts)) parts = describe(false, Math.max(0, count - KEEP_GIST));
    // Still too long: the oldest lines go, then the current section's oldest notes.
    const { before, current } = parts;
    let cutBefore = false;
    let cutCurrent = false;
    const text = () =>
      [...(cutBefore ? ['…'] : []), ...before, current[0], ...(cutCurrent ? ['  …'] : []), ...current.slice(1)].join('\n');
    while (text().length > maxChars && before.length) {
      before.shift();
      cutBefore = true;
    }
    while (text().length > maxChars && current.length > 2) {
      current.splice(1, 1);
      cutCurrent = true;
    }
    return text();
  }

  // One line per stretch of speech: "[06:14] text", with other voices named.
  // A stretch is never this long from Whisper; the cap keeps a pasted wall of
  // text from making a prompt the app would refuse.
  function describeItems(items) {
    return items
      .map((item) => `[${formatTime(item.start)}] ${item.speaker ? `${item.speaker}: ` : ''}${clip(oneLine(item.text), 3000)}`)
      .join('\n');
  }

  const keyOf = (item) => item.ref ?? item;

  // How to write an announcement (an exam, quiz or project). The system prompt
  // doesn't teach it: measured on Haiku (2026-12-08, 5 runs on each of the
  // test lectures), every way of adding it there cut the share of notes drawn
  // by about 4 points, wherever it was placed, and changing its "as a tip"
  // made Haiku file office hours as announcements. So an update carries
  // ANNOUNCEMENT_NOTE only when the transcript gives a cue (announcementCue),
  // which most stretches of a lecture don't: then drawings stayed as they
  // were. Without one, news of an exam is written as a tip, as before.
  const ANNOUNCEMENT_FORMAT = `<note type="announcement" kind="exam" date="YYYY-MM-DD" at="mm:ss" title="…"><ul><li>…</li></ul></note>
kind: exam (also a midterm, final, test, or a review session for one), quiz, or project (also homework, a problem set, lab, paper or essay). date: its day as YYYY-MM-DD, counted from the lecture date ("Friday" is the next Friday after it); leave date out if no clear day is given, or there's no lecture date. at: the time of the transcript line that says it. title: what it is, not when (the app shows the day). The text: what to know or do, in 1 to 3 short bullets, with the time if given.`;
  const ANNOUNCEMENT_NOTE = `This stretch may have news about an exam, quiz or project. If the instructor announces anything about one (its day or due date, room, topics, what to bring or hand in, a change to any of that, or just that one is coming), write an announcement note for it, not a tip:
${ANNOUNCEMENT_FORMAT}
If it's one listed under "Announcements so far" and something about it is new, write it again, whole and up to date, always with its date (the new one if the day moved), and update="n5" (its id). A hint about an idea ("this is on the exam") is a tip; grades, a story about an old exam, office hours and readings are not announcements.`;

  // The cue. A word that announcements use and little else does
  // (ANNOUNCEMENT_WORD) is enough. One that lectures also use for other things
  // ("project", "assignment", "test", "the final", "paper"; ANNOUNCEMENT_MAYBE)
  // counts only with a day or a word of logistics in the same line
  // (ANNOUNCEMENT_WHEN): in a software-testing lecture, "test" is on a third of
  // the lines. Once there's an announcement on the page, a word that can move
  // one (ANNOUNCEMENT_CHANGE: "let's make that the 18th instead") is enough.
  const ANNOUNCEMENT_WORD = /\b(exams?|examinations?|quiz(?:zes)?|midterms?|final exams?|finals|take-homes?|homeworks?|hw ?\d+|problem sets?|psets?|review sessions?|deadlines?|due(?! to\b)|essays?|gradescope)\b/i;
  const ANNOUNCEMENT_MAYBE =
    /\b(projects?|assignments?|the final|tests?|labs?|lab reports?|papers?|presentations?|take homes?|(?:turn|hand)(?: (?:it|them|this|that|these|those|your|the|all)(?: \w+){0,2})? in|submit\w*|upload\w*)\b/i;
  const DAYS = 'mondays?|tuesdays?|wednesdays?|thursdays?|fridays?|saturdays?|sundays?|tomorrow|tonight';
  // A date: "December 16", "the 17th", "in two weeks". (A month alone isn't one: "may", "march".)
  const DATES = '(?:january|february|march|april|may|june|july|august|september|october|november|december) (?:the )?\\d{1,2}|\\d{1,2}(?:st|nd|rd|th)|(?:a|one|two|three|four|\\d) weeks?';
  const ANNOUNCEMENT_WHEN = new RegExp(
    `\\b(${DAYS}|${DATES}|next (?:week|class|time)|this week|\\d{1,2}:\\d\\d|by (?:\\d|noon|midnight)|(?:start|end|beginning) of (?:class|lab|lecture)|midnight|posted|canvas|room|in class|bring|open book|closed book|chapters?|points|worth|percent|due(?! to\\b))\\b`,
    'i',
  );
  const ANNOUNCEMENT_CHANGE = new RegExp(
    `\\b(${DAYS}|${DATES}|next week|\\d{1,2}:\\d\\d|noon|a day (?:later|earlier)|mov(?:e|ed|es|ing)|postpon\\w*|reschedul\\w*|cancel\\w*|delay\\w*|extend\\w*|extension|instead|push(?:ed|ing)? (?:it |that )?back|push(?:ed|ing)? (?:it|that)|room)\\b`,
    'i',
  );
  function announcementCue(text, { listed = false } = {}) {
    return ANNOUNCEMENT_WORD.test(text) || (ANNOUNCEMENT_MAYBE.test(text) && ANNOUNCEMENT_WHEN.test(text)) || (listed && ANNOUNCEMENT_CHANGE.test(text));
  }
  const CUE_BEFORE = 200; // the end of the text before: "Okay, about the quiz." then the news

  // Every announcement on the page, whatever its section, so the model can
  // update one said long ago (the outline keeps only the last two sections').
  function describeAnnouncements(outline) {
    const notes = (outline || []).flatMap((section) => section.notes.filter((n) => n.type === 'announcement'));
    return notes.map((n) => `  [${n.id}] announcement "${oneLine(n.title)}": ${clip(oneLine(n.gist), 300)}`).join('\n');
  }

  function buildUpdatePrompt({ outline, before = '', items, final = false, date = null }) {
    const parts = [];
    const day = describeDay(date);
    if (day) parts.push(`Lecture date: ${day}`);
    parts.push(`Notes so far (newest last):\n${describeOutline(outline)}`);
    const announcements = describeAnnouncements(outline);
    if (announcements) parts.push(`Announcements so far:\n${announcements}`);
    if (before) parts.push(`Transcript just before this (already covered by the notes):\n"…${oneLine(before)}"`);
    parts.push(`New transcript (write notes on this):\n${describeItems(items)}`);
    const listed = Boolean(announcements);
    if (items.some((item) => announcementCue(item.text, { listed })) || announcementCue(String(before).slice(-CUE_BEFORE), { listed })) parts.push(ANNOUNCEMENT_NOTE);
    if (final) parts.push('The recording stopped here, so this is the end of the lecture so far.');
    return parts.join('\n\n');
  }

  // `announcement`: the note is one (an exam, quiz or project), so the model
  // gets its format, which the system prompt doesn't teach, and the lecture
  // date (`date`) to count a day from.
  function buildEditPrompt({ instruction, note, section, source, announcement = false, date = null }) {
    const day = describeDay(date);
    return [
      `The student wants this note changed: "${oneLine(instruction)}"`,
      announcement && day ? `Lecture date: ${day}` : '',
      `Section: ${oneLine(section) || 'Untitled'}`,
      `The note now:\n${note}`,
      source ? `What the instructor said when this note was written:\n"${oneLine(source)}"` : '',
      announcement ? `It's an announcement: news about an exam, quiz or project. Unless the student asks for another format, keep it one:\n${ANNOUNCEMENT_FORMAT}` : '',
      'Reply with the new version of the note: one <note>, or a few if the student asks to split it. Keep its format unless the student asks for another.',
    ]
      .filter(Boolean)
      .join('\n\n');
  }

  function buildQuestionPrompt({ question, note, section, source }) {
    return [
      `The student has a question about this note: "${oneLine(question)}"`,
      `Section: ${oneLine(section) || 'Untitled'}`,
      `The note:\n${note}`,
      source ? `What the instructor said when this note was written:\n"${oneLine(source)}"` : '',
      'Reply with one question note that answers it.',
    ]
      .filter(Boolean)
      .join('\n\n');
  }

  // Sentences ending in the text (".", "?" or "!" followed by a space or the end).
  const countSentences = (text) => (oneLine(text).match(/[.?!]+["')\]]?(?=\s|$)/g) || []).length;

  // ---------------------------------------------------------------------------
  // Announcements (an exam, quiz or project): their days, and the instructor's
  // own words about them.

  const WEEKDAYS = ['Sunday', 'Monday', 'Tuesday', 'Wednesday', 'Thursday', 'Friday', 'Saturday'];
  const MONTHS = ['January', 'February', 'March', 'April', 'May', 'June', 'July', 'August', 'September', 'October', 'November', 'December'];
  const ANNOUNCEMENT_KINDS = ['exam', 'quiz', 'project'];

  const utcDay = (iso) => {
    const [y, m, d] = iso.split('-').map(Number);
    return new Date(Date.UTC(y, m - 1, d));
  };

  // "2026-12-16" from what the model wrote ("2026-12-16", "2026-12-16 10:30",
  // "2026-12-16T10:30"), or '' unless it's a real day.
  function parseDay(text) {
    const m = /^\s*(\d{4})-(\d{1,2})-(\d{1,2})(?=$|[\sT,])/.exec(String(text ?? ''));
    if (!m) return '';
    const iso = `${m[1]}-${pad2(+m[2])}-${pad2(+m[3])}`;
    const date = utcDay(iso);
    return date.getUTCMonth() === +m[2] - 1 && date.getUTCDate() === +m[3] ? iso : '';
  }

  // A day's parts to show: { weekday: 'Wed', month: 'Dec', day: 16 }, or null.
  function dayParts(day) {
    const iso = parseDay(day);
    if (!iso) return null;
    const date = utcDay(iso);
    return { weekday: WEEKDAYS[date.getUTCDay()].slice(0, 3), month: MONTHS[date.getUTCMonth()].slice(0, 3), day: date.getUTCDate() };
  }

  // "Wed, Dec 16", or ''.
  function formatDay(day) {
    const p = dayParts(day);
    return p ? `${p.weekday}, ${p.month} ${p.day}` : '';
  }

  // "YYYY-MM-DD" for a Date (its day where the student is) or a day as text; '' for neither.
  function isoDay(date) {
    return date instanceof Date && Number.isFinite(date.getTime())
      ? `${date.getFullYear()}-${pad2(date.getMonth() + 1)}-${pad2(date.getDate())}`
      : parseDay(date);
  }

  // The lecture's day as the model gets it, "Thursday, 2026-10-08".
  function describeDay(date) {
    const iso = isoDay(date);
    return iso ? `${WEEKDAYS[utcDay(iso).getUTCDay()]}, ${iso}` : '';
  }

  // Whether an announcement's day can be right for a lecture given on
  // `lectureDay`: not before it (a day's slack), nor more than about a year
  // after (a wrong year). With no lecture day, any real day.
  function plausibleDay(day, lectureDay) {
    const d = parseDay(day);
    const l = parseDay(lectureDay);
    if (!d || !l) return Boolean(d);
    const days = (utcDay(d) - utcDay(l)) / 86_400_000;
    return days >= -1 && days <= 400;
  }

  // "31:05" or "1:02:33" (as the transcript lines show it) in seconds, or null.
  function parseClock(text) {
    const m = /^\s*\[?(?:(\d+):)?(\d{1,2}):(\d{2})\]?\s*$/.exec(String(text ?? ''));
    return m ? Number(m[1] || 0) * 3600 + Number(m[2]) * 60 + Number(m[3]) : null;
  }

  // Words that say nothing about which sentence is the announcement.
  const QUOTE_SKIP = new Set(
    ('the and for that this with you your are was were will would can could have has had not but all any its our out about just what when then than there '
      + 'they them their going gonna want get got okay yeah right well also some one now here like know think sure really thing things lot let because '
      + 'from into over more very much which who how why say said see did does doing been being '
      + 'its it’s that’s we’re you’re i’m don’t isn’t won’t we’ll you’ll').split(' '),
  );
  const quoteWords = (text) =>
    (String(text).toLowerCase().match(/[\p{L}\p{N}’']+/gu) || [])
      .map((w) => w.replace(/^(\d+)(st|nd|rd|th)$/, '$1').replace(/['’]s$/, ''))
      .filter((w) => (w.length >= 3 || /^\d+$/.test(w)) && !QUOTE_SKIP.has(w));
  const sameStem = (a, b) => {
    const [short, long] = a.length <= b.length ? [a, b] : [b, a];
    return short === long || (short.length >= 4 && long.startsWith(short) && long.length - short.length <= 3);
  };
  const KIND_WORDS = { exam: 'exam final midterm test review', quiz: 'quiz', project: 'project assignment homework due submit' };

  // The words a sentence about this announcement would likely share with it:
  // its title and text, its kind, and its day ("Wednesday", "December", "16").
  function announcementWords({ title = '', text = '', kind = '', date = '' }) {
    const iso = parseDay(date);
    const day = iso ? `${WEEKDAYS[utcDay(iso).getUTCDay()]} ${MONTHS[utcDay(iso).getUTCMonth()]} ${utcDay(iso).getUTCDate()}` : '';
    return [title, text, KIND_WORDS[kind] || '', day].join(' ');
  }

  // The sentences in a line of transcript. One ends at ".", "?", "!" or "…" (and
  // a closing quote or bracket) followed by a capital, a digit or an opening
  // quote, or at the end; not inside a number ("12.5", "2.104"), before a word in
  // lower case ("e.g. hashing"), or after an abbreviation: one with a dot inside
  // ("p.m. Submit", "U.S. History") or a known one ("Dr. Smith", "Oct. 15"; "Mar. 3"
  // but "he sat. Then"), but not a lone letter ("row A. Then") or a number ("the
  // 1st. Bring"). Only sentences with a letter or a digit count.
  const ABBREVIATIONS = new Set(
    'mr mrs ms dr prof st vs etc ch fig approx jan feb apr jun jul aug sep sept oct nov dec mon tue tues thu thur thurs fri'.split(' '),
  );
  const WORD_ABBREVIATIONS = new Set(['mar', 'wed', 'sat', 'sun']); // words too: abbreviations only before a number ("Mar. 3")
  function splitSentences(text) {
    const line = oneLine(text);
    const out = [];
    let from = 0;
    for (const m of line.matchAll(/[.?!…]+["')\]”’]?(?=\s+["'“‘(]?[\p{Lu}\p{N}]|\s*$)/gu)) {
      const word = (/([\p{L}\p{N}.]+)$/u.exec(line.slice(from, m.index))?.[1] || '').toLowerCase();
      const end = m.index + m[0].length;
      const beforeNumber = /^\s+\d/.test(line.slice(end));
      if (m[0] === '.' && end < line.length && !/\d/.test(word) && (word.includes('.') || ABBREVIATIONS.has(word) || (beforeNumber && WORD_ABBREVIATIONS.has(word)))) continue;
      out.push(line.slice(from, end).trim());
      from = end;
    }
    out.push(line.slice(from).trim());
    return out.filter((sentence) => /[\p{L}\p{N}]/u.test(sentence));
  }

  // What the instructor said, quoted from the stretch of transcript an
  // announcement came from (`lines`: [{ start, text, speaker }], NotesEngine's
  // source.lines; a student's lines, which have a speaker, only if there's
  // nothing else). First the line at `at` (the model's "31:05") and the one
  // after it; if nothing there shares words with the announcement (`words`), or
  // `at` names no line in the stretch, every line. Of those, the sentences that
  // share the most words with it, at least a third as many as the best one, in
  // order, best first if they don't all fit in `max` characters, with "…" where
  // some were left out between them. Nothing shares a word: no quote (a quote
  // of the wrong words would be worse). Returns { at: seconds, text } or null.
  const QUOTE_MAX = 240;
  const QUOTE_SLACK = 90; // seconds a stretch's last line may run past its start
  function quoteFor(lines, { at = '', words = '', max = QUOTE_MAX } = {}) {
    const said = (lines || []).filter((line) => /[\p{L}\p{N}]/u.test(String(line?.text ?? '')) && Number.isFinite(line.start));
    const instructor = said.filter((line) => !line.speaker);
    const list = instructor.length ? instructor : said;
    const keys = quoteWords(words);
    if (!list.length || !keys.length) return null;
    const scored = (some) => {
      const sentences = some.flatMap((line) => splitSentences(line.text).map((text) => ({ text, start: line.start })));
      sentences.forEach((s, i) => {
        s.i = i;
        s.score = quoteWords(s.text).filter((w) => keys.some((k) => sameStem(w, k))).length;
      });
      // A sentence that shares much less than the best one does is likely about something else.
      const best = Math.max(0, ...sentences.map((s) => s.score));
      return sentences.filter((s) => s.score > 0 && s.score >= best / 3);
    };
    const t = parseClock(at);
    let from = -1;
    if (t !== null && t <= list.at(-1).start + QUOTE_SLACK) {
      from = list.findIndex((line) => formatTime(line.start) === formatTime(t));
      if (from === -1) from = list.findLastIndex((line) => line.start <= t + 1);
    }
    let candidates = from === -1 ? [] : scored(list.slice(from, from + 2));
    if (!candidates.length) candidates = scored(list);
    if (!candidates.length) return null;
    candidates.sort((a, b) => b.score - a.score || a.i - b.i);
    const picked = [];
    let length = 0;
    for (const s of candidates) {
      if (picked.length && length + s.text.length + 3 > max) continue; // a shorter one further down may still fit
      picked.push(s);
      length += s.text.length + 3;
    }
    picked.sort((a, b) => a.i - b.i);
    let text = '';
    picked.forEach((s, k) => {
      text += k === 0 ? s.text : s.i === picked[k - 1].i + 1 ? ` ${s.text}` : ` … ${s.text}`;
    });
    return { at: picked[0].start, text: clip(text, max) };
  }

  // ---------------------------------------------------------------------------
  // Picking blocks out of the model's answer as it streams in. A block counts
  // once its closing tag has arrived:
  //   { kind: 'section', title }
  //   { kind: 'note', markup }        the whole <note …>…</note>
  //   { kind: 'note', markup, redraw } one with redraw="n3": a drawing to put in
  //                                    place of text note n3 (NotesEngine adds
  //                                    `seen`, the outline the model was sent)
  //   { kind: 'note', markup, update } an announcement with update="n5": the
  //                                    new version of announcement n5
  //   { kind: 'add', to, markup }     the whole <add …>…</add>

  const BLOCK_START = /<(section|note|add)\b/i;

  class BlockStream {
    constructor() {
      this.buffer = '';
    }

    // Adds streamed text and returns the blocks it finished.
    push(text) {
      this.buffer += text;
      return this.drain(false);
    }

    // The answer is complete: returns what's left, including a note whose closing
    // tag never came.
    end() {
      return this.drain(true);
    }

    drain(final) {
      const blocks = [];
      for (;;) {
        const start = this.buffer.search(BLOCK_START);
        if (start === -1) {
          // Keep a tail that may be the start of a tag still coming in.
          const lt = this.buffer.lastIndexOf('<');
          this.buffer = lt === -1 ? '' : this.buffer.slice(lt);
          break;
        }
        const tag = this.buffer.slice(start).match(BLOCK_START)[1].toLowerCase();
        const close = new RegExp(`</${tag}\\s*>`, 'i');
        const rest = this.buffer.slice(start);
        const end = rest.search(close);
        if (end === -1) {
          this.buffer = rest;
          if (final) {
            const block = toBlock(tag, `${rest}</${tag}>`);
            if (block) blocks.push(block);
            this.buffer = '';
          }
          break;
        }
        const closeLength = rest.slice(end).match(close)[0].length;
        const block = toBlock(tag, rest.slice(0, end + closeLength));
        if (block) blocks.push(block);
        this.buffer = rest.slice(end + closeLength);
      }
      return blocks;
    }
  }

  // An attribute of an opening tag. The tag's name="value" pairs are read in
  // order, so a value that holds "update=…" (a title, say) isn't taken for one.
  function attr(openTag, name) {
    const wanted = name.toLowerCase();
    const pairs = String(openTag).replace(/^<\s*[^\s>]+/, '').matchAll(/([^\s=>/"']+)\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s>"']+))/g);
    for (const m of pairs) if (m[1].toLowerCase() === wanted) return decodeEntities(m[2] ?? m[3] ?? m[4] ?? '');
    return '';
  }

  function toBlock(tag, raw) {
    const open = raw.match(/^<[^>]*>/)?.[0] || '';
    if (tag === 'section') {
      const title = oneLine(decodeEntities(raw.replace(/<[^>]*>/g, ' '))) || oneLine(attr(open, 'title'));
      return title ? { kind: 'section', title: clip(title, 80) } : null;
    }
    if (tag === 'add') {
      const to = attr(open, 'to');
      return to ? { kind: 'add', to, markup: raw } : null;
    }
    const update = oneLine(attr(open, 'update'));
    if (update) return { kind: 'note', markup: raw, update };
    const redraw = oneLine(attr(open, 'redraw'));
    return redraw ? { kind: 'note', markup: raw, redraw } : { kind: 'note', markup: raw };
  }

  const ENTITIES = { amp: '&', lt: '<', gt: '>', quot: '"', apos: "'", nbsp: ' ' };
  function decodeEntities(text) {
    return String(text).replace(/&(#x[0-9a-f]+|#\d+|[a-z]+);/gi, (whole, code) => {
      if (code[0] === '#') {
        const n = code[1] === 'x' || code[1] === 'X' ? parseInt(code.slice(2), 16) : parseInt(code.slice(1), 10);
        return Number.isFinite(n) && n > 0 && n < 0x110000 ? String.fromCodePoint(n) : whole;
      }
      return ENTITIES[code.toLowerCase()] ?? whole;
    });
  }

  const escapeText = (text) => String(text).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
  // A raw "<" or "&" the model forgot to escape, in text that isn't markup.
  const escapeLoose = (text) => String(text).replace(/&(?!(#x[0-9a-f]+|#\d+|[a-z]+);)/gi, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');

  // Fixes what an HTML parser would get wrong in a block before notes.js parses
  // it: <edge …/> isn't self-closing in HTML (the next tags would end up inside
  // it), and LaTeX or code may hold bare "<" and "&".
  function prepareMarkup(raw) {
    let text = String(raw);
    text = text.replace(/<(node|edge|point|eq|m)\b([^>]*?)\/>/gi, '<$1$2></$1>');
    text = text.replace(/<(eq|m)>([\s\S]*?)<\/\1>/gi, (_, tag, inner) => `<${tag}>${escapeLoose(inner)}</${tag}>`);
    // Code: everything between <pre> and </pre> is text.
    text = text.replace(/<pre\b[^>]*>([\s\S]*?)<\/pre>/gi, (_, inner) => `<pre>${escapeLoose(inner)}</pre>`);
    // A code note without <pre>: its whole body is the code.
    text = text.replace(/^(<note\b[^>]*\btype\s*=\s*["']?code["']?[^>]*>)([\s\S]*?)(<\/note\s*>)?\s*$/i, (whole, open, inner, close) =>
      /<pre\b/i.test(inner) ? whole : `${open}<pre>${escapeLoose(inner.replace(/^\n+|\s+$/g, ''))}</pre>${close || '</note>'}`,
    );
    return text;
  }

  // ---------------------------------------------------------------------------
  // NotesEngine: decides when to ask for notes, and asks one request at a time.
  //
  // It reads the transcript through getItems(), which returns every stretch of
  // speech that's kept, oldest first: [{ start, end, text, speaker, ref }]. `ref`
  // is an object that stays the same for the same stretch (the transcript's
  // utterance); the engine remembers which ones already have notes by it, not by
  // time, since a transcript opened from a file and a recording made after it
  // share times. A request goes out once the new text holds a few sentences, or a
  // long one, or after a quiet spell, or when the recording stops. While one is
  // out, new text waits and goes in the next.

  const MIN_SENTENCES = 5;
  const MIN_CHARS = 300;
  const FULL_CHARS = 900; // send at once, however many sentences
  const MAX_CHARS = 1500; // a single request takes at most this much new text
  const QUIET_MS = 14_000; // after this long without new text, send what there is...
  const QUIET_MIN_CHARS = 60; // ...if it's at least this long
  const BEFORE_CHARS = 500; // transcript before the new text, for context
  const RETRY_MS = [3000, 10_000, 30_000];

  class NotesEngine {
    constructor({ request, getItems, getOutline, getDate = null, onBlock, onState, timers = root }) {
      this.request = request; // async ({ prompt, onText, signal }) => text
      this.getItems = getItems;
      this.getOutline = getOutline;
      this.getDate = getDate; // the lecture's day (a Date or "YYYY-MM-DD"), for announcements' dates
      this.onBlock = onBlock; // (block, { start, end, text }) => void
      this.onState = onState;
      this.timers = timers;
      this.enabled = false;
      this.reset();
    }

    reset() {
      this.abort?.abort();
      this.abort = null;
      this.timers.clearTimeout?.(this.timer);
      this.timer = null;
      this.done = new WeakSet(); // refs of the stretches that have notes
      this.busy = false;
      this.failures = 0;
      this.retryAt = 0;
      this.finishing = false; // input stopped: send the rest, however short
      this.lastTextAt = 0;
      this.lastLength = 0;
      this.generation = (this.generation || 0) + 1;
      this.setState(this.enabled ? 'idle' : 'off');
    }

    setState(state, message = '') {
      if (this.state === state && this.message === message) return;
      this.state = state;
      this.message = message;
      this.onState?.({ state, message });
    }

    setEnabled(enabled) {
      if (this.enabled === enabled) return;
      this.enabled = enabled;
      if (!enabled) {
        this.abort?.abort();
        this.timers.clearTimeout?.(this.timer);
        this.timer = null;
        this.setState('off');
      } else {
        this.failures = 0;
        this.setState(this.busy ? 'writing' : 'idle');
        this.poke();
      }
    }

    // Which stretches have notes, to put back after an undone Clear.
    progress() {
      return this.done;
    }

    restoreProgress(done) {
      this.done = done;
    }

    pending() {
      return this.getItems().filter((item) => !this.done.has(keyOf(item)) && oneLine(item.text));
    }

    // New transcript arrived, or something changed: maybe send a request.
    poke(now = Date.now()) {
      if (!this.enabled || this.busy) return;
      const items = this.pending();
      const text = items.map((item) => item.text).join(' ');
      if (text.length !== this.lastLength) {
        this.lastLength = text.length;
        this.lastTextAt = now;
      }
      this.timers.clearTimeout?.(this.timer);
      this.timer = null;
      if (!items.length) {
        this.finishing = false;
        if (this.state !== 'error') this.setState('idle');
        return;
      }
      if (this.retryAt > now) {
        this.timer = this.timers.setTimeout(() => this.poke(), this.retryAt - now);
        return;
      }
      const sentences = countSentences(text);
      const ready =
        this.finishing ||
        text.length >= FULL_CHARS ||
        (sentences >= MIN_SENTENCES && text.length >= MIN_CHARS) ||
        (now - this.lastTextAt >= QUIET_MS && text.length >= QUIET_MIN_CHARS && sentences >= 1);
      if (ready) {
        this.send(items);
        return;
      }
      // Check again once it's been quiet for long enough.
      this.timer = this.timers.setTimeout(() => this.poke(), Math.max(500, QUIET_MS - (now - this.lastTextAt)));
    }

    // After an error: try again now instead of waiting.
    retry() {
      this.retryAt = 0;
      if (!this.busy) this.setState(this.enabled ? 'idle' : 'off');
      this.poke();
    }

    // Input stopped: what's left gets notes too.
    finish() {
      this.finishing = true;
      this.poke();
    }

    // Input started again: back to waiting for a few sentences at a time.
    resume() {
      this.finishing = false;
    }

    async send(all) {
      // Whole stretches, up to MAX_CHARS, but always at least one.
      const items = [];
      let length = 0;
      for (const item of all) {
        if (items.length && length + item.text.length > MAX_CHARS) break;
        items.push(item);
        length += item.text.length + 1;
      }
      const last = items.at(-1);
      const final = this.finishing && items.length === all.length;
      // The text just before, for context: what already has notes, up to where the new text starts.
      const everything = this.getItems();
      const firstNew = everything.findIndex((item) => keyOf(item) === keyOf(items[0]));
      const before = everything
        .slice(0, firstNew === -1 ? 0 : firstNew)
        .filter((item) => this.done.has(keyOf(item)))
        .map((item) => item.text)
        .join(' ')
        .slice(-BEFORE_CHARS);
      const outline = this.getOutline();
      const day = isoDay(this.getDate?.());
      const prompt = buildUpdatePrompt({ outline, before, items, final, date: day });
      // A redraw may replace only a note the model saw whole: the outline it was sent.
      const seen = describeOutline(outline);
      // `parts` says exactly which stretches the notes came from, and `lines`
      // what each said and when (an announcement quotes the instructor from them).
      const source = {
        start: items[0].start,
        end: last.end,
        text: items.map((item) => item.text).join(' '),
        parts: items.map(keyOf),
        lines: items.map((item) => ({ start: item.start, text: item.text, speaker: item.speaker || '' })),
        day, // the lecture date the model was given, or ''
      };
      const generation = this.generation;
      const abort = new AbortController();
      this.abort = abort;
      this.busy = true;
      this.setState('writing');
      const stream = new BlockStream();
      const emit = (blocks) => {
        if (generation !== this.generation) return;
        for (const block of blocks) this.onBlock(block.redraw ? { ...block, seen } : block, source);
      };
      try {
        await this.request({ prompt, signal: abort.signal, onText: (text) => emit(stream.push(text)) });
        emit(stream.end());
        if (generation !== this.generation) return;
        for (const item of items) this.done.add(keyOf(item));
        this.failures = 0;
        this.retryAt = 0;
        if (final) this.finishing = false;
        this.setState('idle');
      } catch (err) {
        if (generation !== this.generation || abort.signal.aborted) return;
        // Blocks that were finished stay on the page; a note cut off half-way
        // isn't drawn. The stretch is asked for again, and the outline tells the
        // model what's already there.
        this.failures++;
        this.retryAt = Date.now() + RETRY_MS[Math.min(this.failures - 1, RETRY_MS.length - 1)];
        this.setState('error', err?.message || String(err));
      } finally {
        if (generation === this.generation) {
          this.busy = false;
          this.abort = null;
          if (this.enabled) this.poke();
        }
      }
    }
  }

  // ---------------------------------------------------------------------------
  // LaTeX, the small part of it that notes use, parsed into a tree notes.js draws:
  //   { t: 'row', items }            a sequence
  //   { t: 'sym', v, kind }          one symbol: kind 'var', 'num', 'op', 'rel', 'punct', 'fn', 'text'
  //   { t: 'frac', num, den }
  //   { t: 'scripts', base, sup, sub }
  //   { t: 'sqrt', body, index }
  //   { t: 'big', v, sup, sub }      ∑, ∏, ∫ with limits
  //   { t: 'accent', body, kind }    bar, hat, vec, dot, tilde
  //   { t: 'fence', open, close, body }
  //   { t: 'matrix', rows, open, close }   rows: [[row, …], …]
  //   { t: 'space', w }              in em
  //   { t: 'br' }

  const GREEK = {
    alpha: 'α', beta: 'β', gamma: 'γ', delta: 'δ', epsilon: 'ε', varepsilon: 'ε', zeta: 'ζ', eta: 'η', theta: 'θ',
    vartheta: 'ϑ', iota: 'ι', kappa: 'κ', lambda: 'λ', mu: 'μ', nu: 'ν', xi: 'ξ', pi: 'π', rho: 'ρ', sigma: 'σ',
    tau: 'τ', upsilon: 'υ', phi: 'φ', varphi: 'φ', chi: 'χ', psi: 'ψ', omega: 'ω', Gamma: 'Γ', Delta: 'Δ',
    Theta: 'Θ', Lambda: 'Λ', Xi: 'Ξ', Pi: 'Π', Sigma: 'Σ', Upsilon: 'Υ', Phi: 'Φ', Psi: 'Ψ', Omega: 'Ω',
  };
  const RELATIONS = {
    le: '≤', leq: '≤', ge: '≥', geq: '≥', ne: '≠', neq: '≠', approx: '≈', equiv: '≡', sim: '∼', simeq: '≃',
    propto: '∝', to: '→', rightarrow: '→', leftarrow: '←', Rightarrow: '⇒', Leftarrow: '⇐', implies: '⇒',
    iff: '⇔', Leftrightarrow: '⇔', leftrightarrow: '↔', mapsto: '↦', in: '∈', notin: '∉', ni: '∋',
    subset: '⊂', subseteq: '⊆', supset: '⊃', supseteq: '⊇', ll: '≪', gg: '≫', perp: '⊥', parallel: '∥',
    mid: '∣', models: '⊨', vdash: '⊢', gets: '←', longrightarrow: '⟶', uparrow: '↑', downarrow: '↓',
  };
  const OPERATORS = {
    times: '×', cdot: '·', div: '÷', pm: '±', mp: '∓', ast: '∗', star: '⋆', circ: '∘', bullet: '•',
    cup: '∪', cap: '∩', setminus: '∖', land: '∧', wedge: '∧', lor: '∨', vee: '∨', neg: '¬', lnot: '¬',
    oplus: '⊕', otimes: '⊗', forall: '∀', exists: '∃', nexists: '∄', partial: '∂', nabla: '∇', infty: '∞',
    emptyset: '∅', varnothing: '∅', ldots: '…', cdots: '⋯', dots: '…', vdots: '⋮', ddots: '⋱', prime: '′',
    angle: '∠', degree: '°', triangle: '△', square: '□', top: '⊤', bot: '⊥', ell: 'ℓ', hbar: 'ℏ',
    Re: 'ℜ', Im: 'ℑ', aleph: 'ℵ', therefore: '∴', because: '∵', '%': '%', '#': '#', $: '$', _: '_', '&': '&',
    '{': '{', '}': '}', '|': '‖', lbrace: '{', rbrace: '}', langle: '⟨', rangle: '⟩', lceil: '⌈', rceil: '⌉',
    lfloor: '⌊', rfloor: '⌋', backslash: '\\', vert: '|', Vert: '‖',
  };
  const BIG = { sum: '∑', prod: '∏', coprod: '∐', int: '∫', iint: '∬', iiint: '∭', oint: '∮', bigcup: '⋃', bigcap: '⋂' };
  const FUNCTIONS = new Set([
    'sin', 'cos', 'tan', 'cot', 'sec', 'csc', 'arcsin', 'arccos', 'arctan', 'sinh', 'cosh', 'tanh', 'log', 'ln',
    'lg', 'exp', 'lim', 'max', 'min', 'sup', 'inf', 'det', 'dim', 'ker', 'deg', 'gcd', 'lcm', 'arg', 'Pr', 'mod',
  ]);
  const SPACES = { ',': 0.17, ':': 0.22, ';': 0.28, ' ': 0.25, quad: 1, qquad: 2, '!': -0.1, enspace: 0.5 };
  const ACCENTS = { bar: 'bar', overline: 'bar', hat: 'hat', widehat: 'hat', vec: 'vec', overrightarrow: 'vec', dot: 'dot', ddot: 'ddot', tilde: 'tilde', widetilde: 'tilde', underline: 'under' };
  const BLACKBOARD = { R: 'ℝ', N: 'ℕ', Z: 'ℤ', Q: 'ℚ', C: 'ℂ', P: 'ℙ', E: '𝔼' };
  const FENCE_CHARS = { '(': '(', ')': ')', '[': '[', ']': ']', '\\{': '{', '\\}': '}', '|': '|', '\\|': '‖', '.': '', '\\langle': '⟨', '\\rangle': '⟩', '\\lbrace': '{', '\\rbrace': '}', '\\lvert': '|', '\\rvert': '|' };
  const MATRIX_FENCES = { matrix: ['', ''], pmatrix: ['(', ')'], bmatrix: ['[', ']'], Bmatrix: ['{', '}'], vmatrix: ['|', '|'], Vmatrix: ['‖', '‖'], cases: ['{', ''], array: ['', ''], aligned: ['', ''], align: ['', ''], 'align*': ['', ''], gathered: ['', ''], split: ['', ''] };

  function tokenize(src) {
    const tokens = [];
    const text = String(src);
    for (let i = 0; i < text.length; ) {
      const c = text[i];
      if (c === '\\') {
        const word = /^\\([a-zA-Z]+\*?)/.exec(text.slice(i));
        if (word) {
          tokens.push({ cmd: word[1] });
          i += word[0].length;
        } else if (i + 1 < text.length) {
          tokens.push({ cmd: text[i + 1] });
          i += 2;
        } else {
          i++;
        }
      } else if (/\s/.test(c)) {
        tokens.push({ space: true });
        while (i < text.length && /\s/.test(text[i])) i++;
      } else {
        tokens.push({ ch: c });
        i++;
      }
    }
    return tokens;
  }

  function parseTex(src) {
    const tokens = tokenize(src);
    let pos = 0;
    const peek = () => tokens[pos];
    const skipSpace = () => {
      while (peek()?.space) pos++;
    };

    // A group in braces, or else a single atom.
    function argument() {
      skipSpace();
      const tok = peek();
      if (!tok) return row([]);
      if (tok.ch === '{') {
        pos++;
        return parseRow('}');
      }
      return atom() || row([]);
    }

    // Raw text in braces, for \text{…} and \begin{…}.
    function rawGroup() {
      skipSpace();
      if (peek()?.ch !== '{') return '';
      pos++;
      let depth = 1;
      let out = '';
      while (pos < tokens.length) {
        const tok = tokens[pos++];
        if (tok.ch === '{') depth++;
        if (tok.ch === '}' && --depth === 0) break;
        out += tok.space ? ' ' : tok.ch ?? (tok.cmd.length === 1 ? tok.cmd : `\\${tok.cmd}`);
      }
      return out;
    }

    function fenceChar() {
      skipSpace();
      const tok = tokens[pos++];
      if (!tok) return '';
      const key = tok.ch ?? `\\${tok.cmd}`;
      return FENCE_CHARS[key] ?? (tok.ch || '');
    }

    function atom() {
      skipSpace();
      const tok = peek();
      if (!tok) return null;
      pos++;
      if (tok.ch !== undefined) {
        const c = tok.ch;
        if (c === '{') return parseRow('}');
        if (c === '}') return null;
        if (/[0-9.]/.test(c)) {
          let v = c;
          while (peek()?.ch && /[0-9.]/.test(peek().ch)) v += tokens[pos++].ch;
          return { t: 'sym', v, kind: 'num' };
        }
        if (/[a-zA-Z]/.test(c)) return { t: 'sym', v: c, kind: 'var' };
        if ('=<>'.includes(c)) return { t: 'sym', v: c === '<' ? '<' : c === '>' ? '>' : '=', kind: 'rel' };
        if ('+-*/'.includes(c)) return { t: 'sym', v: c === '-' ? '−' : c === '*' ? '∗' : c, kind: 'op' };
        if (c === "'") return { t: 'sym', v: '′', kind: 'punct' };
        if (c === '~') return { t: 'space', w: 0.25 };
        return { t: 'sym', v: c, kind: 'punct' };
      }
      const cmd = tok.cmd;
      if (cmd === 'frac' || cmd === 'dfrac' || cmd === 'tfrac' || cmd === 'cfrac') return { t: 'frac', num: argument(), den: argument() };
      if (cmd === 'binom') return { t: 'fence', open: '(', close: ')', body: { t: 'frac', num: argument(), den: argument(), noBar: true } };
      if (cmd === 'sqrt') {
        skipSpace();
        let index = null;
        if (peek()?.ch === '[') {
          pos++;
          index = parseRow(']');
        }
        return { t: 'sqrt', body: argument(), index };
      }
      if (cmd === 'text' || cmd === 'textrm' || cmd === 'textit' || cmd === 'textbf' || cmd === 'mbox' || cmd === 'mathrm' || cmd === 'operatorname') {
        const value = rawGroup();
        return { t: 'sym', v: value, kind: cmd === 'operatorname' || cmd === 'mathrm' ? 'fn' : 'text' };
      }
      if (cmd === 'mathbf' || cmd === 'boldsymbol' || cmd === 'mathit' || cmd === 'mathsf' || cmd === 'mathtt' || cmd === 'mathcal') return argument();
      if (cmd === 'mathbb') {
        const value = rawGroup();
        return { t: 'sym', v: [...value].map((ch) => BLACKBOARD[ch] || ch).join(''), kind: 'var' };
      }
      if (cmd === 'left') {
        const open = fenceChar();
        const body = parseRow('right');
        const close = fenceChar();
        return { t: 'fence', open, close, body };
      }
      if (cmd === 'right') return null;
      if (cmd === 'big' || cmd === 'Big' || cmd === 'bigg' || cmd === 'Bigg' || cmd === 'bigl' || cmd === 'bigr' || cmd === 'Bigl' || cmd === 'Bigr') {
        const c = fenceChar();
        return { t: 'sym', v: c, kind: 'punct' };
      }
      if (cmd === 'begin') {
        const env = rawGroup();
        if (env === 'array') rawGroup(); // column spec
        return matrix(env);
      }
      if (cmd === 'end') {
        rawGroup();
        return null;
      }
      if (cmd === '\\') return { t: 'br' };
      if (ACCENTS[cmd]) return { t: 'accent', kind: ACCENTS[cmd], body: argument() };
      if (BIG[cmd]) return { t: 'big', v: BIG[cmd] };
      if (FUNCTIONS.has(cmd)) return { t: 'sym', v: cmd, kind: 'fn', limits: cmd === 'lim' || cmd === 'max' || cmd === 'min' || cmd === 'sup' || cmd === 'inf' };
      if (GREEK[cmd]) return { t: 'sym', v: GREEK[cmd], kind: 'var' };
      if (RELATIONS[cmd]) return { t: 'sym', v: RELATIONS[cmd], kind: 'rel' };
      if (OPERATORS[cmd]) return { t: 'sym', v: OPERATORS[cmd], kind: 'op' };
      if (SPACES[cmd] !== undefined) return { t: 'space', w: SPACES[cmd] };
      if (cmd === 'displaystyle' || cmd === 'limits' || cmd === 'nolimits' || cmd === 'textstyle' || cmd === 'quad') return { t: 'space', w: 0 };
      // Unknown: show its name, so nothing silently disappears.
      return { t: 'sym', v: cmd, kind: 'fn' };
    }

    function matrix(env) {
      const rows = [];
      let cells = [];
      let items = [];
      const endCell = () => {
        cells.push(row(items));
        items = [];
      };
      const endRow = () => {
        endCell();
        if (cells.some((cell) => cell.items.length) || rows.length === 0) rows.push(cells);
        cells = [];
      };
      while (pos < tokens.length) {
        const tok = peek();
        if (tok.cmd === 'end') {
          pos++;
          rawGroup();
          break;
        }
        if (tok.ch === '&') {
          pos++;
          endCell();
          continue;
        }
        if (tok.cmd === '\\') {
          pos++;
          endRow();
          continue;
        }
        const node = scripted();
        if (node) items.push(node);
      }
      endRow();
      const [open, close] = MATRIX_FENCES[env] || ['', ''];
      return { t: 'matrix', rows: rows.filter((r) => r.some((cell) => cell.items.length)), open, close, align: env === 'cases' || env.startsWith('align') || env === 'split' ? 'left' : 'center' };
    }

    // An atom with any ^ and _ after it. A script with nothing before it gets an
    // empty base.
    function scripted() {
      skipSpace();
      const first = peek();
      const base = first?.ch === '^' || first?.ch === '_' ? row([]) : atom();
      if (base === null) return null;
      let sup = null;
      let sub = null;
      for (;;) {
        skipSpace();
        const tok = peek();
        if (tok?.ch === '^' && !sup) {
          pos++;
          sup = argument();
        } else if (tok?.ch === '_' && !sub) {
          pos++;
          sub = argument();
        } else if (tok?.ch === "'") {
          pos++;
          sup = row([...(sup?.items || []), { t: 'sym', v: '′', kind: 'punct' }]);
        } else break;
      }
      if (!sup && !sub) return base;
      if (base.t === 'big' || base.limits) return { ...base, t: base.t === 'big' ? 'big' : 'limits', sup, sub };
      return { t: 'scripts', base, sup, sub };
    }

    function parseRow(until) {
      const items = [];
      while (pos < tokens.length) {
        const tok = peek();
        if (until === '}' && tok.ch === '}') {
          pos++;
          break;
        }
        if (until === ']' && tok.ch === ']') {
          pos++;
          break;
        }
        if (until === 'right' && tok.cmd === 'right') {
          pos++;
          break;
        }
        if (tok.space) {
          pos++;
          continue;
        }
        if (tok.ch === '}' || tok.ch === '&') {
          pos++;
          continue;
        }
        const node = scripted();
        if (node) items.push(node);
      }
      return row(items);
    }

    return parseRow(null);
  }

  function row(items) {
    return { t: 'row', items };
  }

  // Plain text for a formula, for copying notes as text.
  function texToText(node) {
    if (!node) return '';
    switch (node.t) {
      case 'row':
        return node.items.map(texToText).join('');
      case 'sym':
        return node.kind === 'rel' || node.kind === 'op' ? ` ${node.v} ` : node.kind === 'fn' ? `${node.v} ` : node.v;
      case 'frac':
        return `(${texToText(node.num)})/(${texToText(node.den)})`;
      case 'scripts':
        return `${texToText(node.base)}${node.sub ? `_${wrap(texToText(node.sub))}` : ''}${node.sup ? `^${wrap(texToText(node.sup))}` : ''}`;
      case 'limits':
      case 'big':
        return `${node.v}${node.sub ? `_${wrap(texToText(node.sub))}` : ''}${node.sup ? `^${wrap(texToText(node.sup))}` : ''} `;
      case 'sqrt':
        return `√(${texToText(node.body)})`;
      case 'accent':
        return texToText(node.body);
      case 'fence':
        return `${node.open}${texToText(node.body)}${node.close}`;
      case 'matrix':
        return node.rows.map((r) => r.map(texToText).join(', ')).join('; ');
      case 'space':
        return node.w > 0.2 ? ' ' : '';
      case 'br':
        return '\n';
      default:
        return '';
    }
  }
  const wrap = (text) => (text.length > 1 ? `(${text})` : text);

  // ---------------------------------------------------------------------------
  // A diagram's data: { direction, nodes: [{ id, label, shape }], edges: [{ from, to, label }] }.

  const MAX_NODES = 24;
  const MAX_EDGES = 48;

  // A diagram for the outline: its boxes by id, so the model can add arrows to
  // them, then its arrows.
  function describeDiagram(diagram) {
    const boxes = diagram.nodes.map((n) => `${n.id}=${oneLine(n.label)}`).join(', ');
    const arrows = diagram.edges.map((e) => `${e.from}→${e.to}${e.label ? ` (${oneLine(e.label)})` : ''}`).join(', ');
    return arrows ? `boxes: ${boxes}; arrows: ${arrows}` : `boxes: ${boxes}`;
  }

  // A diagram with more boxes and arrows from the model (an <add> to it). A box
  // whose id is already there is that box, named to connect to it, and its label
  // stays as it is (the student may have changed it); but one with a different
  // label is a new box that reused the id, so it gets an id of its own and this
  // addition's arrows follow it. An arrow that's already there (same two boxes)
  // takes the new label next to its own, since the layout draws one arrow per
  // pair. What can't be drawn whole (an arrow to a box the diagram doesn't have,
  // a label too long for its arrow, a box or arrow past the limits) also comes
  // back as `loose` sentences, for under the drawing.
  // Returns { diagram, added: { nodes: box ids, edges: arrow indexes }, loose }.
  const MAX_EDGE_LABEL = 40;
  function mergeDiagram(diagram, extra) {
    const nodes = [...diagram.nodes];
    const edges = [...diagram.edges];
    const ids = new Set(nodes.map((n) => n.id));
    const added = { nodes: new Set(), edges: new Set() };
    const loose = [];
    const lower = (text) => oneLine(text).toLowerCase();
    // The same box: no label of its own, the same label, or one label inside the
    // other as whole words, or as the start of a word for 4 letters or more
    // ("Ready" and "Ready queue", "Cost" and "Costs of production", but not "x"
    // and "Max output", "Elastic" and "Inelastic"), unless only one of them says
    // no ("Ready" and "Not ready").
    const words = (text) => ` ${text.replace(/[^\p{L}\p{N}]+/gu, ' ').trim()} `;
    const negative = (text) => / (not|no|non|never|without) /.test(words(text));
    const within = (short, long) => {
      const [w, all] = [words(short).trim(), words(long)];
      return Boolean(w) && short.length <= long.length && negative(short) === negative(long) && (all.includes(` ${w} `) || (w.length >= 4 && all.includes(` ${w}`)));
    };
    const sameBox = (have, n) => {
      const [a, b] = [lower(have.label), lower(n.label)];
      return !b || n.label === n.id || a === b || within(a, b) || within(b, a);
    };
    const before = new Map(diagram.nodes.map((n) => [n.id, n]));
    const named = new Set(); // ids this addition declared
    const renamed = new Map();
    const rejected = new Map(); // id → label of a box past the limit
    for (const n of extra.nodes) {
      if (named.has(n.id)) continue; // declared twice: the first one counts
      named.add(n.id);
      const have = before.get(n.id);
      if (have && sameBox(have, n)) continue;
      if (nodes.length >= MAX_NODES) {
        rejected.set(n.id, oneLine(n.label));
        continue;
      }
      let id = n.id;
      while (ids.has(id)) id += "'";
      if (id !== n.id) renamed.set(n.id, id);
      nodes.push({ ...n, id });
      ids.add(id);
      added.nodes.add(id);
    }
    // An arrow as a sentence. Its ends are the model's ids: a box that didn't fit
    // by its own label, otherwise the box the id now stands for. A box the diagram
    // doesn't have is only an id, which means nothing to the student, so then
    // it's just the arrow's label.
    const end = (id) => (rejected.has(id) ? rejected.get(id) : oneLine(nodes.find((n) => n.id === (renamed.get(id) ?? id))?.label));
    const told = new Set(); // boxes that didn't fit, named in a sentence
    const say = (edge) => {
      const [from, to, label] = [end(edge.from), end(edge.to), oneLine(edge.label)];
      if (from && to) for (const id of [edge.from, edge.to]) if (rejected.has(id)) told.add(id);
      if (from && to) return label ? `${from} → ${to}: ${label}` : `${from} → ${to}`;
      return label;
    };
    for (const edge of extra.edges) {
      const e = { ...edge, from: renamed.get(edge.from) ?? edge.from, to: renamed.get(edge.to) ?? edge.to, label: oneLine(edge.label) };
      const at = edges.findIndex((x) => x.from === e.from && x.to === e.to);
      // An arrow to a box that didn't fit isn't drawn: its id may be another box's.
      const unfit = rejected.has(edge.from) || rejected.has(edge.to);
      if (unfit || !ids.has(e.from) || !ids.has(e.to) || (at === -1 && edges.length >= MAX_EDGES)) {
        if (say(edge)) loose.push(say(edge));
        continue;
      }
      if (at === -1) {
        // A label too long for the arrow is cut there and kept whole underneath.
        if (e.label.length > MAX_EDGE_LABEL) loose.push(say(edge));
        edges.push({ ...e, label: clip(e.label, MAX_EDGE_LABEL) });
        added.edges.add(edges.length - 1);
        continue;
      }
      const old = oneLine(edges[at].label);
      if (!e.label || within(lower(e.label), lower(old)) || lower(clip(e.label, MAX_EDGE_LABEL)) === lower(old)) continue;
      const both = old ? `${old} / ${e.label}` : e.label;
      if (both.length > MAX_EDGE_LABEL) {
        loose.push(say(edge));
        continue;
      }
      edges[at] = { ...edges[at], label: both };
      added.edges.add(at);
    }
    // A box that didn't fit, unless an arrow's sentence already names it.
    for (const [id, label] of rejected) if (label && !told.has(id)) loose.push(label);
    return { diagram: { ...diagram, nodes, edges }, added, loose: [...new Set(loose)] };
  }

  // ---------------------------------------------------------------------------
  // Diagram layout: layered, like a hand-drawn flowchart. Nodes get rows (layers)
  // from the edges, rows get ordered to cross as few edges as possible, and each
  // node sits near the middle of what it connects to. Edges that point back up
  // (loops) go around the side.
  //
  // In: nodes [{ id, w, h }] (sizes measured by the caller), edges [{ from, to }],
  // direction 'down' or 'right', and the gaps between rows and between boxes in a row. Out: { nodes: Map id → { x, y, w, h } (top-left),
  // edges: [{ from, to, points, back, self }], width, height }.

  const LAYER_GAP = 46;
  const NODE_GAP = 30;
  const DUMMY_W = 14;

  function layoutGraph({ nodes, edges, direction = 'down', layerGap = LAYER_GAP, nodeGap = NODE_GAP }) {
    const across = direction === 'right';
    // Lay out top to bottom; for 'right', swap each size first and the result after.
    const size = new Map(nodes.map((n) => [n.id, across ? { w: n.h, h: n.w } : { w: n.w, h: n.h }]));
    const ids = nodes.map((n) => n.id);
    const index = new Map(ids.map((id, i) => [id, i]));
    const seen = new Set();
    const list = [];
    for (const edge of edges) {
      if (!index.has(edge.from) || !index.has(edge.to)) continue;
      const key = `${edge.from}\u0000${edge.to}`;
      if (seen.has(key)) continue;
      seen.add(key);
      list.push({ from: edge.from, to: edge.to, label: edge.label || '' });
    }

    // Break cycles: a depth-first walk in the order the nodes were given; an edge
    // back to a node still on the walk's stack points up.
    const out = new Map(ids.map((id) => [id, []]));
    const indegree = new Map(ids.map((id) => [id, 0]));
    for (const edge of list) {
      if (edge.from === edge.to) continue;
      out.get(edge.from).push(edge);
      indegree.set(edge.to, indegree.get(edge.to) + 1);
    }
    const state = new Map();
    const visit = (id) => {
      state.set(id, 'open');
      for (const edge of out.get(id)) {
        const s = state.get(edge.to);
        if (s === 'open') edge.back = true;
        else if (!s) visit(edge.to);
      }
      state.set(id, 'done');
    };
    for (const id of ids) if (indegree.get(id) === 0 && !state.has(id)) visit(id);
    for (const id of ids) if (!state.has(id)) visit(id);

    // Layers: the longest path down from the top (back edges reversed).
    const down = list.filter((e) => e.from !== e.to).map((e) => (e.back ? { from: e.to, to: e.from, edge: e } : { from: e.from, to: e.to, edge: e }));
    const layer = new Map(ids.map((id) => [id, 0]));
    const preds = new Map(ids.map((id) => [id, []]));
    const succs = new Map(ids.map((id) => [id, []]));
    for (const d of down) {
      preds.get(d.to).push(d.from);
      succs.get(d.from).push(d.to);
    }
    const order = topoOrder(ids, preds, succs);
    for (const id of order) for (const p of preds.get(id)) layer.set(id, Math.max(layer.get(id), layer.get(p) + 1));
    // A start that feeds something far below sits just above it, not at the top.
    for (const id of [...order].reverse()) {
      if (preds.get(id).length || !succs.get(id).length) continue;
      layer.set(id, Math.max(layer.get(id), Math.min(...succs.get(id).map((s) => layer.get(s))) - 1));
    }

    // Long edges pass through invisible points, one per layer they cross.
    const verts = new Map(ids.map((id) => [id, { id, layer: layer.get(id), w: size.get(id).w, h: size.get(id).h, dummy: false }]));
    const chains = []; // per edge: the vertex ids it passes through, top to bottom
    const up = new Map(); // vertex → vertices above it it connects to
    const below = new Map();
    const link = (a, b) => {
      if (!below.has(a)) below.set(a, []);
      if (!up.has(b)) up.set(b, []);
      below.get(a).push(b);
      up.get(b).push(a);
    };
    let dummies = 0;
    for (const d of down) {
      const chain = [d.from];
      for (let l = layer.get(d.from) + 1; l < layer.get(d.to); l++) {
        const id = `\u0000d${dummies++}`;
        verts.set(id, { id, layer: l, w: DUMMY_W, h: 0, dummy: true });
        chain.push(id);
      }
      chain.push(d.to);
      for (let i = 0; i + 1 < chain.length; i++) link(chain[i], chain[i + 1]);
      chains.push({ edge: d.edge, chain, reversed: Boolean(d.edge.back) });
    }

    const layerCount = Math.max(0, ...[...verts.values()].map((v) => v.layer)) + 1;
    const layers = Array.from({ length: layerCount }, () => []);
    for (const v of verts.values()) layers[v.layer].push(v.id);
    // Start in the order the nodes were given (dummies after the node they leave).
    const rank = (id) => (index.has(id) ? index.get(id) : index.get(chainOwner(id)) + 0.5);
    const owner = new Map();
    for (const { chain } of chains) for (const id of chain.slice(1, -1)) owner.set(id, chain[0]);
    const chainOwner = (id) => owner.get(id);
    for (const l of layers) l.sort((a, b) => rank(a) - rank(b));

    // Fewer crossings: sort each layer by the average position of its neighbors,
    // sweeping down and up a few times; keep the best order seen.
    const position = new Map();
    const renumber = () => layers.forEach((l) => l.forEach((id, i) => position.set(id, i)));
    renumber();
    let best = layers.map((l) => [...l]);
    let bestCrossings = countCrossings(layers, below, position);
    for (let sweep = 0; sweep < 8 && bestCrossings > 0; sweep++) {
      const downward = sweep % 2 === 0;
      const range = downward ? [...Array(layerCount).keys()].slice(1) : [...Array(layerCount).keys()].reverse().slice(1);
      for (const l of range) {
        const ref = downward ? up : below;
        const center = new Map();
        for (const id of layers[l]) {
          const n = ref.get(id) || [];
          center.set(id, n.length ? n.reduce((s, x) => s + position.get(x), 0) / n.length : position.get(id));
        }
        layers[l].sort((a, b) => center.get(a) - center.get(b) || position.get(a) - position.get(b));
        layers[l].forEach((id, i) => position.set(id, i));
      }
      const crossings = countCrossings(layers, below, position);
      if (crossings < bestCrossings) {
        bestCrossings = crossings;
        best = layers.map((l) => [...l]);
      }
    }
    best.forEach((l, i) => (layers[i] = l));
    renumber();

    // x: pack each layer, then pull nodes toward the middle of their neighbors.
    const x = new Map(); // center x
    for (const l of layers) {
      let cursor = 0;
      for (const id of l) {
        const v = verts.get(id);
        x.set(id, cursor + v.w / 2);
        cursor += v.w + nodeGap;
      }
    }
    const gapBetween = (a, b) => (verts.get(a).w + verts.get(b).w) / 2 + (verts.get(a).dummy && verts.get(b).dummy ? nodeGap / 3 : nodeGap);
    for (let iter = 0; iter < 12; iter++) {
      const downward = iter % 2 === 0;
      const range = downward ? [...Array(layerCount).keys()] : [...Array(layerCount).keys()].reverse();
      for (const l of range) {
        const ids2 = layers[l];
        const want = ids2.map((id) => {
          const n = [...(up.get(id) || []), ...(below.get(id) || [])];
          const towards = n.length ? n.reduce((s, other) => s + x.get(other), 0) / n.length : x.get(id);
          return x.get(id) + (towards - x.get(id)) * 0.9;
        });
        // Keep the order and the gaps, as close to `want` as possible: push right,
        // then shift the whole run back by its average error.
        const placed = [...want];
        for (let i = 1; i < placed.length; i++) placed[i] = Math.max(placed[i], placed[i - 1] + gapBetween(ids2[i - 1], ids2[i]));
        for (let i = placed.length - 2; i >= 0; i--) placed[i] = Math.min(placed[i], placed[i + 1] - gapBetween(ids2[i], ids2[i + 1]));
        ids2.forEach((id, i) => x.set(id, placed[i]));
      }
    }

    // y: each layer as tall as its tallest node.
    const layerTop = [];
    const layerHeight = layers.map((l) => Math.max(8, ...l.map((id) => verts.get(id).h)));
    let y = 0;
    for (let l = 0; l < layerCount; l++) {
      layerTop.push(y);
      y += layerHeight[l] + layerGap;
    }

    // Edges that loop back go around the right side of everything they pass.
    let minX = Infinity;
    let maxX = -Infinity;
    for (const v of verts.values()) {
      if (v.dummy) continue;
      minX = Math.min(minX, x.get(v.id) - v.w / 2);
      maxX = Math.max(maxX, x.get(v.id) + v.w / 2);
    }
    if (!Number.isFinite(minX)) {
      minX = 0;
      maxX = 0;
    }
    const center = (id) => {
      const v = verts.get(id);
      return { x: x.get(id), y: layerTop[v.layer] + layerHeight[v.layer] / 2 };
    };
    const box = (id) => {
      const v = verts.get(id);
      const c = center(id);
      return { x: c.x - v.w / 2, y: c.y - v.h / 2, w: v.w, h: v.h };
    };

    const result = [];
    let sideOffset = 0;
    for (const { edge, chain, reversed } of chains) {
      let points;
      if (!reversed) {
        points = chain.map(center);
      } else {
        // A loop back up: leave the lower node on one side, run up beside the
        // nodes in between, and come in on the upper node's same side. The side
        // is the one with fewer nodes in the way, then the shorter detour.
        const lo = box(edge.from);
        const hi = box(edge.to);
        const span = layers.slice(verts.get(edge.to).layer, verts.get(edge.from).layer + 1).flat().filter((id) => !verts.get(id).dummy);
        const others = span.filter((id) => id !== edge.from && id !== edge.to).map(box);
        const sameLayer = (id) => layers[verts.get(id).layer].filter((other) => !verts.get(other).dummy && other !== id).map(box);
        const inWay = (goLeft) =>
          [edge.from, edge.to].reduce((n, id) => {
            const b = box(id);
            return n + sameLayer(id).filter((o) => (goLeft ? o.x < b.x : o.x > b.x)).length;
          }, 0);
        const rightEdge = Math.max(lo.x + lo.w, hi.x + hi.w);
        const leftEdge = Math.min(lo.x, hi.x);
        const rightLane = Math.max(rightEdge, ...others.filter((o) => o.x + o.w > Math.min(lo.x + lo.w, hi.x + hi.w)).map((o) => o.x + o.w)) + 22 + sideOffset;
        const leftLane = Math.min(leftEdge, ...others.filter((o) => o.x < Math.max(lo.x, hi.x)).map((o) => o.x)) - 22 - sideOffset;
        const costLeft = inWay(true);
        const costRight = inWay(false);
        const goLeft = costLeft < costRight || (costLeft === costRight && leftEdge - leftLane < rightLane - rightEdge);
        const lane = goLeft ? leftLane : rightLane;
        const edgeX = (b) => (goLeft ? b.x : b.x + b.w);
        sideOffset += 12;
        points = [
          { x: edgeX(lo), y: lo.y + lo.h / 2 },
          { x: lane, y: lo.y + lo.h / 2 },
          { x: lane, y: hi.y + hi.h / 2 },
          { x: edgeX(hi), y: hi.y + hi.h / 2 },
        ];
        minX = Math.min(minX, lane - 6);
        maxX = Math.max(maxX, lane + 6);
      }
      result.push({ from: edge.from, to: edge.to, label: edge.label, points, back: reversed });
    }
    for (const edge of list) {
      if (edge.from !== edge.to) continue;
      const b = box(edge.from);
      const top = { x: b.x + b.w, y: b.y + b.h * 0.3 };
      result.push({
        from: edge.from,
        to: edge.to,
        label: edge.label,
        self: true,
        points: [top, { x: top.x + 26, y: top.y - 10 }, { x: top.x + 26, y: b.y + b.h * 0.7 + 10 }, { x: b.x + b.w, y: b.y + b.h * 0.7 }],
      });
      maxX = Math.max(maxX, b.x + b.w + 32);
    }

    // Move everything so the top-left corner is at 0, 0.
    const height = Math.max(0, y - layerGap);
    const shift = (p) => ({ x: p.x - minX, y: p.y });
    const placed = new Map();
    for (const id of ids) placed.set(id, (({ x: bx, y: by, w, h }) => ({ x: bx - minX, y: by, w, h }))(box(id)));
    for (const edge of result) edge.points = edge.points.map(shift);

    // Clip edge ends to the node outlines so arrows touch, not overlap. (Loops
    // back already start and end on an outline.)
    for (const edge of result) {
      if (edge.self || edge.back) continue;
      const last = edge.points.length - 1;
      edge.points[0] = towardBoundary(placed.get(edge.from), edge.points[1]);
      edge.points[last] = towardBoundary(placed.get(edge.to), edge.points[last - 1]);
    }

    const width = Math.max(0, maxX - minX);
    if (across) {
      // Transpose: what was x is now y.
      for (const [id, b] of placed) placed.set(id, { x: b.y, y: b.x, w: b.h, h: b.w });
      for (const edge of result) edge.points = edge.points.map((p) => ({ x: p.y, y: p.x }));
      return { nodes: placed, edges: result, width: height, height: width };
    }
    return { nodes: placed, edges: result, width, height };
  }

  // The point where the line from a box's center toward `p` leaves the box (an
  // ellipse inscribed in it is close enough for round shapes).
  function towardBoundary(b, p) {
    const cx = b.x + b.w / 2;
    const cy = b.y + b.h / 2;
    const dx = p.x - cx;
    const dy = p.y - cy;
    if (!dx && !dy) return { x: cx, y: cy };
    const sx = Math.abs(dx) > 1e-9 ? b.w / 2 / Math.abs(dx) : Infinity;
    const sy = Math.abs(dy) > 1e-9 ? b.h / 2 / Math.abs(dy) : Infinity;
    const s = Math.min(sx, sy);
    return { x: cx + dx * s, y: cy + dy * s };
  }

  function topoOrder(ids, preds, succs) {
    const count = new Map(ids.map((id) => [id, preds.get(id).length]));
    const queue = ids.filter((id) => count.get(id) === 0);
    const order = [];
    while (queue.length) {
      const id = queue.shift();
      order.push(id);
      for (const s of succs.get(id)) {
        count.set(s, count.get(s) - 1);
        if (count.get(s) === 0) queue.push(s);
      }
    }
    // Anything left (shouldn't happen once cycles are broken) goes last.
    for (const id of ids) if (!order.includes(id)) order.push(id);
    return order;
  }

  function countCrossings(layers, below, position) {
    let total = 0;
    for (let l = 0; l + 1 < layers.length; l++) {
      const pairs = [];
      for (const id of layers[l]) for (const b of below.get(id) || []) pairs.push([position.get(id), position.get(b)]);
      for (let i = 0; i < pairs.length; i++)
        for (let j = i + 1; j < pairs.length; j++) if ((pairs[i][0] - pairs[j][0]) * (pairs[i][1] - pairs[j][1]) < 0) total++;
    }
    return total;
  }

  // ---------------------------------------------------------------------------
  // Hand-drawn strokes: SVG path data with a little wobble, like a pen line.
  // Every shape takes a seeded random source, so a note looks the same each time
  // it's drawn.

  function createRandom(seed) {
    let a = typeof seed === 'number' ? seed >>> 0 : hashString(String(seed));
    return () => {
      a = (a + 0x6d2b79f5) >>> 0;
      let t = a;
      t = Math.imul(t ^ (t >>> 15), t | 1);
      t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
      return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
    };
  }

  function hashString(text) {
    let h = 2166136261;
    for (let i = 0; i < text.length; i++) h = Math.imul(h ^ text.charCodeAt(i), 16777619);
    return h >>> 0;
  }

  const f = (n) => (Math.round(n * 10) / 10).toString();
  const between = (rand, a, b) => a + (b - a) * rand();

  // One stroke from a to b: a slight bow and a little jitter at the ends.
  function strokeSegment(rand, a, b, { move = true, wobble = 1 } = {}) {
    const dx = b.x - a.x;
    const dy = b.y - a.y;
    const length = Math.hypot(dx, dy) || 1;
    const nx = -dy / length;
    const ny = dx / length;
    const bow = Math.min(4, length * 0.02) * wobble;
    const c1 = between(rand, -bow, bow);
    const c2 = between(rand, -bow, bow);
    const jitter = Math.min(1.2, length * 0.02) * wobble;
    const start = move ? `M${f(a.x + between(rand, -jitter, jitter))} ${f(a.y + between(rand, -jitter, jitter))}` : '';
    const p1 = { x: a.x + dx * 0.33 + nx * c1, y: a.y + dy * 0.33 + ny * c1 };
    const p2 = { x: a.x + dx * 0.67 + nx * c2, y: a.y + dy * 0.67 + ny * c2 };
    return `${start}C${f(p1.x)} ${f(p1.y)} ${f(p2.x)} ${f(p2.y)} ${f(b.x + between(rand, -jitter, jitter))} ${f(b.y + between(rand, -jitter, jitter))}`;
  }

  const roughLine = (rand, x1, y1, x2, y2, options) => strokeSegment(rand, { x: x1, y: y1 }, { x: x2, y: y2 }, options);

  // A closed outline through `corners`, drawn in one stroke that runs a touch past
  // where it started, the way a pen closes a box.
  function roughPolygon(rand, corners) {
    if (corners.length < 2) return '';
    let d = '';
    const n = corners.length;
    for (let i = 0; i < n; i++) d += strokeSegment(rand, corners[i], corners[(i + 1) % n], { move: i === 0 });
    const a = corners[0];
    const b = corners[1 % n];
    const t = between(rand, 0.06, 0.14);
    d += strokeSegment(rand, a, { x: a.x + (b.x - a.x) * t, y: a.y + (b.y - a.y) * t }, { move: false, wobble: 0.4 });
    return d;
  }

  function roughRect(rand, x, y, w, h, radius = 0) {
    if (radius <= 0) return roughPolygon(rand, [{ x, y }, { x: x + w, y }, { x: x + w, y: y + h }, { x, y: y + h }]);
    // Rounded: corners cut by short diagonals, which a hand blurs into curves.
    const r = Math.min(radius, w / 2, h / 2);
    const k = r * 0.3;
    return roughPolygon(rand, [
      { x: x + r, y },
      { x: x + w - r, y },
      { x: x + w - k, y: y + k },
      { x: x + w, y: y + r },
      { x: x + w, y: y + h - r },
      { x: x + w - k, y: y + h - k },
      { x: x + w - r, y: y + h },
      { x: x + r, y: y + h },
      { x: x + k, y: y + h - k },
      { x, y: y + h - r },
      { x, y: y + r },
      { x: x + k, y: y + k },
    ]);
  }

  function roughDiamond(rand, x, y, w, h) {
    return roughPolygon(rand, [{ x: x + w / 2, y }, { x: x + w, y: y + h / 2 }, { x: x + w / 2, y: y + h }, { x, y: y + h / 2 }]);
  }

  // An ellipse in one stroke, a little lopsided, overlapping where it closes.
  function roughEllipse(rand, cx, cy, rx, ry) {
    const steps = 18;
    const start = between(rand, 0, Math.PI * 2);
    const sweep = Math.PI * 2 + between(rand, 0.2, 0.45);
    const points = [];
    for (let i = 0; i <= steps; i++) {
      const a = start + (sweep * i) / steps;
      const wobble = 1 + between(rand, -0.035, 0.035);
      points.push({ x: cx + Math.cos(a) * rx * wobble, y: cy + Math.sin(a) * ry * wobble });
    }
    return smoothPath(points);
  }

  // A smooth curve through points (Catmull-Rom as cubic Béziers).
  function smoothPath(points) {
    if (points.length < 2) return '';
    let d = `M${f(points[0].x)} ${f(points[0].y)}`;
    for (let i = 0; i + 1 < points.length; i++) {
      const p0 = points[i - 1] || points[i];
      const p1 = points[i];
      const p2 = points[i + 1];
      const p3 = points[i + 2] || p2;
      const c1 = { x: p1.x + (p2.x - p0.x) / 6, y: p1.y + (p2.y - p0.y) / 6 };
      const c2 = { x: p2.x - (p3.x - p1.x) / 6, y: p2.y - (p3.y - p1.y) / 6 };
      d += `C${f(c1.x)} ${f(c1.y)} ${f(c2.x)} ${f(c2.y)} ${f(p2.x)} ${f(p2.y)}`;
    }
    return d;
  }

  // A connector through `points`, with rounded bends, and a little wobble.
  function roughConnector(rand, points, { curved = false } = {}) {
    if (points.length < 2) return '';
    if (points.length === 2 && !curved) return roughLine(rand, points[0].x, points[0].y, points[1].x, points[1].y);
    const jittered = points.map((p, i) => (i === 0 || i === points.length - 1 ? p : { x: p.x + between(rand, -1.5, 1.5), y: p.y + between(rand, -1.5, 1.5) }));
    return smoothPath(curved ? jittered : roundCorners(jittered));
  }

  // Adds points near each bend so the smooth curve hugs the corners.
  function roundCorners(points) {
    const out = [points[0]];
    for (let i = 1; i + 1 < points.length; i++) {
      const a = points[i - 1];
      const b = points[i];
      const c = points[i + 1];
      const r1 = Math.min(14, Math.hypot(b.x - a.x, b.y - a.y) / 2);
      const r2 = Math.min(14, Math.hypot(c.x - b.x, c.y - b.y) / 2);
      const toward = (p, q, r) => {
        const len = Math.hypot(q.x - p.x, q.y - p.y) || 1;
        return { x: p.x + ((q.x - p.x) / len) * r, y: p.y + ((q.y - p.y) / len) * r };
      };
      out.push(toward(b, a, r1), toward(b, c, r2));
    }
    out.push(points.at(-1));
    return out;
  }

  // Two short strokes at `tip`, pointing along the direction from `from`.
  function arrowHead(rand, from, tip, size = 9) {
    const angle = Math.atan2(tip.y - from.y, tip.x - from.x);
    const spread = between(rand, 0.42, 0.52);
    const left = { x: tip.x - size * Math.cos(angle - spread), y: tip.y - size * Math.sin(angle - spread) };
    const right = { x: tip.x - size * Math.cos(angle + spread), y: tip.y - size * Math.sin(angle + spread) };
    return `${roughLine(rand, left.x, left.y, tip.x, tip.y, { wobble: 0.3 })}${roughLine(rand, tip.x, tip.y, right.x, right.y, { wobble: 0.3 })}`;
  }

  // Diagonal hatching inside a rectangle, like shading with a pen.
  function hatch(rand, x, y, w, h, gap = 7) {
    let d = '';
    for (let t = gap / 2; t < w + h; t += gap) {
      // The line x' + y' = t inside the box, clipped.
      const a = { x: x + Math.min(t, w), y: y + Math.max(0, t - w) };
      const b = { x: x + Math.max(0, t - h), y: y + Math.min(t, h) };
      if (Math.hypot(a.x - b.x, a.y - b.y) < 3) continue;
      d += roughLine(rand, a.x, a.y, b.x, b.y, { wobble: 0.5 });
    }
    return d;
  }

  // Where along a polyline its middle is, for edge labels: { x, y, angle }.
  function pointAlong(points, fraction) {
    const lengths = [];
    let total = 0;
    for (let i = 0; i + 1 < points.length; i++) {
      const l = Math.hypot(points[i + 1].x - points[i].x, points[i + 1].y - points[i].y);
      lengths.push(l);
      total += l;
    }
    let target = total * fraction;
    for (let i = 0; i < lengths.length; i++) {
      if (target <= lengths[i] || i === lengths.length - 1) {
        const t = lengths[i] ? Math.min(1, target / lengths[i]) : 0;
        const a = points[i];
        const b = points[i + 1];
        return { x: a.x + (b.x - a.x) * t, y: a.y + (b.y - a.y) * t, angle: Math.atan2(b.y - a.y, b.x - a.x) };
      }
      target -= lengths[i];
    }
    return { x: points[0].x, y: points[0].y, angle: 0 };
  }

  // Points about `step` apart along a path the functions above wrote (absolute
  // M and C commands only), to tell what a stroke passes through.
  function pathPoints(d, step = 2) {
    const tokens = String(d || '').match(/[MC]|-?(?:\d+\.?\d*|\.\d+)(?:e[-+]?\d+)?/gi) || [];
    const out = [];
    let i = 0;
    let at = null;
    let command = '';
    const num = () => Number(tokens[i++]);
    while (i < tokens.length) {
      if (tokens[i] === 'M' || tokens[i] === 'C') command = tokens[i++];
      if (command === 'M') {
        at = { x: num(), y: num() };
        out.push(at);
      } else if (command === 'C' && at) {
        const p1 = { x: num(), y: num() };
        const p2 = { x: num(), y: num() };
        const p3 = { x: num(), y: num() };
        const length = Math.hypot(p1.x - at.x, p1.y - at.y) + Math.hypot(p2.x - p1.x, p2.y - p1.y) + Math.hypot(p3.x - p2.x, p3.y - p2.y);
        const n = Math.max(1, Math.ceil(length / step));
        for (let k = 1; k <= n; k++) {
          const t = k / n;
          const s = 1 - t;
          out.push({
            x: s * s * s * at.x + 3 * s * s * t * p1.x + 3 * s * t * t * p2.x + t * t * t * p3.x,
            y: s * s * s * at.y + 3 * s * s * t * p1.y + 3 * s * t * t * p2.y + t * t * t * p3.y,
          });
        }
        at = p3;
      } else {
        break;
      }
    }
    return out.filter((p) => Number.isFinite(p.x) && Number.isFinite(p.y));
  }

  // Where each arrow's label goes: beside its own arrow, clear of every line,
  // box and other label. Each label tries spots along its arrow, on either side,
  // each slid just far enough off its own line; the best is the nearest to the
  // middle of the arrow that touches nothing (above a level arrow, right of an
  // upright one, outside a loop) and isn't close to another arrow; only if none
  // is clear, the one that touches least. The drawing may grow to fit a label;
  // that costs a little.
  //
  // In: labels [{ points (the arrow, box to box), w, h, outward (a loop) }],
  // strokes [[{ x, y }]] per label (its arrow as drawn, head included), other
  // strokes [[{ x, y }]] (every other arrow), boxes [{ x, y, w, h }], the
  // drawing's width and height, and the widest it can get without being
  // shrunk. Out: per label { x, y, w, h, clear, near }: clear when it touches
  // nothing, near when another arrow passes close by.
  const LABEL_GAP = 4; // between a label and a line or box
  const LABEL_CLOSE = 8; // and further from other arrows than that, when it can be
  const LABEL_SPOTS = [0.5, 0.4, 0.6, 0.3, 0.7, 0.2, 0.8];

  function placeEdgeLabels({ labels, strokes, others = [], boxes = [], width = 0, height = 0, maxWidth = Infinity }) {
    // Each stroke with the box around it, to skip the ones nowhere near.
    const bounded = (points, owner) => {
      const xs = points.map((p) => p.x);
      const ys = points.map((p) => p.y);
      return { owner, points, x: Math.min(...xs), y: Math.min(...ys), w: Math.max(...xs) - Math.min(...xs), h: Math.max(...ys) - Math.min(...ys) };
    };
    const lines = strokes.map((s, i) => bounded(s, i));
    for (const s of others) lines.push(bounded(s, -1));
    const center = { x: width / 2, y: height / 2 };
    const overlap = (a, b) => Math.max(0, Math.min(a.x + a.w, b.x + b.w) - Math.max(a.x, b.x)) * Math.max(0, Math.min(a.y + a.h, b.y + b.h) - Math.max(a.y, b.y));
    const grow = (r, by) => ({ x: r.x - by, y: r.y - by, w: r.w + by * 2, h: r.h + by * 2 });
    const inside = (p, r) => p.x > r.x && p.x < r.x + r.w && p.y > r.y && p.y < r.y + r.h;
    const touches = (a, b) => a.x <= b.x + b.w && a.x + a.w >= b.x && a.y <= b.y + b.h && a.y + a.h >= b.y;

    // How far to slide a w x h label from `from` along `dir` before nothing in
    // `points` is within LABEL_GAP of it. Each point blocks an interval of t.
    const slide = (from, dir, w, h, points, limit) => {
      const hw = w / 2 + LABEL_GAP;
      const hh = h / 2 + LABEL_GAP;
      const blocked = [];
      for (const p of points) {
        const axis = (offset, d, half) => {
          if (Math.abs(d) < 1e-9) return Math.abs(offset) < half ? [-Infinity, Infinity] : null;
          const a = (offset - half) / d;
          const b = (offset + half) / d;
          return a < b ? [a, b] : [b, a];
        };
        const x = axis(p.x - from.x, dir.x, hw);
        const y = axis(p.y - from.y, dir.y, hh);
        if (!x || !y) continue;
        const lo = Math.max(x[0], y[0]);
        const hi = Math.min(x[1], y[1]);
        if (lo < hi && hi > 0) blocked.push([lo, hi]);
      }
      blocked.sort((a, b) => a[0] - b[0]);
      let t = 0;
      for (const [lo, hi] of blocked) if (lo < t && hi > t) t = hi;
      return t <= limit ? t : null;
    };

    // Every spot each label could take, with what it costs apart from the
    // other labels: they only come in when choosing.
    const options = labels.map((label, i) => {
      const { w, h } = label;
      const own = strokes[i] || [];
      const path = label.points;
      let length = 0;
      for (let k = 0; k + 1 < path.length; k++) length += Math.hypot(path[k + 1].x - path[k].x, path[k + 1].y - path[k].y);
      const found = [];
      for (const spot of LABEL_SPOTS) {
        const at = pointAlong(path, spot);
        const along = { x: Math.cos(at.angle), y: Math.sin(at.angle) };
        const level = Math.abs(along.x) >= 0.7;
        const dirs = [
          { x: -along.y, y: along.x },
          { x: along.y, y: -along.x },
          { x: 0, y: -1 },
          { x: 0, y: 1 },
          { x: -1, y: 0 },
          { x: 1, y: 0 },
        ];
        for (const dir of dirs) {
          const t = slide(at, dir, w, h, own, w / 2 + h + 24);
          if (t === null) continue;
          const rect = { x: at.x + dir.x * t - w / 2, y: at.y + dir.y * t - h / 2, w, h };
          // The side a reader looks for a label on.
          const mid = { x: rect.x + w / 2 - at.x, y: rect.y + h / 2 - at.y };
          let liked;
          if (label.outward) liked = mid.x * (at.x - center.x) + mid.y * (at.y - center.y) > 0;
          else liked = level ? mid.y < -1 : mid.x > 1;
          let cost = t + Math.abs(spot - 0.5) * length * 0.3 + (liked ? 0 : 8);
          // Touching another arrow, or close enough that a reader can't tell
          // which arrow it names.
          const near = grow(rect, LABEL_GAP);
          const around = grow(rect, LABEL_GAP + LABEL_CLOSE);
          let hits = 0;
          let closest = Infinity;
          for (const line of lines) {
            if (line.owner === i || !line.points.length || !touches(line, around)) continue;
            for (const p of line.points) {
              if (inside(p, near)) hits++;
              else if (inside(p, around)) closest = Math.min(closest, Math.hypot(Math.max(rect.x - p.x, 0, p.x - rect.x - w), Math.max(rect.y - p.y, 0, p.y - rect.y - h)));
            }
          }
          if (closest < Infinity) cost += (LABEL_GAP + LABEL_CLOSE - closest) * 3;
          let area = 0;
          for (const b of boxes) area += overlap(near, grow(b, 1));
          cost += hits * 60 + area * 3;
          // Growing the drawing: free within a few pixels of its edge, cheap
          // for a label's worth more while it stays narrower than maxWidth
          // (half the room left for each side, since labels can grow both),
          // dear past that.
          const outX = Math.max(0, -6 - rect.x, rect.x + w - width - 6);
          const outY = Math.max(0, -6 - rect.y, rect.y + h - height - 6);
          const cheap = Math.min(40, Math.max(0, (maxWidth - width - 12) / 2));
          cost += Math.min(outX, cheap) * 0.2 + Math.max(0, outX - cheap) * 1.5 + outY * 1.5;
          found.push({ cost, rect, clear: !hits && !area, near: closest < Infinity });
        }
      }
      if (!found.length) {
        const mid = pointAlong(path, 0.5);
        found.push({ cost: Infinity, rect: { x: mid.x - w / 2, y: mid.y - h / 2, w, h }, clear: false, near: false });
      }
      return found;
    });

    // The labels with the fewest clear spots choose first, then each chooses
    // again knowing where all the others went, until none moves.
    const order = labels
      .map((label, i) => ({ i, free: options[i].filter((o) => o.clear).length, w: label.w }))
      .sort((a, b) => a.free - b.free || b.w - a.w || a.i - b.i)
      .map((x) => x.i);
    const chosen = new Array(labels.length).fill(null);
    const crowding = (i, rect) => {
      let area = 0;
      for (let j = 0; j < chosen.length; j++) if (j !== i && chosen[j]) area += overlap(grow(rect, 2), chosen[j].rect);
      return area;
    };
    const choose = (i) => {
      let best = null;
      for (const o of options[i]) {
        const cost = o.cost + crowding(i, o.rect) * 3;
        if (!best || cost < best.cost) best = { cost, o };
      }
      const moved = chosen[i] !== best.o;
      chosen[i] = best.o;
      return moved;
    };
    for (const i of order) choose(i);
    for (let pass = 0; pass < 3; pass++) {
      let moved = false;
      for (const i of order) moved = choose(i) || moved;
      if (!moved) break;
    }
    return chosen.map((o, i) => ({ ...o.rect, clear: o.clear && !crowding(i, o.rect), near: o.near }));
  }

  // How many arrow labels in a layout (from layoutGraph) would have no clear
  // spot, with strokes drawn by a stand-in hand. `sizeOf(edge)` is a label's
  // { w, h }, or nothing for an arrow without one; maxWidth as for placeEdgeLabels.
  function crowdedLabels(layout, sizeOf, maxWidth = Infinity) {
    const r = createRandom('labels');
    const drawn = layout.edges.map((e) => ({
      e,
      size: e.label ? sizeOf(e) : null,
      stroke: [...pathPoints(roughConnector(r, e.points, { curved: e.back || e.self })), ...pathPoints(arrowHead(r, e.points.at(-2), e.points.at(-1)))],
    }));
    const labeled = drawn.filter((a) => a.size);
    if (!labeled.length) return 0;
    const spots = placeEdgeLabels({
      labels: labeled.map((a) => ({ points: a.e.points, outward: Boolean(a.e.back || a.e.self), w: a.size.w, h: a.size.h })),
      strokes: labeled.map((a) => a.stroke),
      others: drawn.filter((a) => !a.size).map((a) => a.stroke),
      boxes: [...layout.nodes.values()],
      width: layout.width,
      height: layout.height,
      maxWidth,
    });
    return spots.filter((s) => !s.clear).length;
  }

  // Splits a label into lines no wider than `max`, using `measure(text)` for widths.
  function wrapText(text, max, measure) {
    const words = oneLine(text).split(' ').filter(Boolean);
    const lines = [];
    let current = '';
    for (const word of words) {
      const next = current ? `${current} ${word}` : word;
      if (current && measure(next) > max) {
        lines.push(current);
        current = word;
      } else {
        current = next;
      }
    }
    if (current) lines.push(current);
    return lines.length ? lines : [''];
  }

  const api = {
    SYSTEM_PROMPT,
    NOTE_TYPES,
    formatTime,
    describeOutline,
    ANNOUNCEMENT_NOTE,
    ANNOUNCEMENT_FORMAT,
    announcementCue,
    buildUpdatePrompt,
    buildEditPrompt,
    buildQuestionPrompt,
    countSentences,
    ANNOUNCEMENT_KINDS,
    parseDay,
    dayParts,
    formatDay,
    describeDay,
    isoDay,
    plausibleDay,
    parseClock,
    splitSentences,
    announcementWords,
    quoteFor,
    BlockStream,
    prepareMarkup,
    decodeEntities,
    escapeText,
    NotesEngine,
    MAX_NODES,
    MAX_EDGES,
    MAX_EDGE_LABEL,
    describeDiagram,
    mergeDiagram,
    parseTex,
    texToText,
    layoutGraph,
    towardBoundary,
    createRandom,
    hashString,
    roughLine,
    roughRect,
    roughDiamond,
    roughEllipse,
    roughPolygon,
    roughConnector,
    arrowHead,
    hatch,
    smoothPath,
    pointAlong,
    pathPoints,
    placeEdgeLabels,
    crowdedLabels,
    wrapText,
    tuning: { MIN_SENTENCES, MIN_CHARS, FULL_CHARS, MAX_CHARS, QUIET_MS },
  };
  if (typeof module === 'object' && module.exports) module.exports = api;
  else root.NotesCore = api;
})(typeof globalThis !== 'undefined' ? globalThis : this);
