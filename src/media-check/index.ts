/**
 * Is a file a whole picture or video, every byte of it told, and what words does
 * it carry beside what it shows? tools/shared/media-kind.ts tells a file's kind by
 * how it starts; this reads the rest. It only ever finds more: words to search,
 * and a yes. Whatever stops it (reading.ts) is a no, with the words found until
 * then. The words come before the check that stopped it.
 *
 * What is not looked into: pixels and frames themselves. A coder's output is only
 * held to the place, the size and the order it has.
 */
import { readAvi } from "./avi.js";
import { readJpeg } from "./jpeg.js";
import { readMatroska } from "./matroska.js";
import { readMp4 } from "./mp4.js";
import { packedInPng, readPng } from "./png.js";
import { MediaReading, searchLoose, searchUnpacked, type Seen } from "./reading.js";
import { readBitmap, readGif, readWebp } from "./small-pictures.js";

/** `words`: every way they can be put together; `notes`: as they stand; `found`: what
 *  the search of the bytes that were unpacked found. */
export interface MediaRead { whole: boolean; found: string | null; words: string[]; notes: string }

const nameAt = (bytes: Buffer, at: number): string => bytes.toString("latin1", at, at + 4);

function readBytes(r: MediaReading, bytes: Buffer): void | Promise<void> {
  if (nameAt(bytes, 0) === "\x89PNG") return readPng(r, bytes);
  if (bytes[0] === 0xff) {
    // A second picture (a preview, a depth map) or the moment around the photo.
    const next = (rest: Buffer): void => r.later(() => (nameAt(rest, 4) === "ftyp" ? readMp4(r, rest) : readJpeg(r, rest, next)));
    return readJpeg(r, bytes, next);
  }
  if (nameAt(bytes, 0) === "GIF8") return readGif(r, bytes);
  if (bytes.toString("latin1", 0, 2) === "BM") return readBitmap(r, bytes);
  if (bytes.readUInt32BE(0) === 0x1a45dfa3) return readMatroska(r, bytes);
  if (nameAt(bytes, 0) === "RIFF") return nameAt(bytes, 8) === "WEBP" ? readWebp(r, bytes) : readAvi(r, bytes);
  return readMp4(r, bytes);
}

const PNG_START = "\x89PNG\r\n\x1a\n\0\0\0\rIHDR";

/** Searches all that the PNGs in a file keep packed: of the formats here only a PNG
 *  keeps anything so. For a file that is a PNG and not `whole`, or too large to be read,
 *  and for any that stands in another file as it is. `ended`: that was searched to its
 *  end, where the file says it is a PNG. What only looks like one within something else
 *  may be a piece of one, and says nothing of the rest. */
export async function searchPacked(bytes: Buffer, seen: Seen, until: number, whole: boolean): Promise<{ found: string | null; ended: boolean }> {
  let ended = true;
  const search = async (at: number): Promise<boolean> => {
    const { packed, loose, told, raw } = packedInPng(bytes.subarray(at), at === 0);
    let all = told;
    for (const pieces of packed) all = await searchUnpacked(pieces, raw, seen, until) && all;
    for (const part of loose) await searchLoose(part, seen, until);
    return all;
  };
  if (!whole && packsItsPixels(bytes)) ended = await search(0);
  for (let at = bytes.indexOf(PNG_START, 1, "latin1"); at > 0 && performance.now() <= until; at = bytes.indexOf(PNG_START, at + 1, "latin1")) await search(at);
  return { found: seen.end(), ended: ended && performance.now() <= until };
}
export const packsItsPixels = (bytes: Buffer): boolean => nameAt(bytes, 0) === "\x89PNG";

/** `seen`: searches all that is unpacked. `until`: when it must be done, by
 *  performance.now(). */
export async function readMedia(bytes: Buffer, seen: Seen, until?: number): Promise<MediaRead> {
  const r = new MediaReading(seen, until);
  const words: string[] = [];
  let whole = false, notes = "";
  try { await r.run(() => readBytes(r, bytes)); whole = true; } catch { /* not whole: what was found is kept */ }
  try { r.finish(); } catch { whole = false; }
  try {
    notes = r.notes();
    for (const view of r.allWords()) { words.push(view); r.inTime(); }
  } catch { whole = false; }
  return { whole, found: r.found, words, notes };
}
