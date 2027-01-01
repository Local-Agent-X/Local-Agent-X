/**
 * Is a file a genuine picture or video, for the leak restriction: may the owner be
 * shown it without being asked (restricted-call-gate.ts), and what does it say
 * beside what it shows, which is read like any other text (carried-private.ts)?
 *
 * Genuine is all of these: its name and its bytes are of one kind
 * (tools/shared/media-kind.ts), the app would serve it (server/byte-range.ts
 * unplayable: no playlist), every byte of it is told (src/media-check), and nothing
 * in it opens as another format.
 *
 * The accepted limit, by the owner's call (2026-12-31): what a picture or a video
 * SHOWS is not read. One that shows private words, a photo of a letter or a
 * screenshot of an inbox, is sent without a card, because it only reaches you. So
 * is one with something worked into its pixels, its frames or its numbers (a time, a
 * place, a colour curve), or a few letters of code in its notes. Nothing here speaks for
 * a call that reaches anyone else, the model included.
 *
 * All the same, every byte of it is searched for hidden markers, passwords, keys and
 * private text: as it lies, and again as it is once unpacked, decoded or put together,
 * its pixels and numbers too (media-check/reading.ts). What is accepted is only what
 * that search does not know for what it is: packed by a coder, or mixed with other
 * bytes. How much can ride along that way, with no card to you, in a file of 10 MB at
 * most (a larger one always asks):
 * - Pixels, sound and frames: all of it. A bitmap's points, a lossless WebP (4 bytes a
 *   point), a GIF (2 bytes a point), and a video whose frames or sound are noise under
 *   the name of a known codec (H.264 and H.265 must still be laid out in their parts).
 *   They are held to their place, their size and to holding no writing, and but for a
 *   PNG's points (up to 8 bytes a point, 128 MB unpacked) are not decoded.
 * - Colours: 768 bytes in a PNG, and as much again for each frame of a GIF that has
 *   the points for them. A PNG's or GIF's list is not held to the colours it uses.
 * - A JPEG's tables: 4 of steps (516 bytes) and 64 of codes (at most 18 KB).
 * - A screen's colour profile: 6 KB of curves and 2 KB of its own numbers.
 * - Times and marks of a video's frames: 12 bytes for each frame.
 * - A signed record of who made it: 48 KB of hashes, keys, signatures and numbers, which
 *   are not checked to be true ones.
 * - The tables of Vorbis sound: 16 KB for each track.
 * - Its notes: 512 KB of words, held to being words.
 * In its notes, a hidden marker or private text is known whole, backwards, spelled in
 * codes, in base64 or hex, or split between two notes that follow each other. It is not
 * known when it is backwards and spelled in codes at once, when its halves stand in the
 * other order, or when every other letter is not its own. A key is known by its vendor's
 * shape, whatever stands beside it (security/secrets/inside-word.ts). One with no prefix
 * of its own is not known among bytes that are no text.
 */
import { closeSync, openSync } from "node:fs";
import { extname } from "node:path";
import { readMedia } from "../media-check/index.js";
import { unplayable } from "../server/byte-range.js";
import { IMAGE_EXTS, IMAGE_MIME, VIDEO_EXTS, VIDEO_MIME } from "../tools/shared/media-formats.js";
import { bytesAreOfKind, type MediaKind } from "../tools/shared/media-kind.js";
import { ByteSearch, type LooksFor } from "./byte-search.js";

/** How a file of another kind starts, or the end of an archive, which is found from
 *  behind. Long enough that pixels do not come to it by chance. */
const ANOTHER_FORMAT = /%PDF-|PK\x05\x06\0\0\0\0|PK\x06\x06\x2c\0\0\0|PK\x06\x07\0\0\0\0|Rar!\x1a\x07|7z\xbc\xaf\x27\x1c|#EXTM3U|<(?:!doctype|html|script|iframe|smil)[\s>]/i;

function served(path: string, type: string): boolean {
  const fd = openSync(path, "r");
  try { return unplayable(fd, path, type) === null; } finally { closeSync(fd); }
}

/** What these bytes, a whole file, are by how they begin. */
const mediaKindOf = (bytes: Buffer): MediaKind | null => (bytesAreOfKind("image", bytes) ? "image" : bytesAreOfKind("video", bytes) ? "video" : null);

/** `found`: what `look` found in the bytes the format unpacks. */
export interface GenuineMedia { whole: boolean; genuine: boolean; found: string | null; words: string[]; notes: string }

/** What reading the file at `path`, whose whole content is `bytes`, adds to a
 *  search of its bytes: whether it is genuine, its words, and a search with `look`
 *  of all that it unpacks. It never throws, and a no takes nothing away from that
 *  search. Past `until` (performance.now) it is a no, with what was found by then. */
export async function readGenuineMedia(path: string, bytes: Buffer, until: number, look: LooksFor): Promise<GenuineMedia> {
  const none = { whole: false, genuine: false, found: null, words: [], notes: "" };
  try {
    const ext = extname(path).slice(1).toLowerCase();
    const kind = mediaKindOf(bytes);
    if (kind === null) return none;
    const search = new ByteSearch(look), { whole, words, notes, found } = await readMedia(bytes, search, until);
    const named = kind === "image" ? IMAGE_EXTS.has(ext) : VIDEO_EXTS.has(ext);
    try {
      return { whole, words, notes, found, genuine: whole && named && served(path, (kind === "image" ? IMAGE_MIME : VIDEO_MIME)[ext]) && !ANOTHER_FORMAT.test(bytes.toString("latin1")) };
    } catch { return { whole, words, notes, found, genuine: false }; }
  } catch { return none; }
}
