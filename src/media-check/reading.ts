/**
 * One reading of a picture or video from its first byte to its last. Every byte
 * must be one of three things: pixels or frames where the format puts them, the
 * format's own structure, or words, which are kept for the caller to search. A
 * format's walk says which through this; what it can't say, it doesn't guess: the
 * reading stops and the file is not whole.
 *
 * Whatever a walk unpacks, decodes or puts together it gets from here, and only
 * after it was searched as the bytes it is (`seen`): that they are pixels, a table or
 * a name is what the file says of them. What it takes for numbers it hands back
 * (`numbers`), and those are searched as one, as a reader of them would lay them out,
 * with the names of the values among them and without, and each by itself.
 *
 * What was found before it stopped is kept all the same. A walk never calls itself
 * for a part inside a part: the part is put on the list here (`later`). What a file
 * may cost is bounded for the file as a whole, not for each part of it.
 */
import { constants, createInflate, createInflateRaw, inflateSync } from "node:zlib";

/** What one file may cost: letters of text in it, bytes of pixels unpacked
 *  (counted and thrown away), parts of any size, and time. */
export const MEDIA_BUDGET = { unpacked: 512 * 1024, pixels: 128 * 1024 * 1024, parts: 200_000, ms: 60_000 } as const;

/** The file is not whole, or is more than this reads. */
export class NotWholeError extends Error {}

/** Searches bytes as they come. Each says what was found so far, or null. */
export interface Seen { take(bytes: Buffer): string | null; /** What comes next is another thing. */ next(): void; end(): string | null }

const LINE = Buffer.from("\n");

/** What the first stream in `packed` unpacks to, searched: how many bytes it took, or
 *  -1 when it can't be unpacked. One that breaks off where the bytes do is unpacked as
 *  far as it goes. `stop`: is it over, whatever is left? */
function searchStream(packed: Buffer, seen: Seen, stop: () => boolean): Promise<number> {
  const inflate = createInflateRaw({ chunkSize: 128 * 1024, finishFlush: constants.Z_SYNC_FLUSH });
  return new Promise<number>((done) => {
    inflate.on("data", (piece: Buffer) => { if (seen.take(piece) !== null || stop()) { inflate.destroy(); done(-1); } });
    inflate.on("end", () => done(inflate.bytesWritten));
    inflate.on("error", () => done(-1));
    inflate.end(packed);
  });
}

/** Two bytes before a stream name it, and four behind it are its sum. That is not checked:
 *  with a wrong one, all it unpacks to is there just the same. */
const NAME = 2, SUM = 4;
const isNamed = (bytes: Buffer, at: number): boolean => bytes.length > at + 1 && (bytes[at] & 0x8f) === 8 && bytes.readUInt16BE(at) % 31 === 0;

/** Searches all that a part which says it is packed unpacks to, however much: one stream
 *  after another, until nothing but zeros is left. False when some of its bytes are no
 *  stream, or it takes past `until`: not all in it was searched. `raw`: its streams may
 *  have no name of their own, as in a picture made for an iPhone. */
export async function searchUnpacked(pieces: readonly Buffer[], raw: boolean, seen: Seen, until: number): Promise<boolean> {
  const late = (): boolean => performance.now() > until;
  let rest: Buffer = Buffer.concat(pieces), all = true;
  while (all && !isZeros(rest)) {
    let took = isNamed(rest, 0) ? await searchStream(rest.subarray(NAME), seen, late) : -1;
    if (took > 0) took += NAME + SUM;
    else if (raw && !late()) took = await searchStream(rest, seen, late);
    all = took > 0 && !late();
    rest = rest.subarray(Math.max(took, 0));
  }
  seen.next();
  return all;
}

/** Searches what unpacks in bytes that do not say anything is packed in them, wherever a
 *  stream with a name may begin. Most that look like one are none, which says nothing. */
export async function searchLoose(bytes: Buffer, seen: Seen, until: number): Promise<void> {
  const late = (): boolean => performance.now() > until;
  for (let at = 0; at + NAME < bytes.length && !late(); at++) {
    if (!isNamed(bytes, at)) continue;
    await searchStream(bytes.subarray(at + NAME), seen, late);
    seen.next();
  }
}

/** Text in letters of two bytes. */
export function wideText(bytes: Buffer, bigFirst: boolean): string {
  const even = bytes.subarray(0, bytes.length - (bytes.length % 2));
  return (bigFirst ? Buffer.from(even).swap16() : even).toString("utf16le");
}

export function isZeros(bytes: Buffer): boolean {
  for (let at = 0; at < bytes.length; at++) if (bytes[at] !== 0) return false;
  return true;
}

/** A text without the zeros it ends with. Counted, not matched: a pattern that is
 *  tied to the end of a text begins anew at every zero before it. */
export function withoutEndZeros(text: string): string {
  let end = text.length;
  while (end > 0 && text.charCodeAt(end - 1) === 0) end--;
  return text.slice(0, end);
}

/** Letters that carry other bytes: one long run, or as many in lines. Hex names of
 *  one version of a picture are short; a run of the same few letters is a pattern. */
