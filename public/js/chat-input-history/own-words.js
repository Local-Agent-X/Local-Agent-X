// Which stretches of a message box the user wrote, and which they pasted.
//
// Pasted text may be anybody's: a web page, an email. The server must not take
// an address or a wish in it for the user's own (src/session/typed-parts.ts), so
// a message with a paste goes out with its pieces named: what was typed, and what
// was pasted.
//
// It is settled by what the browser says it did (`inputType`), never by how the
// text looks. Each edit moves the marks with the text around it: typing inside a
// paste is typed, a paste cut in two stays two pasted pieces, undo and redo bring
// back the marks of the text they bring back, and what they bring back that this
// box is not known to have held counts as pasted. Text the user cut, copied or dragged
// from a box here and puts back is what it was before. Anything not known to be
// pasted counts as typed: a draft put back by the browser, a word completed or
// dictated into the box, a correction. A correction of a pasted word stays pasted.
//
// Integration code (not part of the frozen baseline).

const PASTED = 'pasted';
const PAGE = 'page'; // put there by the page itself: neither typed nor pasted
const MAX_STATES = 300;
const MAX_STATE_CHARS = 2_000_000;
// The server takes no more pieces than this for one message (typed-parts.ts).
const MAX_PIECES = 250;

const breakTags = (text) => text.replace(/<(?=\/?pasted_content)/gi, '< ');

/** A pasted piece as a frame names it: a tag inside it is broken, so it ends where the paste did. */
export function pastedPiece(text) {
  return `<pasted_content>${breakTags(text)}</pasted_content>`;
}

/** What stands in a pasted piece, its tags still broken; null for a typed one. */
function pastedTextOf(piece) {
  const m = /^<pasted_content>([\s\S]*)<\/pasted_content>$/.exec(piece);
  return m && m[1];
}

// A mark is { start, end, kind }; marks are in order and never overlap. Text
// under no mark was typed.

function tidy(marks) {
  const out = [];
  for (const m of marks) {
    if (m.end <= m.start) continue;
    const last = out[out.length - 1];
    if (last && last.end === m.start && last.kind === m.kind) last.end = m.end;
    else out.push({ ...m });
  }
  return out;
}

/** `marks` within [start, end), measured from `start`. */
function marksWithin(marks, start, end) {
  return marks.map((m) => ({ ...m, start: Math.max(m.start, start) - start, end: Math.min(m.end, end) - start }))
    .filter((m) => m.end > m.start);
}

/** `marks` after the text in [start, end) became `length` characters carrying `inner`. */
function replaceIn(marks, start, end, length, inner) {
  const moved = (m, by) => ({ ...m, start: m.start + by, end: m.end + by });
  const after = marks.map((m) => ({ ...m, start: Math.max(m.start, end) })).filter((m) => m.end > m.start);
  return tidy([
    ...marks.map((m) => ({ ...m, end: Math.min(m.end, start) })).filter((m) => m.end > m.start),
    ...inner.map((m) => moved(m, start)),
    ...after.map((m) => moved(m, start + length - end)),
  ]);
}

/** What changed between two texts: old [start, oldEnd) became new [start, newEnd).
 *  `caret`: where the caret stands after it, which is where the new text ends. */
function changeBetween(before, after, caret = after.length) {
  const maxTail = Math.min(before.length, after.length - Math.min(caret, after.length));
  let tail = 0;
  while (tail < maxTail && before[before.length - 1 - tail] === after[after.length - 1 - tail]) tail += 1;
  let start = 0;
  const maxStart = Math.min(before.length, after.length) - tail;
  while (start < maxStart && before[start] === after[start]) start += 1;
  // With no caret to go by, whatever still matches at the end was not touched.
  while (caret === after.length && tail < Math.min(before.length, after.length) - start
    && before[before.length - 1 - tail] === after[after.length - 1 - tail]) tail += 1;
  return { start, oldEnd: before.length - tail, newEnd: after.length - tail };
}

// What the user last cut or copied from a box here, and is dragging within one.
let clip = null;
let dragged = null;
let killed = null; // what Ctrl+K took on a Mac, which Ctrl+Y puts back

