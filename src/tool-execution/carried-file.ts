/**
 * What a file a call would carry says, for carried-private.ts. Its bytes are
 * searched as they lie, whatever its size and kind (byte-search.ts); then, in one
 * small enough to be read by its format, what the format unpacks is searched the
 * same way, and it is told whether anything in the file was not read.
 *
 * The first search stands by itself: it has its own time, and what reading the
 * format does, breaks or costs takes nothing from it. A file it can't be brought to
 * the end of does not leave a chat restricted after a leak, whoever says yes. It is
 * made in pieces on the app's own thread, which goes on in between, and not in a
 * worker: what it looks for (this chat's markers, its private reads, what the owner
 * typed, the vault's values) lives in this process and changes while a call waits.
 */
import { isUtf8 } from "node:buffer";
import { createHash } from "node:crypto";
import { closeSync, openSync, readFileSync, statSync } from "node:fs";
import { setImmediate as othersFirst } from "node:timers/promises";
import { encodesItsWords } from "../security/secrets/index.js";
import { digestOfOpenFile, filePieces } from "../util/file-pieces.js";
import { ByteSearch, type LooksFor } from "./byte-search.js";
import { readGenuineMedia, type GenuineMedia } from "./genuine-media.js";

const MB = 1024 * 1024;
/** Read whole, and by its format. */
export const MOST_AT_ONCE = 10 * MB;
/** The most one file may be to be searched: what the app can read of one at all. */
export const MOST_SEARCHED = 2048 * MB - 1;
/** Small enough that the app is held up for a moment only. */
const PIECE = 64 * 1024;
/** Time for the search of a file: some to begin with, and some for each byte, three
 *  times what the slowest text takes. */
export const SEARCH_TIME = { ms: 10_000, msPerMb: 3_000 };

export const TOO_LARGE = "a file too large to search for passwords, keys and private text (2 GB or more)";
export const UNSEARCHED = "a file that could not be searched to its end for passwords, keys and private text";

/** `bytes`: null in a file too large to read whole. */
export interface PlainFile { digest: string; readsAsText: boolean; whole: boolean; bytes: Buffer | null }

/** How large the file at `path` is; null when there is none to read. */
export function sizeOf(path: string): number | null {
  try { const stat = statSync(path); return stat.isFile() ? stat.size : null; } catch { return null; }
}

/** A format that can't be told may be one of those: the file is searched all the same,
 *  and counts as not read. */
function mayEncodeItsWords(bytes: Buffer): boolean {
  try { return encodesItsWords(bytes); } catch { return true; }
}

/** The file at `path`, read or, when it is large, gone through once. One with a zero
 *  byte in it does not read as text, and is named on the card, but what text it has
 *  is looked at all the same. `whole`: its text is all it says. Null when it can't be
 *  read: named on the card as unread. */
export async function openPlainFile(path: string, size: number): Promise<PlainFile | null> {
  try {
    if (size <= MOST_AT_ONCE) {
      const bytes = readFileSync(path), readsAsText = !bytes.includes(0);
      return { bytes, readsAsText, digest: createHash("sha256").update(bytes).digest("hex"), whole: readsAsText && isUtf8(bytes) && !mayEncodeItsWords(bytes) };
    }
    const fd = openSync(path, "r");
    let readsAsText = true;
    try { return { bytes: null, digest: await digestOfOpenFile(fd, (piece) => { readsAsText &&= !piece.includes(0); }), readsAsText, whole: false }; } finally { closeSync(fd); }
  } catch { return null; }
}

async function* piecesOf(path: string, bytes: Buffer | null): AsyncGenerator<Buffer> {
  if (bytes) {
    for (let at = 0; at < bytes.length; at += PIECE) { yield bytes.subarray(at, at + PIECE); await othersFirst(); }
    return;
  }
  const fd = openSync(path, "r");
  try { yield* filePieces(fd, PIECE); } finally { closeSync(fd); }
}

/** What `look` finds in the bytes of `file`, from the first to the last, or null. */
export async function searchPlainFile(path: string, file: PlainFile, look: LooksFor): Promise<string | null> {
  const from = performance.now(), search = new ByteSearch(look, file.readsAsText), hash = createHash("sha256");
  let size = 0;
  try {
    for await (const piece of piecesOf(path, file.bytes)) {
      size += piece.length;
      if (!file.bytes) hash.update(piece);
      if (search.take(piece) !== null) return search.found;
      if (performance.now() - from > SEARCH_TIME.ms + (SEARCH_TIME.msPerMb * size) / MB) return UNSEARCHED;
    }
    if (search.end() !== null) return search.found;
    // A file that changed meanwhile was not searched.
    return file.bytes || hash.digest("hex") === file.digest ? null : UNSEARCHED;
  } catch { return UNSEARCHED; }
}

/** What reading the format adds, by `until`; nothing for a file that is not read whole. */
export async function readByFormat(path: string, file: PlainFile, until: number, look: LooksFor): Promise<GenuineMedia> {
  return file.bytes ? readGenuineMedia(path, file.bytes, until, look) : { genuine: false, found: null, words: [], notes: "" };
}
