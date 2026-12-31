/**
 * Every text in bytes, whatever they are said to be: a file as it lies, and all
 * that reading its format unpacks (media-check/reading.ts). One search for both, so
 * nothing a file says of itself, that it is pixels or a table of numbers, keeps
 * anything from it.
 *
 * Bytes come a piece at a time, from a file of any size, and are read six ways: as
 * letters of one byte or more, with the zeros and other controls between them left
 * out and with each as a gap, and as letters of two, from either byte, either way
 * round. What stands readable in one of them is handed on in slices, each with the
 * end of the last, so nothing falls between two. No pattern is ever matched against
 * the bytes: runs are found by counting, in time that grows as the bytes do, and
 * what a pattern is given is a slice.
 */
import { isUtf8 } from "node:buffer";
import { isAnyBase64Char } from "../security/secrets/index.js";
import { StringDecoder } from "node:string_decoder";

/** Says what it found in a text, or null. `readsAsText`: it is a text of its own,
 *  not one found among other bytes. */
export type LooksFor = (text: string, readsAsText: boolean) => string | null;

/** Letters handed on at once, and how many of them again with the next: more than a
 *  whole private key comes to with its letters written as codes. */
const SLICE = 112 * 1024, OVERLAP = 16 * 1024;
/** The first letters of a long run of base64, which say what it holds, and how far
 *  back a slice begins or ends sooner, at the start of a word or a line of it. */
const HEAD = 64, SOONER = 1024;
/** Fewer readable letters in a row are what any bytes look like. */
const LEAST = 8;
/** What a pattern of colours or a row of zeros repeats after: 1, 2, 3, 4, 6, 8 or 12
 *  bytes all do after 24. */
const PERIOD = 24, KEPT = 240;

/** `bytes` with every long stretch that only repeats itself cut to KEPT bytes, whole
 *  repeats at a time: whatever is shorter than that stands in it as before. */
export function withoutRepeats(bytes: Buffer): Buffer {
  const parts: Buffer[] = [];
  let run = 0, from = 0;
  for (let at = PERIOD; at <= bytes.length; at++) {
    if (at < bytes.length && bytes[at] === bytes[at - PERIOD]) { run++; continue; }
    if (run >= KEPT + PERIOD) {
      const cut = Math.floor((run - KEPT) / PERIOD) * PERIOD, start = at - run + KEPT / 2;
      parts.push(bytes.subarray(from, start));
      from = start + cut;
    }
    run = 0;
  }
  return parts.length === 0 ? bytes : Buffer.concat([...parts, bytes.subarray(from)]);
}

/** What a byte is: a letter of its own, one that is left out between two letters, or
 *  something else. */
const LETTER = 1, LEFT_OUT = 2;
const KIND = Uint8Array.from({ length: 256 }, (_, byte) => (byte >= 0x20 && byte < 0x7f) || (byte >= 9 && byte <= 13) ? LETTER : byte < 0x20 ? LEFT_OUT : 0);
const CONTROLS = /[\0-\x08\x0e-\x1f]+/g;
/** The letters before the first control in a run that are read with the gap too. */
const BEFORE = 1024;

/** How many bytes the letter at `at` has: 0 when it is none, -1 when the bytes end
 *  before it does. */
function letterAt(bytes: Buffer, at: number): number {
  const first = bytes[at], size = first < 0x80 ? 1 : first < 0xc2 ? 0 : first < 0xe0 ? 2 : first < 0xf0 ? 3 : first < 0xf5 ? 4 : 0;
  if (size < 2) return size === 1 && first !== 0x7f ? 1 : 0;
  if (at + 1 >= bytes.length) return -1;
  const least = first === 0xc2 || first === 0xe0 ? 0xa0 : first === 0xf0 ? 0x90 : 0x80, most = first === 0xed ? 0x9f : first === 0xf4 ? 0x8f : 0xbf;
  if (bytes[at + 1] < least || bytes[at + 1] > most) return 0;
  for (let i = 2; i < size; i++) {
    if (at + i >= bytes.length) return -1;
    if ((bytes[at + i] & 0xc0) !== 0x80) return 0;
  }
  return size;
}

/** The readable runs in letters of one byte or more. Goes on from piece to piece. */
class NarrowRuns {
  private rest: Buffer = Buffer.alloc(0);
  /** The start of a run that is not long enough yet. */
  private begun = "";
  private letters = 0;
  /** Did this run have a control in it, and until then the end of it. */
  private gaps = false;
  private last = "";

