'use strict';

// The notes page: the canvas to the right of the transcript, where notes are
// drawn in handwriting as the lecture goes.
//
// Notes come in as blocks from NotesEngine (notes-core.js): a <section> starts a
// new topic, a <note> is one note, an <add> continues an earlier note. Each note
// is turned into ordinary HTML (and SVG for diagrams, charts and boxes), laid out
// in its section, and then drawn by the Pen: words appear left to right as if
// written, and lines are drawn stroke by stroke, with a small pencil following
// along.
//
// The student can click a note to edit it by hand or ask the AI to redo it, drag
// it anywhere on the page, delete it, and undo any of that (Ctrl/Cmd+Z while the
// page has focus).

(function (root) {
  const Core = root.NotesCore;
  const SVG_NS = 'http://www.w3.org/2000/svg';

  // The page is laid out at this width and scaled to fit the pane, so a note stays
  // where it was put whatever the window size.
  // It's never drawn larger than MAX_ZOOM; a wider pane centers it.
  const PAGE_W = 960;
  const MAX_ZOOM = 1;
  const MARGIN = 36;
  const COL_GAP = 40;
  const COL_W = (PAGE_W - MARGIN * 2 - COL_GAP) / 2;
  const WIDE_W = PAGE_W - MARGIN * 2;
  const MIN_W = 220; // narrowest a note can be made
  const NOTE_PAD = 24; // a note's padding left and right (.note in notes.css)
  const NOTE_GAP = 24;
  const SECTION_GAP = 48;
  const TOP = 28;
  const PAGE_PAD = 260; // room under the last note, to scroll and drag into

  // Diagram and chart words are in the notes font (Settings), measured here to
  // lay them out: sizes as in notes.css.
  const LABEL_SIZE = 16;
  const EDGE_SIZE = 13.5;
  const EDGE_LINE = 18;
  const EDGE_WRAP = 150; // an arrow label longer than this goes on two lines
  const CHART_LABEL_SIZE = 13;
  const LABEL_LINE = 22;
  const LABEL_MAX = 160;
  const FALLBACK_FONT = '"Segoe Print", "Bradley Hand", system-ui, sans-serif';
  const noteFamily = () => getComputedStyle(document.documentElement).getPropertyValue('--note-font').trim() || FALLBACK_FONT;

  // The small label above each note's title.
  const KIND_LABELS = {
    summary: 'Summary',
    definition: 'Definition',
    steps: 'Steps',
    equation: 'Formula',
    diagram: 'Diagram',
    chart: 'Chart',
    table: 'Table',
    code: 'Code',
    example: 'Example',
    tip: 'Tip',
    question: 'Question',
    announcement: 'Announcement', // with its kind and day: announcementLabel()
  };

  // How fast the pen writes, and how long one note may take at most.
  const MS_PER_CHAR = 30;
  const WORD_MIN = 70;
  const WORD_MAX = 420;
  const WORD_GAP = 26;
  const STROKE_MS_PER_PX = 1.6;
  const STROKE_MIN = 110;
  const STROKE_MAX = 800;
  const BUDGET = { section: 1300, text: 4200, diagram: 6500, chart: 4500, table: 4500, code: 4000 };

  const reducedMotion = matchMedia('(prefers-reduced-motion: reduce)');
  // Rewrite's "Turn into" choices: [label, note type].
  // Rewrite's "Turn into" chips: the label, the note type, and (if the type
  // alone doesn't say it) what the AI is asked for.
  const TURN_INTO = [
    ['Bullets', 'summary', 'Turn it into short bullet points: a summary note (type="summary") whose text is a <ul> list, keeping what it says.'],
    ['Steps', 'steps'],
    ['Diagram', 'diagram'],
    ['Table', 'table'],
    ['Formula', 'equation'],
    ['Chart', 'chart'],
  ];
  const ASK_CHIPS = [
    ['Explain simply'],
    ['Give an example'],
    ['Why does it matter?'],
    ['Quiz me', 'Quiz me on this note: 2–3 practice questions, with the answers at the end.'],
  ];
  const PLACEHOLDER = '…'; // the text a new note of your own starts with
  const oneLine = (text) => String(text ?? '').replace(/\s+/g, ' ').trim();
  const clip = (text, max) => (text.length > max ? `${text.slice(0, max - 1).trimEnd()}…` : text);
  const clamp = (n, lo, hi) => Math.max(lo, Math.min(hi, n));

  function h(tag, className, text) {
    const el = document.createElement(tag);
    if (className) el.className = className;
    if (text !== undefined) el.textContent = text;
    return el;
  }

  function svg(tag, attrs = {}) {
    const el = document.createElementNS(SVG_NS, tag);
    for (const [k, v] of Object.entries(attrs)) el.setAttribute(k, v);
    return el;
  }

  // ---------------------------------------------------------------------------
  // Reading a note. The model's markup is parsed by the browser into an inert
  // document, and only known tags with no attributes are kept, so nothing it
  // writes can run, load anything or style the page.

  const BODY_TAGS = {
    P: 'p', UL: 'ul', OL: 'ol', LI: 'li', B: 'b', STRONG: 'b', I: 'i', EM: 'i', U: 'u', MARK: 'mark', CODE: 'code',
    M: 'm', EQ: 'eq', BR: 'br', TABLE: 'table', THEAD: 'thead', TBODY: 'tbody', TR: 'tr', TH: 'th', TD: 'td',
    SUB: 'sub', SUP: 'sup',
  };
  const BLOCKISH = new Set(['DIV', 'SECTION', 'ARTICLE', 'H1', 'H2', 'H3', 'H4', 'H5', 'H6', 'BLOCKQUOTE', 'HEADER', 'FOOTER', 'DL', 'DT', 'DD']);
  const DROP = new Set([
    'SCRIPT', 'STYLE', 'IFRAME', 'OBJECT', 'EMBED', 'SVG', 'MATH', 'TEMPLATE', 'NOSCRIPT', 'TEXTAREA', 'SELECT',
    'BUTTON', 'INPUT', 'IMG', 'VIDEO', 'AUDIO', 'CANVAS', 'LINK', 'META', 'NODE', 'EDGE', 'POINT', 'TITLE', 'HEAD', 'SAID',
  ]);
  const SHAPES = ['box', 'round', 'diamond', 'circle'];
  const CHART_KINDS = ['bar', 'line', 'pie'];
  // A drawing (DRAWING_TYPES) can take the place of one of these (redrawNote).
  const DRAWING_TYPES = ['diagram', 'table', 'chart'];
  const REDRAWABLE = ['summary', 'definition', 'example'];

  // Copies `from`'s children into `to`, keeping only what notes may contain.
  // Rendered formulas (data-tex) go back to their LaTeX.
  function cleanInto(from, to) {
    for (const child of [...from.childNodes]) {
      if (child.nodeType === Node.TEXT_NODE) {
        to.append(child.textContent.replace(/\u00a0/g, ' '));
        continue;
      }
      if (child.nodeType !== Node.ELEMENT_NODE) continue;
      if (child.dataset?.tex !== undefined) {
        const tag = child.classList.contains('mx-display') ? 'eq' : 'm';
        to.append(Object.assign(document.createElement(tag), { textContent: child.dataset.tex }));
        continue;
      }
      if (child.dataset?.deco !== undefined) continue; // bullets, numbers and other drawn marks
      const name = child.tagName.toUpperCase();
      if (DROP.has(name)) continue;
      const tag = BODY_TAGS[name];
      if (!tag) {
        // (Display formulas count as blocks; inline ones, like plain words, don't.)
        if (BLOCKISH.has(name) && child.querySelector('table, ul, ol, p, eq, pre, div, .mx-display')) {
          // A wrapper around blocks (a table's frame, say): just its contents.
          cleanInto(child, to);
        } else if (BLOCKISH.has(name)) {
          const p = document.createElement('p');
          cleanInto(child, p);
          if (oneLine(p.textContent)) to.append(p);
        } else {
          cleanInto(child, to);
        }
        continue;
      }
      const el = document.createElement(tag);
      if (tag === 'td' || tag === 'th') {
        for (const a of ['colspan', 'rowspan']) {
          const n = parseInt(child.getAttribute(a), 10);
          if (n > 1 && n <= 12) el.setAttribute(a, String(n));
        }
      }
      if (tag === 'm' || tag === 'eq') el.textContent = child.textContent;
      else cleanInto(child, el);
      to.append(el);
    }
    return to;
  }

  // A note's data: { type, title, html, diagram, chart, code, announce }. `html`
  // is the cleaned body (text, lists, formulas, tables, a caption). An
  // announcement's `announce` is { kind, date, was, said, at }: exam, quiz or
  // project; its day and the day it was before it moved ("YYYY-MM-DD" or '');
  // what the instructor said, [{ at: seconds, text }] (the app quotes the
  // transcript; see Board.quoteOf); and `at`, the model's pointer to where it
  // was said ("31:05"), used once when the note comes in. An arrow to a box
  // the diagram doesn't name gets a box of that name, and arrow labels are cut
  // to fit, unless it's an `addition` to a diagram: that may name boxes already
  // there, and mergeDiagram decides what fits on an arrow.
  function parseNote(markup, { addition = false } = {}) {
    const doc = new DOMParser().parseFromString(`<body>${Core.prepareMarkup(markup)}</body>`, 'text/html');
    const noteEl = doc.querySelector('note') || doc.body;
    const type = Core.NOTE_TYPES.includes(noteEl.getAttribute?.('type')) ? noteEl.getAttribute('type') : 'summary';
    const data = { type, title: clip(oneLine(noteEl.getAttribute?.('title') || ''), 90), html: '' };
    if (type === 'diagram') {
      const nodes = [];
      const seen = new Set();
      [...noteEl.querySelectorAll('node')].forEach((n, i) => {
        let id = oneLine(n.getAttribute('id')) || `n${i + 1}`;
        while (seen.has(id)) id += "'";
        seen.add(id);
        const shape = SHAPES.includes(n.getAttribute('shape')) ? n.getAttribute('shape') : 'box';
        nodes.push({ id, label: clip(plainLabel(n) || oneLine(n.getAttribute('label')) || id, 80), shape });
      });
      const edges = [...noteEl.querySelectorAll('edge')].map((e) => ({
        from: oneLine(e.getAttribute('from')),
        to: oneLine(e.getAttribute('to')),
        label: addition ? oneLine(e.getAttribute('label') || e.textContent) : clip(oneLine(e.getAttribute('label') || e.textContent), Core.MAX_EDGE_LABEL),
      }));
      for (const edge of addition ? [] : edges) {
        for (const id of [edge.from, edge.to]) {
          if (id && !seen.has(id)) {
            seen.add(id);
            nodes.push({ id, label: id, shape: 'box' });
          }
        }
      }
      data.diagram = {
        direction: noteEl.getAttribute('direction') === 'right' ? 'right' : 'down',
        nodes: nodes.slice(0, Core.MAX_NODES),
        edges: edges.filter((e) => e.from && e.to).slice(0, Core.MAX_EDGES),
      };
    }
    if (type === 'chart') {
      const points = [...noteEl.querySelectorAll('point')]
        .map((p) => ({ label: clip(oneLine(p.getAttribute('label') || p.textContent), 30), value: parseFloat(String(p.getAttribute('value')).replace(/[^0-9.eE+-]/g, '')) }))
        .filter((p) => Number.isFinite(p.value))
        .slice(0, 16);
      data.chart = {
        kind: CHART_KINDS.includes(noteEl.getAttribute('kind')) ? noteEl.getAttribute('kind') : 'bar',
        x: clip(oneLine(noteEl.getAttribute('x')), 40),
        y: clip(oneLine(noteEl.getAttribute('y')), 40),
        points,
      };
    }
    if (type === 'code') {
      const pre = noteEl.querySelector('pre');
      data.code = {
        lang: clip(oneLine(noteEl.getAttribute('lang')), 20),
        text: (pre ? pre.textContent : noteEl.textContent).replace(/^\n+/, '').replace(/\s+$/, '').replace(/\t/g, '    ').slice(0, 4000),
      };
    }
    if (type === 'announcement') {
      const kind = oneLine(noteEl.getAttribute('kind')).toLowerCase();
      const date = Core.parseDay(noteEl.getAttribute('date'));
      const was = Core.parseDay(noteEl.getAttribute('was'));
      data.announce = {
        kind: Core.ANNOUNCEMENT_KINDS.includes(kind) ? kind : guessKind(`${kind} ${data.title}`),
        date,
        was: date && was !== date ? was : '',
        said: [...noteEl.querySelectorAll('said')]
          .map((q) => ({ at: Number(q.getAttribute('at')), text: clip(oneLine(q.textContent), 400) }))
          .filter((q) => Number.isFinite(q.at) && q.at >= 0 && q.text)
          .slice(-MAX_SAID),
      };
      const at = oneLine(noteEl.getAttribute('at'));
      if (at) data.announce.at = at;
    }
    for (const el of noteEl.querySelectorAll('node, edge, point, pre, said')) el.remove();
    const body = cleanInto(noteEl, document.createElement('div'));
    // Loose text at the top level becomes a paragraph.
    tidyBlocks(body);
    data.html = body.innerHTML;
    return data;
  }

  // An announcement whose kind the model didn't give (or gave as "homework").
  const guessKind = (text) => (/\bquiz/i.test(text) ? 'quiz' : /\b(exam|midterm|final|test)/i.test(text) ? 'exam' : 'project');
  const MAX_SAID = 4; // quotes kept on an announcement, the newest

  // The small label above an announcement's title: "Quiz", "Project · due",
  // "Quiz · moved", "Exam · no date yet".
  function announcementLabel(a) {
    const base = { exam: 'Exam', quiz: 'Quiz', project: 'Project' }[a.kind] || 'Announcement';
    if (a.was) return `${base} · moved`;
    if (!a.date) return `${base} · no date yet`;
    return a.kind === 'project' ? `${base} · due` : base;
  }

  // A box's label as plain text, with a formula in it written out (p ≤ α, not p \le \alpha).
  function plainLabel(el) {
    const copy = el.cloneNode(true);
    for (const m of copy.querySelectorAll('m, eq')) m.replaceWith(Core.texToText(Core.parseTex(m.textContent)));
    return oneLine(copy.textContent);
  }

  const INLINE = new Set(['B', 'I', 'U', 'MARK', 'CODE', 'M', 'BR', 'SUB', 'SUP']);
  function tidyBlocks(body) {
    let p = null;
    for (const child of [...body.childNodes]) {
      const inline = child.nodeType === Node.TEXT_NODE || INLINE.has(child.tagName);
      if (inline) {
        if (child.nodeType === Node.TEXT_NODE && !child.textContent.trim() && !p) {
          child.remove();
          continue;
        }
        if (!p) {
          p = document.createElement('p');
          body.insertBefore(p, child);
        }
        p.append(child);
      } else {
        p = null;
        if (child.tagName === 'LI') {
          const ul = document.createElement('ul');
          body.insertBefore(ul, child);
          ul.append(child);
        }
      }
    }
    for (const el of body.querySelectorAll('p, li')) if (!oneLine(el.textContent) && !el.querySelector('m, eq')) el.remove();
  }

  const escapeAttr = (text) => String(text).replace(/&/g, '&amp;').replace(/"/g, '&quot;').replace(/</g, '&lt;');

  // Back to the model's markup, for saving and for prompts (asking for changes).
  // An announcement's quotes are the app's, so a prompt leaves them out (`said`).
  function toMarkup(data, { said = true } = {}) {
    const attrs = [`type="${data.type}"`, `title="${escapeAttr(data.title)}"`];
    let inner = '';
    if (data.announce) {
      const a = data.announce;
      attrs.push(`kind="${a.kind}"`);
      if (a.date) attrs.push(`date="${a.date}"`);
      if (a.was) attrs.push(`was="${a.was}"`);
      if (said) inner += a.said.map((q) => `<said at="${q.at}">${Core.escapeText(q.text)}</said>`).join('');
    }
    if (data.diagram) {
      attrs.push(`direction="${data.diagram.direction}"`);
      inner += data.diagram.nodes.map((n) => `<node id="${escapeAttr(n.id)}" shape="${n.shape}">${Core.escapeText(n.label)}</node>`).join('');
      inner += data.diagram.edges.map((e) => `<edge from="${escapeAttr(e.from)}" to="${escapeAttr(e.to)}"${e.label ? ` label="${escapeAttr(e.label)}"` : ''}/>`).join('');
    }
    if (data.chart) {
      attrs.push(`kind="${data.chart.kind}"`);
      if (data.chart.x) attrs.push(`x="${escapeAttr(data.chart.x)}"`);
      if (data.chart.y) attrs.push(`y="${escapeAttr(data.chart.y)}"`);
      inner += data.chart.points.map((p) => `<point label="${escapeAttr(p.label)}" value="${p.value}"/>`).join('');
    }
    if (data.code) {
      if (data.code.lang) attrs.push(`lang="${escapeAttr(data.code.lang)}"`);
      inner += `<pre>${Core.escapeText(data.code.text)}</pre>`;
    }
    inner += data.html;
    return `<note ${attrs.join(' ')}>${inner}</note>`;
  }

  // What a note says, in one line, for the outline the model gets. A diagram's
  // boxes come with their ids and a table's rows with their columns, so the
  // model can add to them.
  function gist(data) {
    const parts = [];
    if (data.announce) parts.push(`${data.announce.kind}, ${data.announce.date || 'no date'}:`);
    if (data.diagram) parts.push(Core.describeDiagram(data.diagram));
    if (data.chart) parts.push(data.chart.points.map((p) => `${p.label} ${p.value}`).join(', '));
    if (data.code) parts.push(data.code.text.split('\n').slice(0, 3).join(' / '));
    const t = document.createElement('template');
    t.innerHTML = data.html;
    for (const li of t.content.querySelectorAll('li')) {
      li.prepend('• ');
      li.append(' ');
    }
    for (const m of t.content.querySelectorAll('m, eq')) m.textContent = ` ${m.textContent} `;
    for (const tr of t.content.querySelectorAll('tr')) tr.replaceWith(` ${[...tr.children].map((cell) => oneLine(cell.textContent)).join(' | ')} / `);
    for (const p of t.content.querySelectorAll('p')) p.append(' ');
    parts.push(t.content.textContent);
    return oneLine(parts.join(' '));
  }
  const labelOf = (data, id) => data.diagram.nodes.find((n) => n.id === id)?.label || id;

  // A note's line in "Notes so far" when it's shown whole (describeOutline).
  const outlineLine = (note) => {
    const said = gist(note.data);
    return `  [${note.id}] ${note.data.type} "${oneLine(note.data.title)}"${said ? `: ${said}` : ''}`;
  };

  // Two titles about the same thing: they share a word other than a common one.
  // Words are the same when equal, or when one is the other plus up to 3 letters
  // ("test", "tests", "testing"; not "collection" and "collecting"); a short
  // word such as GC or TDD counts when it's equal. Common words, and words any
  // drawing's title may have ("types", "stages", "comparison"), don't count.
  const COMMON_WORDS = [
    'a', 'an', 'the', 'of', 'in', 'on', 'to', 'for', 'by', 'and', 'or', 'vs', 'v', 'is', 'it', 'as', 'at', 'be', 'its', 'how', 'why', 'what', 'when',
    'with', 'from', 'that', 'this', 'does', 'into', 'their', 'about', 'after', 'before', 'over', 'under', 'versus', 'using', 'more', 'some',
    'type', 'kind', 'stage', 'step', 'part', 'process', 'comparison', 'compared', 'overview', 'example', 'way', 'main', 'key', 'basic',
  ];
  const sameWord = (a, b) => {
    const [short, long] = a.length <= b.length ? [a, b] : [b, a];
    return short === long || (short.length >= 3 && long.startsWith(short) && long.length - short.length <= 3);
  };
  const titleWords = (title) =>
    (oneLine(title).toLowerCase().match(/[\p{L}\p{N}]+/gu) || []).filter((w) => !COMMON_WORDS.some((c) => w === c || w === `${c}s` || w === `${c}es`));
  function sameTopic(a, b) {
    const words = titleWords(a);
    return titleWords(b).some((w) => words.some((x) => sameWord(w, x)));
  }

  // A note as plain text, for copying: one line per bullet, formulas written
  // out, tables as rows.
  function plainText(data) {
    const lines = [];
    if (data.announce) {
      // "! Quiz: garbage collection (Quiz, Mon, Dec 14, was Fri, Dec 11)"
      const a = data.announce;
      const kind = { exam: 'Exam', quiz: 'Quiz', project: 'Project' }[a.kind];
      const when = a.date ? `${a.kind === 'project' ? 'due ' : ''}${Core.formatDay(a.date)}${a.was ? `, was ${Core.formatDay(a.was)}` : ''}` : 'no date yet';
      lines.push(`! ${data.title || kind} (${kind}, ${when})`);
    } else if (data.title) lines.push(data.type === 'tip' ? `! ${data.title}` : data.type === 'example' ? `Example: ${data.title}` : data.title);
    if (data.diagram) {
      for (const e of data.diagram.edges) lines.push(`${labelOf(data, e.from)} → ${labelOf(data, e.to)}${e.label ? ` (${e.label})` : ''}`);
      if (!data.diagram.edges.length) lines.push(data.diagram.nodes.map((n) => n.label).join(', '));
    }
    if (data.chart) for (const p of data.chart.points) lines.push(`${p.label}: ${p.value}`);
    if (data.code) lines.push(data.code.text);
    const t = document.createElement('template');
    t.innerHTML = data.html;
    const inline = (node) => {
      let out = '';
      for (const child of node.childNodes) {
        if (child.nodeType === Node.TEXT_NODE) out += child.textContent;
        else if (child.tagName === 'M' || child.tagName === 'EQ') out += Core.texToText(Core.parseTex(child.textContent)).replace(/\s+/g, ' ').trim();
        else if (child.tagName === 'BR') out += ' ';
        else if (child.tagName !== 'UL' && child.tagName !== 'OL') out += inline(child);
      }
      return oneLine(out);
    };
    const walk = (node, depth) => {
      for (const child of node.childNodes) {
        if (child.nodeType === Node.TEXT_NODE) {
          if (child.textContent.trim()) lines.push(oneLine(child.textContent));
        } else if (child.tagName === 'UL' || child.tagName === 'OL') {
          [...child.children].forEach((li, i) => {
            lines.push(`${'  '.repeat(depth)}${child.tagName === 'OL' ? `${i + 1}.` : '•'} ${inline(li)}`);
            walk({ childNodes: [...li.children].filter((c) => c.tagName === 'UL' || c.tagName === 'OL') }, depth + 1);
          });
        } else if (child.tagName === 'TABLE') {
          for (const tr of child.querySelectorAll('tr')) lines.push([...tr.children].map(inline).join(' | '));
        } else if (child.tagName === 'EQ') {
          lines.push(`  ${inline({ childNodes: [child] })}`);
        } else {
          const text = inline(child);
          if (text) lines.push(text);
        }
      }
    };
    walk(t.content, 0);
    for (const q of data.announce?.said || []) lines.push(`${Core.formatTime(q.at)} “${q.text}”`);
    return lines.join('\n');
  }

  // ---------------------------------------------------------------------------
  // Turning a note into handwriting. Every word is its own span (.w) so the pen
  // can write it; everything drawn (bullets, boxes, lines) goes into `ops` in
  // the order the pen should draw it.

  class Drawing {
    constructor(seed) {
      this.ops = [];
      this.after = []; // run once the note is on the page and laid out
      this.rand = Core.createRandom(seed);
    }

    // Adds `text` to `parent` as word spans.
    words(parent, text, { className = 'w' } = {}) {
      for (const part of String(text).split(/(\s+)/)) {
        if (!part) continue;
        if (/^\s+$/.test(part)) {
          parent.append(' ');
          continue;
        }
        const span = h('span', className, part);
        parent.append(span);
        this.ops.push({ kind: 'wipe', el: span, chars: part.length });
      }
    }

    // A mark drawn as one stroke (a bullet, an underline), as an SVG in the flow.
    mark(parent, className, path, w, h2) {
      const s = svg('svg', { class: className, width: w, height: h2, viewBox: `0 0 ${w} ${h2}`, 'aria-hidden': 'true' });
      s.dataset.deco = '';
      const p = svg('path', { d: path });
      s.append(p);
      parent.append(s);
      this.ops.push({ kind: 'stroke', el: p });
      return s;
    }
  }

  // Inline content (text, bold, highlights, formulas) from cleaned DOM.
  function drawInline(from, to, d) {
    for (const child of from.childNodes) {
      if (child.nodeType === Node.TEXT_NODE) {
        d.words(to, child.textContent);
        continue;
      }
      const tag = child.tagName;
      if (tag === 'M') {
        to.append(drawMath(child.textContent, false, d));
        continue;
      }
      if (tag === 'EQ') {
        to.append(drawMath(child.textContent, true, d));
        continue;
      }
      if (tag === 'BR') {
        to.append(document.createElement('br'));
        continue;
      }
      const el = document.createElement(tag.toLowerCase());
      to.append(el);
      if (tag === 'MARK') {
        // The highlighter goes over the words after they're written.
        const before = d.ops.length;
        drawInline(child, el, d);
        el.classList.add('marker');
        d.ops.splice(d.ops.length, 0, { kind: 'marker', el, chars: Math.max(4, d.ops.length - before) });
        continue;
      }
      drawInline(child, el, d);
    }
  }

  // Block content: paragraphs, lists, formulas, tables.
  function drawBlocks(html, to, d) {
    const t = document.createElement('template');
    t.innerHTML = html;
    for (const child of t.content.childNodes) {
      if (child.nodeType === Node.TEXT_NODE) {
        if (child.textContent.trim()) {
          const p = h('p');
          d.words(p, child.textContent);
          to.append(p);
        }
        continue;
      }
      const tag = child.tagName;
      if (tag === 'UL' || tag === 'OL') to.append(drawList(child, tag === 'OL', d));
      else if (tag === 'EQ') to.append(drawMath(child.textContent, true, d));
      else if (tag === 'TABLE') to.append(drawTable(child, d));
      else {
        const p = h('p');
        drawInline(child.tagName === 'P' ? child : wrapIn(child), p, d);
        to.append(p);
      }
    }
  }

  const wrapIn = (node) => {
    const span = document.createElement('span');
    span.append(node.cloneNode(true));
    return span;
  };

  function drawList(list, numbered, d, start = 1) {
    const out = h(numbered ? 'ol' : 'ul', 'hand-list');
    let n = start;
    for (const li of list.children) {
      if (li.tagName !== 'LI') continue;
      out.append(drawItem(li, numbered ? n++ : null, d));
    }
    return out;
  }

  function drawItem(li, number, d) {
    const item = h('li');
    if (number === null) {
      // A short dash-like stroke for a bullet.
      const r = d.rand;
      const y = 7 + (r() - 0.5) * 1.5;
      d.mark(item, 'bullet', Core.roughLine(r, 2, y, 9 + r() * 2, y - 0.6 + r(), { wobble: 0.6 }), 14, 14);
    } else {
      const num = h('span', 'num');
      num.dataset.deco = '';
      d.words(num, `${number}.`, { className: 'w num-w' });
      item.append(num);
    }
    const text = h('span', 'li-text');
    // Nested lists inside an item.
    const inline = document.createElement('span');
    const nested = [];
    for (const child of li.childNodes) {
      if (child.nodeType === Node.ELEMENT_NODE && (child.tagName === 'UL' || child.tagName === 'OL')) nested.push(child);
      else inline.append(child.cloneNode(true));
    }
    drawInline(inline, text, d);
    item.append(text);
    for (const sub of nested) item.append(drawList(sub, sub.tagName === 'OL', d));
    return item;
  }

  // A table, with its grid drawn by hand once the cells are laid out.
  const MAX_ROWS = 20;
  const MAX_CELLS = 8; // in a row
  function drawTable(table, d) {
    const wrap = h('div', 'hand-table');
    const out = h('table');
    wrap.append(out);
    const rows = [...table.querySelectorAll('tr')].slice(0, MAX_ROWS);
    const gridAt = d.ops.length; // the grid is drawn before the cells are written
    for (const tr of rows) {
      const row = h('tr');
      for (const cell of [...tr.children].slice(0, MAX_CELLS)) {
        if (cell.tagName !== 'TD' && cell.tagName !== 'TH') continue;
        const c = h(cell.tagName.toLowerCase());
        for (const a of ['colspan', 'rowspan']) if (cell.getAttribute(a)) c.setAttribute(a, cell.getAttribute(a));
        drawInline(cell, c, d);
        row.append(c);
      }
      out.append(row);
    }
    d.after.push(() => {
      const s = svg('svg', { class: 'grid', 'aria-hidden': 'true' });
      s.dataset.deco = '';
      const box = out.getBoundingClientRect();
      const zoom = box.width / Math.max(1, out.offsetWidth) || 1;
      const W = out.offsetWidth;
      const H = out.offsetHeight;
      s.setAttribute('width', W + 8);
      s.setAttribute('height', H + 8);
      s.setAttribute('viewBox', `-4 -4 ${W + 8} ${H + 8}`);
      const strokes = [];
      const r = d.rand;
      const rowsEls = [...out.rows];
      // A line under each row but the last, and between columns of the first row.
      rowsEls.forEach((rowEl, i) => {
        if (i === rowsEls.length - 1) return;
        const y = (rowEl.getBoundingClientRect().bottom - box.top) / zoom;
        strokes.push(svg('path', { d: Core.roughLine(r, 0, y, W, y), class: i === 0 ? 'strong' : '' }));
      });
      const first = rowsEls[0];
      if (first) {
        [...first.cells].slice(0, -1).forEach((cell) => {
          const x = (cell.getBoundingClientRect().right - box.left) / zoom;
          strokes.push(svg('path', { d: Core.roughLine(r, x, 0, x, H) }));
        });
      }
      strokes.push(svg('path', { d: Core.roughRect(r, 0, 0, W, H), class: 'strong' }));
      s.append(...strokes);
      wrap.append(s);
      d.ops.splice(gridAt, 0, ...strokes.map((el) => ({ kind: 'stroke', el })));
    });
    return wrap;
  }

  // A formula, from LaTeX. `display` puts it on its own line.
  function drawMath(tex, display, d) {
    const el = h('span', display ? 'mx mx-display' : 'mx');
    el.dataset.tex = tex;
    let ast;
    try {
      ast = Core.parseTex(tex);
    } catch {
      ast = { t: 'row', items: [{ t: 'sym', v: tex, kind: 'text' }] };
    }
    el.append(drawTex(ast, d));
    return el;
  }

  const ACCENT_MARKS = { bar: '‾', hat: '^', vec: '→', dot: '˙', ddot: '¨', tilde: '~', under: '_' };

  function drawTex(node, d) {
    switch (node.t) {
      case 'row': {
        const span = h('span', 'mx-row');
        for (const item of node.items) span.append(drawTex(item, d));
        return span;
      }
      case 'sym': {
        const span = h('span', `w mx-${node.kind}`, node.v);
        d.ops.push({ kind: 'wipe', el: span, chars: node.v.length });
        return span;
      }
      case 'space': {
        const span = h('span', 'mx-space');
        span.style.width = `${node.w}em`;
        return span;
      }
      case 'br':
        return h('span', 'mx-br');
      case 'frac': {
        const span = h('span', 'mx-frac');
        const num = h('span', 'mx-num-part');
        num.append(drawTex(node.num, d));
        span.append(num);
        if (!node.noBar) {
          const bar = h('span', 'w mx-bar');
          d.ops.push({ kind: 'wipe', el: bar, chars: 3 });
          span.append(bar);
        }
        const den = h('span', 'mx-den-part');
        den.append(drawTex(node.den, d));
        span.append(den);
        return span;
      }
      case 'scripts': {
        const span = h('span', 'mx-scripts');
        span.append(drawTex(node.base, d));
        const stack = h('span', node.sup && node.sub ? 'mx-both' : node.sup ? 'mx-sup' : 'mx-sub');
        if (node.sup) {
          const sup = h('span', 'mx-sup-part');
          sup.append(drawTex(node.sup, d));
          stack.append(sup);
        }
        if (node.sub) {
          const sub = h('span', 'mx-sub-part');
          sub.append(drawTex(node.sub, d));
          stack.append(sub);
        }
        span.append(stack);
        return span;
      }
      case 'big':
      case 'limits': {
        const span = h('span', node.t === 'big' ? 'mx-big' : 'mx-big mx-lim');
        if (node.sup) {
          const up = h('span', 'mx-limit');
          up.append(drawTex(node.sup, d));
          span.append(up);
        }
        const op = h('span', `w ${node.t === 'big' ? 'mx-bigop' : 'mx-fn'}`, node.v);
        d.ops.push({ kind: 'wipe', el: op, chars: 2 });
        span.append(op);
        if (node.sub) {
          const down = h('span', 'mx-limit');
          down.append(drawTex(node.sub, d));
          span.append(down);
        }
        return span;
      }
      case 'sqrt': {
        const span = h('span', 'mx-sqrt');
        if (node.index) {
          const index = h('span', 'mx-index');
          index.append(drawTex(node.index, d));
          span.append(index);
        }
        const radical = h('span', 'w mx-radical', '√');
        d.ops.push({ kind: 'wipe', el: radical, chars: 1 });
        const body = h('span', 'mx-sqrt-body');
        const line = h('span', 'w mx-vinculum');
        d.ops.push({ kind: 'wipe', el: line, chars: 3 });
        body.append(line, drawTex(node.body, d));
        span.append(radical, body);
        return span;
      }
      case 'accent': {
        const span = h('span', `mx-accent mx-accent-${node.kind}`);
        const body = drawTex(node.body, d);
        const mark = h('span', 'w mx-accent-mark', ACCENT_MARKS[node.kind] || '');
        d.ops.push({ kind: 'wipe', el: mark, chars: 1 });
        span.append(body, mark);
        return span;
      }
      case 'fence': {
        const span = h('span', 'mx-fence');
        const open = h('span', 'w mx-delim', node.open);
        d.ops.push({ kind: 'wipe', el: open, chars: 1 });
        const body = drawTex(node.body, d);
        const close = h('span', 'w mx-delim', node.close);
        d.ops.push({ kind: 'wipe', el: close, chars: 1 });
        span.append(open, body, close);
        d.after.push(() => stretchDelimiters(span, body, [open, close]));
        return span;
      }
      case 'matrix': {
        const span = h('span', 'mx-fence');
        const open = h('span', 'w mx-delim', node.open);
        if (node.open) d.ops.push({ kind: 'wipe', el: open, chars: 1 });
        const grid = h('span', `mx-matrix${node.align === 'left' ? ' mx-left' : ''}`);
        const columns = Math.max(1, ...node.rows.map((r) => r.length));
        grid.style.gridTemplateColumns = `repeat(${columns}, auto)`;
        for (const r of node.rows) {
          for (let c = 0; c < columns; c++) {
            const cell = h('span', 'mx-cell');
            if (r[c]) cell.append(drawTex(r[c], d));
            grid.append(cell);
          }
        }
        const close = h('span', 'w mx-delim', node.close);
        if (node.close) d.ops.push({ kind: 'wipe', el: close, chars: 1 });
        span.append(open, grid, close);
        d.after.push(() => stretchDelimiters(span, grid, [open, close]));
        return span;
      }
      default:
        return h('span');
    }
  }

  // Tall brackets around tall content: scaled to its height.
  function stretchDelimiters(span, body, delims) {
    const height = body.offsetHeight;
    for (const delim of delims) {
      if (!delim.textContent) continue;
      const own = delim.offsetHeight || 1;
      const scale = height / own;
      if (scale > 1.25) {
        delim.style.transform = `scaleY(${Math.min(scale, 6).toFixed(2)})`;
        delim.classList.add('stretched');
      }
    }
  }

  // --- Diagrams ---------------------------------------------------------------

  let measurer = null;
  function measureText(text, size = LABEL_SIZE) {
    measurer ??= document.createElement('canvas').getContext('2d');
    measurer.font = `${size}px ${noteFamily()}`;
    return measurer.measureText(text).width;
  }

  // Lays out and draws a diagram. Labels are HTML on top of the SVG so the pen
  // writes them like any other words.
  function drawDiagram(data, d) {
    const { nodes, edges, direction } = data.diagram;
    const box = h('div', 'diagram');
    const sized = nodes.map((n) => {
      const lines = Core.wrapText(n.label, n.shape === 'circle' ? 70 : LABEL_MAX, (t) => measureText(t));
      const textW = Math.max(16, ...lines.map((l) => measureText(l)));
      const textH = lines.length * LABEL_LINE;
      let w = textW + 26;
      let hh = textH + 16;
      if (n.shape === 'diamond') {
        w = textW * 1.45 + 30;
        hh = textH * 1.5 + 26;
      } else if (n.shape === 'circle') {
        w = hh = Math.max(textW + 18, textH + 14, 40);
      } else if (n.shape === 'round') {
        w = textW + 36;
      }
      return { ...n, lines, w, h: hh };
    });
    // Arrow labels need room between the rows (or columns) they sit between.
    // (The layout keeps the first of two arrows between the same boxes.)
    const edgeLabels = new Map();
    for (const e of edges) {
      const key = `${e.from}\u0000${e.to}`;
      if (!edgeLabels.has(key)) edgeLabels.set(key, e.label ? edgeLabel(e.label) : null);
    }
    const labelOf = (e) => edgeLabels.get(`${e.from}\u0000${e.to}`);
    const labels = [...edgeLabels.values()].filter(Boolean);
    const labelW = Math.max(0, ...labels.map((l) => l.w));
    const labelH = Math.max(0, ...labels.map((l) => l.h));
    const lay = (dir, more = 0) =>
      Core.layoutGraph({
        nodes: sized,
        edges,
        direction: dir,
        layerGap: (dir === 'right' ? Math.max(46, labelW + 18) : labelW ? Math.max(54, labelH + 30) : 46) + more * (dir === 'right' ? 30 : 40),
        nodeGap: 30 + more * 16,
      });
    // Too wide for the page: the other way round, if that fits better. One a
    // little wider than maxWidth (drawNote shrinks it a few percent) keeps the
    // direction the model asked for.
    const PAD = 14;
    const maxWidth = WIDE_W - NOTE_PAD * 2 - PAD * 2;
    const fit = (l) => Math.min(1, maxWidth / Math.max(1, l.width)) * (l.height > 900 ? 900 / l.height : 1);
    let dir = direction;
    let layout = lay(dir);
    if (layout.width > WIDE_W - 30) {
      const other = lay(direction === 'right' ? 'down' : 'right');
      if (fit(other) > fit(layout)) {
        layout = other;
        dir = direction === 'right' ? 'down' : 'right';
      }
    }
    // Labels with nowhere clear to go: spread the boxes out, as long as the
    // drawing still fits as well as it did and doesn't grow much more than
    // the labels it makes room for (at most twice as big for each).
    if (labels.length) {
      const area = (l) => Math.max(1, l.width) * Math.max(1, l.height);
      const first = layout;
      const before = Core.crowdedLabels(layout, labelOf, maxWidth);
      let crowded = before;
      for (let more = 1; more <= 2 && crowded; more++) {
        const roomier = lay(dir, more);
        if (fit(roomier) < fit(layout)) break;
        const now = Core.crowdedLabels(roomier, labelOf, maxWidth);
        if (now < crowded && area(roomier) <= area(first) * 2 ** (before - now)) {
          layout = roomier;
          crowded = now;
        }
      }
    }
    const s = svg('svg', { class: 'ink-svg', 'aria-hidden': 'true' });
    s.dataset.deco = '';
    box.append(s);

    // Draw in reading order: from the first node down its arrows; each arrow
    // just before the node it points to.
    const byId = new Map(sized.map((n) => [n.id, n]));
    const order = [];
    const seen = new Set();
    const queue = [];
    const starts = sized.filter((n) => !edges.some((e) => e.to === n.id && e.from !== n.id));
    for (const start of (starts.length ? starts : sized.slice(0, 1))) queue.push(start.id);
    while (queue.length || order.length < sized.length) {
      if (!queue.length) queue.push(sized.find((n) => !seen.has(n.id)).id);
      const id = queue.shift();
      if (seen.has(id)) continue;
      seen.add(id);
      order.push(id);
      for (const e of edges) if (e.from === id && !seen.has(e.to)) queue.push(e.to);
    }
    const drawnEdges = new Set();
    const r = d.rand;
    // Placed once every stroke is known: where they go depends on all of them.
    const arrows = [];
    const boxLabels = [];

    const drawEdge = (edge) => {
      // data-edge and data-node tell which arrow or box a stroke belongs to.
      const index = edges.findIndex((x) => x.from === edge.from && x.to === edge.to);
      const g = svg('g', { class: 'edge', 'data-edge': index });
      const pts = edge.points;
      const line = Core.roughConnector(r, pts, { curved: edge.back || edge.self });
      const path = svg('path', { d: line });
      const tipFrom = pts.at(-2);
      const tip = pts.at(-1);
      const tipLines = Core.arrowHead(r, tipFrom, tip);
      const head = svg('path', { d: tipLines });
      g.append(path, head);
      s.append(g);
      d.ops.push({ kind: 'stroke', el: path }, { kind: 'stroke', el: head, fast: true });
      let label = null;
      if (edge.label) {
        label = h('div', 'diagram-edge-label');
        label.dataset.edge = String(index);
        labelOf(edge).lines.forEach((line, i) => {
          if (i) label.append(' ', document.createElement('br'));
          d.words(label, line);
        });
        box.append(label);
      }
      arrows.push({ edge, label, stroke: [...Core.pathPoints(line), ...Core.pathPoints(tipLines)] });
    };

    for (const id of order) {
      const n = byId.get(id);
      for (const edge of layout.edges) {
        if (edge.to === id && !edge.back && !edge.self && !drawnEdges.has(edge) && seen.has(edge.from) && order.indexOf(edge.from) < order.indexOf(id)) {
          drawnEdges.add(edge);
          drawEdge(edge);
        }
      }
      const b = layout.nodes.get(id);
      let outline;
      if (n.shape === 'diamond') outline = Core.roughDiamond(r, b.x, b.y, b.w, b.h);
      else if (n.shape === 'circle' || n.shape === 'round') outline = Core.roughEllipse(r, b.x + b.w / 2, b.y + b.h / 2, b.w / 2, b.h / 2);
      else outline = Core.roughRect(r, b.x, b.y, b.w, b.h, 6);
      const shape = svg('path', { d: outline, class: 'node', 'data-node': n.id });
      s.append(shape);
      d.ops.push({ kind: 'stroke', el: shape });
      const label = h('div', `diagram-label shape-${n.shape}`);
      label.dataset.node = n.id;
      label.style.width = `${b.w}px`;
      label.style.height = `${b.h}px`;
      const inner = h('span');
      n.lines.forEach((line, i) => {
        if (i) inner.append(document.createElement('br'));
        d.words(inner, line);
      });
      label.append(inner);
      box.append(label);
      boxLabels.push({ el: label, b });
    }
    for (const edge of layout.edges) if (!drawnEdges.has(edge)) drawEdge(edge);

    // Each arrow label beside its arrow, clear of the lines, boxes and other
    // labels; the drawing grows to fit one that sits outside it.
    const labeled = arrows.filter((a) => a.label);
    const spots = Core.placeEdgeLabels({
      labels: labeled.map((a) => ({ points: a.edge.points, outward: Boolean(a.edge.back || a.edge.self), ...labelOf(a.edge) })),
      strokes: labeled.map((a) => a.stroke),
      others: arrows.filter((a) => !a.label).map((a) => a.stroke),
      boxes: [...layout.nodes.values()],
      width: layout.width,
      height: layout.height,
      maxWidth,
    });
    const minX = Math.min(0, ...spots.map((p) => p.x));
    const minY = Math.min(0, ...spots.map((p) => p.y));
    const maxX = Math.max(layout.width, ...spots.map((p) => p.x + p.w));
    const maxY = Math.max(layout.height, ...spots.map((p) => p.y + p.h));
    const width = Math.ceil(maxX - minX + PAD * 2);
    const height = Math.ceil(maxY - minY + PAD * 2);
    const left = PAD - minX;
    const top = PAD - minY;
    s.setAttribute('width', width);
    s.setAttribute('height', height);
    s.setAttribute('viewBox', `${-left} ${-top} ${width} ${height}`);
    box.style.width = `${width}px`;
    box.style.height = `${height}px`;
    for (const { el, b } of boxLabels) {
      el.style.left = `${b.x + left}px`;
      el.style.top = `${b.y + top}px`;
    }
    labeled.forEach((a, i) => {
      const spot = spots[i];
      a.label.style.left = `${spot.x + left}px`;
      // The lines sit in the middle of the room the words were given.
      a.label.style.top = `${spot.y + top + (spot.h - labelOf(a.edge).lines.length * EDGE_LINE) / 2}px`;
    });
    return { el: box, width, height };
  }

  // An arrow label's lines (a long one on two, or three around a very long
  // word, so it fits beside an arrow) and
  // the room it takes: its words, its padding (.diagram-edge-label in
  // notes.css), and the full height of the font's letters.
  function edgeLabel(text) {
    const measure = (t) => measureText(t, EDGE_SIZE);
    const whole = measure(text);
    let lines = [oneLine(text)];
    // Two lines about as long as each other; a long word may make them uneven.
    for (let max = whole / 2 + 12; whole > EDGE_WRAP && max < whole; max += 12) {
      lines = Core.wrapText(text, max, measure);
      if (lines.length <= 2) break;
    }
    const m = measurer.measureText(text);
    const tall = Math.max(EDGE_LINE, Math.ceil((m.fontBoundingBoxAscent || 0) + (m.fontBoundingBoxDescent || 0)) || Math.ceil(EDGE_SIZE * 1.4));
    const w = Math.ceil(Math.max(...lines.map((line) => measureText(line, EDGE_SIZE)))) + 6 + 2;
    return { lines, w, h: (lines.length - 1) * EDGE_LINE + tall };
  }

  // --- Charts -----------------------------------------------------------------

  function niceMax(value) {
    if (value <= 0) return 1;
    const exp = Math.pow(10, Math.floor(Math.log10(value)));
    const n = value / exp;
    return (n <= 1 ? 1 : n <= 2 ? 2 : n <= 2.5 ? 2.5 : n <= 5 ? 5 : 10) * exp;
  }
  const formatValue = (v) => (Math.abs(v) >= 100 || Number.isInteger(v) ? String(Math.round(v * 100) / 100) : String(Math.round(v * 100) / 100));

  function drawChart(data, d) {
    const { kind, points, x: xTitle, y: yTitle } = data.chart;
    const box = h('div', 'chart');
    const r = d.rand;
    if (!points.length) return { el: box, width: 0, height: 0 };
    if (kind === 'pie') return drawPie(points, box, d);
    const W = clamp(points.length * 74 + 90, 320, WIDE_W);
    const left = 52;
    const top = 18;
    const right = 16;
    const plotW = W - left - right;
    const plotH = 186;
    // Room under the bars for the labels, however many lines they wrap to.
    const labelLines = Math.min(4, Math.max(1, ...points.map((p) => Math.ceil(measureText(p.label, CHART_LABEL_SIZE) / Math.max(24, plotW / points.length - 6)))));
    const bottom = 12 + labelLines * 17 + (xTitle ? 24 : 4);
    const H = top + plotH + bottom;
    const maxV = niceMax(Math.max(...points.map((p) => p.value), 0));
    const minV = Math.min(0, ...points.map((p) => p.value));
    const yOf = (v) => top + plotH - ((v - minV) / (maxV - minV || 1)) * plotH;
    const s = svg('svg', { class: 'ink-svg', width: W, height: H, viewBox: `0 0 ${W} ${H}`, 'aria-hidden': 'true' });
    s.dataset.deco = '';
    box.style.width = `${W}px`;
    box.style.height = `${H}px`;
    box.append(s);
    const axis = (path) => {
      const p = svg('path', { d: path, class: 'axis' });
      s.append(p);
      d.ops.push({ kind: 'stroke', el: p });
    };
    axis(Core.roughLine(r, left, top - 6, left, top + plotH + 2));
    axis(Core.roughLine(r, left - 2, yOf(0), left + plotW + 6, yOf(0)));
    axis(Core.arrowHead(r, { x: left, y: top + 20 }, { x: left, y: top - 8 }, 7));
    // A few values up the side.
    for (const v of [maxV / 2, maxV]) {
      const y = yOf(v);
      axis(Core.roughLine(r, left - 4, y, left + 4, y, { wobble: 0.3 }));
      const label = h('div', 'chart-tick');
      label.style.left = '0px';
      label.style.width = `${left - 8}px`;
      label.style.top = `${y - 12}px`;
      d.words(label, formatValue(v));
      box.append(label);
    }
    const step = plotW / points.length;
    const centers = points.map((_, i) => left + step * (i + 0.5));
    if (kind === 'line') {
      const pts = points.map((p, i) => ({ x: centers[i], y: yOf(p.value) }));
      const line = svg('path', { d: Core.roughConnector(r, pts, { curved: false }), class: 'series' });
      s.append(line);
      d.ops.push({ kind: 'stroke', el: line });
      for (const p of pts) {
        const dot = svg('path', { d: Core.roughEllipse(r, p.x, p.y, 3.5, 3.5), class: 'dot' });
        s.append(dot);
        d.ops.push({ kind: 'stroke', el: dot, fast: true });
      }
    } else {
      const barW = Math.min(46, step * 0.6);
      points.forEach((p, i) => {
        const x = centers[i] - barW / 2;
        const y = Math.min(yOf(p.value), yOf(0));
        const hh = Math.abs(yOf(p.value) - yOf(0));
        const outline = svg('path', { d: Core.roughRect(r, x, y, barW, Math.max(1, hh)), class: 'bar' });
        const shade = svg('path', { d: Core.hatch(r, x + 2, y + 2, barW - 4, Math.max(0, hh - 4), 7), class: 'hatch' });
        s.append(shade, outline);
        d.ops.push({ kind: 'stroke', el: outline }, { kind: 'stroke', el: shade, fast: true });
      });
    }
    points.forEach((p, i) => {
      const value = h('div', 'chart-value');
      value.dataset.point = String(i);
      value.style.left = `${centers[i] - 40}px`;
      value.style.top = `${yOf(p.value) - 26}px`;
      d.words(value, formatValue(p.value));
      const label = h('div', 'chart-label');
      label.dataset.point = String(i);
      label.style.left = `${centers[i] - step / 2}px`;
      label.style.width = `${step}px`;
      label.style.top = `${top + plotH + 6}px`;
      d.words(label, p.label);
      box.append(value, label);
    });
    if (yTitle) {
      const t = h('div', 'chart-axis-title chart-y-title');
      d.words(t, yTitle);
      box.append(t);
    }
    if (xTitle) {
      const t = h('div', 'chart-axis-title chart-x-title');
      t.style.top = `${H - 22}px`;
      d.words(t, xTitle);
      box.append(t);
    }
    return { el: box, width: W, height: H };
  }

  function drawPie(points, box, d) {
    const r = d.rand;
    const total = points.reduce((sum, p) => sum + Math.max(0, p.value), 0) || 1;
    const W = 440;
    // Tall enough for every line of the legend.
    const H = Math.max(260, 30 + points.length * 28);
    const cx = 130;
    const cy = 130;
    const R = 100;
    const s = svg('svg', { class: 'ink-svg', width: W, height: H, viewBox: `0 0 ${W} ${H}`, 'aria-hidden': 'true' });
    s.dataset.deco = '';
    box.style.width = `${W}px`;
    box.style.height = `${H}px`;
    box.append(s);
    const circle = svg('path', { d: Core.roughEllipse(r, cx, cy, R, R), class: 'axis' });
    s.append(circle);
    d.ops.push({ kind: 'stroke', el: circle });
    let angle = -Math.PI / 2;
    points.forEach((p, i) => {
      const share = Math.max(0, p.value) / total;
      const edge = svg('path', { d: Core.roughLine(r, cx, cy, cx + Math.cos(angle) * R, cy + Math.sin(angle) * R), class: 'axis' });
      s.append(edge);
      d.ops.push({ kind: 'stroke', el: edge, fast: true });
      const mid = angle + share * Math.PI;
      const label = h('div', 'chart-legend');
      label.style.left = `${cx + R + 30}px`;
      label.style.top = `${24 + i * 28}px`;
      const num = h('span', 'chart-legend-num');
      d.words(num, `${i + 1}`);
      label.append(num, ' ');
      d.words(label, `${p.label}: ${Math.round(share * 100)}%`);
      box.append(label);
      if (share > 0.04) {
        const tag = h('div', 'chart-pie-num');
        tag.style.left = `${cx + Math.cos(mid) * R * 0.62 - 10}px`;
        tag.style.top = `${cy + Math.sin(mid) * R * 0.62 - 13}px`;
        d.words(tag, `${i + 1}`);
        box.append(tag);
      }
      angle += share * Math.PI * 2;
    });
    return { el: box, width: W, height: H };
  }

  // --- Code -------------------------------------------------------------------

  function drawCode(data, d) {
    const wrap = h('div', 'code-box');
    if (data.code.lang) {
      const lang = h('span', 'code-lang');
      d.words(lang, data.code.lang);
      wrap.append(lang);
    }
    const pre = h('pre');
    for (const line of data.code.text.split('\n')) {
      const row = h('span', 'code-line');
      const indent = /^ */.exec(line)[0];
      if (indent) row.append(indent);
      const rest = line.slice(indent.length);
      if (rest) {
        // A line is written in one go, tokens at a time.
        for (const part of rest.split(/(\s+)/)) {
          if (!part) continue;
          if (/^\s+$/.test(part)) row.append(part);
          else {
            const w = h('span', 'w', part);
            row.append(w);
            d.ops.push({ kind: 'wipe', el: w, chars: part.length, quick: true });
          }
        }
      }
      pre.append(row, '\n');
    }
    wrap.append(pre);
    return wrap;
  }

  // A calendar leaf for an announcement's day: the month, the day, the weekday,
  // and a torn edge at the bottom; "?" when no day was given. Its strokes are
  // drawn first, then its words.
  const LEAF_W = 68;
  const LEAF_H = 88;
  function drawLeaf(date, d) {
    const day = Core.dayParts(date);
    const leaf = h('div', day ? 'ann-leaf' : 'ann-leaf unknown');
    const r = d.rand;
    const W = LEAF_W;
    const H = LEAF_H;
    const s = svg('svg', { class: 'leaf-ink', width: W, height: H, viewBox: `0 0 ${W} ${H}`, 'aria-hidden': 'true' });
    s.dataset.deco = '';
    // Up the left side, across the top, down the right.
    const outline = `${Core.roughLine(r, 1, H - 5, 1, 1, { wobble: 0.5 })}${Core.roughLine(r, 1, 1, W - 1, 1, { move: false, wobble: 0.5 })}${Core.roughLine(r, W - 1, 1, W - 1, H - 5, { move: false, wobble: 0.5 })}`;
    let torn = `M1 ${H - 5}`;
    for (let x = 7, i = 0; x <= W - 1; x += 7, i++) torn += `L${Math.min(x, W - 1)} ${(H - (i % 2 ? 2 : 8) + (r() - 0.5) * 1.5).toFixed(1)}`;
    const paths = [svg('path', { d: outline }), svg('path', { d: torn, class: 'torn' })];
    if (day) paths.push(svg('path', { d: Core.roughLine(r, 3, 23, W - 3, 23, { wobble: 0.6 }), class: 'rule' }));
    s.append(...paths);
    leaf.append(s);
    for (const p of paths) d.ops.push({ kind: 'stroke', el: p, fast: true });
    const text = (className, words) => {
      const span = h('span', className);
      d.words(span, words);
      leaf.append(span);
    };
    if (day) {
      text('leaf-month', day.month);
      text('leaf-day', String(day.day));
      text('leaf-weekday', day.weekday);
    } else {
      text('leaf-day', '?');
      text('leaf-weekday', 'no date');
    }
    return leaf;
  }

  // An announcement: a box in the announcement ink around a calendar leaf for
  // its day, its kind ("Quiz · moved"), title, the day it was before it moved,
  // what to know, and then what the instructor said, each quote with its time,
  // which plays the recording from there (Board's onPlayAt).
  function drawAnnouncement(note, el, inner, d) {
    const data = note.data;
    const a = data.announce;
    const r = d.rand;
    // The box comes first, sized once the note is laid out (below).
    const box = svg('svg', { class: 'ann-box', 'aria-hidden': 'true' });
    box.dataset.deco = '';
    const boxPath = svg('path');
    box.append(boxPath);
    el.insertBefore(box, inner);
    d.ops.push({ kind: 'stroke', el: boxPath, fast: true });

    const row = h('div', 'ann-row');
    row.append(drawLeaf(a.date, d));
    const main = h('div', 'ann-main');
    const kind = h('span', 'note-kind', announcementLabel(a));
    kind.dataset.deco = '';
    main.append(kind);
    if (data.title) {
      const title = h('h3', 'note-title');
      d.words(title, data.title);
      main.append(title);
    }
    if (a.was) {
      const was = h('p', 'ann-was');
      was.dataset.deco = '';
      d.words(was, 'was');
      was.append(' ');
      const old = h('span', 'ann-old');
      d.words(old, Core.formatDay(a.was));
      const strike = svg('svg', { class: 'ann-strike', 'aria-hidden': 'true' });
      const strikePath = svg('path');
      strike.append(strikePath);
      old.append(strike);
      was.append(old);
      d.ops.push({ kind: 'stroke', el: strikePath, fast: true });
      d.after.push(() => {
        const w = old.offsetWidth + 4;
        strike.setAttribute('width', w);
        strike.setAttribute('height', 10);
        strike.setAttribute('viewBox', `0 0 ${w} 10`);
        strikePath.setAttribute('d', Core.roughLine(r, 1, 6, w - 1, 4, { wobble: 0.5 }));
      });
      main.append(was);
    }
    // The text is always there, empty or not, so editing has somewhere to type.
    const body = h('div', 'note-body');
    const text = h('div', 'note-text');
    drawBlocks(data.html, text, d);
    body.append(text);
    main.append(body);
    row.append(main);
    inner.append(row);

    if (a.said.length) {
      const said = h('div', 'ann-said');
      said.dataset.deco = '';
      for (const q of a.said) {
        const line = h('p', 'ann-quote');
        const time = h('button', 'ann-time');
        time.type = 'button';
        time.dataset.at = String(q.at);
        const label = Core.formatTime(q.at);
        time.title = `Play the recording from ${label}`;
        time.setAttribute('aria-label', time.title);
        d.words(time, label, { className: 'w' });
        const words = h('span', 'ann-words');
        d.words(words, `“${q.text}”`);
        line.append(time, ' ', words);
        said.append(line);
      }
      inner.append(said);
    }

    d.after.push(() => {
      const W = el.offsetWidth;
      const H = el.offsetHeight;
      box.setAttribute('width', W);
      box.setAttribute('height', H);
      box.setAttribute('viewBox', `0 0 ${W} ${H}`);
      boxPath.setAttribute('d', Core.roughRect(r, 4, 4, W - 8, H - 8));
    });
    return { el, d, width: COL_W };
  }

  // The whole note: what kind it is, its title, and its body by type.
  function drawNote(note) {
    const data = note.data;
    const d = new Drawing(`${note.id}:${note.version}`);
    const el = h('div', 'note');
    el.dataset.type = data.type;
    el.dataset.id = note.id;
    el.tabIndex = -1;
    el.setAttribute('role', 'group');
    el.setAttribute('aria-label', data.title ? `Note: ${data.title}` : 'Note');
    const inner = h('div', 'note-inner');
    el.append(inner);
    if (data.announce) {
      el.setAttribute('aria-label', `${announcementLabel(data.announce)}: ${data.title || 'announcement'}`);
      return drawAnnouncement(note, el, inner, d);
    }

    // A note of your own, still a plain one, is just a note.
    const kind = h('span', 'note-kind', data.type === 'summary' && !note.source ? 'Note' : KIND_LABELS[data.type] || 'Note');
    kind.dataset.deco = '';
    inner.append(kind);
    const title = h('h3', 'note-title');
    if (data.title) {
      d.words(title, data.title);
      inner.append(title);
    }
    const body = h('div', 'note-body');
    inner.append(body);
    const pad = NOTE_PAD * 2;
    let width = COL_W;
    if (data.type === 'diagram' && data.diagram.nodes.length) {
      const drawn = drawDiagram(data, d);
      body.append(drawn.el);
      // At least a column wide, so the title has room; the drawing sits in the middle.
      width = clamp(drawn.width + pad, COL_W, WIDE_W);
      if (drawn.width + pad > WIDE_W) drawn.el.style.zoom = String((WIDE_W - pad) / drawn.width);
    } else if (data.type === 'chart' && data.chart.points.length) {
      const drawn = drawChart(data, d);
      body.append(drawn.el);
      width = clamp(drawn.width + pad, COL_W, WIDE_W);
    } else if (data.type === 'code' && data.code) {
      body.append(drawCode(data, d));
      const longest = Math.max(10, ...data.code.text.split('\n').map((l) => l.length));
      width = clamp(longest * 8.8 + pad + 30, COL_W, WIDE_W);
    }
    const extra = h('div', data.type === 'diagram' || data.type === 'chart' || data.type === 'code' ? 'note-caption' : 'note-text');
    drawBlocks(data.html, extra, d);
    if (extra.childNodes.length) body.append(extra);
    if (data.type === 'equation' || /<table/i.test(data.html)) width = Math.max(width, estimateWidth(data));
    return { el, d, width };
  }

  function estimateWidth(data) {
    const t = document.createElement('template');
    t.innerHTML = data.html;
    let w = COL_W;
    for (const eq of t.content.querySelectorAll('eq')) w = Math.max(w, Math.min(WIDE_W, eq.textContent.length * 11 + NOTE_PAD * 2 + 20));
    for (const table of t.content.querySelectorAll('table')) {
      const columns = Math.max(...[...table.querySelectorAll('tr')].map((tr) => tr.children.length));
      const chars = Math.max(...[...table.querySelectorAll('tr')].map((tr) => tr.textContent.length));
      w = Math.max(w, Math.min(WIDE_W, Math.max(columns * 140, chars * 8.6 + columns * 26) + NOTE_PAD * 2));
    }
    return w;
  }

  // ---------------------------------------------------------------------------
  // The pen. It runs drawing jobs one after another, one op at a time, and moves
  // a small pencil along whatever it's drawing.

  class Pen {
    constructor(page, { onMove } = {}) {
      this.page = page;
      this.onMove = onMove;
      this.queue = []; // jobs: { ops, budget, resolve, started }
      this.job = null;
      this.op = null;
      this.frame = 0;
      this.nib = h('div', 'pen');
      this.nib.setAttribute('aria-hidden', 'true');
      const s = svg('svg', { width: 26, height: 26, viewBox: '0 0 26 26' });
      s.append(
        svg('path', { d: 'M3.2 22.8 5 16.6 18.6 3a2.3 2.3 0 0 1 3.2 0l1.2 1.2a2.3 2.3 0 0 1 0 3.2L9.4 21 3.2 22.8Z', class: 'pen-body' }),
        svg('path', { d: 'M3.2 22.8 5 16.6l4.4 4.4-6.2 1.8Z', class: 'pen-tip' }),
        svg('path', { d: 'M15.6 6l4.4 4.4', class: 'pen-band' }),
      );
      this.nib.append(s);
      page.append(this.nib);
      this.hideTimer = null;
    }

    get busy() {
      return Boolean(this.job) || this.queue.length > 0;
    }

    // Draws `ops`, taking about `budget` ms at most. Resolves when done.
    draw(ops, budget) {
      return new Promise((resolve) => {
        for (const op of ops) this.hide(op);
        this.queue.push({ ops, budget, resolve });
        if (reducedMotion.matches) this.finishAll();
        else this.tick();
      });
    }

    hide(op) {
      if (op.kind === 'wipe') op.el.classList.add('unwritten');
      else if (op.kind === 'marker') op.el.classList.add('unmarked');
      else if (op.kind === 'stroke') {
        const length = safeLength(op.el);
        op.length = length;
        op.el.style.strokeDasharray = `${length} ${length + 2}`;
        op.el.style.strokeDashoffset = String(length + 1);
      }
    }

    show(op) {
      if (op.kind === 'wipe') {
        op.el.classList.remove('unwritten');
        op.el.style.clipPath = '';
      } else if (op.kind === 'marker') {
        op.el.classList.remove('unmarked');
        op.el.style.backgroundSize = '';
      } else if (op.kind === 'stroke') {
        op.el.style.strokeDasharray = '';
        op.el.style.strokeDashoffset = '';
      }
    }

    duration(op) {
      if (op.kind === 'wipe') return clamp(op.chars * MS_PER_CHAR * (op.quick ? 0.6 : 1), WORD_MIN * (op.quick ? 0.6 : 1), WORD_MAX);
      if (op.kind === 'marker') return clamp(op.chars * 40, 180, 520);
      if (op.kind === 'stroke') return clamp((op.length || 40) * STROKE_MS_PER_PX * (op.fast ? 0.5 : 1), op.fast ? 70 : STROKE_MIN, STROKE_MAX);
      return 150;
    }

    tick() {
      if (this.frame) return;
      this.frame = requestAnimationFrame((now) => this.step(now));
    }

    startJob(now) {
      const job = this.queue.shift();
      if (!job) return null;
      const total = job.ops.reduce((sum, op) => sum + this.duration(op) + (op.kind === 'wipe' ? WORD_GAP : 40), 0);
      // Behind (more notes waiting): write faster.
      const hurry = 1 + this.queue.length * 0.7;
      job.speed = Math.max(1, total / Math.max(400, job.budget)) * hurry;
      job.index = 0;
      job.wait = now;
      this.job = job;
      return job;
    }

    step(now) {
      this.frame = 0;
      let budgetLeft = 12; // ms of work per frame, so a fast-forward doesn't freeze the page
      const frameStart = performance.now();
      while (performance.now() - frameStart < budgetLeft) {
        const job = this.job || this.startJob(now);
        if (!job) {
          this.idle();
          return;
        }
        if (!this.op) {
          if (now < job.wait) break;
          const op = job.ops[job.index];
          if (!op) {
            this.job = null;
            job.resolve();
            continue;
          }
          if (!op.el.isConnected) {
            job.index++;
            continue;
          }
          this.op = { op, start: now, ms: this.duration(op) / job.speed, geometry: this.geometry(op) };
          if (op.kind === 'wipe') {
            op.el.classList.remove('unwritten');
            op.el.style.clipPath = 'inset(-40% 100% -40% -12%)';
          } else if (op.kind === 'marker') {
            op.el.classList.remove('unmarked');
            op.el.style.backgroundSize = '0% 100%';
          }
        }
        const { op, start, ms, geometry } = this.op;
        const p = ms <= 0 ? 1 : clamp((now - start) / ms, 0, 1);
        this.apply(op, p, geometry);
        if (p < 1) break;
        this.show(op);
        this.op = null;
        job.index++;
        job.wait = now + (op.kind === 'wipe' ? WORD_GAP : 30) / job.speed;
      }
      this.tick();
    }

    // Where an op is on the page, for the pencil.
    geometry(op) {
      const page = this.page.getBoundingClientRect();
      const zoom = page.width / PAGE_W || 1;
      if (op.kind === 'stroke') {
        let matrix = null;
        try {
          matrix = op.el.getScreenCTM();
        } catch {
          // Not rendered.
        }
        return { page, zoom, matrix, length: op.length || safeLength(op.el) };
      }
      const box = op.el.getBoundingClientRect();
      return { page, zoom, box };
    }

    apply(op, p, g) {
      const eased = 1 - Math.pow(1 - p, 1.6);
      let x = 0;
      let y = 0;
      if (op.kind === 'wipe') {
        op.el.style.clipPath = `inset(-40% ${((1 - eased) * 112 - 12).toFixed(1)}% -40% -12%)`;
        x = g.box.left + g.box.width * eased;
        y = g.box.top + g.box.height * 0.8;
      } else if (op.kind === 'marker') {
        op.el.style.backgroundSize = `${(eased * 100).toFixed(1)}% 100%`;
        x = g.box.left + g.box.width * eased;
        y = g.box.top + g.box.height * 0.7;
      } else if (op.kind === 'stroke') {
        op.el.style.strokeDashoffset = String((g.length + 1) * (1 - eased));
        if (g.matrix) {
          let pt = { x: 0, y: 0 };
          try {
            pt = op.el.getPointAtLength(g.length * eased);
          } catch {
            // Empty path.
          }
          const screen = new DOMPoint(pt.x, pt.y).matrixTransform(g.matrix);
          x = screen.x;
          y = screen.y;
        }
      }
      this.moveNib((x - g.page.left) / g.zoom, (y - g.page.top) / g.zoom);
    }

    moveNib(x, y) {
      clearTimeout(this.hideTimer);
      this.nib.classList.add('on');
      this.nib.style.transform = `translate(${(x - 3).toFixed(1)}px, ${(y - 23).toFixed(1)}px)`;
      this.onMove?.(x, y);
    }

    idle() {
      clearTimeout(this.hideTimer);
      this.hideTimer = setTimeout(() => this.nib.classList.remove('on'), 500);
    }

    // Everything waiting is drawn at once (Reduce motion, editing, saving, clearing).
    finishAll() {
      cancelAnimationFrame(this.frame);
      this.frame = 0;
      const jobs = this.job ? [this.job, ...this.queue] : [...this.queue];
      if (this.op) this.show(this.op.op);
      this.op = null;
      this.job = null;
      this.queue = [];
      for (const job of jobs) {
        for (const op of job.ops) this.show(op);
        job.resolve();
      }
      this.idle();
    }

    // Whether `el` still has anything waiting to be drawn.
    pending(el) {
      const jobs = this.job ? [this.job, ...this.queue] : this.queue;
      return jobs.some((job) => job.ops.some((op) => el.contains(op.el)));
    }
  }

  function safeLength(path) {
    try {
      return Math.max(1, path.getTotalLength());
    } catch {
      return 1;
    }
  }

  // ---------------------------------------------------------------------------
  // The board: sections and notes on the page.

  class Board {
    constructor({ scroller, page, layer, onChange, onShowSource, onHoverSource, onPlayAt, getDay, requestEdit, toast, announce, onFollowChange }) {
      this.scroller = scroller;
      this.page = page;
      this.layer = layer || document.body;
      this.onChange = onChange;
      this.onShowSource = onShowSource;
      this.onHoverSource = onHoverSource;
      this.onPlayAt = onPlayAt; // (seconds) => plays the recording from there
      this.getDay = getDay; // () => the lecture's day (a Date or "YYYY-MM-DD"), or '' when it isn't known
      this.requestEdit = requestEdit;
      this.toast = toast;
      this.announce = announce;
      this.onFollowChange = onFollowChange;
      this.sections = [];
      this.notes = [];
      this.count = 0;
      this.sectionCount = 0;
      this.undoStack = [];
      this.redoStack = [];
      this.selected = null;
      this.editing = null;
      this.following = true;
      this.autoScrolling = false;
      this.zoom = 1;
      this.generation = 0;
      this.chain = Promise.resolve();
      this.pen = new Pen(page, { onMove: (x, y) => this.follow(y) });
      this.ready = this.loadFonts();
      this.buildUi();
      this.fit();
      new ResizeObserver(() => this.fit()).observe(scroller);
    }

    get hasNotes() {
      return this.notes.length > 0;
    }

    // The notes font (and its bold) before anything is measured or drawn, with
    // its accented and Greek letters (separate files).
    loadFonts() {
      const family = noteFamily();
      const sample = 'Aaé\u0151\u03b1\u03a3';
      return Promise.all([
        document.fonts.load(`400 ${LABEL_SIZE}px ${family}`, sample),
        document.fonts.load(`600 ${LABEL_SIZE}px ${family}`, sample),
        document.fonts.load('16px "TNT Mono"'),
      ]).catch(() => {});
    }

    // The notes font changed (Settings): everything on the page is drawn again in
    // it, where it was, and the notes the app placed close up or make room.
    restyle() {
      const generation = this.generation;
      this.ready = this.loadFonts();
      this.chain = this.chain.then(() => this.ready).then(() => {
        if (generation !== this.generation) return;
        this.finishInline(true);
        this.finishEdit();
        this.pen.finishAll();
        for (const section of this.sections) if (section.el) this.renderSection(section, false);
        // (A note the AI is redoing is drawn again when its new version comes.)
        for (const note of this.readingOrder()) if (this.asking?.note !== note) this.render(note);
        this.settle();
        this.compact();
        if (this.selected?.el) this.positionUi();
      });
      return this.chain;
    }

    // --- Model ------------------------------------------------------------

    // What's on the page, for the model's prompt.
    outline() {
      return this.sections.map((section, i) => ({
        title: section.title,
        current: i === this.sections.length - 1,
        notes: this.notes.filter((n) => n.section === section).map((n) => ({ id: n.id, type: n.data.type, title: n.data.title, gist: gist(n.data) })),
      }));
    }

    plainText() {
      return this.sections
        .map((section) => [`# ${section.title}`, ...this.notes.filter((n) => n.section === section).map((n) => plainText(n.data))].join('\n\n'))
        .join('\n\n');
    }

    // A block from the notes model. `source` is the stretch of transcript it's about.
    addBlock(block, source) {
      const generation = this.generation;
      this.chain = this.chain.then(() => this.ready).then(() => {
        // The page was cleared while this block waited.
        if (generation !== this.generation) return;
        try {
          if (block.kind === 'section') this.startSection(block.title, source);
          else if (block.kind === 'add') this.continueNote(block, source);
          else {
            const note = block.update
              ? this.updateAnnouncement(block, source)
              : block.redraw
                ? this.redrawNote(block, source)
                : this.newNote(block.markup, source);
            // What the AI wrote, to tell later whether the student changed it.
            if (note) note.aiMarkup = toMarkup(note.data);
          }
        } catch (err) {
          console.error('Couldn’t draw a note:', err);
        }
      });
      return this.chain;
    }

    startSection(title, source, { animate = true } = {}) {
      const current = this.sections.at(-1);
      if (current && current.title.toLowerCase() === oneLine(title).toLowerCase()) return current;
      // A section with nothing in it yet just takes the new title.
      if (current && !this.notes.some((n) => n.section === current) && !current.renamed) {
        const old = { y: current.y, h: current.h || 0 };
        current.title = oneLine(title);
        this.renderSection(current, animate);
        // Only notes the taller heading now covers; one put on it on purpose stays.
        if (current.h > old.h) this.clearParked(current, (n) => n.y < old.y + old.h && n.y + n.h > old.y);
        this.changed();
        return current;
      }
      const section = { id: `s${++this.sectionCount}`, title: oneLine(title) || 'Notes', start: source?.start ?? 0, el: null, y: 0, order: this.count + 0.5 };
      this.sections.push(section);
      section.y = this.contentBottom({ auto: true }) + (this.notes.length ? SECTION_GAP : 0);
      if (section.y < TOP) section.y = TOP;
      this.renderSection(section, animate);
      this.clearParked(section);
      this.changed();
      return section;
    }

    // A heading goes below a note the student put just under the last one (not
    // one parked far down), at the heading's real height.
    clearParked(section, skip = () => false) {
      const start = section.y;
      for (let guard = 0; guard < 50; guard++) {
        const hit = this.notes.find((n) => n.moved && n.el && n !== this.dragging && !skip(n) && n.y < section.y + section.h && n.y + n.h > section.y && n.x < MARGIN + WIDE_W && n.x + n.w > MARGIN);
        if (!hit) break;
        section.y = hit.y + hit.h + SECTION_GAP;
      }
      if (section.y !== start) {
        section.el.style.top = `${section.y}px`;
        this.resizePage();
      }
    }

    renderSection(section, animate) {
      const d = new Drawing(`${section.id}:${section.title}`);
      const el = h('div', 'section-head');
      el.dataset.id = section.id;
      el.tabIndex = -1;
      const title = h('h2', 'section-title');
      d.words(title, section.title);
      el.append(title);
      el.style.top = `${section.y}px`;
      el.style.left = `${MARGIN}px`;
      el.style.width = `${WIDE_W}px`;
      if (section.el) section.el.replaceWith(el);
      else this.page.append(el);
      section.el = el;
      const W = Math.min(title.scrollWidth + 16, WIDE_W);
      const s = svg('svg', { class: 'section-rule', width: W + 10, height: 14, viewBox: `-5 0 ${W + 10} 14`, 'aria-hidden': 'true' });
      s.dataset.deco = '';
      const p = svg('path', { d: Core.roughLine(d.rand, 0, 7, W, 6 + d.rand() * 2, { wobble: 0.8 }) });
      s.append(p);
      el.append(s);
      d.ops.push({ kind: 'stroke', el: p });
      section.h = el.offsetHeight;
      if (animate) this.pen.draw(d.ops, BUDGET.section);
      this.resizePage();
    }

    currentSection(source) {
      return this.sections.at(-1) || this.startSection('Notes', source, { animate: true });
    }

    // `announce` (optional) replaces an announcement's kind, days and quotes.
    newNote(markup, source, { after = null, animate = true, section = null, announce = null } = {}) {
      const data = parseNote(markup);
      if (!hasContent(data)) return null;
      if (data.announce) {
        if (announce) data.announce = announce;
        else {
          this.fromAi(data, source);
          const quote = this.quoteOf(data, source);
          data.announce.said = quote ? [quote] : [];
        }
      }
      // The section first: a heading made for this note sorts before it.
      const home = section || this.currentSection(source);
      const note = {
        id: `n${++this.count}`,
        data,
        section: home,
        source: source ? { ...source } : null,
        x: 0,
        y: 0,
        w: COL_W,
        h: 0,
        moved: false,
        version: 0,
        el: null,
        order: after ? this.orderAfter(after) : this.count,
      };
      const index = after ? this.notes.indexOf(after) + 1 : this.notes.length;
      this.notes.splice(index, 0, note);
      this.render(note, { animate, place: true, after });
      this.changed();
      if (!animate) return note;
      this.announce?.(data.title ? `New note: ${data.title}` : 'New note');
      return note;
    }

    // Layout order for a note that goes right after `note` (a note the AI split):
    // between it and whatever came next, so it stays in its section.
    orderAfter(note) {
      const later = [...this.notes.map((n) => n.order), ...this.sections.map((s) => sectionOrder(this, s))].filter((o) => o > note.order);
      const next = Math.min(Infinity, ...later);
      return Number.isFinite(next) ? (note.order + next) / 2 : note.order + 1;
    }

    // An <add> block: more bullets, steps, formulas or a paragraph for an earlier
    // note, boxes and arrows for a diagram, or rows for a table. Without that
    // note, it becomes a note of its own.
    continueNote(block, source) {
      const target = this.notes.find((n) => n.id === block.to);
      const inner = block.markup.replace(/^<add\b[^>]*>/i, '').replace(/<\/add\s*>$/i, '');
      // The student is editing it, or the AI is redoing it: the addition waits,
      // so it neither wipes their typing nor gets overwritten.
      if (target && (this.editing === target || this.inlineEditing?.note === target || this.asking?.note === target || this.dragging === target)) {
        (target.pendingAdds ??= []).push({ block, source });
        return;
      }
      if (!target) {
        this.newNote(orphanNote(inner), source);
        return;
      }
      const untouched = target.aiMarkup === toMarkup(target.data);
      const merged = mergeAdd(target.data, inner);
      // A state from before the note was redrawn names the boxes it now has.
      const names = (id) => target.data.diagram?.nodes.find((n) => n.id === id)?.label;
      const withAddition = (state, data = mergeAdd(state.data, inner, { names }).data) => ({
        ...state,
        data,
        source: source && state.source ? mergeSource(state.source, source) : state.source,
      });
      // Redraw it with the old parts already written; only the new ones are drawn.
      // New boxes, arrows, rows, cells and words can land anywhere in the note,
      // so they're picked out by what they are.
      const was = textBlocks(drawNote(target).d.ops).map(blockText); // the text as it was
      const only = (ops, el) => newParts(ops, el, merged.added, was);
      Object.assign(target, withAddition(target, merged.data));
      if (untouched) target.aiMarkup = toMarkup(target.data);
      // Undo and Redo keep whole notes: the addition goes into this note's saved
      // versions too, so stepping back and forth never loses it.
      for (const entry of [...this.undoStack, ...this.redoStack]) {
        if (entry.note !== target) continue;
        if (entry.before?.data) entry.before = withAddition(entry.before);
        if (entry.after?.data) entry.after = withAddition(entry.after);
      }
      this.render(target, { animate: true, only });
      // The AI's own additions aren't steps of the student's to undo, and they
      // don't throw away what Redo had.
      this.changed();
    }

    // A drawing from the AI to put in place of a text note it wrote a little
    // earlier (<note … redraw="n3">), once the lecture showed that the idea has a
    // shape: a term's stages after its meaning, or the other side of a comparison.
    // Only a summary, definition or example note is replaced, and only when:
    //   - it's in the current section, and the "Notes so far" the model was sent
    //     (`block.seen`) showed all of it, not cut short or title only, so the
    //     model saw everything the drawing has to keep;
    //   - it's about the same thing (the titles share a word);
    //   - it's still just what the AI wrote and the student hasn't touched it: no
    //     step to undo or redo, not moved or resized, not open or selected.
    // Otherwise the drawing is a note of its own. Undo ("Redrawn by AI", the next
    // step it undoes) brings the old note back, and doesn't throw away what Redo
    // had. The drawing goes where the note was; one wider than a column, at the
    // left margin, below what's beside it.
    redrawNote(block, source) {
      const target = this.notes.find((n) => n.id === block.redraw);
      const data = parseNote(block.markup);
      const busy = [this.editing, this.inlineEditing?.note, this.asking?.note, this.dragging, this.selected];
      const replaceable =
        target &&
        hasContent(data) &&
        DRAWING_TYPES.includes(data.type) &&
        REDRAWABLE.includes(target.data.type) &&
        target.section === this.sections.at(-1) &&
        sameTopic(target.data.title, data.title) &&
        target.aiMarkup === toMarkup(target.data) &&
        !target.moved &&
        !target.customW &&
        !target.pendingAdds &&
        !busy.includes(target) &&
        ![...this.undoStack, ...this.redoStack].some((entry) => entry.note === target) &&
        (block.seen ?? Core.describeOutline(this.outline())).split('\n').includes(outlineLine(target));
      if (!replaceable) return this.newNote(block.markup, source);
      const before = this.state(target);
      target.data = data;
      if (source && target.source) target.source = mergeSource(target.source, source);
      else if (source) target.source = { ...source };
      this.render(target, { animate: true });
      if (target.w > COL_W + 4 && target.x !== MARGIN) {
        // Too wide for its column: at the left margin, below what's beside it.
        this.glide(target.el);
        target.x = MARGIN;
        target.el.style.left = `${MARGIN}px`;
        this.settle();
      }
      this.undoStack.push({ label: 'Redrawn by AI', note: target, before, after: this.state(target) });
      if (this.undoStack.length > 100) this.undoStack.shift();
      this.changed();
      this.announce?.(data.title ? `Note redrawn: ${data.title}` : 'Note redrawn');
      return target;
    }

    // What the instructor said about a new announcement, quoted from the
    // transcript the AI was sent (source.lines), near the time it pointed at.
    // Quotes are only ever the app's: any the AI wrote are dropped.
    quoteOf(data, source) {
      const a = data.announce;
      const words = Core.announcementWords({ title: data.title, text: textOf(data.html), kind: a.kind, date: a.date });
      const quote = Core.quoteFor(source?.lines, { at: a.at, words });
      delete a.at;
      return quote;
    }

    // The lecture day a note from the AI was written against: the one its
    // request was sent with, or else (a Rewrite) the lecture's.
    dayFor(source) {
      return typeof source?.day === 'string' ? source.day : Core.isoDay(this.getDay?.());
    }

    // An announcement as it comes from the AI: a day that can't be right for
    // this lecture (before it, or a year on: a wrong year), or any day when
    // the lecture's isn't known (it was guessed), becomes no day; and "was" is
    // never the AI's (the app keeps it when an update moves the day).
    // On a Rewrite (`asked`), the student asked for the change, so a day is kept
    // even when the lecture's isn't known.
    fromAi(data, source, { asked = false } = {}) {
      const a = data.announce;
      const day = this.dayFor(source);
      if (day ? !Core.plausibleDay(a.date, day) : !asked) a.date = '';
      a.was = '';
      return a;
    }

    // A new version of an announcement from the AI (<note … update="n5">), once
    // the instructor changed or added to it: it takes the old one's place, where
    // it is, with the quotes from before and the new one. A new day keeps the
    // old day as "was"; no day (or no title, or no text) keeps the old one. It
    // may be in any section, as a date can change long after it was given.
    // Only an announcement that's still as the AI wrote it is replaced, and not
    // while the student works on it or Redo would bring back a change of theirs
    // over it (as for redrawNote); otherwise the new version is a note of its
    // own, with the same "was" and quotes. Undo ("Updated by AI") brings the old
    // version back, and doesn't throw away what Redo had. Nothing new but the
    // quote (the instructor said it again): just the quote, quietly. Off screen,
    // it's drawn at once (the page doesn't jump to it) and a toast says so.
    updateAnnouncement(block, source) {
      const target = this.notes.find((n) => n.id === block.update);
      const data = parseNote(block.markup);
      if (!target?.data.announce || !data.announce) return this.newNote(block.markup, source);
      const old = target.data.announce;
      const a = this.fromAi(data, source);
      if (!data.title) data.title = target.data.title;
      if (!oneLine(textOf(data.html))) data.html = target.data.html;
      if (!a.date) {
        a.date = old.date;
        a.was = old.was;
      } else a.was = a.date === old.date ? old.was : old.date;
      if (a.was === a.date) a.was = '';
      const quote = this.quoteOf(data, source);
      a.said = [...old.said, ...(quote && !old.said.some((q) => q.text === quote.text) ? [quote] : [])].slice(-MAX_SAID);
      const busy = [this.editing, this.inlineEditing?.note, this.asking?.note, this.dragging];
      const theirs = this.redoStack.some((entry) => entry.note === target && !entry.positionOnly);
      if (target.aiMarkup !== toMarkup(target.data) || busy.includes(target) || target.pendingAdds || theirs) {
        return this.newNote(toMarkup(data), source, { announce: a });
      }
      const same = toMarkup(data, { said: false }) === toMarkup(target.data, { said: false });
      if (same && JSON.stringify(a.said) === JSON.stringify(old.said)) return target;
      const before = this.state(target);
      target.data = data;
      if (source && target.source) target.source = mergeSource(target.source, source);
      else if (source) target.source = { ...source };
      if (same) {
        this.render(target);
        this.changed();
        return target;
      }
      const top = target.y * this.zoom;
      const seen = top < this.scroller.scrollTop + this.scroller.clientHeight && top + target.h * this.zoom > this.scroller.scrollTop;
      this.render(target, { animate: seen });
      this.undoStack.push({ label: 'Updated by AI', note: target, before, after: this.state(target) });
      if (this.undoStack.length > 100) this.undoStack.shift();
      this.changed();
      const what = a.was ? `${data.title}: moved to ${Core.formatDay(a.date)}` : data.title;
      this.announce?.(`Announcement updated: ${what}`);
      if (!seen) {
        this.toast?.(`Updated: ${what}`, {
          action: 'Show',
          onAction: () => {
            if (!target.el) return;
            this.select(target);
            target.el.scrollIntoView({ block: 'center', behavior: reducedMotion.matches ? 'auto' : 'smooth' });
          },
        });
      }
      return target;
    }

    // Additions that waited while a note was edited or redone.
    flushAdds(note) {
      const waiting = note.pendingAdds;
      delete note.pendingAdds;
      if (!waiting) return;
      for (const { block, source } of waiting) this.continueNote(block, source);
    }

    // Draws (or redraws) a note. `place` finds it a spot; otherwise it stays put.
    render(note, { animate = false, place = false, only = null, after = null, fromX, was: wasGiven = null } = {}) {
      if (note.el && this.pen.pending(note.el)) this.pen.finishAll();
      // Where it was before this change (a resize passes where it was before the drag).
      const was = wasGiven || (note.el ? { x: note.x, y: note.y, w: note.w, h: note.h } : null);
      if (fromX !== undefined) note.x = fromX;
      const hadFocus = Boolean(note.el?.contains(document.activeElement));
      note.version++;
      const { el, d, width: drawnWidth } = drawNote(note);
      // A width the student set with the handle (text notes; drawings size themselves).
      const resizable = !['diagram', 'chart'].includes(note.data.type);
      const width = resizable && note.customW ? note.customW : drawnWidth;
      if (resizable) {
        const grip = h('div', 'note-grip');
        grip.title = 'Drag to make it wider or narrower (Alt+Shift+←/→)';
        grip.setAttribute('aria-hidden', 'true');
        grip.dataset.deco = '';
        el.append(grip);
      }
      el.append(this.noteTools());
      note.w = width;
      if (!place) {
        // Wider than before (a diagram now, say): pulled back onto the page.
        const lo = note.moved ? 0 : MARGIN;
        note.x = clamp(note.x, lo, Math.max(lo, (note.moved ? PAGE_W : PAGE_W - MARGIN) - width));
      }
      el.style.width = `${width}px`;
      el.style.left = `${note.x}px`;
      el.style.top = `${note.y}px`;
      if (note.el) {
        el.classList.toggle('selected', note === this.selected);
        note.el.replaceWith(el);
        // Focus was in it: it moves to the new one now, before anything else
        // (a click elsewhere) takes it.
        if (hadFocus) el.focus({ preventScroll: true });
      } else {
        el.style.visibility = 'hidden';
        this.page.append(el);
      }
      if (place) el.classList.add('placing');
      note.el = el;
      this.wire(note);
      for (const fn of d.after) fn();
      note.h = el.offsetHeight;
      if (place) {
        this.place(note, after);
        void el.offsetTop;
        el.classList.remove('placing');
      }
      el.style.visibility = '';
      setTabStop(el, note === this.tabStop());
      this.settle(was && { note, was });
      this.resizePage();
      if (animate) {
        // Only the parts that weren't there before, when `only` picks them.
        const ops = only ? only(d.ops, el) : d.ops;
        const budget = BUDGET[{ diagram: 'diagram', chart: 'chart', code: 'code' }[note.data.type] || 'text'];
        el.classList.add('drawing');
        this.pen.draw(ops, budget).then(() => el.classList.remove('drawing'));
      }
    }

    // Where a new note goes: in its section, in the column that ends highest
    // (wide notes span both), and clear of anything already on the page.
    place(note, after) {
      const section = note.section;
      const top = section.y + (section.h || 56) + 8;
      const others = this.notes.filter((n) => n !== note && n.el && n !== this.dragging);
      const inSection = others.filter((n) => n.section === section);
      const wide = note.w > COL_W + 4;
      const columns = [MARGIN, MARGIN + COL_W + COL_GAP];
      const bottomOf = (x0, x1) => Math.max(top, ...inSection.filter((n) => n.x < x1 && n.x + n.w > x0 && !n.moved).map((n) => n.y + n.h + NOTE_GAP));
      let x;
      let y;
      if (after && after.section === section) {
        // Right after the note it came from (a note split by the AI, or an
        // answer), kept on the page if it's wider.
        const lo = after.moved ? 0 : MARGIN;
        x = clamp(after.x, lo, Math.max(lo, PAGE_W - lo - note.w));
        y = after.y + after.h + NOTE_GAP;
      } else if (wide) {
        x = MARGIN;
        y = bottomOf(MARGIN, MARGIN + WIDE_W);
      } else {
        const bottoms = columns.map((cx) => bottomOf(cx, cx + COL_W));
        // Reading order: left unless the right column ends clearly higher.
        const col = bottoms[1] < bottoms[0] - 24 ? 1 : 0;
        x = columns[col];
        y = bottoms[col];
      }
      // Clear of what comes before it and of notes the student moved. (What
      // comes after it, for a note the AI split, gets pushed down by settle().)
      const blockers = [
        ...others.filter((n) => n.moved || n.order < note.order),
        ...this.sections.filter((s) => s.el && sectionOrder(this, s) < note.order).map((s) => ({ x: MARGIN, y: s.y, w: WIDE_W, h: s.h || 56 })),
      ];
      for (let guard = 0; guard < 200; guard++) {
        const hit = blockers.find((b) => b.x < x + note.w && b.x + b.w > x && b.y < y + note.h && b.y + b.h > y);
        if (!hit) break;
        y = hit.y + hit.h + NOTE_GAP;
      }
      note.x = x;
      note.y = y;
      note.el.style.left = `${x}px`;
      note.el.style.top = `${y}px`;
    }

    // After a note grew: push down whatever it now overlaps (notes placed after
    // it, and later sections), so nothing sits on top of anything else. `grown`
    // is { note, was }: that note and where it was before. A note the student
    // moved that it now runs into moves down out of the way; overlaps the
    // student made on purpose are left alone.
    settle(grown = null) {
      const overlap = (a, b) => a.x < b.x + b.w && a.x + a.w > b.x && a.y < b.y + b.h && a.y + a.h > b.y;
      // A note being dragged is out of the layout until it's dropped.
      const moved = this.notes.filter((n) => n.moved && n.el && n !== this.dragging);
      const g = grown?.note.el && grown.note !== this.dragging ? grown.note : null;
      const items = [];
      for (const section of this.sections) items.push({ kind: 'section', ref: section, order: sectionOrder(this, section) });
      for (const note of this.notes) if (note.el && note !== this.dragging) items.push({ kind: 'note', ref: note, order: note.order });
      items.sort((a, b) => a.order - b.order);
      // Overlaps with a moved note that were there before this change are the
      // student's doing, and stay. Decided before anything moves; the note that
      // grew counts where it was.
      const was = (item) => (g && item.ref === g ? grown.was : rectOf(item));
      const meant = new Set();
      for (const item of items) for (const m of moved) if (item.ref !== m && overlap(was(item), m === g ? grown.was : m)) meant.add(`${item.ref.id}|${m.id}`);
      if (g) {
        // Moved notes the grown note now runs into go below it, one under
        // another, and clear of the other moved notes.
        const displaced = moved.filter((m) => m !== g && overlap(m, g) && !overlap(m, grown.was)).sort((a, b) => a.y - b.y || a.x - b.x);
        // All by the same amount, so they keep where they were relative to each other.
        const shift = displaced.length ? g.y + g.h + NOTE_GAP - Math.min(...displaced.map((m) => m.y)) : 0;
        for (const m of displaced) m.y += shift;
        displaced.forEach((m, i) => {
          for (let guard = 0; guard < 100; guard++) {
            const hit = moved.find((o) => o !== m && o !== g && overlap(m, o) && !meant.has(`${m.id}|${o.id}`) && (!displaced.includes(o) || displaced.indexOf(o) < i));
            if (!hit) break;
            m.y = hit.y + hit.h + NOTE_GAP;
          }
          this.glide(m.el);
          m.el.style.top = `${m.y}px`;
        });
      }
      const placed = [];
      for (const item of items) {
        const r = rectOf(item);
        if (!(item.kind === 'note' && item.ref.moved)) {
          const blockers = [...placed, ...moved.filter((m) => !meant.has(`${item.ref.id}|${m.id}`))];
          for (let guard = 0; guard < 100; guard++) {
            const hit = blockers.find((p) => p.x < r.x + r.w && p.x + p.w > r.x && p.y < r.y + r.h && p.y + p.h > r.y);
            if (!hit) break;
            r.y = hit.y + hit.h + (item.kind === 'section' ? SECTION_GAP : NOTE_GAP);
          }
          if (r.y !== item.ref.y) {
            item.ref.y = r.y;
            this.glide(item.ref.el);
            item.ref.el.style.top = `${r.y}px`;
          }
          placed.push(r);
        }
      }
    }

    // After the student deletes or shrinks something: notes the app placed move
    // up into the room it left, keeping their columns and order. (While notes are
    // being written, settle() only ever pushes things down, so nothing jumps.)
    compact() {
      const items = [];
      for (const section of this.sections) if (section.el) items.push({ kind: 'section', ref: section, order: sectionOrder(this, section) });
      for (const note of this.notes) if (note.el) items.push({ kind: 'note', ref: note, order: note.order });
      items.sort((a, b) => a.order - b.order);
      const fixed = this.notes.filter((n) => n.moved && n.el).map((n) => ({ x: n.x, y: n.y, w: n.w, h: n.h }));
      const placed = [];
      let sectionTop = TOP;
      for (const item of items) {
        if (item.kind === 'note' && item.ref.moved) continue;
        const r = rectOf(item);
        if (item.kind === 'section') {
          r.y = placed.length ? Math.max(...placed.map((p) => p.y + p.h)) + SECTION_GAP : TOP;
        } else {
          const section = item.ref.section;
          const top = (section?.el ? section.y + (section.h || 56) + 8 : sectionTop);
          // Below its heading, and below the notes above it in its column.
          r.y = Math.max(top, ...placed.filter((p) => !p.section && p.x < r.x + r.w && p.x + p.w > r.x).map((p) => p.y + p.h + NOTE_GAP));
        }
        // Clear of notes the student put somewhere themselves.
        for (let guard = 0; guard < 100; guard++) {
          const hit = fixed.find((p) => p.x < r.x + r.w && p.x + p.w > r.x && p.y < r.y + r.h && p.y + p.h > r.y);
          if (!hit) break;
          r.y = hit.y + hit.h + NOTE_GAP;
        }
        if (item.kind === 'section') {
          sectionTop = r.y + (item.ref.h || 56) + 8;
          r.section = true;
        }
        if (Math.abs(r.y - item.ref.y) > 0.5) {
          item.ref.y = r.y;
          this.glide(item.ref.el);
          item.ref.el.style.top = `${r.y}px`;
        }
        placed.push(r);
      }
      this.resizePage();
      this.positionUi();
    }

    // Moves to a new spot slide there instead of jumping.
    glide(el) {
      if (reducedMotion.matches || !el) return;
      el.classList.add('gliding');
      clearTimeout(el.glideTimer);
      el.glideTimer = setTimeout(() => el.classList.remove('gliding'), 340);
    }

    // The bottom of everything on the page; `auto`: of what the app placed only.
    contentBottom({ auto = false } = {}) {
      let bottom = 0;
      // (A note being dragged isn't anywhere yet, as far as placing goes.)
      for (const n of this.notes) if (n.el && !(auto && (n.moved || n === this.dragging))) bottom = Math.max(bottom, n.y + n.h);
      for (const s of this.sections) if (s.el) bottom = Math.max(bottom, s.y + (s.h || 56));
      return bottom;
    }

    resizePage() {
      const height = Math.max(this.contentBottom() + PAGE_PAD, this.scroller.clientHeight / this.zoom);
      this.page.style.height = `${Math.ceil(height)}px`;
    }

    fit() {
      const available = this.scroller.clientWidth;
      const zoom = clamp(available / PAGE_W, 0.5, MAX_ZOOM);
      if (Math.abs(zoom - this.zoom) < 0.002) return;
      this.zoom = zoom;
      this.page.style.zoom = String(zoom);
      this.resizePage();
      this.positionUi();
    }

    changed() {
      this.onChange?.();
    }

    // --- Following the pen ------------------------------------------------

    // Keeps what's being written on screen, unless the student scrolled away.
    follow(pageY) {
      if (!this.following || this.dragging || this.autoScrolling || this.editing) return;
      const y = pageY * this.zoom;
      const view = this.scroller;
      const below = y - (view.scrollTop + view.clientHeight);
      if (below > -90 || y < view.scrollTop + 20) this.scrollToY(Math.max(0, y - view.clientHeight * 0.55));
    }

    scrollToY(top) {
      this.autoScrolling = true;
      clearTimeout(this.autoTimer);
      // scrollend says when it's done; the timer is a backstop.
      this.autoTimer = setTimeout(() => (this.autoScrolling = false), 1200);
      this.scroller.scrollTo({ top, behavior: reducedMotion.matches ? 'auto' : 'smooth' });
    }

    setFollowing(on) {
      if (this.following === on) return;
      this.following = on;
      this.onFollowChange?.(on);
    }

    jumpToLatest() {
      const last = this.notes.at(-1) || this.sections.at(-1);
      this.setFollowing(true);
      if (!last) return;
      const y = (last.y + (last.h || 0)) * this.zoom;
      this.scrollToY(Math.max(0, y - this.scroller.clientHeight * 0.6));
    }

    // --- Interaction ------------------------------------------------------

    buildUi() {
      const pop = h('div', 'note-pop');
      pop.hidden = true;
      pop.setAttribute('role', 'toolbar');
      pop.setAttribute('aria-label', 'Note');
      const button = (label, icon, title) => {
        const b = h('button', 'pop-btn');
        b.type = 'button';
        b.title = title || label;
        if (icon) {
          const s = svg('svg', { class: 'i', 'aria-hidden': 'true' });
          s.append(svg('use', { href: `#${icon}` }));
          b.append(s);
        }
        b.append(h('span', '', label));
        return b;
      };
      this.ui = {
        pop,
        edit: button('Edit', 'i-pen', 'Edit this note yourself (Enter, or double-click it)'),
        rewrite: button('Rewrite', 'i-spark', 'Have the AI change this note'),
        ask: button('Ask', 'i-ask', 'Ask the AI a question about this note'),
        source: button('', 'i-clock', 'Show what the instructor said'),
        remove: button('', 'i-trash', 'Delete this note (Delete)'),
        done: button('Done', 'i-check', 'Finish editing (Esc)'),
        bold: button('Bold', null, 'Bold (Ctrl+B)'),
        mark: button('Highlight', null, 'Highlight the selected words'),
        list: button('Bullets', null, 'Bullet list'),
        numbered: button('1. 2. 3.', null, 'Numbered list'),
        cancelAsk: button('Cancel', null, 'Stop'),
        main: h('div', 'pop-row'),
        editRow: h('div', 'pop-row'),
        askForm: h('form', 'pop-ask'),
        askInput: h('input', 'pop-input'),
        send: button('Rewrite', 'i-spark', ''),
        chips: h('div', 'pop-chips'),
        turnLabel: h('p', 'pop-label', 'Turn into'),
        turnChips: h('div', 'pop-chips'),
        askChips: h('div', 'pop-chips'),
        busyRow: h('div', 'pop-row pop-busy'),
        busyText: h('span', 'pop-busy-text'),
      };
      const u = this.ui;
      u.remove.setAttribute('aria-label', 'Delete note');
      u.bold.classList.add('fmt-b');
      u.mark.classList.add('fmt-mark');
      u.main.append(u.edit, u.rewrite, u.ask, u.source, u.remove);
      u.editRow.append(u.bold, u.mark, u.list, u.numbered, h('span', 'pop-spacer'), u.done);
      u.askInput.type = 'text';
      u.askInput.maxLength = 300;
      u.send.type = 'submit';
      u.send.classList.add('primary');
      u.askForm.append(u.askInput, u.send);
      const chip = (label, onClick) => {
        const c = h('button', 'chip', label);
        c.type = 'button';
        c.addEventListener('click', onClick);
        return c;
      };
      for (const label of ['Shorter', 'More detail', 'Simpler words', 'Fix mistakes']) u.chips.append(chip(label, () => this.ask(label)));
      for (const [label, type, instruction] of TURN_INTO) {
        const c = chip(label, () => this.ask(instruction || `Turn it into a ${type} note (type="${type}"), keeping what it says.`, { label: `Turning it into ${label.toLowerCase()}…` }));
        c.dataset.type = type;
        u.turnChips.append(c);
      }
      for (const [label, question] of ASK_CHIPS) u.askChips.append(chip(label, () => this.ask(question || label, { question: true })));
      const spinner = h('i', 'spinner');
      u.busyRow.append(spinner, u.busyText, h('span', 'pop-spacer'), u.cancelAsk);
      pop.append(u.main, u.editRow, u.askForm, u.chips, u.turnLabel, u.turnChips, u.askChips, u.busyRow);
      this.layer.append(pop);

      u.edit.addEventListener('click', () => this.startEdit(this.selected));
      u.rewrite.addEventListener('click', () => this.showAsk('rewrite'));
      u.ask.addEventListener('click', () => this.showAsk('question'));
      u.source.addEventListener('click', () => this.selected?.source && this.onShowSource?.(this.selected));
      u.remove.addEventListener('click', () => this.remove(this.selected));
      u.done.addEventListener('click', () => this.finishEdit());
      for (const b of [u.bold, u.mark, u.list, u.numbered]) b.addEventListener('mousedown', (e) => e.preventDefault());
      u.bold.addEventListener('click', () => this.editStep(() => document.execCommand('bold')));
      u.mark.addEventListener('click', () => this.editStep(() => highlightSelection()));
      u.list.addEventListener('click', () => this.editStep(() => document.execCommand('insertUnorderedList')));
      u.numbered.addEventListener('click', () => this.editStep(() => document.execCommand('insertOrderedList')));
      u.askForm.addEventListener('submit', (e) => {
        e.preventDefault();
        const text = u.askInput.value.trim();
        if (text) this.ask(text, { question: u.pop.dataset.mode === 'question' });
      });
      u.cancelAsk.addEventListener('click', () => this.asking?.abort.abort());
      pop.addEventListener('keydown', (e) => {
        if (e.key === 'Escape') {
          e.stopPropagation();
          if (this.editing) this.finishEdit();
          else if (pop.dataset.mode === 'rewrite' || pop.dataset.mode === 'question') {
            const opener = pop.dataset.mode === 'rewrite' ? u.rewrite : u.ask;
            this.showPop('main');
            opener.focus();
          } else this.select(null, { focus: true });
        }
      });

      this.page.addEventListener('pointerdown', (e) => this.pointerDown(e));
      this.page.addEventListener('click', (e) => {
        const time = e.target.closest?.('.ann-time');
        if (time && this.noteAt(time)) this.onPlayAt?.(Number(time.dataset.at));
      });
      this.page.addEventListener('dblclick', (e) => this.doubleClick(e));
      this.scroller.addEventListener('scroll', () => {
        this.positionUi();
        if (this.autoScrolling) return;
        // Scrolled away from the newest note: stop following until asked.
        const last = this.notes.at(-1) || this.sections.at(-1);
        if (!last) return;
        const bottom = (last.y + (last.h || 0)) * this.zoom;
        const view = this.scroller;
        this.setFollowing(bottom > view.scrollTop - 40 && bottom < view.scrollTop + view.clientHeight + 140);
      }, { passive: true });
      this.scroller.addEventListener('scrollend', () => {
        clearTimeout(this.autoTimer);
        this.autoScrolling = false;
      });
      this.scroller.addEventListener('keydown', (e) => this.keyDown(e));
      window.addEventListener('resize', () => this.positionUi());
      document.addEventListener('pointerdown', (e) => {
        if (pop.contains(e.target) || this.page.contains(e.target) || this.panel?.contains(e.target)) return;
        // Undo and Redo deal with an open edit themselves.
        if (e.target.closest?.('[data-keeps-edit]')) return;
        if (this.editing) this.finishEdit();
        if (this.selected && !this.asking) this.select(null);
      });
    }

    wire(note) {
      const el = note.el;
      el.addEventListener('mouseenter', () => this.onHoverSource?.(note));
      el.addEventListener('mouseleave', () => this.onHoverSource?.(null));
      // Reached with Tab: select it, so its toolbar is next in the tab order.
      el.addEventListener('focus', () => {
        if (el.matches(':focus-visible') && this.selected !== note && !this.dragging && !this.editing) this.select(note);
      });
    }

    // The buttons that show on a note under the pointer: Rewrite (the toolbar's,
    // one click closer) and a handle to drag it by. The toolbar and the keyboard
    // reach both, so they're left out of the tab order.
    noteTools() {
      const tools = h('div', 'note-tools');
      tools.dataset.deco = '';
      tools.setAttribute('aria-hidden', 'true');
      const tool = (className, icon, title) => {
        const b = h(className === 'grip' ? 'span' : 'button', `note-tool ${className}`);
        if (b.tagName === 'BUTTON') b.type = 'button';
        b.tabIndex = -1;
        b.title = title;
        const s = svg('svg', { viewBox: '0 0 24 24', 'aria-hidden': 'true' });
        s.append(svg('use', { href: `#${icon}` }));
        b.append(s);
        tools.append(b);
      };
      if (this.requestEdit) tool('rewrite', 'i-refresh', 'Have the AI redo this note');
      tool('grip', 'i-grip', 'Drag to move');
      return tools;
    }

    // Notes in reading order, for the keyboard.
    readingOrder() {
      return [...this.notes].filter((n) => n.el).sort((a, b) => a.order - b.order);
    }

    // The one note Tab reaches (the selected one, or else the first); arrows move from it.
    tabStop() {
      return this.selected && this.notes.includes(this.selected) ? this.selected : this.readingOrder()[0] || null;
    }

    updateTabStops() {
      const stop = this.tabStop();
      for (const note of this.notes) if (note.el) setTabStop(note.el, note === stop);
    }

    noteAt(target) {
      const el = target.closest?.('.note');
      return el ? this.notes.find((n) => n.el === el) || null : null;
    }

    pointerDown(e) {
      if (e.button !== 0) return;
      const note = this.noteAt(e.target);
      const sectionEl = e.target.closest?.('.section-head');
      if (this.editing && note === this.editing) return; // clicks inside the text place the cursor
      if (e.target.closest('.inline-editing')) return; // a label being retyped
      if (note && e.target.closest('.ann-time')) return; // a quote's time: plays the recording (on click)
      if (note && e.target.closest('.note-tool.rewrite')) {
        // The hover button: the note's toolbar, open at Rewrite.
        e.preventDefault();
        if (this.editing) this.finishEdit();
        if (this.asking?.note === note) {
          this.select(note);
          return;
        }
        this.select(note);
        this.showAsk('rewrite');
        return;
      }
      if (note && e.target.closest('.note-grip')) {
        e.preventDefault();
        if (this.asking?.note === note) this.toast?.('The AI is working on this note. Wait for it, or cancel.');
        else this.startResize(note, e);
        return;
      }
      if (this.editing) this.finishEdit();
      if (sectionEl && !note) {
        // A heading isn't a note: nothing stays selected (a double-click renames it).
        this.select(null);
        return;
      }
      if (!note) {
        this.select(null);
        return;
      }
      e.preventDefault();
      const start = { x: e.clientX, y: e.clientY, nx: note.x, ny: note.y };
      let moved = false;
      const move = (ev) => {
        const dx = (ev.clientX - start.x) / this.zoom;
        const dy = (ev.clientY - start.y) / this.zoom;
        if (!moved && Math.hypot(dx, dy) < 4) return;
        if (!moved) {
          moved = true;
          this.dragging = note;
          this.pen.finishAll();
          note.el.classList.add('dragging');
          this.select(note, { quiet: true });
          this.ui.pop.hidden = true;
        }
        note.x = clamp(start.nx + dx, 0, PAGE_W - Math.min(note.w, PAGE_W));
        note.y = Math.max(0, start.ny + dy);
        note.el.style.left = `${note.x}px`;
        note.el.style.top = `${note.y}px`;
        this.resizePage();
        this.edgeScroll(ev.clientY);
      };
      const up = () => {
        window.removeEventListener('pointermove', move);
        window.removeEventListener('pointerup', up);
        window.removeEventListener('pointercancel', up);
        if (moved) {
          note.el.classList.remove('dragging');
          this.dragging = null;
          const before = { ...this.state(note), x: start.nx, y: start.ny, moved: note.moved };
          note.moved = true;
          this.pushUndo('Moved note', note, before);
          this.undoStack.at(-1).positionOnly = true;
          // Additions that came in during the drag, now that it counts as moved.
          this.flushAdds(note);
          this.select(note);
          this.resizePage();
        } else {
          this.select(note);
        }
      };
      window.addEventListener('pointermove', move);
      window.addEventListener('pointerup', up);
      window.addEventListener('pointercancel', up);
    }

    // The handle on a selected note's right edge: drag to change its width.
    startResize(note, e) {
      this.pen.finishAll();
      const start = { x: e.clientX, w: note.w };
      const startRect = { x: note.x, y: note.y, w: note.w, h: note.h };
      const before = { ...this.state(note) };
      const max = Math.max(note.w, this.widthLimit(note));
      note.el.classList.add('resizing');
      this.ui.pop.hidden = true;
      const move = (ev) => {
        const w = Math.round(clamp(start.w + (ev.clientX - start.x) / this.zoom, MIN_W, max));
        note.customW = w;
        note.w = w;
        note.el.style.width = `${w}px`;
      };
      const up = () => {
        window.removeEventListener('pointermove', move);
        window.removeEventListener('pointerup', up);
        window.removeEventListener('pointercancel', up);
        note.el.classList.remove('resizing');
        if (note.customW && Math.abs(note.customW - start.w) >= 2) {
          // Drawn again at the new width (boxes and underlines fit it), then the
          // notes around it make room.
          this.render(note, { was: startRect });
          this.compact();
          this.pushUndo('Resized note', note, before);
          this.undoStack.at(-1).positionOnly = true;
        } else {
          // Hardly moved: it stays as it was.
          note.customW = before.customW;
          note.w = start.w;
          note.el.style.width = `${start.w}px`;
        }
        this.select(note);
      };
      window.addEventListener('pointermove', move);
      window.addEventListener('pointerup', up);
      window.addEventListener('pointercancel', up);
    }

    // How wide a note may get: to the page's edge, or to the note beside it on
    // the right that comes before it (widening past that would push this one
    // below it).
    widthLimit(note) {
      let max = PAGE_W - note.x - (note.moved ? 0 : MARGIN);
      for (const n of this.notes) {
        if (n === note || !n.el || n.moved || n.order > note.order) continue;
        if (n.x >= note.x + note.w - 1 && n.y < note.y + note.h && n.y + n.h > note.y) max = Math.min(max, n.x - COL_GAP - note.x);
      }
      return Math.max(MIN_W, Math.round(max));
    }

    // Alt+Shift+Left/Right: the selected note a step narrower or wider. Steps in
    // a row are one undo.
    resizeBy(note, dw) {
      if (['diagram', 'chart'].includes(note.data.type) || this.asking?.note === note) return;
      const w = clamp(note.w + dw, MIN_W, Math.max(note.w, this.widthLimit(note)));
      if (w === note.w) return;
      const last = this.undoStack.at(-1);
      const joining = last?.note === note && last.resizeStep && Date.now() - last.resizeStep < 1500;
      const before = joining ? last.before : { ...this.state(note) };
      this.pen.finishAll();
      note.customW = w;
      this.render(note, { was: { x: note.x, y: note.y, w: note.w, h: note.h } });
      this.compact();
      if (joining) {
        last.after = this.state(note);
        last.resizeStep = Date.now();
        this.changed();
      } else {
        this.pushUndo('Resized note', note, before);
        Object.assign(this.undoStack.at(-1), { resizeStep: Date.now(), positionOnly: true });
      }
      this.positionUi();
      this.announce?.(`Width ${w}`);
    }

    // Alt+arrow keys: moves the selected note a step. Steps in a row are one undo.
    nudge(note, [dx, dy]) {
      const last = this.undoStack.at(-1);
      const joining = last?.note === note && last.nudge && Date.now() - last.nudge < 1500;
      const before = joining ? last.before : { ...this.state(note) };
      note.x = clamp(note.x + dx, 0, PAGE_W - Math.min(note.w, PAGE_W));
      note.y = Math.max(0, note.y + dy);
      note.moved = true;
      note.el.style.left = `${note.x}px`;
      note.el.style.top = `${note.y}px`;
      if (joining) {
        last.after = this.state(note);
        last.nudge = Date.now();
      } else {
        this.pushUndo('Moved note', note, before);
        Object.assign(this.undoStack.at(-1), { nudge: Date.now(), positionOnly: true });
      }
      this.resizePage();
      this.positionUi();
      note.el.scrollIntoView({ block: 'nearest' });
    }

    // Dragging near the top or bottom edge scrolls the page.
    edgeScroll(clientY) {
      const box = this.scroller.getBoundingClientRect();
      const zone = 48;
      if (clientY > box.bottom - zone) this.scroller.scrollTop += 14;
      else if (clientY < box.top + zone) this.scroller.scrollTop -= 14;
    }

    // Double-click on an empty spot: a new note of your own, there.
    doubleClick(e) {
      const head = e.target.closest?.('.section-head');
      if (head) {
        // Double-clicking a heading renames it.
        const section = this.sections.find((s) => s.el === head);
        if (section && !head.querySelector('[contenteditable="plaintext-only"]')) this.renameSection(section);
        return;
      }
      const note = this.noteAt(e.target);
      if (note) {
        this.editAt(note, e);
        return;
      }
      const page = this.page.getBoundingClientRect();
      const x = clamp((e.clientX - page.left) / this.zoom - NOTE_PAD, 0, PAGE_W - COL_W);
      const y = Math.max(0, (e.clientY - page.top) / this.zoom - NOTE_PAD);
      this.addOwnNote({ x, y });
    }

    // Double-click on a note: edit what's under the pointer. Text gets a cursor
    // where you clicked; a box, arrow label, value or chart label is retyped in
    // place; anywhere else on a diagram, chart or formula opens its form.
    editAt(note, e) {
      if (this.editing === note || e.target.closest('.inline-editing, .note-grip, .note-tool, .ann-time')) return;
      if (this.asking?.note === note) {
        this.toast?.('The AI is working on this note. Wait for it, or cancel.');
        return;
      }
      const type = note.data.type;
      const node = e.target.closest('.diagram-label');
      const edge = e.target.closest('.diagram-edge-label');
      const value = e.target.closest('.chart-value');
      const label = e.target.closest('.chart-label');
      if (type === 'diagram' && node) {
        const target = note.data.diagram.nodes.find((n) => n.id === node.dataset.node);
        if (target) this.inlineEdit(note, node.querySelector('span'), target.label, (text, data) => {
          const n = data.diagram.nodes.find((x) => x.id === target.id);
          if (n && text) n.label = clip(text, 80);
        }, 'Box text');
        return;
      }
      if (type === 'diagram' && edge) {
        const at = Number(edge.dataset.edge);
        this.inlineEdit(note, edge, note.data.diagram.edges[at]?.label || '', (text, data) => {
          if (data.diagram.edges[at]) data.diagram.edges[at].label = clip(text, Core.MAX_EDGE_LABEL);
        }, 'Arrow label');
        return;
      }
      if (type === 'chart' && (value || label)) {
        const at = Number((value || label).dataset.point);
        const point = note.data.chart.points[at];
        if (!point) return;
        this.inlineEdit(note, value || label, value ? String(point.value) : point.label, (text, data) => {
          const p = data.chart.points[at];
          if (!p) return;
          if (value) {
            const n = parseFloat(text.replace(/[^0-9.eE+-]/g, ''));
            if (Number.isFinite(n)) p.value = n;
            else this.toast?.(`Type a number: the value stays ${p.value}.`);
          } else if (text) {
            p.label = clip(text, 30);
          }
        }, value ? 'Value' : 'Label');
        return;
      }
      const formula = e.target.closest('.mx-display');
      this.startEdit(note, { at: { x: e.clientX, y: e.clientY }, formula: formula ? [...note.el.querySelectorAll('.mx-display')].indexOf(formula) : -1 });
    }

    // Retypes one label of a diagram or chart in place: Enter or clicking away
    // keeps it, Esc puts it back. `apply(text, data)` writes it into a copy of
    // the note's data.
    inlineEdit(note, el, text, apply, name = 'Label') {
      if (!el) return;
      this.finishInline(true);
      if (this.editing) this.finishEdit();
      this.pen.finishAll();
      this.select(note, { quiet: true });
      this.ui.pop.hidden = true;
      el.textContent = text;
      el.classList.add('inline-editing');
      el.setAttribute('role', 'textbox');
      el.setAttribute('aria-label', `${name} (Enter to keep, Esc to undo)`);
      el.contentEditable = 'plaintext-only';
      el.spellcheck = true;
      el.focus();
      const range = document.createRange();
      range.selectNodeContents(el);
      getSelection().removeAllRanges();
      getSelection().addRange(range);
      let done = false;
      const finish = (save) => {
        if (done) return;
        done = true;
        if (this.inlineEditing?.finish === finish) this.inlineEditing = null;
        el.removeEventListener('blur', onBlur);
        el.removeEventListener('keydown', onKey);
        const next = oneLine(el.textContent);
        if (save && next !== oneLine(text) && this.notes.includes(note)) {
          const before = this.state(note);
          const data = structuredClone(note.data);
          apply(next, data);
          note.data = data;
          this.render(note);
          this.settle();
          this.compact();
          if (toMarkup(before.data) !== toMarkup(note.data)) this.pushUndo('Edited note', note, before);
        } else if (note.el) {
          this.render(note);
        }
        if (this.selected === note && note.el) {
          this.showPop('main');
          note.el.focus({ preventScroll: true });
        }
        this.changed();
        // Additions that came in meanwhile.
        if (this.notes.includes(note)) this.flushAdds(note);
      };
      this.inlineEditing = { note, finish };
      const onBlur = () => finish(true);
      const onKey = (e) => {
        e.stopPropagation();
        if (e.key === 'Enter') {
          e.preventDefault();
          finish(true);
        } else if (e.key === 'Escape') {
          e.preventDefault();
          finish(false);
        }
      };
      el.addEventListener('blur', onBlur);
      el.addEventListener('keydown', onKey);
    }

    // Ends a label being retyped in place: kept (`save`) or put back.
    finishInline(save) {
      this.inlineEditing?.finish(save);
    }

    // A note of your own: at `at` ({ x, y }), or else where the next note would go.
    addOwnNote(at = null) {
      this.finishEdit();
      const section = at ? [...this.sections].reverse().find((s) => s.y <= at.y) || this.currentSection(null) : this.currentSection(null);
      const note = this.newNote(`<note type="summary" title=""><p>${PLACEHOLDER}</p></note>`, null, { animate: false, section });
      if (!note) return;
      note.fresh = true; // dropped again if nothing gets written in it
      if (at) {
        note.x = at.x;
        note.y = at.y;
        note.moved = true;
        note.el.style.left = `${at.x}px`;
        note.el.style.top = `${at.y}px`;
      }
      this.pushUndo('Added note', note, null);
      this.select(note);
      note.el.scrollIntoView({ block: 'nearest', behavior: reducedMotion.matches ? 'auto' : 'smooth' });
      this.startEdit(note, { selectAll: true });
    }

    keyDown(e) {
      if (this.editing) return;
      const mod = e.metaKey || e.ctrlKey;
      if (mod && e.key.toLowerCase() === 'z') {
        e.preventDefault();
        if (e.shiftKey) this.redo();
        else this.undo();
        return;
      }
      if (mod && e.key.toLowerCase() === 'y') {
        e.preventDefault();
        this.redo();
        return;
      }
      if (e.target.closest?.('.ann-time') && (e.key === 'Enter' || e.key === ' ')) return; // the button's own
      if (!this.selected) return;
      if ((e.key === 'ArrowLeft' || e.key === 'ArrowRight') && e.altKey && e.shiftKey) {
        e.preventDefault();
        this.resizeBy(this.selected, e.key === 'ArrowLeft' ? -16 : 16);
        return;
      }
      if (['ArrowDown', 'ArrowRight', 'ArrowUp', 'ArrowLeft'].includes(e.key) && e.altKey) {
        e.preventDefault();
        this.nudge(this.selected, { ArrowLeft: [-16, 0], ArrowRight: [16, 0], ArrowUp: [0, -16], ArrowDown: [0, 16] }[e.key]);
        return;
      }
      if (['ArrowDown', 'ArrowRight', 'ArrowUp', 'ArrowLeft'].includes(e.key) && e.target === this.selected.el) {
        e.preventDefault();
        const order = this.readingOrder();
        const i = order.indexOf(this.selected) + (e.key === 'ArrowDown' || e.key === 'ArrowRight' ? 1 : -1);
        const next = order[Math.max(0, Math.min(order.length - 1, i))];
        if (next && next !== this.selected) {
          this.select(next);
          next.el.scrollIntoView({ block: 'nearest', behavior: reducedMotion.matches ? 'auto' : 'smooth' });
        }
        return;
      }
      if (e.key === 'Delete' || e.key === 'Backspace') {
        e.preventDefault();
        this.remove(this.selected);
      } else if (e.key === 'Enter') {
        e.preventDefault();
        this.startEdit(this.selected);
      } else if (e.key === 'Escape') {
        this.select(null, { focus: true });
      }
    }

    select(note, { quiet = false, focus = false } = {}) {
      if (this.selected && this.selected !== note) this.selected.el?.classList.remove('selected');
      this.selected = note;
      this.hideAsk();
      this.updateTabStops();
      if (!note) {
        this.ui.pop.hidden = true;
        if (focus) this.scroller.focus({ preventScroll: true });
        return;
      }
      note.el.classList.add('selected');
      if (!quiet) {
        this.showPop('main');
        note.el.focus({ preventScroll: true });
      }
    }

    showPop(mode) {
      const u = this.ui;
      const note = this.selected;
      if (!note) return;
      // While the AI works on this note, its toolbar shows that (and Cancel).
      if (this.asking?.note === note && mode !== 'busy') mode = 'busy';
      const asking = mode === 'rewrite' || mode === 'question';
      u.main.hidden = mode !== 'main' && !asking;
      u.editRow.hidden = mode !== 'edit';
      u.askForm.hidden = !asking;
      u.chips.hidden = u.turnLabel.hidden = u.turnChips.hidden = mode !== 'rewrite';
      u.askChips.hidden = mode !== 'question';
      u.busyRow.hidden = mode !== 'busy';
      u.rewrite.classList.toggle('on', mode === 'rewrite');
      u.ask.classList.toggle('on', mode === 'question');
      // Formatting is for notes edited in place, not the ones with a form.
      const editable = !['diagram', 'chart', 'equation'].includes(note.data.type);
      u.bold.hidden = u.mark.hidden = u.list.hidden = u.numbered.hidden = !(mode === 'edit' && editable && note.data.type !== 'code');
      u.source.hidden = !note.source;
      if (note.source) u.source.querySelector('span').textContent = Core.formatTime(note.source.start);
      u.rewrite.hidden = u.ask.hidden = !this.requestEdit;
      // Turning a note into the format it already is does nothing (a summary
      // can still become bullets if it isn't a list yet).
      const isList = /<[uo]l\b/i.test(note.data.html || '');
      for (const c of u.turnChips.children) c.hidden = c.dataset.type === note.data.type && (c.dataset.type !== 'summary' || isList);
      u.rewrite.setAttribute('aria-expanded', String(mode === 'rewrite'));
      u.ask.setAttribute('aria-expanded', String(mode === 'question'));
      u.pop.hidden = false;
      u.pop.dataset.mode = mode;
      this.positionUi();
    }

    positionUi() {
      const pop = this.ui?.pop;
      const note = this.selected;
      if (!pop || pop.hidden || !note?.el) return;
      const box = note.el.getBoundingClientRect();
      const view = this.scroller.getBoundingClientRect();
      const height = pop.offsetHeight;
      const width = pop.offsetWidth;
      let top = box.top - height - 8;
      if (top < view.top + 4) top = Math.min(box.bottom + 8, view.bottom - height - 4);
      const left = clamp(box.left, view.left + 6, Math.max(view.left + 6, view.right - width - 6));
      pop.style.top = `${Math.round(top)}px`;
      pop.style.left = `${Math.round(left)}px`;
      const offscreen = box.bottom < view.top || box.top > view.bottom;
      pop.classList.toggle('away', offscreen);
      if (this.panel) this.positionPanel();
    }

    // The toolbar's Rewrite (change the note) or Ask (a question about it).
    showAsk(mode) {
      const u = this.ui;
      if (u.pop.dataset.mode === mode) {
        this.showPop('main');
        return;
      }
      const rewrite = mode === 'rewrite';
      u.askInput.value = '';
      u.askInput.placeholder = rewrite ? 'How should it change?' : 'What do you want to know?';
      u.askInput.setAttribute('aria-label', rewrite ? 'How should the AI change this note?' : 'Your question about this note');
      u.send.querySelector('span').textContent = rewrite ? 'Rewrite' : 'Ask';
      u.send.querySelector('use').setAttribute('href', rewrite ? '#i-spark' : '#i-ask');
      u.send.title = rewrite ? 'Have the AI rewrite this note' : 'Ask the AI; the answer goes right below this note';
      this.showPop(mode);
      u.askInput.focus();
    }

    hideAsk() {
      if (this.ui) this.ui.askInput.value = '';
    }

    // --- Undo ---------------------------------------------------------------

    // Everything about a note that an action can change.
    state(note) {
      return { data: note.data, x: note.x, y: note.y, moved: note.moved, section: note.section, source: note.source, customW: note.customW };
    }

    restoreState(note, s) {
      Object.assign(note, { data: s.data, x: s.x, y: s.y, moved: s.moved, section: s.section, source: s.source, customW: s.customW });
      this.render(note);
    }

    // `before` is the note's state before the action, or null if it was added.
    pushUndo(label, note, before, { removed = false, index = -1 } = {}) {
      const after = removed ? null : this.state(note);
      this.undoStack.push({ label, note, before, after, index });
      if (this.undoStack.length > 100) this.undoStack.shift();
      this.redoStack = [];
      this.changed();
    }

    apply(entry, to) {
      const { note } = entry;
      const target = to === 'before' ? entry.before : entry.after;
      const present = this.notes.includes(note);
      if (target?.section) this.ensureSection(target.section);
      if (entry.positionOnly && target && present) {
        // A move or a resize: only where it is and how wide.
        const resized = target.customW !== note.customW;
        Object.assign(note, { x: target.x, y: target.y, moved: target.moved, customW: target.customW });
        if (resized) this.render(note);
        this.glide(note.el);
        note.el.style.left = `${note.x}px`;
        note.el.style.top = `${note.y}px`;
      } else if (!target) {
        if (present) this.detach(note);
      } else if (!present) {
        const at = entry.index >= 0 ? Math.min(entry.index, this.notes.length) : this.notes.length;
        this.notes.splice(at, 0, note);
        note.el = null;
        Object.assign(note, { data: target.data, x: target.x, y: target.y, moved: target.moved, section: target.section, source: target.source, customW: target.customW });
        this.render(note);
      } else {
        // A moved note keeps where growing notes pushed it down the page since
        // (the same rule as Cancel); only its content and x go back.
        this.restoreState(note, note.moved && target.moved ? { ...target, y: note.y } : target);
      }
      this.settle();
      this.compact();
      this.changed();
    }

    // A note brought back by Undo whose section heading was removed meanwhile:
    // the heading comes back too.
    ensureSection(section) {
      if (this.sections.includes(section)) return;
      this.sections.push(section);
      this.sections.sort((a, b) => sectionOrder(this, a) - sectionOrder(this, b));
      section.el = null;
      this.renderSection(section, false);
    }

    undo() {
      // Not while an input method is composing a word in the open note.
      if (this.editHistory?.composing) return;
      // In an open note, its own steps come first.
      if (this.canStepEdit(true)) {
        this.stepEdit(true);
        return;
      }
      // Steps undone in the open note can still be redone: it stays open.
      if (this.editHistory?.redo.length) return;
      // An edit still open (with nothing left to undo in it) is the step
      // undone: it's closed, unchanged (a note of your own never written in
      // goes), and nothing else changes.
      if (this.editing || this.inlineEditing) {
        this.finishInline(false);
        this.finishEdit({ save: false });
        this.changed();
        return;
      }
      const entry = this.undoStack.pop();
      if (!entry) return;
      this.apply(entry, 'before');
      this.redoStack.push(entry);
      this.changed(); // after the stacks change, so Undo and Redo buttons are right
      this.announce?.(`Undid: ${entry.label}`);
    }

    redo() {
      if (this.editHistory?.composing) return;
      if (this.canStepEdit(false)) {
        this.stepEdit(false);
        return;
      }
      // An edit still open is kept first, as clicking anywhere else would (a
      // saved change ends what Redo had).
      this.finishInline(true);
      this.finishEdit();
      const entry = this.redoStack.pop();
      if (!entry) return;
      this.apply(entry, 'after');
      this.undoStack.push(entry);
      this.changed();
      this.announce?.(`Redid: ${entry.label}`);
    }

    detach(note) {
      const i = this.notes.indexOf(note);
      if (i !== -1) this.notes.splice(i, 1);
      if (this.selected === note) this.select(null);
      note.el?.remove();
      note.el = null;
      this.updateTabStops();
    }

    remove(note) {
      if (!note) return;
      if (this.inlineEditing?.note === note) this.finishInline(false);
      if (this.asking?.note === note) this.asking.abort.abort();
      if (this.editing === note) this.finishEdit({ save: false });
      const index = this.notes.indexOf(note);
      const before = this.state(note);
      this.select(null, { focus: true });
      const el = note.el;
      el.classList.add('erasing');
      // Out of the model right away; the element fades, then goes.
      this.notes.splice(index, 1);
      note.el = null;
      setTimeout(() => el.remove(), reducedMotion.matches ? 0 : 220);
      this.compact();
      this.updateTabStops();
      this.undoStack.push({ label: 'Deleted note', note, before, after: null, index });
      this.redoStack = [];
      this.changed();
      this.toast?.('Note deleted', { action: 'Undo', onAction: () => this.undoIf(note) });
    }

    // The "Note deleted" toast's Undo: that note comes back, whatever else
    // happened since (an edit still open is kept first).
    undoIf(note) {
      this.finishInline(true);
      this.finishEdit();
      const at = this.undoStack.findLastIndex((entry) => entry.note === note && entry.after === null);
      if (at === -1 || this.notes.includes(note)) return true;
      if (at === this.undoStack.length - 1) {
        this.undo();
        return true;
      }
      const [entry] = this.undoStack.splice(at, 1);
      this.apply(entry, 'before');
      this.redoStack = [];
      this.changed();
      this.announce?.(`Undid: ${entry.label}`);
      return true;
    }

    // --- Editing by hand ----------------------------------------------------

    startEdit(note, { selectAll = false, at = null, formula = -1 } = {}) {
      if (!note || this.editing === note) return;
      if (this.asking?.note === note) {
        this.toast?.('The AI is working on this note. Wait for it, or cancel.');
        return;
      }
      this.finishInline(true);
      if (this.editing) this.finishEdit();
      this.pen.finishAll();
      this.select(note, { quiet: true });
      // Double-clicked: the spot under the pointer, found before an empty title
      // line goes in above the text and moves it down.
      const point = at && document.caretPositionFromPoint?.(at.x, at.y);
      this.editing = note;
      note.editBefore = this.state(note);
      note.el.classList.add('editing');
      const type = note.data.type;
      if (type === 'diagram' || type === 'chart' || type === 'equation') {
        this.openPanel(note);
        this.showPop('edit');
        // A formula that was double-clicked: its field gets the cursor.
        if (formula >= 0) this.panel?.querySelectorAll('.panel-input.mono')[formula]?.focus();
        this.changed(); // the Undo arrow now stops the edit
        return;
      }
      const title = note.el.querySelector('.note-title');
      const body = note.el.querySelector(type === 'code' ? 'pre' : '.note-text') || note.el.querySelector('.note-body');
      // Formulas stay whole: edit them as text in the box that opens for them.
      for (const mx of note.el.querySelectorAll('.mx')) mx.contentEditable = 'false';
      // An empty title line goes in under the note's kind.
      if (!title) note.el.querySelector('.note-kind').after(h('h3', 'note-title'));
      const titleEl = note.el.querySelector('.note-title');
      titleEl.contentEditable = 'plaintext-only';
      titleEl.dataset.placeholder = 'Title';
      body.contentEditable = type === 'code' ? 'plaintext-only' : 'true';
      body.dataset.placeholder = 'Write here';
      for (const el of [titleEl, body]) {
        el.spellcheck = true;
        el.addEventListener('keydown', (e) => this.editKey(e, el === titleEl, body));
        el.addEventListener('beforeinput', (e) => this.beforeEdit(e));
        el.addEventListener('input', (e) => this.afterEdit(e));
        el.addEventListener('compositionstart', () => this.composing(true));
        el.addEventListener('compositionend', () => this.composing(false));
        el.addEventListener('paste', (e) => {
          e.preventDefault();
          this.editStep(() => document.execCommand('insertText', false, e.clipboardData.getData('text/plain')));
        });
      }
      note.editEls = { title: titleEl, body };
      this.editHistory = { undo: [], redo: [], kind: null, at: 0, pending: null, composing: false, compose: null };
      this.showPop('edit');
      // The cursor goes where the pointer was, in the title or the text.
      const into = point && [titleEl, body].find((el) => el.contains(point.offsetNode));
      if (into) {
        into.focus();
        getSelection().collapse(point.offsetNode, point.offset);
      } else {
        body.focus();
        const range = document.createRange();
        range.selectNodeContents(body);
        if (!selectAll) range.collapse(false);
        getSelection().removeAllRanges();
        getSelection().addRange(range);
      }
      this.positionUi();
      this.changed(); // the Undo arrow now stops the edit
    }

    editKey(e, isTitle, body) {
      if (e.isComposing) {
        // The input method's own keys; the note may still grow.
      } else if (e.key === 'Escape') {
        e.preventDefault();
        e.stopPropagation();
        this.finishEdit();
      } else if (isTitle && e.key === 'Enter') {
        e.preventDefault();
        body.focus();
      } else if ((e.metaKey || e.ctrlKey) && e.key.toLowerCase() === 'b' && !isTitle) {
        e.preventDefault();
        this.editStep(() => document.execCommand('bold'));
      } else if ((e.metaKey || e.ctrlKey) && (e.key.toLowerCase() === 'z' || (e.key.toLowerCase() === 'y' && !e.metaKey))) {
        e.preventDefault();
        this.stepEdit(e.key.toLowerCase() === 'z' && !e.shiftKey);
      }
      requestAnimationFrame(() => {
        if (this.editing) {
          this.editing.h = this.editing.el.offsetHeight;
          this.positionUi();
        }
      });
    }

    // --- Undo inside an open note -------------------------------------------
    // While a note is open for editing, Ctrl/⌘+Z and Shift+Ctrl/⌘+Z (and the
    // Undo and Redo arrows) step through its own history: copies of the title
    // and the text, with the cursor. So a highlight, which the browser's own
    // undo doesn't know about, undoes like everything else. (Copied nodes, not
    // HTML: the page's CSP would drop inline styles parsed from HTML. The cursor
    // is kept as a path into the copy, which has the same shape.)

    editSnapshot() {
      const els = this.editing?.editEls;
      if (!els) return null;
      const selection = getSelection();
      const range = selection.rangeCount ? selection.getRangeAt(0) : null;
      const inside = range && [els.title, els.body].find((el) => el.contains(range.startContainer) && el.contains(range.endContainer));
      return {
        text: editText(els),
        title: [...els.title.childNodes].map((n) => n.cloneNode(true)),
        body: [...els.body.childNodes].map((n) => n.cloneNode(true)),
        at: inside === els.title ? 'title' : 'body',
        caret: inside ? [pathTo(inside, range.startContainer), range.startOffset, pathTo(inside, range.endContainer), range.endOffset] : null,
      };
    }

    // After a change: `snapshot` (from before it) is what Undo goes back to.
    // Typing (or deleting, or one drag) in a row is one step.
    recordEdit(kind, snapshot) {
      const history = this.editHistory;
      if (!history || !snapshot || !this.editing?.editEls || snapshot.text === editText(this.editing.editEls)) return;
      const now = Date.now();
      const joining = kind !== 'other' && history.kind === kind && now - history.at < 1500;
      const hadRedo = history.redo.length > 0;
      history.kind = kind;
      history.at = now;
      history.redo = [];
      let dropped = null;
      if (!joining) {
        history.undo.push(snapshot);
        if (history.undo.length > 200) dropped = history.undo.shift();
      }
      // The Undo and Redo arrows.
      if (!joining || hadRedo) this.changed();
      // The step it made (and the oldest one that made room for it), if any.
      return joining ? null : { snapshot, dropped };
    }

    // A change made here (a format button, Cmd+B, a paste): one step, if it
    // changed anything.
    editStep(fn) {
      if (!this.editHistory) return fn();
      this.editHistory.pending = null;
      const before = this.editSnapshot();
      const result = fn();
      this.recordEdit('other', before);
      return result;
    }

    // Typing, deleting, Enter, dropping: kept until the change happens (an
    // input that changes nothing isn't a step).
    beforeEdit(e) {
      const history = this.editHistory;
      if (!history) return;
      if (e.inputType === 'historyUndo' || e.inputType === 'historyRedo') {
        // The Edit menu's Undo and Redo (left alone while an input method is
        // composing a word).
        e.preventDefault();
        if (!e.isComposing && !history.composing) this.stepEdit(e.inputType === 'historyUndo');
        return;
      }
      // An input method's updates on the way to a word: recorded once, from
      // before it started (see composing()).
      if (e.isComposing || history.composing || /Composition/.test(e.inputType)) return;
      const kind = e.inputType === 'insertText' ? 'type' : /^delete(Content|Word)/.test(e.inputType) ? 'delete' : /^(deleteByDrag|insertFromDrop)$/.test(e.inputType) ? 'drag' : 'other';
      history.pending = { kind, snapshot: this.editSnapshot() };
    }

    afterEdit(e) {
      const history = this.editHistory;
      if (!history?.pending || !e.isTrusted) return;
      const { kind, snapshot, compose } = history.pending;
      history.pending = null;
      const step = this.recordEdit(kind, snapshot);
      if (compose && history.compose) history.compose.step = step;
    }

    // Typing through an input method (pinyin, kana…): one step for the word,
    // however long it takes to pick it.
    composing(on) {
      const history = this.editHistory;
      if (!history) return;
      history.composing = on;
      if (on) {
        const snapshot = this.editSnapshot();
        history.pending = { kind: 'type', snapshot, compose: true };
        // How things stood, in case it's called off.
        history.compose = { text: snapshot?.text, redo: history.redo, step: null };
      } else {
        const compose = history.compose;
        history.compose = null;
        history.at = Date.now();
        if (compose && this.editing?.editEls && compose.text === editText(this.editing.editEls)) {
          // Called off (Esc, or focus moved away), so nothing changed: its step
          // goes (and the oldest one it pushed out comes back), Redo has what
          // it had, and the next typing is a step of its own.
          const step = compose.step;
          if (step && history.undo.at(-1) === step.snapshot) {
            history.undo.pop();
            if (step.dropped) history.undo.unshift(step.dropped);
          }
          history.redo = compose.redo;
          history.kind = null;
          history.pending = null;
        }
      }
      this.changed(); // the arrows are off while a word is being composed
    }

    canStepEdit(back) {
      const history = this.editHistory;
      return Boolean(history && !history.composing && (back ? history.undo : history.redo).length);
    }

    stepEdit(back) {
      const history = this.editHistory;
      const note = this.editing;
      if (!history || !note?.editEls || history.composing) return;
      const snapshot = (back ? history.undo : history.redo).pop();
      if (!snapshot) return;
      (back ? history.redo : history.undo).push(this.editSnapshot());
      history.kind = null;
      history.pending = null;
      const { title, body } = note.editEls;
      title.replaceChildren(...snapshot.title);
      body.replaceChildren(...snapshot.body);
      const el = snapshot.at === 'title' ? title : body;
      el.focus({ preventScroll: true });
      placeCaret(el, snapshot.caret);
      note.h = note.el.offsetHeight;
      this.positionUi();
      this.changed();
    }

    // What the Undo and Redo arrows would do now: a label, or '' if nothing.
    historyLabels() {
      if (this.editHistory?.composing) return { undo: '', redo: '' };
      const editing = Boolean(this.editing || this.inlineEditing);
      return {
        undo: this.canStepEdit(true) ? 'Change in this note' : this.editHistory?.redo.length ? '' : editing ? 'Stop editing' : this.undoStack.at(-1)?.label || '',
        redo: this.canStepEdit(false) ? 'Change in this note' : this.redoStack.at(-1)?.label || '',
      };
    }

    // Saves (or drops) a hand edit, and draws the note fresh.
    finishEdit({ save = true } = {}) {
      const note = this.editing;
      if (!note) return;
      this.editing = null;
      this.editHistory = null;
      this.closePanel(save);
      note.el.classList.remove('editing');
      const before = note.editBefore;
      delete note.editBefore;
      const wasFresh = Boolean(note.fresh);
      if (note.editEls && save) {
        const { title, body } = note.editEls;
        const data = { ...note.data, title: clip(oneLine(title.textContent), 90) };
        if (data.type === 'code') {
          data.code = { ...data.code, text: body.innerText.replace(/ /g, ' ').replace(/\s+$/, '') };
        } else {
          const clean = cleanInto(body, document.createElement('div'));
          tidyBlocks(clean);
          data.html = clean.innerHTML;
        }
        note.data = data;
      } else if (!save && before) {
        note.data = before.data;
        // Back where it was across; down the page it stays wherever a growing
        // note pushed it meanwhile.
        note.x = before.x;
      }
      delete note.editEls;
      const changed = before && toMarkup(before.data) !== toMarkup(note.data);
      const blank = note.fresh && !note.data.title && oneLine(textOf(note.data.html)) === PLACEHOLDER;
      if (note.fresh && (blank || !hasContent(note.data))) {
        // A note of your own that was never written in: it just goes.
        if (this.undoStack.at(-1)?.note === note) this.undoStack.pop();
        this.detach(note);
        this.flushAdds(note); // anything the AI added to it becomes a note of its own
        this.compact();
        this.changed();
        return;
      }
      delete note.fresh;
      if (!hasContent(note.data)) {
        // Everything was deleted: the note goes (undo brings it back).
        const index = this.notes.indexOf(note);
        this.detach(note);
        this.flushAdds(note); // anything the AI added to it becomes a note of its own
        if (before) {
          this.undoStack.push({ label: 'Deleted note', note, before, after: null, index });
          this.redoStack = [];
        }
        this.compact();
        this.changed();
        return;
      }
      this.render(note);
      this.settle();
      this.compact();
      const added = this.undoStack.at(-1);
      if (wasFresh && added?.note === note && added.before === null) {
        // A note of your own: adding it and writing in it is one step to undo.
        added.after = this.state(note);
      } else if (changed) {
        this.undoStack.push({ label: 'Edited note', note, before, after: this.state(note) });
        this.redoStack = [];
      }
      this.changed();
      this.select(note);
      this.flushAdds(note);
    }

    // A small form for notes that aren't plain text: a diagram's boxes and arrows,
    // a chart's numbers, or formulas.
    openPanel(note) {
      this.closePanel(false);
      const panel = h('div', 'note-panel');
      panel.setAttribute('role', 'dialog');
      panel.setAttribute('aria-label', 'Edit note');
      const data = structuredClone(note.data);
      const update = () => {
        note.data = structuredClone(data);
        // Each preview starts from where the note was, so a box that's added
        // and removed again doesn't leave it shifted.
        this.render(note, { fromX: note.editBefore?.x });
        note.el.classList.add('editing');
        this.settle();
        this.resizePage();
        this.positionUi();
      };
      const field = (label, input) => {
        const wrap = h('label', 'panel-field');
        wrap.append(h('span', 'panel-label', label), input);
        return wrap;
      };
      const text = (value, onInput, placeholder = '') => {
        const input = h('input', 'input panel-input');
        input.type = 'text';
        input.value = value;
        input.placeholder = placeholder;
        input.addEventListener('input', () => {
          onInput(input.value);
          update();
        });
        return input;
      };
      const removeBtn = (onClick, label) => {
        const b = h('button', 'icon-btn small panel-x');
        b.type = 'button';
        b.title = label;
        b.setAttribute('aria-label', label);
        const s = svg('svg', { class: 'i', 'aria-hidden': 'true' });
        s.append(svg('use', { href: '#i-x' }));
        b.append(s);
        b.addEventListener('click', () => {
          onClick();
          update();
          rebuild();
        });
        return b;
      };
      const addBtn = (label, onClick) => {
        const b = h('button', 'btn ghost panel-add', label);
        b.type = 'button';
        b.addEventListener('click', () => {
          onClick();
          update();
          rebuild();
        });
        return b;
      };
      const content = h('div', 'panel-content');
      const rebuild = () => {
        content.replaceChildren();
        content.append(field('Title', text(data.title, (v) => (data.title = v))));
        if (data.type === 'diagram') {
          const dg = data.diagram;
          content.append(h('h4', 'panel-head', 'Boxes'));
          dg.nodes.forEach((n, i) => {
            const row = h('div', 'panel-row');
            const shape = h('select', 'select panel-select');
            for (const [value, label] of [['box', 'Box'], ['round', 'Oval'], ['diamond', 'Decision'], ['circle', 'Circle']]) shape.append(new Option(label, value, false, n.shape === value));
            shape.setAttribute('aria-label', 'Shape');
            shape.addEventListener('change', () => {
              n.shape = shape.value;
              update();
            });
            const label = text(n.label, (v) => (n.label = v || n.id), 'Label');
            label.setAttribute('aria-label', `Box ${i + 1}`);
            row.append(label, shape, removeBtn(() => {
              dg.edges = dg.edges.filter((e) => e.from !== n.id && e.to !== n.id);
              dg.nodes.splice(i, 1);
            }, 'Remove box'));
            content.append(row);
          });
          content.append(addBtn('Add a box', () => {
            let k = dg.nodes.length + 1;
            while (dg.nodes.some((n) => n.id === `b${k}`)) k++;
            dg.nodes.push({ id: `b${k}`, label: 'New box', shape: 'box' });
          }));
          content.append(h('h4', 'panel-head', 'Arrows'));
          const options = (select, value) => {
            for (const n of dg.nodes) select.append(new Option(clip(n.label, 24), n.id, false, n.id === value));
          };
          dg.edges.forEach((e, i) => {
            const row = h('div', 'panel-row arrow-row');
            const from = h('select', 'select panel-select');
            const to = h('select', 'select panel-select');
            options(from, e.from);
            options(to, e.to);
            from.setAttribute('aria-label', 'From');
            to.setAttribute('aria-label', 'To');
            from.addEventListener('change', () => {
              e.from = from.value;
              update();
            });
            to.addEventListener('change', () => {
              e.to = to.value;
              update();
            });
            const label = text(e.label, (v) => (e.label = v), 'Label');
            label.classList.add('short');
            row.append(from, h('span', 'panel-arrow', '→'), to, label, removeBtn(() => dg.edges.splice(i, 1), 'Remove arrow'));
            content.append(row);
          });
          if (dg.nodes.length >= 2) content.append(addBtn('Add an arrow', () => dg.edges.push({ from: dg.nodes[0].id, to: dg.nodes[1].id, label: '' })));
          const dir = h('select', 'select panel-select');
          dir.append(new Option('Top to bottom', 'down', false, dg.direction === 'down'), new Option('Left to right', 'right', false, dg.direction === 'right'));
          dir.addEventListener('change', () => {
            dg.direction = dir.value;
            update();
          });
          content.append(field('Direction', dir));
        } else if (data.type === 'chart') {
          const ch = data.chart;
          const kind = h('select', 'select panel-select');
          for (const [value, label] of [['bar', 'Bars'], ['line', 'Line'], ['pie', 'Pie']]) kind.append(new Option(label, value, false, ch.kind === value));
          kind.addEventListener('change', () => {
            ch.kind = kind.value;
            update();
          });
          content.append(field('Kind', kind));
          content.append(h('h4', 'panel-head', 'Values'));
          ch.points.forEach((p, i) => {
            const row = h('div', 'panel-row');
            const value = text(String(p.value), (v) => {
              const n = parseFloat(v);
              if (Number.isFinite(n)) p.value = n;
            }, 'Value');
            value.classList.add('short');
            value.inputMode = 'decimal';
            row.append(text(p.label, (v) => (p.label = v), 'Label'), value, removeBtn(() => ch.points.splice(i, 1), 'Remove value'));
            content.append(row);
          });
          content.append(addBtn('Add a value', () => ch.points.push({ label: 'New', value: 1 })));
          if (ch.kind !== 'pie') {
            content.append(field('Across the bottom', text(ch.x, (v) => (ch.x = v))));
            content.append(field('Up the side', text(ch.y, (v) => (ch.y = v))));
          }
        } else if (data.type === 'equation') {
          const t = document.createElement('template');
          t.innerHTML = data.html;
          const eqs = [...t.content.querySelectorAll('eq')];
          const others = [...t.content.childNodes].filter((n) => !(n.nodeType === 1 && n.tagName === 'EQ'));
          const area = h('textarea', 'input panel-area');
          area.value = oneLine(others.map((n) => n.textContent).join(' '));
          area.rows = 3;
          const write = () => {
            const out = document.createElement('div');
            for (const eq of eqs) if (eq.textContent.trim()) out.append(eq.cloneNode(true));
            if (area.value.trim()) out.append(Object.assign(document.createElement('p'), { textContent: area.value.trim() }));
            data.html = out.innerHTML;
          };
          content.append(h('p', 'help', 'Type each formula on its own line, like C = E - N + 2, or with LaTeX, like \\frac{a}{b} or x^2.'));
          eqs.forEach((eq, i) => {
            const row = h('div', 'panel-row');
            const input = text(eq.textContent, (v) => {
              eq.textContent = v;
              write();
            }, 'Formula');
            input.classList.add('mono');
            row.append(input, removeBtn(() => {
              eqs.splice(i, 1);
              write();
            }, 'Remove formula'));
            content.append(row);
          });
          content.append(addBtn('Add a formula', () => {
            eqs.push(Object.assign(document.createElement('eq'), { textContent: 'x = 1' }));
            write();
          }));
          area.addEventListener('input', () => {
            write();
            update();
          });
          content.append(field('What the symbols mean', area));
        }
      };
      rebuild();
      const foot = h('div', 'panel-foot');
      const cancel = h('button', 'btn ghost', 'Cancel');
      cancel.type = 'button';
      cancel.addEventListener('click', () => this.finishEdit({ save: false }));
      const done = h('button', 'btn primary', 'Done');
      done.type = 'button';
      done.addEventListener('click', () => this.finishEdit());
      foot.append(cancel, done);
      panel.append(content, foot);
      panel.addEventListener('keydown', (e) => {
        if (e.key === 'Escape') {
          e.stopPropagation();
          this.finishEdit();
        }
      });
      this.layer.append(panel);
      this.panel = panel;
      this.panelData = data;
      this.positionPanel();
      panel.querySelector('input, select, textarea')?.focus();
    }

    positionPanel() {
      const panel = this.panel;
      const note = this.editing;
      if (!panel || !note?.el) return;
      const box = note.el.getBoundingClientRect();
      const view = this.scroller.getBoundingClientRect();
      const width = panel.offsetWidth;
      const height = panel.offsetHeight;
      // Beside the note if there's room, otherwise on the right edge of the page.
      let left = box.right + 14;
      if (left + width > view.right - 8) left = box.left - width - 14;
      if (left < view.left + 8) left = view.right - width - 12;
      const top = clamp(box.top, view.top + 8, Math.max(view.top + 8, view.bottom - height - 8));
      panel.style.left = `${Math.round(left)}px`;
      panel.style.top = `${Math.round(top)}px`;
    }

    closePanel() {
      this.panel?.remove();
      this.panel = null;
      this.panelData = null;
    }

    renameSection(section) {
      const title = section.el.querySelector('.section-title');
      this.pen.finishAll();
      title.contentEditable = 'plaintext-only';
      title.focus();
      const range = document.createRange();
      range.selectNodeContents(title);
      getSelection().removeAllRanges();
      getSelection().addRange(range);
      const finish = (save) => {
        title.removeEventListener('blur', onBlur);
        title.contentEditable = 'false';
        const next = clip(oneLine(title.textContent), 80);
        if (save && !next && !this.notes.some((n) => n.section === section)) {
          // A heading with nothing under it, cleared: it goes.
          this.sections.splice(this.sections.indexOf(section), 1);
          section.el.remove();
          this.compact();
          this.changed();
          return;
        }
        if (save && next && next !== section.title) {
          section.title = next;
          section.renamed = true;
        }
        this.renderSection(section, false);
        this.settle();
        this.changed();
      };
      const onBlur = () => finish(true);
      title.addEventListener('blur', onBlur);
      title.addEventListener('keydown', (e) => {
        if (e.key === 'Enter') {
          e.preventDefault();
          title.blur();
        } else if (e.key === 'Escape') {
          e.preventDefault();
          title.removeEventListener('blur', onBlur);
          finish(false);
        }
      });
    }

    // --- Asking the AI for a new version -----------------------------------

    // Has the AI rewrite the selected note, or (`question`) answer a question
    // about it in a new note right below.
    async ask(instruction, { question = false, label = '' } = {}) {
      const note = this.selected;
      if (!note || !this.requestEdit) return;
      if (this.asking) {
        this.toast?.(this.asking.note === note ? 'Still working on this note…' : 'Still working on another note. Try again when it’s done.');
        return;
      }
      this.finishInline(true);
      if (this.editing === note) this.finishEdit();
      this.pen.finishAll();
      const abort = new AbortController();
      const generation = this.generation;
      this.asking = { note, abort };
      this.ui.busyText.textContent = label || (question ? 'Thinking about your question…' : 'Rewriting this note…');
      this.showPop('busy');
      if (!question) note.el.classList.add('redrawing');
      const context = { note: toMarkup(note.data, { said: false }), section: note.section.title, source: note.source?.text || '' };
      const announcement = Boolean(note.data.announce);
      const prompt = question
        ? Core.buildQuestionPrompt({ question: instruction, ...context })
        : Core.buildEditPrompt({ instruction, ...context, announcement, date: announcement ? this.dayFor(note.source) : null });
      const stream = new Core.BlockStream();
      const blocks = [];
      try {
        await this.requestEdit({ prompt, signal: abort.signal, onText: (text) => blocks.push(...stream.push(text)) });
        blocks.push(...stream.end());
        const notes = blocks.filter((b) => b.kind === 'note');
        if (abort.signal.aborted) throw new Error('Stopped.');
        // Deleted, or the page cleared, meanwhile: there's nothing to put it on.
        if (!this.notes.includes(note) || !note.el) return;
        if (!notes.length) throw new Error(question ? 'The AI didn’t send an answer.' : 'The AI didn’t send a new version.');
        if (question) {
          // The answer goes right after the note, and the page follows the pencil there.
          const answer = this.newNote(notes[0].markup, note.source, { after: note, section: note.section });
          if (!answer) throw new Error('The AI’s answer was empty.');
          this.pushUndo('Added answer', answer, null);
          answer.el.scrollIntoView({ block: 'nearest', behavior: reducedMotion.matches ? 'auto' : 'smooth' });
          this.changed();
          this.announce?.('Answer added below the note');
          return;
        }
        const first = parseNote(notes[0].markup);
        if (!hasContent(first)) throw new Error('The AI’s new version was empty.');
        // An announcement the AI sent back as text of another kind (a tip, say)
        // stays one, with its kind and day, unless the student asked to turn it
        // into something else ("Turn into" names the type). Its quotes stay as
        // quoted, and "was" too if the day didn't change (a day the student had
        // the AI correct isn't a move).
        // A type the student asked for: "Turn into" names it (type="summary"), or
        // they typed it as a change ("make it a tip"; not "add a tip about…", and
        // not "two bullets", which is about its text).
        const old = note.data.announce;
        const named = new RegExp(`\\b(?:turn|make|convert|change|rewrite)\\b[^.?!]*\\b(?:into|to|as|a|an)\\s+(?:a\\s+|an\\s+)?${first.type}s?\\b`, 'i').test(instruction);
        const asked = /\btype="(\w+)"/.exec(instruction)?.[1] || (named ? first.type : '');
        if (old && !first.announce && !asked && !first.diagram && !first.chart && !first.code) {
          first.type = 'announcement';
          first.announce = { ...old };
        } else if (first.announce) {
          // A day the student gave is kept even when the lecture's isn't known; one
          // the AI added on its own then is a guess.
          const givesDay = /\d|\b(?:mon|tues?|wed(?:nes)?|thu(?:rs)?|fri|satur|sun)(?:day)?\b|\b(?:jan|feb|mar|apr|may|jun|jul|aug|sep|oct|nov|dec)[a-z]*\b|\b(?:tomorrow|today|next week)\b/i.test(instruction);
          this.fromAi(first, note.source, { asked: givesDay });
          first.announce.said = old?.said || [];
          delete first.announce.at;
          // No day in the reply (the AI left it out): the day it had stays,
          // unless the student asked for it to go.
          const dropDay = /\b(?:no|remove|without|drop|delete|clear)\b[^.?!]*\b(?:date|day)\b/i.test(instruction);
          if (old && !first.announce.date && !dropDay) first.announce.date = old.date;
          if (old && first.announce.date === old.date) first.announce.was = old.was;
        }
        const before = this.state(note);
        if (first.type !== note.data.type) note.customW = undefined;
        note.data = first;
        note.el.classList.remove('redrawing');
        this.render(note, { animate: true });
        this.pushUndo('Redid note', note, before);
        // More than one: the rest go right after it.
        let previous = note;
        for (const extra of notes.slice(1, 4)) {
          const added = this.newNote(extra.markup, note.source, { after: previous, section: note.section });
          if (added) {
            this.pushUndo('Added note', added, null);
            previous = added;
          }
        }
        this.changed();
        this.announce?.('Note redrawn');
      } catch (err) {
        note.el?.classList.remove('redrawing');
        if (!abort.signal.aborted && this.notes.includes(note)) this.toast?.(`${question ? 'Couldn’t answer' : 'Couldn’t rewrite the note'}: ${cleanError(err)}`);
      } finally {
        this.asking = null;
        // Its toolbar comes back, if it's still the one selected, and focus
        // returns to it if it was in the toolbar.
        if (this.selected === note && note.el) {
          this.showPop('main');
          const lost = document.activeElement === document.body || this.ui.pop.contains(document.activeElement);
          if (lost) note.el.focus({ preventScroll: true });
        }
        // Waiting additions go on the note, or become notes of their own if it
        // was deleted; not if the whole page was cleared meanwhile.
        if (generation === this.generation) this.flushAdds(note);
        else delete note.pendingAdds;
      }
    }

    // --- Whole page ---------------------------------------------------------

    finishDrawing() {
      this.pen.finishAll();
    }

    // The page as plain data, for a saved lecture. `partIndex` maps the
    // transcript's utterances to numbers, which stand in for them in each note's
    // source. A note being edited is saved as it was before the edit.
    toData(partIndex) {
      const num = (x) => (Number.isFinite(x) ? Math.round(x * 100) / 100 : 0);
      return {
        count: this.count,
        sectionCount: this.sectionCount,
        sections: this.sections.map((s) => ({ id: s.id, title: s.title, start: num(s.start), y: num(s.y), order: s.order, renamed: Boolean(s.renamed) })),
        notes: this.notes.map((n) => ({
          id: n.id,
          section: n.section.id,
          markup: toMarkup(n.data),
          source: n.source && {
            start: num(n.source.start),
            end: num(n.source.end),
            parts: (n.source.parts || []).map((p) => partIndex.get(p)).filter((i) => i !== undefined),
          },
          x: num(n.x),
          y: num(n.y),
          customW: n.customW ? num(n.customW) : undefined,
          moved: n.moved,
          order: n.order,
          // An announcement still as the AI wrote it, which a later update may replace.
          ai: n.data.announce && n.aiMarkup === toMarkup(n.data) ? true : undefined,
        })),
      };
    }

    // Puts a saved page back, drawn at once where it was. `parts` are the
    // transcript's utterances, by the numbers toData() gave them. The markup
    // goes through parseNote() like the AI's, so a saved lecture can't add
    // anything the notes vocabulary doesn't allow.
    async load(saved, parts = []) {
      this.clear();
      const generation = this.generation;
      await this.ready;
      if (generation !== this.generation || !saved || typeof saved !== 'object') return;
      const list = (x) => (Array.isArray(x) ? x : []);
      const num = (x, fallback = 0) => (typeof x === 'number' && Number.isFinite(x) ? x : fallback);
      const sections = new Map();
      for (const s of list(saved.sections)) {
        const id = /^s\d+$/.test(s?.id) && !sections.has(s.id) ? s.id : `s${++this.sectionCount}`;
        const section = { id, title: oneLine(String(s?.title || '')).slice(0, 120) || 'Notes', start: num(s?.start), el: null, y: Math.max(TOP, num(s?.y, TOP)), order: num(s?.order, this.sections.length), renamed: s?.renamed === true };
        sections.set(id, section);
        this.sections.push(section);
        this.renderSection(section, false);
      }
      const ids = new Set();
      for (const n of list(saved.notes)) {
        const data = parseNote(String(n?.markup || ''));
        if (!hasContent(data)) continue;
        if (data.announce) delete data.announce.at; // (only the AI's new notes point at a quote)
        const section = sections.get(n.section) || this.sections.at(-1) || this.startSection('Notes', null, { animate: false });
        const id = /^n\d+$/.test(n.id) && !ids.has(n.id) ? n.id : `n${++this.count}`;
        ids.add(id);
        const from = list(n.source?.parts).map((i) => parts[i]).filter(Boolean);
        const source = n.source
          ? { start: num(n.source.start), end: num(n.source.end), parts: from, text: from.map((p) => p.el.textContent).join(' ').replace(/\s+/g, ' ').trim() }
          : null;
        const customW = num(n.customW) > 0 ? clamp(n.customW, 120, PAGE_W) : undefined;
        const note = { id, data, section, source, x: clamp(num(n.x, MARGIN), 0, PAGE_W), y: Math.max(0, num(n.y, TOP)), w: COL_W, h: 0, customW, moved: n.moved === true, version: 0, el: null, order: num(n.order, this.notes.length + 1) };
        if (data.announce && n.ai === true) note.aiMarkup = toMarkup(data);
        this.notes.push(note);
        this.render(note);
      }
      // New notes and sections number on from the highest saved one.
      const highest = (items, prefix) => Math.max(0, ...items.map((x) => Number(x.id.slice(prefix.length)) || 0));
      this.count = Math.max(num(saved.count), highest(this.notes, 'n'));
      this.sectionCount = Math.max(num(saved.sectionCount), highest(this.sections, 's'));
      this.settle();
      this.resizePage();
      this.scroller.scrollTop = 0;
      this.updateTabStops();
      this.changed();
    }

    clear() {
      this.finishInline(false);
      this.finishEdit({ save: false });
      this.select(null);
      this.asking?.abort.abort();
      this.pen.finishAll();
      for (const el of this.page.querySelectorAll('.note, .section-head')) el.remove();
      this.sections = [];
      this.notes = [];
      this.count = 0;
      this.sectionCount = 0;
      this.undoStack = [];
      this.redoStack = [];
      this.generation++;
      this.chain = Promise.resolve();
      this.setFollowing(true);
      this.resizePage();
      this.changed();
    }

    // A web page with the notes as they look now. `faces` are the @font-face
    // rules for the fonts it uses, with the fonts in them; `noteFont` is the
    // Settings choice (data-note-font).
    toHTML({ title, css, faces = '', noteFont = '' }) {
      this.finishInline(true);
      this.finishEdit();
      this.pen.finishAll();
      const page = this.page.cloneNode(true);
      page.querySelector('.pen')?.remove();
      for (const el of page.querySelectorAll('.note-tools, .note-grip')) el.remove();
      for (const button of page.querySelectorAll('button.ann-time')) {
        const time = h('span', 'ann-time');
        time.append(...button.childNodes);
        button.replaceWith(time);
      }
      for (const el of page.querySelectorAll('[contenteditable], [tabindex]')) {
        el.removeAttribute('contenteditable');
        el.removeAttribute('tabindex');
      }
      for (const el of page.querySelectorAll('.selected, .drawing, .editing, .redrawing, .erasing, .gliding, .placing, .dragging')) {
        el.classList.remove('selected', 'drawing', 'editing', 'redrawing', 'erasing', 'gliding', 'placing', 'dragging');
      }
      page.style.zoom = '';
      const safeTitle = Core.escapeText(title || 'Notes');
      const fontAttr = /^[a-z]+$/.test(noteFont) ? ` data-note-font="${noteFont}"` : '';
      return `<!doctype html>
<html lang="en"${fontAttr}>
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>${safeTitle}</title>
<style>
${faces}
${css}
body{margin:0;background:var(--paper);}
.saved{display:flex;justify-content:center;padding:24px 0;}
</style>
</head>
<body class="saved-notes">
<div class="saved">${page.outerHTML}</div>
</body>
</html>
`;
    }
  }

  // The one note Tab reaches, and the play buttons in it (an announcement's
  // quotes); other notes' buttons are reached by selecting their note first.
  function setTabStop(el, on) {
    el.tabIndex = on ? 0 : -1;
    for (const b of el.querySelectorAll('.ann-time')) b.tabIndex = on ? 0 : -1;
  }

  function sectionOrder(board, section) {
    // A section comes after every note created before it, and before the notes after it.
    if (section.order !== undefined) return section.order;
    const firstNote = board.notes.find((n) => n.section === section);
    if (firstNote) return firstNote.order - 0.5;
    const i = board.sections.indexOf(section);
    const prev = board.sections.slice(0, i).reverse().map((s) => board.notes.filter((n) => n.section === s).at(-1)).find(Boolean);
    return (prev ? prev.order : 0) + 0.25;
  }

  function rectOf(item) {
    const ref = item.ref;
    if (item.kind === 'section') return { x: MARGIN, y: ref.y, w: WIDE_W, h: ref.h || 56 };
    return { x: ref.x, y: ref.y, w: ref.w, h: ref.h };
  }

  // `data` with more content from the AI: list items join its list, and anything
  // else goes at the end.
  function mergeAddition(data, extraHtml) {
    const t = document.createElement('template');
    t.innerHTML = data.html;
    const e = document.createElement('template');
    e.innerHTML = extraHtml;
    // Items of their own, not ones nested in another item (those come along with it).
    const items = [...e.content.querySelectorAll('li')].filter((li) => !li.parentElement?.closest('li'));
    if (items.length) {
      const list = t.content.querySelector('ul, ol');
      if (list) list.append(...items);
      else {
        const ul = document.createElement(data.type === 'steps' ? 'ol' : 'ul');
        ul.append(...items);
        t.content.append(ul);
      }
      for (const emptied of e.content.querySelectorAll('ul, ol')) if (!emptied.querySelector('li')) emptied.remove();
    }
    t.content.append(...e.content.childNodes);
    return { ...data, html: wrapHtml(t.content) };
  }

  // `data` with an <add>'s contents (`inner`, the model's markup): boxes and
  // arrows join a diagram, rows join the last table (or start one), and the rest
  // goes in as mergeAddition puts it. What can't be drawn (an arrow mergeDiagram
  // can't place, a row past MAX_ROWS or wider than MAX_CELLS) goes at the end as
  // a sentence, unless the note already says it. Returns the new data and what's
  // new in it: { nodes: box ids, edges: arrow indexes, rows: [{ row, cells }]
  // from mergeRows, table: true for a table the rows started }.
  // `names` (optional) gives a box's label by id when the note's text has to
  // name boxes it doesn't have (a redrawn note's text, for Undo).
  function mergeAdd(data, inner, { names = () => undefined } = {}) {
    const added = { nodes: new Set(), edges: new Set(), rows: [], table: false };
    let next = data;
    let text = inner;
    const after = [];
    // Rows come out first: outside a table, the parser would drop their tags.
    const rows = takeRows(text);
    text = rows.rest;
    if (data.diagram && /<(node|edge)\b/i.test(text)) {
      const extra = parseNote(`<note type="diagram">${text}</note>`, { addition: true });
      const merged = Core.mergeDiagram(data.diagram, extra.diagram);
      next = { ...next, diagram: merged.diagram };
      added.nodes = merged.added.nodes;
      added.edges = merged.added.edges;
      after.push(...merged.loose);
      text = extra.html;
    } else if (/<(node|edge)\b/i.test(text)) {
      // Boxes and arrows for a note that isn't a diagram: kept as sentences.
      const extra = parseNote(`<note type="diagram">${text}</note>`, { addition: true });
      const { nodes, edges } = extra.diagram;
      const label = (id) => nodes.find((n) => n.id === id)?.label ?? names(id);
      const linked = new Set();
      for (const e of edges) {
        if (label(e.from) && label(e.to)) {
          after.push(`${label(e.from)} → ${label(e.to)}${e.label ? `: ${e.label}` : ''}`);
          linked.add(e.from).add(e.to);
        } else if (e.label) after.push(e.label);
      }
      after.push(...nodes.filter((n) => !linked.has(n.id)).map((n) => n.label));
      text = extra.html;
    }
    const drawable = rows.rows.filter((tr) => tr.children.length <= MAX_CELLS);
    after.push(...rows.rows.filter((tr) => tr.children.length > MAX_CELLS).map(rowText));
    if (drawable.length && /<table\b/i.test(next.html)) {
      const merged = mergeRows(next, drawable);
      next = merged.data;
      added.rows = merged.fresh;
      after.push(...merged.overflow);
    } else if (drawable.length) {
      // A note without a table: the rows start one.
      const table = document.createElement('table');
      table.append(document.createElement('tbody'));
      table.firstChild.append(...drawable.slice(0, MAX_ROWS));
      next = { ...next, html: next.html + table.outerHTML };
      added.rows = drawable.slice(0, MAX_ROWS).map((_, row) => ({ row, cells: null }));
      added.table = true;
      after.push(...drawable.slice(MAX_ROWS).map(rowText));
    }
    const lines = document.createElement('template');
    lines.innerHTML = next.html;
    const said = new Set([...lines.content.querySelectorAll('p, li')].map((el) => oneLine(el.textContent)));
    text += [...new Set(after)].filter((line) => line && !said.has(line)).map((line) => `<p>${Core.escapeText(line)}</p>`).join('');
    return { data: mergeAddition(next, parseNote(`<note type="summary">${text}</note>`).html), added };
  }

  // The rows in the model's markup, cleaned (<tr> elements with text in them),
  // and the rest of it, as markup. Rows are read inside one table, so the parser
  // keeps them; anything else ends up outside it, and is taken back out as it was
  // written (boxes and arrows included), minus the rows and table tags.
  function takeRows(markup) {
    if (!/<tr\b/i.test(markup)) return { rows: [], rest: markup };
    const t = document.createElement('template');
    t.innerHTML = parseNote(`<note type="table"><table>${markup.replace(/<\/?(table|thead|tbody)\b[^>]*>/gi, '')}</table></note>`).html;
    const rows = [...t.content.querySelectorAll('tr')].filter((tr) => oneLine(tr.textContent));
    // A row ends at its </tr> (blocks inside its cells are part of it), or, left
    // open, where the next block starts. A "row" without cells is only text, and
    // stays as a paragraph.
    const rest = markup
      .replace(/<\/?(table|thead|tbody)\b[^>]*>/gi, '')
      .replace(/<tr\b(?:(?!<tr\b)[\s\S])*?<\/tr\s*>|<tr\b[\s\S]*?(?=<(?:tr|p|li|ul|ol|eq|node|edge|div|h\d)\b|$)/gi, (row) =>
        /<t[dh]\b/i.test(row) ? '' : `<p>${row.replace(/<\/?tr\b[^>]*>/gi, '')}</p>`,
      );
    return { rows, rest };
  }

  // A note for an <add> whose note isn't there (deleted meanwhile, or a wrong
  // id): what it brings, as a note of its own.
  function orphanNote(inner) {
    const kind = /<(node|edge)\b/i.test(inner) ? 'diagram' : /<tr\b/i.test(inner) ? 'table' : 'summary';
    const blank = { type: kind, title: '', html: '' };
    if (kind === 'summary') return `<note type="summary" title="">${/<li\b/i.test(inner) ? `<ul>${inner}</ul>` : inner}</note>`;
    if (kind === 'diagram') blank.diagram = { direction: 'down', nodes: [], edges: [] };
    const { data } = mergeAdd(blank, inner);
    // Arrows with no boxes of their own, or rows too wide to draw, are only sentences.
    const empty = data.diagram ? !data.diagram.nodes.length : !/<table\b/i.test(data.html);
    return toMarkup(empty ? { type: 'summary', title: '', html: data.html } : data);
  }

  // A table row as a line of text: "a | b | c".
  const rowText = (tr) => [...tr.children].map((cell) => oneLine(cell.textContent)).filter(Boolean).join(' | ');

  // `rows` (<tr> elements) for the note's last table. A row whose first cell
  // names a row already there fills that row's blank cells (the first such row
  // it doesn't disagree with). It's a row of its own if it says something else
  // in a cell that isn't blank of every row of that name, has more cells than
  // the table has columns, or either row has merged cells (then cells and
  // columns don't line up). Other rows go at the end, padded with empty cells to the
  // table's width, as many as fit under MAX_ROWS; the rest come back as
  // `overflow` lines. A row the table already has is left out. Returns the new
  // data, `fresh` ([{ row, cells }]: `row` an index in the table's rows and
  // `cells` the indexes of the cells filled in, or null for a whole new row) and
  // `overflow`.
  function mergeRows(data, rows) {
    const t = document.createElement('template');
    t.innerHTML = data.html;
    const table = [...t.content.querySelectorAll('table')].at(-1);
    const body = [...table.children].filter((child) => child.tagName === 'TBODY').at(-1) || table;
    const text = (cell) => oneLine(cell?.textContent).toLowerCase();
    const span = (tr) => [...tr.children].reduce((n, cell) => n + (parseInt(cell.getAttribute('colspan'), 10) || 1), 0);
    const merged = (tr) => [...tr.children].some((cell) => cell.hasAttribute('colspan') || cell.hasAttribute('rowspan'));
    const key = (tr) => [...tr.children].map(text).join('\u0000');
    const there = [...table.querySelectorAll('tr')];
    const width = Math.max(0, ...there.map(span));
    const rowspans = there.some((tr) => [...tr.children].some((cell) => cell.hasAttribute('rowspan')));
    const seen = new Set(there.map(key));
    const fresh = [];
    const overflow = [];
    for (const tr of rows) {
      if (seen.has(key(tr))) continue;
      const cells = [...tr.children];
      const head = text(cells[0]);
      // The first row with that name that it doesn't disagree with.
      const clashes = (row) => cells.some((cell, i) => i > 0 && text(cell) && text(row.children[i]) && text(row.children[i]) !== text(cell));
      const simple = head && !merged(tr) && !rowspans && cells.length <= width;
      const match = simple && there.find((row) => text(row.children[0]) === head && !merged(row) && !clashes(row));
      if (match) {
        for (let n = match.children.length; n < width; n++) match.append(document.createElement('td'));
        const fills = cells.map((cell, i) => (i > 0 && text(cell) && !text(match.children[i]) ? i : -1)).filter((i) => i > 0);
        if (fills.length) {
          for (const i of fills) match.children[i].replaceChildren(...cells[i].childNodes);
          seen.add(key(match));
          const row = there.indexOf(match);
          const entry = fresh.find((f) => f.row === row);
          if (!entry) fresh.push({ row, cells: new Set(fills) });
          else if (entry.cells) for (const i of fills) entry.cells.add(i);
        }
        continue; // filled in, or nothing it doesn't already say
      }
      if (there.length >= MAX_ROWS) {
        overflow.push(rowText(tr));
        continue;
      }
      for (let n = span(tr); n < width; n++) tr.append(document.createElement('td'));
      body.append(tr);
      seen.add(key(tr));
      fresh.push({ row: there.length, cells: null });
      there.push(tr);
    }
    return { data: { ...data, html: wrapHtml(t.content) }, fresh, overflow };
  }

  // A note's text (not its diagram's labels or its tables' cells) in the blocks
  // the pen writes it in: each bullet, paragraph and display formula, in order.
  // An addition only ever adds whole blocks.
  const inText = (el) => !el.closest('.hand-table') && Boolean(el.closest('.note-text, .note-caption'));
  const blockOf = (el) => el.closest('li, p, .mx-display') || el;
  const blockText = (block) => `${block.tagName}:${oneLine(block.textContent)}`;
  function textBlocks(ops) {
    const blocks = new Set();
    for (const op of ops) if (inText(op.el)) blocks.add(blockOf(op.el));
    return [...blocks];
  }

  // Which of `now` are new next to `was` (two lists of strings): the ones
  // outside their longest common subsequence.
  function newOnes(was, now) {
    const lcs = Array.from({ length: was.length + 1 }, () => new Uint16Array(now.length + 1));
    for (let i = was.length - 1; i >= 0; i--) {
      for (let j = now.length - 1; j >= 0; j--) {
        lcs[i][j] = was[i] === now[j] ? lcs[i + 1][j + 1] + 1 : Math.max(lcs[i + 1][j], lcs[i][j + 1]);
      }
    }
    const fresh = new Set();
    let i = 0;
    for (let j = 0; j < now.length; ) {
      if (i < was.length && was[i] === now[j]) {
        i++;
        j++;
      } else if (i < was.length && lcs[i + 1][j] >= lcs[i][j + 1]) i++;
      else fresh.add(j++);
    }
    return fresh;
  }

  // The drawing steps an addition brought (`added`, from mergeAdd; `was`, the
  // texts of the note's text blocks before it): its boxes and arrows, the new
  // rows and filled-in cells of the last table (all of it, grid too, for a table
  // it started), and the text blocks that weren't there, with their bullets and
  // highlights. The rest of the note is already there.
  function newParts(ops, el, added, was) {
    const tables = el.querySelectorAll('.hand-table');
    const last = tables[tables.length - 1];
    const rows = last ? [...last.querySelectorAll('tr')] : [];
    const freshCell = (target) => {
      if (added.table && last.contains(target)) return true;
      const tr = target.closest('tr');
      const entry = tr && added.rows.find((f) => f.row === rows.indexOf(tr));
      if (!entry) return false;
      return !entry.cells || entry.cells.has([...tr.children].indexOf(target.closest('td, th')));
    };
    const blocks = textBlocks(ops);
    const fresh = newOnes(was, blocks.map(blockText));
    const freshBlocks = new Set(blocks.filter((_, i) => fresh.has(i)));
    return ops.filter((op) => {
      const node = op.el.closest('[data-node]');
      if (node) return added.nodes.has(node.getAttribute('data-node'));
      const edge = op.el.closest('[data-edge]');
      if (edge) return added.edges.has(Number(edge.getAttribute('data-edge')));
      if (op.el.closest('.hand-table')) return freshCell(op.el);
      return inText(op.el) && freshBlocks.has(blockOf(op.el));
    });
  }

  function mergeSource(a, b) {
    const merged = {
      start: Math.min(a.start, b.start),
      end: Math.max(a.end, b.end),
      text: `${a.text} ${b.text}`,
      parts: [...(a.parts || []), ...(b.parts || [])],
    };
    const day = typeof b.day === 'string' ? b.day : a.day; // the lecture day the AI was given (Board.dayFor)
    if (typeof day === 'string') merged.day = day;
    return merged;
  }

  function textOf(html) {
    const t = document.createElement('template');
    t.innerHTML = html;
    return t.content.textContent;
  }

  function hasContent(data) {
    if (data.announce && oneLine(data.title)) return true; // its kind and day say something on their own
    if (data.diagram?.nodes.length) return true;
    if (data.chart?.points.length) return true;
    if (data.code?.text.trim()) return true;
    const t = document.createElement('template');
    t.innerHTML = data.html;
    return Boolean(oneLine(t.content.textContent));
  }

  function wrapHtml(fragment) {
    const div = document.createElement('div');
    div.append(fragment);
    return div.innerHTML;
  }

  // Wraps the selected words in a highlighter mark, or, if they're all
  // highlighted already, takes the highlight off. The selection is split into
  // runs of words that share a line (a paragraph, a bullet, a cell), each marked
  // on its own, so a mark never holds a whole line, and a parent bullet's own
  // words are marked as well as its sub-bullets'. Returns false if nothing
  // changed. (Undo is the open note's own: see recordEdit.)
  const LINE = 'p, li, td, th, div, h3';
  function highlightSelection() {
    const selection = getSelection();
    if (!selection.rangeCount || selection.isCollapsed) return false;
    const range = selection.getRangeAt(0);
    const common = range.commonAncestorContainer.nodeType === Node.ELEMENT_NODE ? range.commonAncestorContainer : range.commonAncestorContainer.parentElement;
    const editable = common?.closest('[contenteditable]');
    // Only in the text: the title is plain, and would lose the mark on save.
    if (!editable || editable.contentEditable !== 'true' || !range.toString().trim()) return false;
    const markOf = (node) => {
      const mark = node.parentElement?.closest('mark');
      return mark && editable.contains(mark) ? mark : null;
    };
    // The words it covers: each text node with selected letters in it.
    const part = (text) => text.textContent.slice(text === range.startContainer ? range.startOffset : 0, text === range.endContainer ? range.endOffset : text.length);
    const covered = textNodesIn(editable).filter((t) => range.intersectsNode(t) && part(t).trim());
    const keep = offsetsIn(editable);
    if (covered.every((t) => markOf(t))) {
      // All highlighted: each mark it touches comes off, whole.
      for (const mark of new Set(covered.map(markOf))) mark.replaceWith(...mark.childNodes);
      selectOffsets(editable, keep.start, keep.end);
      editable.dispatchEvent(new Event('input', { bubbles: true }));
      return true;
    }
    const lineOf = (node) => {
      const line = node.parentElement?.closest(LINE);
      return line && editable.contains(line) ? line : editable;
    };
    const runs = [];
    for (const text of textNodesIn(editable)) {
      if (!text.textContent.length || !range.intersectsNode(text)) continue;
      const line = lineOf(text);
      const last = runs.at(-1);
      if (last && last.line === line) last.end = text;
      else runs.push({ line, start: text, end: text });
    }
    // Each run's ends, as text positions (which survive marks coming off).
    const pieces = runs.map(({ start, end }) => ({
      start: [start, start === range.startContainer ? range.startOffset : 0],
      end: [end, end === range.endContainer ? range.endOffset : end.length],
    }));
    const added = [];
    // Last first, so marking one piece doesn't move the ones before it.
    for (const { start: s0, end: e0 } of pieces.reverse()) {
      const piece = document.createRange();
      piece.setStart(...s0);
      piece.setEnd(...e0);
      if (!piece.toString().trim()) continue;
      // Highlights it touches join this one: their marks come off first, and
      // the new mark covers them. Only an end that was inside one moves.
      let start = s0;
      let end = e0;
      for (const mark of [...editable.querySelectorAll('mark')].filter((m) => piece.intersectsNode(m))) {
        const texts = textNodesIn(mark);
        if (texts.length && mark.contains(start[0])) start = [texts[0], 0];
        if (texts.length && mark.contains(end[0])) end = [texts.at(-1), texts.at(-1).length];
        mark.replaceWith(...mark.childNodes);
      }
      piece.setStart(...start);
      piece.setEnd(...end);
      // A formula is marked whole or not at all (after the unwrapping, so
      // these element positions are current).
      const formulaAt = (node) => {
        const f = node.parentElement?.closest('.mx');
        return f && editable.contains(f) ? f : null;
      };
      const f1 = formulaAt(start[0]);
      const f2 = formulaAt(end[0]);
      if (f1) piece.setStartBefore(f1);
      if (f2) piece.setEndAfter(f2);
      // The selected words move into a new mark, keeping what's inside (bold, a
      // formula), minus any old marks; it's all cleaned when the edit is saved.
      // (Built directly: the browser's own commands turn a <mark> into spans, or
      // nest it, with this page's highlighter style.)
      const mark = document.createElement('mark');
      mark.append(piece.extractContents());
      for (const old of mark.querySelectorAll('mark')) old.replaceWith(...old.childNodes);
      piece.insertNode(mark);
      added.push(mark);
    }
    if (!added.length) return false;
    // All of it stays selected (first mark to last), so a second click takes it off.
    const after = document.createRange();
    after.setStart(added.at(-1), 0);
    after.setEnd(added[0], added[0].childNodes.length);
    selection.removeAllRanges();
    selection.addRange(after);
    editable.dispatchEvent(new Event('input', { bubbles: true }));
    return true;
  }

  // The selection's start and end in `el`, counted in letters, and back (for
  // a highlight taken off, which changes the nodes under it). A start at a
  // line's edge goes to the next line, an end to the line it's on.
  function offsetsIn(el) {
    const selection = getSelection();
    if (!selection.rangeCount) return { start: -1, end: -1 };
    const range = selection.getRangeAt(0);
    const count = (node, offset) => {
      const before = document.createRange();
      before.selectNodeContents(el);
      if (!el.contains(node)) return node.compareDocumentPosition(el) & Node.DOCUMENT_POSITION_PRECEDING ? before.toString().length : 0;
      before.setEnd(node, offset);
      return before.toString().length;
    };
    return { start: count(range.startContainer, range.startOffset), end: count(range.endContainer, range.endOffset) };
  }

  function selectOffsets(el, start, end) {
    const texts = textNodesIn(el);
    const at = (n, later) => {
      let left = n;
      for (const t of texts) {
        if (left < t.length || (left === t.length && !later)) return [t, left];
        left -= t.length;
      }
      const last = texts.at(-1);
      return last ? [last, last.length] : [el, el.childNodes.length];
    };
    const range = document.createRange();
    range.setStart(...at(start, true));
    range.setEnd(...at(Math.max(start, end), false));
    if (range.collapsed && end > start) range.setEnd(...at(end, true));
    getSelection().removeAllRanges();
    getSelection().addRange(range);
  }

  // A node's place under `root` (child indexes), and back.
  function pathTo(root, node) {
    const path = [];
    for (let n = node; n !== root; n = n.parentNode) {
      if (!n?.parentNode) return null;
      path.unshift([...n.parentNode.childNodes].indexOf(n));
    }
    return path;
  }

  function nodeAt(root, path) {
    let node = root;
    for (const i of path || []) node = node?.childNodes[i];
    return node || null;
  }

  // The cursor back where a snapshot had it (or at the end of the text).
  function placeCaret(el, caret) {
    const range = document.createRange();
    try {
      const [startPath, startOffset, endPath, endOffset] = caret;
      range.setStart(nodeAt(el, startPath), startOffset);
      range.setEnd(nodeAt(el, endPath), endOffset);
    } catch {
      range.selectNodeContents(el);
      range.collapse(false);
    }
    getSelection().removeAllRanges();
    getSelection().addRange(range);
  }

  // An open note's title and text, to tell whether something changed.
  const editText = (els) => `${els.title.textContent}\u0001${els.body.innerHTML}`;

  function textNodesIn(root) {
    const out = [];
    const walker = document.createTreeWalker(root, NodeFilter.SHOW_TEXT);
    while (walker.nextNode()) out.push(walker.currentNode);
    return out;
  }

  function cleanError(err) {
    return String(err?.message || err).replace(/^Error invoking remote method '[^']+': (Error: )?/, '');
  }

  root.Notes = { Board, parseNote, toMarkup, gist, PAGE_W };
})(typeof globalThis !== 'undefined' ? globalThis : this);
