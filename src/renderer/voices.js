'use strict';

// Tells voices apart and decides which ones belong in the lecture transcript.
//
// Each finished utterance comes with a voice print (a speaker embedding from
// src/voice-worker.js). Utterances whose prints match are the same voice, and
// back-to-back utterances by one voice form a turn. The voice that has talked
// the most is the instructor, and everything the instructor says is kept.
// A turn also ends after a few seconds of silence, so each stretch of talk is
// judged on its own. Another voice's turn is kept when it's about the lecture:
//   - it uses terms the instructor has been using (a question about the material), or
//   - it's a question and the instructor answers it right away ("Will this be on
//     the exam?" "Yes, ...").
// Anything else (side conversations, a phone call) is ignored: it stays on
// screen, folded away, but isn't part of the copied or saved transcript.
//
// No DOM here, so it also runs under Node for the tests in test/.

(function (root) {
  // Voice prints (cosine similarity of L2-normalized embeddings, TitaNet small).
  const MATCH = 0.6; // similarity to a voice's average print that counts as that voice
  const SHORT_MATCH = 0.68; // the same, for utterances too short to start a voice of their own
  const MERGE = 0.72; // two voices whose averages are this alike are one voice
  const MIN_PRINT_SECONDS = 1.2; // speech needed for a print that can start a new voice
  const MIN_SHORT_SECONDS = 0.6; // below this a print says nothing
  const MAX_PRINT_WEIGHT = 10; // seconds; one long utterance doesn't swamp a voice's average

  // Who the instructor is.
  const INSTRUCTOR_SECONDS = 20; // speech before anyone is called the instructor...
  const INSTRUCTOR_LEAD = 1.5; // ...and they need this many times the next voice's speech
  const TAKEOVER_LEAD = 1.25; // a voice that has talked this much more takes over
  const BRIEF_TURN = 8; // seconds; a shorter turn is an interjection ("Please go on.")
  const ENDED_INSTRUCTOR_SECONDS = 4; // when a short recording ends, enough to decide

  // Turns.
  const TURN_GAP = 4; // seconds of silence that end a turn, even if the same voice goes on

  // Whether a turn is about the lecture.
  const REPLY_GAP = 5; // seconds: an answer starts within this after the question ends
  const RELATED_SCORE = 1; // shared-term score that counts as on topic

  const STOPWORDS = new Set(
    `a about above after again against all am an and any are aren't as at be because been before being below
    between both but by can can't cannot could couldn't did didn't do does doesn't doing don't down during each
    few for from further had hadn't has hasn't have haven't having he he'd he'll he's her here here's hers herself
    him himself his how how's i i'd i'll i'm i've if in into is isn't it it's its itself let's me more most
    mustn't my myself no nor not of off on once only or other ought our ours ourselves out over own same shan't
    she she'd she'll she's should shouldn't so some such than that that's the their theirs them themselves then
    there there's these they they'd they'll they're they've this those through to too under until up very was
    wasn't we we'd we'll we're we've were weren't what what's when when's where where's which while who who's
    whom why why's will with won't would wouldn't you you'd you'll you're you've your yours yourself yourselves
    um uh hmm oh ah like just yeah yep yes ok okay alright gonna wanna gotta hey hi`.split(/\s+/),
  );

  // Everyday words and class logistics. Sharing one of these with the instructor
  // doesn't make a remark about the lecture: "after class", "the main place".
  // A word in here still counts once the instructor keeps using it (a history
  // lecture that keeps saying "king").
  const COMMON_WORDS = `
    able actually add ago agree ahead almost alone along already also always amazing another answer anybody
    anyone anything anyway anywhere apart area around ask asked away awesome back bad bag basically bathroom
    bed best better big bit book bored boring bottom bought boy break bring brother brought bus busy buy call
    called came car card care careful case catch cause chance change cheap check chill city class classes
    clean clear close cold come comes coming cool corner couple course crazy cut dad date day days dead deal
    definitely different dinner doing done door dorm double drink drive drop due early easy eat eating else
    end enough entire especially even evening ever every everybody everyone everything exactly exam exams
    example excuse eye face fact fair fall family fast feel feeling felt few fight figure fill final finally
    find fine finish finished first five floor follow food forget forgot four free friday friend friends front
    full fun funny game games gave get gets getting girl give given glad go goes going gone good got grab grade
    grades great group guess guy guys half hand hang happen happened happy hard hate head hear heard hello help
    high hit hold home homework honestly hope hot hour hours house huge hungry idea instead job keep kept kid
    kind knew know known lab last late later least leave left less let lets life light line list listen little
    live long look looked looking lose lost lot lots loud love lunch mad made main make makes making man many
    maybe mean means meet meeting met mid midterm mind minute minutes miss mom monday money month morning move
    much music must name need needs never new next nice night nine nobody none nothing notes now number numbers
    office ok okay old one ones open order others page paper part party pass past pay people person phone pick
    picture pizza place plan play please point pretty probably problem problems prof professor pull put question
    questions quick quiz quite rather read reading ready real really reason remember rest ride right room run
    said saturday saw say saying says school seat second see seem seems seen send sense set seven several shift
    shop short show sick side since sister sit six sleep slide slides slow small somebody someone something
    sometimes somewhere soon sorry sort sound sounds speak start started starting stay still stop store story
    street stuck study stuff stupid sunday super sure take taken takes talk talking tell ten test tests text
    thank thanks thing things think thinking thought three thursday till time times tired today together told
    tomorrow tonight took top total totally tried true try trying tuesday turn two type understand use used
    using usually wait walk want wanted wants watch watching way wear wednesday week weekend weird well went
    whatever whole wife win word words work working world worry write wrong year years yesterday yet young`;

  // Words too bland to show that an answer picks up the question's words.
  const BLAND_WORDS = `
    actually also back bit come get give go going good got great just kind know let like little look lot make
    mean need now okay one really right say see sure tell thing think time two want way well yeah`;

  // How an answer to a question usually starts.
  const ANSWER_START = new RegExp(
    String.raw`^(?:(?:um|uh|oh|well|so|okay|ok|alright)[,.]?\s+)*` +
      String.raw`(?:yes|yeah|yep|yup|no|nope|nah|sure|right|correct|exactly|absolutely|definitely|of course|` +
      String.raw`not quite|not really|not exactly|good question|great question|excellent question|` +
      String.raw`that's an? (?:good|great|fair|excellent) question|it does|it doesn't|it is|it isn't|it can|` +
      String.raw`it can't|it will|it won't|you do|you don't|you will|you won't|you can|you can't|you should|` +
      String.raw`we will|we won't|we can|i will|i'll|let me|let's go back)\b`,
    'i',
  );
  const QUESTION_START =
    /(?:^|[.!?]\s+)(?:sorry,?\s+|excuse me,?\s+|so,?\s+)?(?:who|what|when|where|why|how|which|is|are|was|were|do|does|did|can|could|will|would|should|shall|may|might)\b/i;

  // A crude English stemmer: enough that "stages" matches "stage" and "labeled" matches "label".
  function stem(word) {
    let w = word;
    if (w.length > 4 && w.endsWith('ies')) w = `${w.slice(0, -3)}y`;
    else if (w.length > 4 && /(?:ss|x|z|ch|sh)es$/.test(w)) w = w.slice(0, -2);
    else if (w.length > 3 && w.endsWith('s') && !/(?:ss|us|is)$/.test(w)) w = w.slice(0, -1);
    else if (w.length > 5 && w.endsWith('ing')) w = w.slice(0, -3);
    else if (w.length > 4 && w.endsWith('ed')) w = w.slice(0, -2);
    if (w.length > 4 && w.endsWith('e')) w = w.slice(0, -1);
    return w;
  }

  const stemSet = (words) => new Set(words.trim().split(/\s+/).map(stem));
  const COMMON = stemSet(COMMON_WORDS);
  const BLAND = stemSet(BLAND_WORDS);

  // Content words of a text, stemmed.
  function terms(text) {
    const out = [];
    for (const raw of text.toLowerCase().replace(/[‘’]/g, "'").match(/[a-z][a-z']*/g) || []) {
      if (STOPWORDS.has(raw)) continue;
      const word = raw.replace(/'s$/, '').replace(/'/g, '');
      if (word.length < 3 || STOPWORDS.has(word)) continue;
      out.push(stem(word));
    }
    return out;
  }

  const isQuestion = (text) => text.includes('?') || QUESTION_START.test(text);

  // How much a turn shares with what the instructor has said.
  function topicScore(words, lecture) {
    let score = 0;
    for (const word of new Set(words)) {
      const uses = lecture.get(word) || 0;
      if (!uses) continue;
      if (!COMMON.has(word)) score += uses >= 2 ? 1 : 0.5;
      else if (uses >= 4) score += 0.5;
    }
    return score;
  }

  // Whether `reply` (the instructor's next words) answers `question`. An answer's
  // first word can end up stuck to the question when the instructor starts
  // talking without a pause and then stops for a moment ("...for the exam? Yes."),
  // so a few words after the question's last "?" count as the reply's start too.
  function answers(reply, question) {
    if (ANSWER_START.test(reply.trim())) return true;
    const after = question.slice(question.lastIndexOf('?') + 1).trim();
    if (question.includes('?') && after && after.split(/\s+/).length <= 4 && ANSWER_START.test(after)) return true;
    const asked = new Set(terms(question).filter((w) => !BLAND.has(w)));
    return terms(reply).some((w) => asked.has(w));
  }

  function normalize(vector) {
    let sum = 0;
    for (const x of vector) sum += x * x;
    const scale = 1 / (Math.sqrt(sum) || 1);
    return Float32Array.from(vector, (x) => x * scale);
  }

  function dot(a, b) {
    let sum = 0;
    for (let i = 0; i < a.length; i++) sum += a[i] * b[i];
    return sum;
  }

  class VoiceFilter {
    constructor({ enabled = true } = {}) {
      this.enabled = enabled;
      this.speakers = []; // { id, sum, center, seconds }, voices still in use
      this.alias = new Map(); // id of a voice merged away -> id it became
      this.nextSpeaker = 1;
      this.instructor = null; // speaker id of the current instructor
      // Who was the instructor when: { speaker, from, to } with turn indexes. When
      // a guest lecturer takes over, the first instructor stays the instructor for
      // everything they said, and the guest is the instructor from where their
      // lecture began. The two can overlap.
      this.reigns = [];
      this.turns = []; // { id, speaker, segments: [{ text, start, end }], override }
      this.nextTurn = 1;
      this.ended = false; // input stopped, so the last turn won't get an answer
      this.shown = new Map(); // turn id -> view last reported, to report only changes
    }

    // Adds a finished utterance. `embedding` is its voice print (null if it was
    // too short for one) and `seconds` how much speech it has. `voiceless` means
    // voices couldn't be told apart at all (no voice model, or it stopped): those
    // words are always kept. Returns the turn the utterance joined and every turn
    // whose view changed.
    add({ text, start, end, embedding = null, seconds = 0, voiceless = false }) {
      this.ended = false;
      const last = this.turns.at(-1);
      let speaker = null;
      if (!voiceless) {
        speaker = this.recognize(embedding, seconds);
        // Too short to recognize: most likely the instructor ("Yes?", "Right."),
        // or whoever was talking before anyone is known to be.
        if (speaker === null) speaker = this.resolve(this.instructor) ?? (last ? this.resolve(last.speaker) : null);
        this.updateInstructor();
      }

      let turn = last;
      if (!turn || this.resolve(turn.speaker) !== speaker || start - turn.segments.at(-1).end >= TURN_GAP) {
        turn = { id: this.nextTurn++, speaker, segments: [], override: null };
        this.turns.push(turn);
      }
      turn.segments.push({ text, start, end });
      return { turn, changed: this.changes() };
    }

    // The input stopped: the last turn's question won't be answered anymore.
    finish() {
      this.ended = true;
      this.updateInstructor();
      return this.changes();
    }

    setEnabled(enabled) {
      this.enabled = enabled;
      return this.changes();
    }

    // The user's call on a turn: 'kept' or 'ignored'. It wins over the filter,
    // whoever the turn's voice turns out to be. Choosing what the filter would
    // decide anyway hands the turn back to the filter.
    override(turnId, status) {
      const turn = this.turns.find((t) => t.id === turnId);
      if (!turn) return [];
      turn.override = status === this.shown.get(turnId)?.auto ? null : status;
      return this.changes();
    }

    // How a turn should look: who said it, and whether it's kept.
    //   label: 'Instructor' on the instructor's turns, 'Student 1', 'Student 2' and so
    //     on for other voices; null for a voice that has no name tag yet
    //     (nobody is the instructor yet) or no voice at all
    //   role: 'instructor', 'other' (another voice) or 'unknown' (no instructor yet)
    //   status: 'kept', 'ignored' or 'pending' (waiting to see if it's answered)
    //   auto: what the filter decided; overridden: the user's call differs from it
    view(turn) {
      return this.shown.get(turn.id);
    }

    // Everything it knows, as JSON-safe data, for a saved lecture. Voice prints
    // are rounded; four decimals tell voices apart as well as the full floats.
    toJSON() {
      const round = (x) => Math.round(x * 1e4) / 1e4;
      return {
        speakers: this.speakers.map((s) => ({ id: s.id, sum: Array.from(s.sum, round), seconds: s.seconds })),
        alias: [...this.alias],
        nextSpeaker: this.nextSpeaker,
        instructor: this.instructor,
        reigns: this.reigns.map((r) => ({ speaker: r.speaker, from: r.from, to: Number.isFinite(r.to) ? r.to : null })),
        turns: this.turns.map((t) => ({ id: t.id, speaker: t.speaker, segments: t.segments, override: t.override })),
        nextTurn: this.nextTurn,
        ended: this.ended,
      };
    }

    // A filter that picks up where a saved one left off. Anything malformed is
    // dropped rather than trusted: a saved lecture is only data.
    static fromJSON(data, { enabled = true } = {}) {
      const filter = new VoiceFilter({ enabled });
      if (!data || typeof data !== 'object') return filter;
      const int = (x) => (Number.isSafeInteger(x) && x > 0 ? x : null);
      const num = (x, fallback = 0) => (typeof x === 'number' && Number.isFinite(x) ? x : fallback);
      const list = (x) => (Array.isArray(x) ? x : []);
      for (const s of list(data.speakers)) {
        const id = int(s?.id);
        const sum = list(s?.sum);
        if (id === null || !sum.length || sum.length > 4096) continue;
        const speaker = { id, sum: Float32Array.from(sum, (x) => num(x)), center: null, seconds: Math.max(0, num(s.seconds)) };
        speaker.center = normalize(speaker.sum);
        filter.speakers.push(speaker);
      }
      for (const pair of list(data.alias)) {
        const [from, to] = list(pair);
        if (int(from) === null || int(to) === null || filter.alias.has(from)) continue;
        // An alias that would lead back to itself is dropped.
        let end = to;
        for (let steps = filter.alias.size; filter.alias.has(end) && steps > 0; steps--) end = filter.alias.get(end);
        if (end !== from) filter.alias.set(from, to);
      }
      filter.instructor = int(data.instructor);
      for (const r of list(data.reigns)) {
        if (int(r?.speaker) === null) continue;
        filter.reigns.push({ speaker: r.speaker, from: Math.max(0, num(r.from)), to: r.to === null ? Infinity : num(r.to, Infinity) });
      }
      const ids = new Set();
      for (const t of list(data.turns)) {
        const id = int(t?.id);
        const segments = list(t?.segments)
          .filter((s) => typeof s?.text === 'string')
          .map((s) => ({ text: s.text, start: num(s.start), end: num(s.end) }));
        if (id === null || ids.has(id) || !segments.length) continue;
        ids.add(id);
        const override = t.override === 'kept' || t.override === 'ignored' ? t.override : null;
        filter.turns.push({ id, speaker: int(t.speaker), segments, override });
      }
      const highest = (items) => Math.max(0, ...items.map((x) => x.id));
      filter.nextSpeaker = Math.max(int(data.nextSpeaker) ?? 1, highest(filter.speakers) + 1, ...[...filter.alias.keys()].map((id) => id + 1));
      filter.nextTurn = Math.max(int(data.nextTurn) ?? 1, highest(filter.turns) + 1);
      filter.ended = data.ended === true;
      filter.changes();
      return filter;
    }

    // Plain data, for tests and debugging.
    summary() {
      const views = this.judgeAll();
      return this.turns.map((t) => ({ ...views.get(t.id), text: t.segments.map((s) => s.text).join(' ') }));
    }

    // --- voices -------------------------------------------------------------

    resolve(id) {
      // At most one step per alias, so a loop (only a damaged saved lecture has one) can't hang.
      for (let steps = this.alias.size; id !== null && this.alias.has(id) && steps > 0; steps--) id = this.alias.get(id);
      return id;
    }

    // The voice an utterance belongs to, starting a new voice if it's long enough
    // and sounds like nobody heard so far. null when it can't tell.
    recognize(embedding, seconds) {
      if (!embedding || !embedding.length || !(seconds >= MIN_SHORT_SECONDS)) return null;
      const print = normalize(embedding);
      let { best, bestScore } = this.closest(print);
      if (seconds < MIN_PRINT_SECONDS) return best && bestScore >= SHORT_MATCH ? best.id : null;
      if (!best || bestScore < MATCH) {
        best = { id: this.nextSpeaker++, sum: new Float32Array(print.length), center: null, seconds: 0 };
        this.speakers.push(best);
      }
      const weight = Math.min(seconds, MAX_PRINT_WEIGHT);
      for (let i = 0; i < print.length; i++) best.sum[i] += print[i] * weight;
      best.center = normalize(best.sum);
      best.seconds += seconds;
      return this.mergeAlike(best);
    }

    closest(print) {
      let best = null;
      let bestScore = -Infinity;
      for (const speaker of this.speakers) {
        const score = dot(print, speaker.center);
        if (score > bestScore) {
          best = speaker;
          bestScore = score;
        }
      }
      return { best, bestScore };
    }

    // Folds voices that turned out to be one person into the voice heard most.
    // Returns the id `speaker` ends up with.
    mergeAlike(speaker) {
      let current = speaker;
      for (;;) {
        const twin = this.speakers.find((s) => s !== current && dot(s.center, current.center) >= MERGE);
        if (!twin) return current.id;
        const [keep, gone] = twin.seconds >= current.seconds ? [twin, current] : [current, twin];
        for (let i = 0; i < keep.sum.length; i++) keep.sum[i] += gone.sum[i];
        keep.center = normalize(keep.sum);
        keep.seconds += gone.seconds;
        this.speakers = this.speakers.filter((s) => s !== gone);
        this.alias.set(gone.id, keep.id);
        if (this.instructor === gone.id) this.instructor = keep.id;
        current = keep;
      }
    }

    // The instructor is the voice that has talked the most, by a clear margin.
    updateInstructor() {
      const ranked = [...this.speakers].sort((a, b) => b.seconds - a.seconds);
      const [top, next] = ranked;
      if (!top) return;
      const current = this.speakers.find((s) => s.id === this.resolve(this.instructor));
      if (current) {
        this.instructor = current.id;
        if (top === current || top.seconds <= current.seconds * TAKEOVER_LEAD) return;
        // The old instructor keeps everything they said. The new one's lecture began
        // with their first real stretch of talk after the old one's last, so a quick
        // "Please go on." in between doesn't cut their opening out, and a quick
        // aside of theirs before it doesn't become lecture.
        const long = (t) => t.segments.at(-1).end - t.segments[0].start >= BRIEF_TURN;
        let lastTurn = -1;
        let lastLong = -1;
        this.turns.forEach((t, i) => {
          if (this.resolve(t.speaker) !== current.id) return;
          lastTurn = i;
          if (long(t)) lastLong = i;
        });
        const reign = this.reigns.at(-1);
        reign.to = lastTurn;
        let from = this.turns.findIndex((t, i) => i > lastLong && this.resolve(t.speaker) === top.id && long(t));
        if (from === -1) {
          // None yet: from the turn the words being added go to (theirs if it's the last).
          const lastIndex = this.turns.length - 1;
          from = lastIndex >= 0 && this.resolve(this.turns[lastIndex].speaker) === top.id ? lastIndex : this.turns.length;
        }
        this.reigns.push({ speaker: top.id, from: Math.max(from, reign.from), to: Infinity });
        this.instructor = top.id;
        return;
      }
      // The first instructor is the instructor from the start: what other voices
      // said before is judged against the lecture too.
      const needed = this.ended ? ENDED_INSTRUCTOR_SECONDS : INSTRUCTOR_SECONDS;
      if (top.seconds >= needed && top.seconds >= (next ? next.seconds : 0) * INSTRUCTOR_LEAD) {
        this.instructor = top.id;
        this.reigns = [{ speaker: top.id, from: 0, to: Infinity }];
      }
    }

    // The instructors at the time of turn `index`: none before the first is known,
    // two where a guest lecturer's turns overlap the first instructor's.
    instructorsAt(index) {
      return this.reigns.filter((r) => r.from <= index && index <= r.to).map((r) => this.resolve(r.speaker));
    }

    // --- decisions ----------------------------------------------------------

    // Every turn's view. A turn's decision depends only on turns up to the one
    // after it, so adding new turns never changes old decisions; what can change
    // them is a voice merge, the first instructor being found, the setting, or
    // the user.
    judgeAll() {
      const views = new Map();
      // Voices other than the instructor are students, numbered in the order their
      // name tags first show: voice -> number. A first instructor who speaks after a
      // guest lecturer took over is numbered too, the same as a student who was
      // briefly taken for the instructor; without knowing what's said, the two
      // sound alike.
      const students = new Map();
      const lecture = new Map(); // instructors' words so far -> how often
      const learn = (text) => {
        for (const word of terms(text)) lecture.set(word, (lecture.get(word) || 0) + 1);
      };

      this.turns.forEach((turn, i) => {
        const speaker = this.resolve(turn.speaker);
        const instructors = this.instructorsAt(i);
        const text = turn.segments.map((s) => s.text).join(' ');
        let role = 'other';
        let auto = { status: 'kept', reason: '' };
        if (!instructors.length || speaker === null) {
          role = 'unknown';
        } else if (instructors.includes(speaker)) {
          role = 'instructor';
          learn(text);
        } else {
          auto = this.judge(turn, text, this.turns[i + 1], this.instructorsAt(i + 1), lecture);
        }
        const overridden = turn.override !== null && turn.override !== auto.status;
        // Name tags show on other voices' turns and on turns the user overrode.
        const tagged = role === 'other' || (role === 'unknown' && overridden);
        if (tagged && speaker !== null && !students.has(speaker)) students.set(speaker, students.size + 1);
        let label = null;
        if (role === 'instructor') label = 'Instructor';
        else if (students.has(speaker)) label = `Student ${students.get(speaker)}`;
        views.set(turn.id, {
          id: turn.id,
          speaker,
          label,
          role,
          status: overridden ? turn.override : auto.status,
          reason: overridden ? 'yours' : auto.reason,
          auto: auto.status,
          overridden,
        });
      });
      return views;
    }

    judge(turn, text, next, instructors, lecture) {
      if (!this.enabled) return { status: 'kept', reason: 'off' };
      const end = turn.segments.at(-1).end;
      // The next words answer it if they're the instructor's, or could be (voices
      // couldn't be told apart).
      const replier = next && this.resolve(next.speaker);
      const reply = next && (replier === null || instructors.includes(replier)) && next.segments[0].start - end <= REPLY_GAP
        ? next.segments[0].text
        : null;
      // The answer is lecture too: "Does it need oxygen?" "No, oxygen only matters at ..."
      let context = lecture;
      if (reply !== null) {
        context = new Map(lecture);
        for (const word of terms(reply)) context.set(word, (context.get(word) || 0) + 1);
      }
      if (topicScore(terms(text), context) >= RELATED_SCORE) return { status: 'kept', reason: 'topic' };
      if (reply !== null && isQuestion(text) && answers(reply, text)) return { status: 'kept', reason: 'answered' };
      if (!next && !this.ended) return { status: 'pending', reason: 'waiting' };
      return { status: 'ignored', reason: 'off-topic' };
    }

    changes() {
      const changed = [];
      const views = this.judgeAll();
      for (const turn of this.turns) {
        const view = views.get(turn.id);
        const before = this.shown.get(turn.id);
        this.shown.set(turn.id, view);
        if (!before || ['role', 'status', 'label', 'reason', 'overridden'].some((k) => before[k] !== view[k])) {
          changed.push(turn);
        }
      }
      return changed;
    }
  }

  // Cosine similarity of two voice prints.
  const similarity = (a, b) => dot(normalize(a), normalize(b));

  // Saved transcripts name other voices at the start of a paragraph: "Student 2:
  // Why four?", or "Voice 2: …" in files saved before students were numbered.
  // Returns { label, text }, with label '' when the paragraph has none.
  function splitLabel(paragraph) {
    const match = /^((?:Student|Voice) \d+):\s*/.exec(paragraph);
    return match ? { label: match[1], text: paragraph.slice(match[0].length) } : { label: '', text: paragraph };
  }

  const api = { VoiceFilter, similarity, splitLabel, terms, stem, isQuestion, answers, topicScore };
  if (typeof module === 'object' && module.exports) module.exports = api;
  else root.Voices = api;
})(typeof globalThis !== 'undefined' ? globalThis : this);