  /** `out`: the runs with nothing between their letters; `apart`: those with controls
   *  in them again, with a gap for each. */
  take(piece: Buffer, out: string[], apart: string[]): void {
    const bytes = this.rest.length > 0 ? Buffer.concat([this.rest, piece]) : piece;
    let from = 0, at = 0;
    this.rest = Buffer.alloc(0);
    while (at < bytes.length) {
      const kind = KIND[bytes[at]];
      if (kind !== 0) { this.letters += kind & LETTER; at++; continue; }
      const size = letterAt(bytes, at);
      if (size > 0) { this.letters++; at += size; continue; }
      if (size < 0) { this.rest = Buffer.from(bytes.subarray(at)); break; }
      if (this.letters >= LEAST) this.add(bytes.toString("utf8", from, at), out, apart);
      this.close(out, apart);
      from = ++at;
    }
    if (this.letters > 0) this.add(bytes.toString("utf8", from, at), out, apart);
  }

  /** `come`: what the run goes on with. */
  private add(come: string, out: string[], apart: string[]): void {
    const text = this.begun + come, enough = this.letters >= LEAST;
    this.begun = enough ? "" : text;
    if (!enough) return;
    const joined = text.replace(CONTROLS, "");
    out.push(joined);
    if (!this.gaps && joined.length === text.length) { this.last = (this.last + text).slice(-BEFORE); return; }
    apart.push(this.last, text.replace(CONTROLS, " "));
    this.gaps = true;
    this.last = "";
  }

  private close(out: string[], apart: string[]): void {
    if (this.letters >= LEAST) { out.push("\n"); if (this.gaps) apart.push("\n"); }
    this.begun = this.last = "";
    this.letters = 0;
    this.gaps = false;
  }

  end(out: string[], apart: string[]): void {
    this.close(out, apart);
    this.rest = Buffer.alloc(0);
  }
}

// Any two bytes make some letter, so writing is told by its script: it stays in one
// block of them, noise jumps between them. The alphabets, Chinese with Japanese, and
// Korean, each with its punctuation; a bit for each.
const SCRIPTS = new Uint8Array(0x10000);
for (const [bits, from, to] of [[7, 9, 10], [7, 13, 13], [7, 0x20, 0x7e], [1, 0xa0, 0x206f], [6, 0x3000, 0x303f], [2, 0x3040, 0x30ff], [2, 0x3400, 0x9fff], [2, 0xff00, 0xffef], [4, 0xac00, 0xd7a3]]) SCRIPTS.fill(bits, from, to + 1);

/** The readable runs in letters of two bytes from `start` on, the first byte the
 *  larger or not. The last letter a run would need is looked at first: in noise that
 *  mostly tells, and what comes before it is passed over. */
function wideRuns(bytes: Buffer, start: number, bigFirst: boolean, out: string[]): void {
  const end = bytes.length - ((bytes.length - start) & 1), hi = bigFirst ? 0 : 1, lo = 1 - hi, least = 2 * LEAST;
  for (let from = start; from + least <= end;) {
    let shared = 7, at = from + least - 2;
    for (; at >= from; at -= 2) { shared &= SCRIPTS[(bytes[at + hi] << 8) | bytes[at + lo]]; if (shared === 0) break; }
    if (shared === 0) { from = at + 2; continue; }
    let to = from + least, next = 0;
    for (; to < end; to += 2) { next = SCRIPTS[(bytes[to + hi] << 8) | bytes[to + lo]]; if ((shared & next) === 0) break; shared &= next; }
    const run = Buffer.from(bytes.subarray(from, to));
    out.push((bigFirst ? run.swap16() : run).toString("utf16le"), "\n");
    // What ends it may go on from its last letters, which more than one script has.
    for (from = to; next !== 0 && from - 2 >= start && to < end; from -= 2) { const before = next & SCRIPTS[(bytes[from - 2 + hi] << 8) | bytes[from - 2 + lo]]; if (before === 0) break; next = before; }
  }
}

/** All that stands readable in `bytes`, as one text. */
export function readableIn(bytes: Buffer): string {
  const out: string[] = [], apart: string[] = [], short = withoutRepeats(bytes), narrow = new NarrowRuns();
  narrow.take(short, out, apart);
  narrow.end(out, apart);
  for (const start of [0, 1]) for (const bigFirst of [false, true]) wideRuns(short, start, bigFirst, out);
  return out.concat(apart).join("");
}