/**
 * Follows one message box.
 * @param {HTMLTextAreaElement} box
 * @param {{ piecesOf?: (text: string) => string[]|null }} [env]  the pieces of a
 *   message sent before, for one that is put back in the box
 */
export function trackOwnWords(box, env = {}) {
  let text = box.value;
  let marks = [];
  let states = [{ text, marks }]; // what the box held, for undo, redo and text put back
  let at = 0;
  let before = null; // the selection an edit is about to replace

  function keep() {
    states = states.slice(0, at + 1);
    states.push({ text, marks });
    let chars = 0;
    let from = states.length;
    while (from > 0 && states.length - from < MAX_STATES && (chars += states[from - 1].text.length) <= MAX_STATE_CHARS) from -= 1;
    states = states.slice(Math.min(from, states.length - 1));
    at = states.length - 1;
  }

  function become(value, next) {
    text = value;
    marks = tidy(next);
    keep();
  }

  /** The box was written by a script, not by an edit: a draft or a sent message put
   *  back, a completed command, dictation. */
  function sync() {
    const value = box.value;
    if (value === text) return;
    const known = value && states.findLast((s) => s.text === value);
    const pieces = !known && value && env.piecesOf ? env.piecesOf(value) : null;
    if (known) become(value, known.marks);
    else if (pieces) become(value, marksOf(value, pieces));
    else {
      const { start, oldEnd, newEnd } = changeBetween(text, value);
      become(value, replaceIn(marks, start, oldEnd, newEnd - start, []));
    }
  }

  /** Undo and redo: the nearest state with this text, the way they went. */
  function stepped(back) {
    const value = box.value;
    const step = back ? -1 : 1;
    for (let i = at + step; i >= 0 && i < states.length; i += step) {
      if (states[i].text !== value) continue;
      at = i;
      ({ text, marks } = states[i]);
      return;
    }
    const known = states.findLast((s) => s.text === value);
    const { start, oldEnd, newEnd } = changeBetween(text, value);
    become(value, known ? known.marks : replaceIn(marks, start, oldEnd, newEnd - start, [{ start: 0, end: newEnd - start, kind: PASTED }]));
  }

  function leave() {
    text = '';
    marks = [];
    states = [{ text, marks }];
    at = 0;
  }

  function onBeforeInput() {
    sync();
    before = { start: box.selectionStart, end: box.selectionEnd };
  }

  function onInput(event) {
    const type = event.inputType || '';
    const selection = before;
    before = null;
    const value = box.value;
    if (value === text) return;
    if (!type) return sync();
    if (type === 'historyUndo' || type === 'historyRedo') return stepped(type === 'historyUndo');
    let change = changeBetween(text, value, box.selectionEnd);
    if (selection && !type.startsWith('delete')) {
      const newEnd = value.length - (text.length - selection.end);
      if (newEnd >= selection.start && text.slice(0, selection.start) === value.slice(0, selection.start) && text.slice(selection.end) === value.slice(newEnd)) {
        change = { start: selection.start, oldEnd: selection.end, newEnd };
      }
    }
    const inserted = value.slice(change.start, change.newEnd);
    if (/^delete(Soft|Hard|Entire)/.test(type)) killed = { text: text.slice(change.start, change.oldEnd), marks: marksWithin(marks, change.start, change.oldEnd) };
    become(value, replaceIn(marks, change.start, change.oldEnd, inserted.length, marksOfInserted(type, inserted, change)));
  }

  function marksOfInserted(type, inserted, change) {
    const whole = (kind) => [{ start: 0, end: inserted.length, kind }];
    if (type === 'insertFromPaste' || type === 'insertFromPasteAsQuotation' || type === 'insertFromDrop' || type === 'insertFromYank') {
      const own = [type === 'insertFromDrop' ? dragged : type === 'insertFromYank' ? killed : null, clip].find((c) => c && c.text === inserted);
      return own ? own.marks : whole(PASTED);
    }
    if (type === 'insertReplacementText') {
      // Some of the mark's own text went, or stands on both sides of what came.
      const around = marks.find((m) => m.start <= change.start && m.end >= change.oldEnd
        && (change.oldEnd > change.start || (m.start < change.start && m.end > change.start)));
      if (around) return whole(around.kind);
    }
    return [];
  }

  function selected() {
    sync();
    const { selectionStart: start, selectionEnd: end } = box;
    return end > start ? { text: text.slice(start, end), marks: marksWithin(marks, start, end) } : null;
  }
  const onCopy = () => { clip = selected() || clip; };
  const onDragStart = () => { dragged = selected(); };

  box.addEventListener('beforeinput', onBeforeInput);
  box.addEventListener('input', onInput);
  box.addEventListener('copy', onCopy);
  box.addEventListener('cut', onCopy);
  box.addEventListener('dragstart', onDragStart);

  return Object.freeze({
    /** The marks of what the box holds now, to put back with its text. */
    marks() {
      sync();
      return marks.map((m) => ({ ...m }));
    },

    /** The box was just given `box.value`, whose marks are known. */
    putBack(known) {
      if (Array.isArray(known)) become(box.value, known.filter((m) => m.end <= box.value.length));
      else sync();
    },

    /** The box was just given a sent message, whose pieces are known. */
    putBackPieces(pieces) {
      become(box.value, marksOf(box.value, pieces));
    },

    /** The marks `value` had when the box last held it; none known, undefined. */
    marksFor(value) {
      sync();
      return states.findLast((s) => s.text === value)?.marks;
    },

    /** Puts text of the page's own before what the box holds. */
    writePageText(written) {
      sync();
      box.value = written + text;
      become(box.value, replaceIn(marks, 0, 0, written.length, [{ start: 0, end: written.length, kind: PAGE }]));
    },

    /** The pieces of the box's text, as it is sent (trimmed); null when all of it was typed. */
    pieces() {
      sync();
      return piecesFrom(text, marks);
    },

    /** Another chat's draft comes next: what this one's held says nothing of it. */
    leave,

    /** Another account: nothing of the last one stays. */
    forget() {
      clip = null;
      dragged = null;
      killed = null;
      leave();
    },
  });
}

