/**
 * What a file a call would carry says, for carried-private.ts: its bytes read as
 * text in every way they can be, and the words its format keeps packed.
 *
 * A file of up to MOST_AT_ONCE is read whole. A larger one is searched a piece at
 * a time, each piece with the end of the one before it, so nothing falls between
 * two; it is never told to be read to the last byte, so the owner is still asked.
 * One past MOST_SEARCHED is not searched, and what is not searched does not leave
 * a chat restricted after a leak, whoever says yes.
 */
import { isUtf8 } from "node:buffer";
import { createHash } from "node:crypto";
import { closeSync, fstatSync, openSync, readFileSync, readSync, statSync } from "node:fs";
import { StringDecoder } from "node:string_decoder";
import { encodesItsWords, scanForSecrets, sendVerdict } from "../security/secrets/index.js";
import type { ToolCallContext } from "./context.js";
import { readGenuineMedia } from "./genuine-media.js";

const MB = 1024 * 1024;
export const MOST_AT_ONCE = 10 * MB;
/** More than any tool here can send (50 MB). */
export const MOST_SEARCHED = 64 * MB;
/** Small enough that the app is held up for a third of a second at most. */
const PIECE = MB / 2;
/** Longer than any marker, key or password, however it is encoded. */
const OVERLAP = 64 * 1024;
/** Time for a large file: some to begin with, and some for each byte. Ordinary text
 *  takes a second a megabyte, a video a tenth of that. */
export const SEARCH_TIME = { ms: 10_000, msPerMb: 3_000 };

export const TOO_LARGE = `a file too large to search for passwords, keys and private text (over ${MOST_SEARCHED / MB} MB)`;
export const TOO_SLOW = "a file that could not be searched to its end for passwords, keys and private text";

export interface InFile { text: string; /** What its format keeps packed or in pieces, put together. */ words: string[]; readsAsText: boolean; whole: boolean; media: boolean; digest: string }

/** How large the file at `path` is; null when there is none to read. */
export function sizeOf(path: string): number | null {
  try { const stat = statSync(path); return stat.isFile() ? stat.size : null; } catch { return null; }
}

/** A call is judged up to three times, and its file read once for each content it
 *  has had. */
const filesRead = new WeakMap<ToolCallContext, Map<string, InFile>>();

/** What a file read whole says. One with a zero byte in it does not read as text,
 *  and is named on the card, but what text it has is looked at all the same: a byte
 *  added to a letter must not hide the letter. `whole`: that text is all it says.
 *  `media`: that and what it shows is all it says (genuine-media.ts), told by
 *  `until`. Null when it can't be read. */
export async function readFileCarried(ctx: ToolCallContext, path: string, until: number): Promise<InFile | null> {
  let bytes: Buffer;
  try { bytes = readFileSync(path); } catch { return null; /* missing or locked: named on the card as unread */ }
  const digest = createHash("sha256").update(bytes).digest("hex"), key = `${digest} ${path}`;
  const read = filesRead.get(ctx) ?? new Map<string, InFile>();
  filesRead.set(ctx, read);
  const before = read.get(key);
  if (before) return before;
  // The search of its bytes stands by itself: what a format says can add to it.
  const plain: InFile = bytes.includes(0) ? { words: [], text: wordsInBytes(bytes), readsAsText: false, whole: false, media: false, digest }
    : { words: [], text: bytes.toString("utf-8"), readsAsText: true, whole: isUtf8(bytes) && !encodesItsWords(bytes), media: false, digest };
  const { genuine, words, notes } = await readGenuineMedia(path, bytes, until);
  const inFile = { ...plain, words, media: genuine && !looksLikeAKey(notes) };
  read.set(key, inFile);
  return inFile;
}

export interface Searched { refused: string | null; readsAsText: boolean; digest: string }

/** Search a larger file to its end or to what `look` finds in it. The digest is of
 *  the very bytes that were searched. Null when it can't be read. */
