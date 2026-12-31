/**
 * One reading of a picture or video from its first byte to its last. Every byte
 * must be one of three things: pixels or frames where the format puts them, the
 * format's own structure, or words, which are kept for the caller to search. A
 * format's walk says which through this; what it can't say, it doesn't guess: the
 * reading stops and the file is not whole.
 *
 * What was found before it stopped is kept all the same. A walk never calls itself
 * for a part inside a part: the part is put on the list here (`later`). What a file
 * may cost is bounded for the file as a whole, not for each part of it.
 */
import { inflateSync, createInflate } from "node:zlib";

/** What one file may cost: letters of text in it, bytes of pixels unpacked
 *  (counted and thrown away), parts of any size, and time. */
export const MEDIA_BUDGET = { unpacked: 512 * 1024, pixels: 128 * 1024 * 1024, parts: 200_000, ms: 2_000 } as const;

/** The file is not whole, or is more than this reads. */
export class NotWholeError extends Error {}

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

/** Writing where a coder puts noise. */
const WRITING = /[\t\n\r\x20-\x7e]{32,}/g;

export class MediaReading {
  private readonly words = new Map<string, string[]>();
  private readonly waiting: Array<() => void | Promise<void>> = [];
  private readonly final: Array<() => void> = [];
  private readonly until: number;
  private parts = 0;
  private unpacked = 0;
  private pixelBytes = 0;

  /** `until`: when the call this file belongs to must be judged (performance.now). */
  constructor(until = Infinity) { this.until = Math.min(until, performance.now() + MEDIA_BUDGET.ms); }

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

  /** One packed text, unpacked: nothing may stand after its end. */
  unpack(packed: Buffer): Buffer {
    const { buffer, engine } = inflateSync(packed, { maxOutputLength: MEDIA_BUDGET.unpacked - this.unpacked + 1, info: true }) as unknown as { buffer: Buffer; engine: { bytesWritten: number } };
    this.need(engine.bytesWritten === packed.length, "data after a packed text");
    return buffer;
  }

  /** Packed pixels, which must come to `size` bytes and end there. Unpacked a piece
   *  at a time and thrown away. */
  async pixels(packed: readonly Buffer[], size: number): Promise<void> {
    this.part();
    this.pixelBytes += size;
    this.need(size > 0 && this.pixelBytes <= MEDIA_BUDGET.pixels, "more pixels than are read");
    const inflate = createInflate(), whole = Buffer.concat(packed);
    try {
      let came = 0;
      inflate.end(whole);
      for await (const piece of inflate) { came += (piece as Buffer).length; this.need(came <= size, "more pixels than it says"); this.inTime(); }
      this.need(came === size, "fewer pixels than it says");
      this.need(inflate.bytesWritten === whole.length, "data after the pixels");
    } finally { inflate.destroy(); }
  }

  /** What a coder made of pixels or sound: noise, so no writing stands in it. */
  coded(data: Buffer): void {
    this.part();
    this.need(!(data.toString("latin1").match(WRITING) ?? []).some((run) => new Set(run).size >= 12), "writing among the frames");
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
