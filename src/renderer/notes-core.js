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
//   - the layout of diagrams (layered, like a flowchart), and
//   - the wobbly strokes that make shapes look drawn by hand.
//
// notes.js turns all of this into the handwritten page.

(function (root) {
  // ---------------------------------------------------------------------------
  // What the model is told. It stays the same for every request, so the
  // provider can cache it; everything that changes goes in the prompt.

  const SYSTEM_PROMPT = `You take lecture notes for a student, live, while the lecture happens. Every few sentences you get the newest stretch of the transcript and decide what, if anything, to write down. The app draws your notes on the student's page in handwriting, in the order you write them.

Write the notes a strong student would keep: a handful of notes per topic, each one covering one idea well, organized by topic. Most updates either continue a note that's already on the page (with <add>) or write one new note. Many add nothing, and then you reply with nothing at all. Never write two notes about the same idea, such as a definition and a summary of one term.

Lines that start with a name such as "Student 2:" are students, not the instructor. The transcript comes from speech recognition, so it mishears words. When a word makes no sense, think of the technical term that sounds like it (like "cash" for "cache", "sequel" for "SQL") and use that. The instructor often points at slides or the board ("this one", "over here"), which you can't see. Write down only what the words make clear. Never guess at what's on a slide; numbers the instructor reads out (such as "13 edges, 11 nodes") are fine to note as given.

How to write
- Plain, short English, written as facts. Never "the instructor says" or "the lecturer explains". Leave out jokes, logistics, asides and repetition.
- Never repeat what's already on the page (see "Notes so far").
- Pick the format that fits the idea. Students remember pictures, so when an idea has parts that connect (stages of a process, cause and effect, a hierarchy, a cycle, states, a graph the instructor walks through), draw a diagram instead of listing it. An equation for any formula, steps for a procedure to follow, a table for a comparison, a chart only for actual numbers, code for code. Use summary when nothing else fits.

Formats (title: at most 6 words)
<note type="summary" title="…"> 1 to 4 bullets as <ul><li>…</li></ul>, each at most 14 words. Or one short <p>.
<note type="definition" title="Term"> what the term means, in at most 25 words.
<note type="steps" title="…"> a procedure or algorithm: <ol><li>…</li></ol>
<note type="equation" title="…"> each formula as <eq>LaTeX</eq>, one per line, then a short <p> saying what the symbols stand for.
<note type="diagram" title="…" direction="down"> a flow, process, graph, tree, cycle or structure. direction is "down" or "right".
  <node id="a" shape="box">label, at most 5 words</node> for each part (shape: box, round, diamond for a decision, circle for a small numbered node),
  <edge from="a" to="b" label="optional"/> for each arrow. At most 12 nodes.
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
<add to="n4">…</add> adds to note n4 when the instructor continues the same idea: <li> bullets or steps for a summary or steps note, <eq> lines for an equation note, a <p> for anything else. Prefer this to a new note on the same idea. Only for notes in the current section.

Sections
The page is split into sections that follow the lecture's topics. When the lecture clearly moves on to a new topic, put <section>Topic title</section> (at most 6 words) before that topic's notes. Don't start a section for a small subtopic, and never repeat the current section's title. The first notes of a lecture always start with a section.

Example (from another course)
New transcript: "[12:40] So water keeps going around in a loop. The sun heats the ocean and the water evaporates. As the vapor rises it cools and condenses into clouds. Then it falls as precipitation, rain or snow, collects in rivers and oceans, and it all starts again. About 86 percent of evaporation comes from the oceans."
Reply:
<note type="diagram" title="The water cycle" direction="right"><node id="e">Evaporation</node><node id="c">Condensation (clouds)</node><node id="p">Precipitation</node><node id="o">Collection (rivers, oceans)</node><edge from="e" to="c"/><edge from="c" to="p"/><edge from="p" to="o"/><edge from="o" to="e" label="sun heats"/></note>
<note type="summary" title="Where evaporation happens"><ul><li><mark>About 86%</mark> comes from the oceans</li></ul></note>

Changing a note
Sometimes the student asks you to change one note. Then reply with the new version of that note only.

Answering a question
Sometimes the student asks a question about one note. Then reply with one question note that answers it: <note type="question" title="…"><p><b>Q:</b> the question, in short</p><p><b>A:</b> the answer</p></note>. Answer from the lecture first; you may add general knowledge to explain, kept short and clearly worded. Lists, formulas and code are fine inside the answer. If the student asks to be quizzed, write 2–3 short practice questions on the note instead (<p><b>Q1:</b> …</p> and so on), then the answers together at the end, under <p><b>Answers</b></p>, so they can try first.

Reply with the markup only: no Markdown, no code fences, no comments.`;

  const NOTE_TYPES = ['summary', 'definition', 'steps', 'equation', 'diagram', 'chart', 'table', 'code', 'example', 'tip', 'question'];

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
  // `outline` is [{ title, current, notes: [{ id, type, title, gist }] }].
  function describeOutline(outline, maxChars = 2600) {
    if (!outline?.length) return '(nothing yet)';
    const lines = [];
    outline.forEach((section, i) => {
      const detailed = i >= outline.length - 2;
      lines.push(`§ ${oneLine(section.title) || 'Untitled'}${section.current ? '   ← current section' : ''}`);
      if (!detailed) {
        if (section.notes.length) lines.push(`  (${section.notes.length} notes: ${section.notes.map((n) => oneLine(n.title)).filter(Boolean).join('; ')})`);
        return;
      }
      for (const note of section.notes) {
        const gist = oneLine(note.gist);
        lines.push(`  [${note.id}] ${note.type} "${oneLine(note.title)}"${gist ? `: ${clip(gist, 220)}` : ''}`);
      }
    });
    let text = lines.join('\n');
    // Too long: drop the oldest lines first, keeping the current section whole.
    while (text.length > maxChars && lines.length > 1) {
      lines.splice(0, 1);
      text = `…\n${lines.join('\n')}`;
    }
    return text;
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

  function buildUpdatePrompt({ outline, before = '', items, final = false }) {
    const parts = [`Notes so far (newest last):\n${describeOutline(outline)}`];
    if (before) parts.push(`Transcript just before this (already covered by the notes):\n"…${oneLine(before)}"`);
    parts.push(`New transcript (write notes on this):\n${describeItems(items)}`);
    if (final) parts.push('The recording stopped here, so this is the end of the lecture so far.');
    return parts.join('\n\n');
  }

  function buildEditPrompt({ instruction, note, section, source }) {
    return [
      `The student wants this note changed: "${oneLine(instruction)}"`,
      `Section: ${oneLine(section) || 'Untitled'}`,
      `The note now:\n${note}`,
      source ? `What the instructor said when this note was written:\n"${oneLine(source)}"` : '',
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
  // Picking blocks out of the model's answer as it streams in. A block counts
  // once its closing tag has arrived:
  //   { kind: 'section', title }
  //   { kind: 'note', markup }        the whole <note …>…</note>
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

  function attr(openTag, name) {
    const match = new RegExp(`\\b${name}\\s*=\\s*(?:"([^"]*)"|'([^']*)'|([^\\s>]+))`, 'i').exec(openTag);
    return match ? decodeEntities(match[1] ?? match[2] ?? match[3] ?? '') : '';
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
    return { kind: 'note', markup: raw };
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
    constructor({ request, getItems, getOutline, onBlock, onState, timers = root }) {
      this.request = request; // async ({ prompt, onText, signal }) => text
      this.getItems = getItems;
      this.getOutline = getOutline;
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
      const prompt = buildUpdatePrompt({ outline: this.getOutline(), before, items, final });
      // `parts` says exactly which stretches the notes came from.
      const source = { start: items[0].start, end: last.end, text: items.map((item) => item.text).join(' '), parts: items.map(keyOf) };
      const generation = this.generation;
      const abort = new AbortController();
      this.abort = abort;
      this.busy = true;
      this.setState('writing');
      const stream = new BlockStream();
      const emit = (blocks) => {
        if (generation !== this.generation) return;
        for (const block of blocks) this.onBlock(block, source);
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
  // Diagram layout: layered, like a hand-drawn flowchart. Nodes get rows (layers)
  // from the edges, rows get ordered to cross as few edges as possible, and each
  // node sits near the middle of what it connects to. Edges that point back up
  // (loops) go around the side.
  //
  // In: nodes [{ id, w, h }] (sizes measured by the caller), edges [{ from, to }],
  // direction 'down' or 'right'. Out: { nodes: Map id → { x, y, w, h } (top-left),
  // edges: [{ from, to, points, back, self }], width, height }.

  const LAYER_GAP = 46;
  const NODE_GAP = 30;
  const DUMMY_W = 14;

  function layoutGraph({ nodes, edges, direction = 'down', layerGap = LAYER_GAP }) {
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
        cursor += v.w + NODE_GAP;
      }
    }
    const gapBetween = (a, b) => (verts.get(a).w + verts.get(b).w) / 2 + (verts.get(a).dummy && verts.get(b).dummy ? NODE_GAP / 3 : NODE_GAP);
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
    buildUpdatePrompt,
    buildEditPrompt,
    buildQuestionPrompt,
    countSentences,
    BlockStream,
    prepareMarkup,
    decodeEntities,
    escapeText,
    NotesEngine,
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
    wrapText,
    tuning: { MIN_SENTENCES, MIN_CHARS, FULL_CHARS, MAX_CHARS, QUIET_MS },
  };
  if (typeof module === 'object' && module.exports) module.exports = api;
  else root.NotesCore = api;
})(typeof globalThis !== 'undefined' ? globalThis : this);