export async function searchLargeFile(path: string, look: (text: string, readsAsText: boolean) => string | null): Promise<Searched | null> {
  let fd: number;
  try { fd = openSync(path, "r"); } catch { return null; }
  try {
    const until = performance.now() + SEARCH_TIME.ms + (SEARCH_TIME.msPerMb * fstatSync(fd).size) / MB;
    const hash = createHash("sha256"), pieces = new Pieces();
    const stop = (refused: string): Searched => ({ refused, readsAsText: pieces.readsAsText, digest: "" });
    for (let at = 0; ;) {
      const piece = readPiece(fd, at);
      if (piece.length === 0) return { refused: null, readsAsText: pieces.readsAsText, digest: hash.digest("hex") };
      at += piece.length;
      if (at > MOST_SEARCHED) return stop(TOO_LARGE);
      hash.update(piece);
      const text = pieces.next(piece), found = look(text, pieces.readsAsText);
      if (found) return stop(found);
      if (performance.now() > until) return stop(TOO_SLOW);
      // The app goes on in between.
      await new Promise((resolve) => setImmediate(resolve));
    }
  } catch { return null; } finally { closeSync(fd); }
}

/** The next piece, of an even number of bytes unless it is the last. */
function readPiece(fd: number, from: number): Buffer {
  const piece = Buffer.allocUnsafe(PIECE);
  let length = 0;
  for (let got = -1; got !== 0 && length < PIECE; length += got) got = readSync(fd, piece, length, PIECE - length, from + length);
  return piece.subarray(0, length);
}

/** The readings of a file that comes in pieces: each with the end of the last. */
class Pieces {
  readsAsText = true;
  private readonly letters = new StringDecoder("utf8");
  private text = "";
  private bare = "";
  private bytes: Buffer = Buffer.alloc(0);

  next(piece: Buffer): string {
    if (piece.includes(0)) this.readsAsText = false;
    const come = this.letters.write(piece), text = this.text + come, bare = this.bare + withoutControls(come), bytes = Buffer.concat([this.bytes, piece]);
    this.text = text.slice(-OVERLAP);
    // Taken without what stands between letters, so filler does not use it up.
    this.bare = bare.slice(-OVERLAP);
    this.bytes = Buffer.from(bytes.subarray(-OVERLAP));
    return this.readsAsText ? text : [readableRuns(bare), ...wideReadings(bytes)].join("\n");
  }
}

/** What a text would be refused for as a likely password or key. In the notes of a
 *  picture or video that much is only a guess, so the owner is asked instead. */
export const looksLikeAKey = (text: string): boolean => scanForSecrets(text).matches.some((match) => sendVerdict(match) !== "pass");

const withoutControls = (text: string): string => text.replace(/[\0-\x08\x0e-\x1f]/g, "");
/** Runs of readable text in bytes that are none. A picture is searched for the
 *  text hidden in it, not for what its own bytes happen to look like. */
const readableRuns = (bare: string): string => (bare.match(/[^\x7f-\x9f\ufffd]{8,}/g) ?? []).join("\n");
/** The same of the wide readings, where any two bytes make some letter: writing
 *  stays in one block of scripts, noise jumps between them. The blocks are the
 *  alphabets, Chinese with Japanese, and Korean, each with its punctuation. */
const readableWide = (text: string): string =>
  (text.match(/[\t\n\r\u0020-\u007e\u00a0-\u206f]{8,}|[\t\n\r\u0020-\u007e\u3000-\u30ff\u3400-\u9fff\uff00-\uffef]{8,}|[\t\n\r\u0020-\u007e\u3000-\u303f\uac00-\ud7a3]{8,}/g) ?? []).join("\n");

/** Two bytes to a letter, from either byte, either way round. */
function wideReadings(bytes: Buffer): string[] {
  const wide = [bytes, bytes.subarray(1)].map((from) => from.subarray(0, from.length - (from.length % 2)));
  return wide.flatMap((from) => [readableWide(from.toString("utf16le")), readableWide(Buffer.from(from).swap16().toString("utf16le"))]);
}

/** Every reading of bytes that are no text. */
const wordsInBytes = (bytes: Buffer): string => [readableRuns(withoutControls(bytes.toString("utf-8"))), ...wideReadings(bytes)].join("\n");