/** Where to cut `text` at `at` or a little before it, not before `from`, and where the
 *  word it cuts starts. */
function wordAt(text: string, at: number, from: number): { start: number; cut: number; isLong: boolean } {
  let start = at;
  while (start > from && isAnyBase64Char(text.charCodeAt(start - 1))) start--;
  const isLong = at - start > SOONER;
  return { start, isLong, cut: isLong ? at - ((at - start) % 4) : start };
}

export class ByteSearch {
  private readonly narrow = new NarrowRuns();
  private readonly letters = new StringDecoder("utf8");
  /** Bytes not read for letters of two yet, and the end of those before them. */
  private fresh: Buffer[] = [];
  private freshSize = 0;
  private before: Buffer = Buffer.alloc(0);
  /** What was found; the search is over then. */
  found: string | null = null;
  /** Readable text that was not looked at yet, of each way to read. */
  private held = "";
  private heldApart = "";
  private heldWide = "";

  /** Is there a letter of two bytes to look for? In a text not before one of its
   *  pieces is no text in letters of one byte or more. */
  private wide: boolean;

  /** `readsAsText`: the bytes are a text, with no zero in it, and all of it is read. */
  constructor(private readonly look: LooksFor, private readonly readsAsText = false) { this.wide = !readsAsText; }

  /** The next bytes of what is searched. */
  take(piece: Buffer): string | null {
    if (this.found !== null) return this.found;
    const short = withoutRepeats(piece), out: string[] = [], apart: string[] = [];
    if (this.readsAsText) out.push(this.letters.write(short)); else this.narrow.take(short, out, apart);
    this.held = this.lookAt(this.held + out.join(""), this.readsAsText);
    this.wide ||= !isUtf8(short);
    if (!this.wide) { this.before = Buffer.from(short.subarray(-2 * OVERLAP)); return this.found; }
    this.heldApart = this.lookAt(this.heldApart + apart.join(""), false);
    this.fresh.push(Buffer.from(short));
    this.freshSize += short.length;
    // Not for every few bytes that are left of a piece: each time reads the end again.
    if (this.freshSize >= 4 * OVERLAP) this.readWide();
    return this.found;
  }

  private readWide(): void {
    if (this.freshSize === 0) return;
    const wide: string[] = [], bytes = Buffer.concat([this.before, ...this.fresh]);
    for (const start of [0, 1]) for (const bigFirst of [false, true]) wideRuns(bytes, start, bigFirst, wide);
    // Runs that are cut here are read again with what comes next.
    this.before = Buffer.from(bytes.subarray(-2 * OVERLAP));
    this.fresh = [];
    this.freshSize = 0;
    this.heldWide = this.lookAt(this.heldWide + wide.join(""), false);
  }

  /** Those were the last bytes of one thing: nothing after them goes on from them. */
  next(): void {
    const out: string[] = [], apart: string[] = [];
    this.readWide();
    this.narrow.end(out, apart);
    this.heldApart += apart.join("");
    this.held += `${this.letters.end()}${out.join("")}`;
    this.before = Buffer.alloc(0);
  }

  /** Looks at the rest. */
  end(): string | null {
    this.next();
    if (this.readsAsText && this.held !== "") { this.found ??= this.look(this.held, true); this.held = ""; }
    const rest = [this.held, this.heldApart, this.heldWide].filter((text) => text !== "").join("\n");
    if (this.found === null && rest !== "") this.found = this.look(rest, false);
    this.held = this.heldApart = this.heldWide = "";
    return this.found;
  }

  /** What is left of `text` to look at with more of it. A slice does not begin or end
   *  in the middle of a word: half a line of base64 is letters nobody can tell from a
   *  key. In a run that is longer than a line it is cut at a group of four, and goes on
   *  behind the run's first letters, so a picture in a page is known for one in every
   *  slice. */
  private lookAt(text: string, readsAsText: boolean): string {
    let from = 0, head = "";
    while (this.found === null && head.length + text.length - from >= SLICE + OVERLAP) {
      const at = from + SLICE - head.length, next = wordAt(text, at, from), end = wordAt(text, at + OVERLAP, from);
      this.found = this.look(head + text.slice(from, end.cut), readsAsText);
      if (!next.isLong) head = ""; else if (next.start > from || head === "") head = text.slice(next.start, next.start + HEAD);
      from = next.cut;
    }
    return from === 0 ? text : head + text.slice(from);
  }
}
