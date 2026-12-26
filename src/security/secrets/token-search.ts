// The searches of the catalog that a regular expression does in the square of
// the text's length. Two shapes have one: a pattern that opens anywhere in a
// run and needs something after the run's END (a JWT's `.`, a key block's last
// line). From every opening the regex reads to the end again, and a run may be a
// decoded file: 256 KB of `eyJ-` took 13 seconds, and a tool's output is text
// somebody else can write.
//
// Here a run is measured once. What fails for the first opening in it fails for
// every later one, since they share its end, so the search goes on behind it.
// Each finds exactly what the entry's regex finds (token-search.test.ts), which
// stays beside it as what the search means.

/** The next match at or after `from`, or null. `loose`: it may start inside a
 *  word, as in decoded bytes (secret-decode-engine.ts). */
export type FindNext = (text: string, from: number, loose: boolean) => RegExpExecArray | null;

const isWord = (c: number): boolean => (c >= 97 && c <= 122) || (c >= 65 && c <= 90) || (c >= 48 && c <= 57) || c === 95;
const DASH = 45;
const DOT = 46;

/** The end of the run of base64url characters at `at`. */
function runEnd(text: string, at: number): number {
  let end = at;
  while (end < text.length) {
    const c = text.charCodeAt(end);
    if (!isWord(c) && c !== DASH) break;
    end++;
  }
  return end;
}

function matchOf(text: string, start: number, end: number, captured: boolean): RegExpExecArray {
  const whole = text.slice(start, end);
  return Object.assign(captured ? [whole, whole] : [whole], { index: start, input: text }) as unknown as RegExpExecArray;
}

interface JwtShape {
  /** How many characters each segment has, the `eyJ` it opens with not counted. */
  header: readonly [min: number, max: number];
  payload: readonly [min: number, max: number];
  signature: readonly [min: number, max: number];
  /** The payload opens with `eyJ` too: it is JSON. */
  jsonPayload: boolean;
  /** Not inside a longer run (`(?<![\w-])`), where the rest ask for a word's start. */
  standsAlone?: true;
  /** The signature ends where a word does (`\b`). */
  endsAtWord?: true;
  /** The regex has the token as its group 1. */
  captured: boolean;
}

/** `eyJ….eyJ….…` */
export function jwtSearch(shape: JwtShape): FindNext {
  const [headerMin, headerMax] = shape.header;
  const opensPayload = shape.jsonPayload ? "eyJ" : "";
  return (text, from, loose) => {
    let at = text.indexOf("eyJ", from);
    while (at !== -1) {
      const before = at === 0 ? 32 : text.charCodeAt(at - 1);
      if (!loose && (isWord(before) || (shape.standsAlone && before === DASH))) {
        at = text.indexOf("eyJ", at + 1);
        continue;
      }
      const dot = runEnd(text, at + 3);
      const header = dot - at - 3;
      if (header > headerMax) {
        at = text.indexOf("eyJ", dot - 3 - headerMax);
        continue;
      }
      const end = header < headerMin || text.charCodeAt(dot) !== DOT || !text.startsWith(opensPayload, dot + 1) ? -1 : signatureEnd(text, dot + 1 + opensPayload.length, shape);
      if (end !== -1) return matchOf(text, at, end, shape.captured);
      at = text.indexOf("eyJ", dot);
    }
    return null;
  };
}

/** Where a token whose payload is at `at` ends, or -1 when it is none. */
function signatureEnd(text: string, at: number, { payload, signature, endsAtWord }: JwtShape): number {
  const dot = runEnd(text, at);
  if (dot - at < payload[0] || dot - at > payload[1] || text.charCodeAt(dot) !== DOT) return -1;
  let end = Math.min(runEnd(text, dot + 1), dot + 1 + signature[1]);
  if (endsAtWord) while (end > dot + 1 && !isWord(text.charCodeAt(end - 1))) end--;
  return end - dot - 1 < signature[0] ? -1 : end;
}

/** A block from its first line to the next last line. With no last line behind
 *  one first line there is none behind any later. */
export function blockSearch(begin: RegExp, end: RegExp): FindNext {
  return (text, from) => {
    const opens = new RegExp(begin.source, "g");
    opens.lastIndex = from;
    const open = opens.exec(text);
    if (!open) return null;
    const closes = new RegExp(end.source, "g");
    closes.lastIndex = opens.lastIndex;
    return closes.exec(text) ? matchOf(text, open.index, closes.lastIndex, false) : null;
  };
}

// A class repeated without an end, `[\w-]{20,}`, puts a mark on the engine's
// stack for each character it reads, and at some eight million the stack is
// full: `replace` throws, and what was to be masked is not. The same written as
// twenty and then `*` keeps no marks, at any length.
const OPEN_REPEAT = /(\[(?:[^\]\\]|\\.)*\]|\\[wWdDsS])\{(\d+),\}/g;

/** `regex` as it stands, matching the same, over a text of any length. */
export function forAnyLength(regex: RegExp): RegExp {
  return new RegExp(regex.source.replace(OPEN_REPEAT, "$1{$2}$1*"), regex.flags);
}