function piecesFrom(text, marks) {
  const start = text.length - text.trimStart().length;
  const end = text.trimEnd().length;
  const within = marksWithin(marks, start, Math.max(start, end));
  const said = text.slice(start, end);
  if (!within.some((m) => said.slice(m.start, m.end).trim())) return null;
  const pieces = [];
  let from = 0;
  for (const m of [...within, { start: said.length, end: said.length, kind: PAGE }]) {
    if (said.slice(from, m.start).trim()) pieces.push(said.slice(from, m.start));
    if (m.kind === PASTED && said.slice(m.start, m.end).trim()) pieces.push(pastedPiece(said.slice(m.start, m.end)));
    from = m.end;
  }
  if (pieces.length <= MAX_PIECES) return pieces;
  // Too many to name one by one: from the last one named on, all of it is as pasted.
  const named = pieces.slice(0, MAX_PIECES - 1);
  let rest = 0;
  const sent = breakTags(said);
  for (const piece of named) {
    const words = breakTags(pastedTextOf(piece) ?? piece);
    rest = sent.indexOf(words, rest) + words.length;
  }
  return [...named, `<pasted_content>${sent.slice(rest)}</pasted_content>`];
}

/** The text a piece stands for and where: a pasted one's tags were broken when it was named. */
function placeOf(text, piece, pasted, from) {
  if (pasted === null) return [piece, text.indexOf(piece, from)];
  const whole = pasted.replace(/< (?=\/?pasted_content)/gi, '<');
  const start = text.indexOf(whole, from);
  return start === -1 ? [pasted, text.indexOf(pasted, from)] : [whole, start];
}

/** The marks of `text`, a message sent with `pieces`: what no piece names, the page wrote. */
function marksOf(text, pieces) {
  const marks = [];
  let from = 0;
  for (const piece of pieces) {
    const pasted = pastedTextOf(piece);
    const [words, start] = placeOf(text, piece, pasted, from);
    if (start === -1) continue;
    marks.push({ start: from, end: start, kind: PAGE });
    if (pasted !== null) marks.push({ start, end: start + words.length, kind: PASTED });
    from = start + words.length;
  }
  marks.push({ start: from, end: text.length, kind: PAGE });
  // Blanks between pieces are nobody's.
  return tidy(marks.filter((m) => m.kind !== PAGE || text.slice(m.start, m.end).trim()));
}