const PACKED_RUN = /[A-Za-z0-9+/_=-]{64,}/g, WRITTEN_WORD = /[A-Za-z0-9+/_=-]{16,}/g;
const MOST_IN_LINES = 192;

function looksPacked(text: string): boolean {
  if ((text.match(PACKED_RUN) ?? []).some((run) => new Set(run).size >= 16)) return true;
  const mixed = (text.match(WRITTEN_WORD) ?? []).filter((word) => /[a-z]/.test(word) && /[A-Z]/.test(word) && /\d/.test(word));
  return mixed.reduce((sum, word) => sum + word.length, 0) > MOST_IN_LINES;
}

/** Is there writing where a coder puts noise: 32 letters in a row, not all of a few? */
function holdsWriting(data: Buffer): boolean {
  for (let at = 0, from = 0; at <= data.length; at++) {
    const byte = at < data.length ? data[at] : 0;
    if ((byte >= 0x20 && byte < 0x7f) || byte === 9 || byte === 10 || byte === 13) continue;
    if (at - from >= 32 && new Set(data.subarray(from, at)).size >= 12) return true;
    from = at + 1;
  }
  return false;
}

export class MediaReading {
  private readonly words = new Map<string, string[]>();
  private readonly waiting: Array<() => void | Promise<void>> = [];
  private readonly final: Array<() => void> = [];
  private readonly until: number;
  private parts = 0;
  private unpacked = 0;
  private pixelBytes = 0;
  private readonly said: Buffer[] = [];
  private readonly values: Buffer[] = [];
  /** What the search of the bytes found; the reading is over then. */
  found: string | null = null;

  /** `until`: when the call this file belongs to must be judged (performance.now). */
  constructor(private readonly seen: Seen, until = Infinity) { this.until = Math.min(until, performance.now() + MEDIA_BUDGET.ms); }

  need(holds: unknown, what: string): asserts holds {
    if (!holds) throw new NotWholeError(what);
  }

  /** One more part, of any size. */
  part(): void {
    this.need(++this.parts <= MEDIA_BUDGET.parts, "more parts than are read");
    this.inTime();
  }

  inTime(): void { this.need(performance.now() <= this.until, "takes too long to read"); }

  /** Read this part after the one at hand. */
  later(walk: () => void | Promise<void>): void { this.part(); this.waiting.push(walk); }

  /** Read this once nothing else is left. */
  last(walk: () => void): void { this.final.push(walk); }

  async run(walk: () => void | Promise<void>): Promise<void> {
    this.later(walk);
    for (let next = this.waiting.shift(); next; next = this.waiting.shift()) { this.inTime(); await next(); }
    for (const walk of this.final) walk();
  }

  /** Words of one kind, as a reader of that kind would have them: kept first, as
   *  many as are read, then held to being words. */
  text(kind: string, words: string | Buffer): void {
    this.part();
    const room = MEDIA_BUDGET.unpacked - this.unpacked, all = words.length <= room;
    const some = all ? words : typeof words === "string" ? words.slice(0, room) : words.subarray(0, room);
    const text = typeof some === "string" ? some : some.toString("utf8").includes("\ufffd") ? some.toString("latin1") : some.toString("utf8");
    const said = withoutEndZeros(text.charCodeAt(0) === 0xfeff ? text.slice(1) : text);
    this.unpacked += some.length;
    if (said === "") return this.need(all, "more text than is read");
    const list = this.words.get(kind);
    if (list) list.push(said); else this.words.set(kind, [said]);
    this.need(all, "more text than is read");
    this.need(!/[\0-\x08\x0b\x0c\x0e-\x1f\x7f-\x9f\ufffd]/.test(said), `${kind} is not words`);
    this.need(!looksPacked(said), `${kind} holds packed data`);
  }

  private show(bytes: Buffer): void {
    this.found ??= this.seen.take(bytes);
    this.need(this.found === null, "what never leaves");
  }

  /** Bytes that came out of the file's own, searched before anyone reads them. */
  private shown(bytes: Buffer): Buffer {
    this.show(bytes);
    this.seen.next();
    return bytes;
  }

  /** What the file keeps in pieces, put together. */
  joined(pieces: readonly Buffer[]): Buffer { return pieces.length === 1 ? pieces[0] : this.shown(Buffer.concat(pieces)); }

  /** What the file writes as letters: the bytes they stand for. */
  spelled(letters: string, how: "base64" | "hex" | "latin1"): Buffer { return this.shown(Buffer.from(letters, how)); }

  /** Bytes that are a number, a name or a table of the format, when `holds`. `isName`:
   *  they say what the value is that stands beside them, and are no part of it. */
  numbers(data: Buffer, holds: unknown, what: string, isName = false): asserts holds {
    this.said.push(data);
    if (!isName) this.values.push(data);
    this.need(holds, what);
  }

  /** The search of the numbers, and the end of the search. Whether or not the reading
   *  came to its end. */
  finish(): void {
    if (this.found === null && this.said.length > 0) {
      const ways = [this.said, this.said.flatMap((one) => [one, LINE])];
      if (this.values.length < this.said.length) ways.push(this.values);
      for (const way of ways) {
        this.found ??= this.seen.take(Buffer.concat(way));
        this.seen.next();
      }
    }
    this.found ??= this.seen.end();
    this.need(this.found === null, "what never leaves");
    this.inTime();
  }

  /** One packed text, unpacked: nothing may stand after its end. */
  unpack(packed: Buffer): Buffer {
    const { buffer, engine } = inflateSync(packed, { maxOutputLength: MEDIA_BUDGET.unpacked - this.unpacked + 1, info: true }) as unknown as { buffer: Buffer; engine: { bytesWritten: number } };
    this.shown(buffer);
    this.need(engine.bytesWritten === packed.length, "data after a packed text");
    return buffer;
  }

  /** Packed pixels, which must come to `size` bytes and end there. Unpacked a piece
   *  at a time, searched and thrown away. */
  async pixels(packed: readonly Buffer[], size: number): Promise<void> {
    this.part();
    this.pixelBytes += size;
    this.need(size > 0 && this.pixelBytes <= MEDIA_BUDGET.pixels, "more pixels than are read");
    const inflate = createInflate({ chunkSize: 128 * 1024 }), whole = Buffer.concat(packed);
    try {
      let came = 0;
      inflate.end(whole);
      for await (const piece of inflate) { came += (piece as Buffer).length; this.show(piece as Buffer); this.need(came <= size, "more pixels than it says"); this.inTime(); }
      this.need(came === size, "fewer pixels than it says");
      this.need(inflate.bytesWritten === whole.length, "data after the pixels");
    } finally { inflate.destroy(); this.seen.next(); }
  }

  /** What a coder made of pixels or sound: noise, so no writing stands in it. That is
   *  one more thing a genuine file is held to; the search is not made here. */
  coded(data: Buffer): void {
    this.part();
    this.need(!holdsWriting(data), "writing among the frames");
  }

  /** The words as they stand, one to a line, and with what they spell out spelled. */
  notes(): string {
    const lines = [...this.words.values()].flat().join("\n");
    return `${lines}\n${spelledOut(lines)}`;
  }

  /** All the words, each kind as one text, and each again with nothing between its
   *  pieces, without its markup, with what the markup spells out spelled, and
   *  backwards. One at a time, for a look at the clock in between. */
  *allWords(): Generator<string> {
    const said = new Set<string>([""]);
    for (const list of [[...this.words.values()].flat(), ...this.words.values()]) {
      const joined = list.join("");
      for (const view of [() => list.join("\n"), () => joined, () => withoutComments(joined), () => joined.replace(/<[^<>]*>/g, ""), () => [...joined].reverse().join("")]) {
        const plain = view();
        for (const one of [plain, spelledOut(plain)]) if (!said.has(one)) { said.add(one); yield one; }
      }
    }
  }
}

/** Comments cut out; one search each, however many are left open. */
function withoutComments(text: string): string {
  let out = "", at = 0;
  for (let from = text.indexOf("<!--"); from >= 0; from = text.indexOf("<!--", at)) {
    const to = text.indexOf("-->", from + 4);
    if (to < 0) break;
    out += text.slice(at, from);
    at = to + 3;
  }
  return (out + text.slice(at)).replaceAll("<![CDATA[", "").replaceAll("]]>", "");
}

const NAMED: Record<string, string> = { amp: "&", lt: "<", gt: ">", quot: '"', apos: "'" };
const letter = (code: number): string => (code > 0 && code <= 0x10ffff ? String.fromCodePoint(code) : "");

/** XML and HTML entities, \u and % escapes as the letters they stand for; twice,
 *  for one written inside another. */
function spelledOut(text: string): string {
  let out = text;
  for (let round = 0; round < 2 && /[&%\\]/.test(out); round++) {
    out = out.replace(/&#x([0-9a-f]{1,8});|&#(\d{1,8});|&(amp|lt|gt|quot|apos);/gi, (_all, hex?: string, dec?: string, name?: string) => name ? NAMED[name.toLowerCase()] : letter(hex ? parseInt(hex, 16) : Number(dec)))
      .replace(/\\u([0-9a-f]{4})/gi, (_all, hex: string) => letter(parseInt(hex, 16)))
      .replace(/(?:%[0-9a-f]{2})+/gi, (run) => Buffer.from(run.replaceAll("%", ""), "hex").toString("utf8"));
  }
  return out;
}

/** Every byte of `bytes` stands in one of `taken` ([from, to]) or is zero. */
export function allTaken(bytes: Buffer, taken: ReadonlyArray<readonly [number, number]>): boolean {
  let at = 0;
  for (const [from, to] of [...taken].sort((a, b) => a[0] - b[0])) {
    if (from < 0 || to > bytes.length) return false;
    if (from > at && !isZeros(bytes.subarray(at, from))) return false;
    at = Math.max(at, to);
  }
  return isZeros(bytes.subarray(at));
}
