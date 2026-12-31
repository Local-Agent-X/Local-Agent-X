/**
 * Is a file a genuine picture or video, for the leak restriction: may the owner be
 * shown it without being asked (restricted-call-gate.ts), and what does it say
 * beside what it shows, which is read like any other text (carried-private.ts)?
 *
 * Genuine is all of these: its name and its bytes are of one kind
 * (tools/shared/media-kind.ts), the app would serve it (server/byte-range.ts
 * unplayable: no playlist), it is that format from end to end
 * (whole-picture.ts, whole-video.ts), and nothing in it opens as another format.
 *
 * The accepted limit, by the owner's call (2026-12-31): what a picture or a video
 * SHOWS is not read. One that shows private words, a photo of a letter or a
 * screenshot of an inbox, is sent without a card, because it only reaches you. So
 * is one with something worked into its pixels or frames. Nothing here speaks for
 * a call that reaches anyone else, the model included.
 */
import { closeSync, openSync } from "node:fs";
import { extname } from "node:path";
import { unplayable } from "../server/byte-range.js";
import { IMAGE_EXTS, IMAGE_MIME, VIDEO_EXTS, VIDEO_MIME } from "../tools/shared/media-formats.js";
import { bytesAreOfKind } from "../tools/shared/media-kind.js";
import { besideThePixels } from "../tools/shared/whole-picture.js";
import { besideTheFrames } from "../tools/shared/whole-video.js";

/** How another format starts, where a picture or a video has only its own notes.
 *  Not `<svg`: a made picture's signed record of who made it carries an icon. */
const ANOTHER_FORMAT = /%PDF-|PK\x03\x04|PK\x05\x06|Rar!\x1a|7z\xbc\xaf\x27|\x1f\x8b\x08|#EXTM3U|<(?:!doctype|html|script|iframe|smil|mpd|body)\b/i;
/** Where a reader looks for a PDF's start, and for the list at the end of a zip. */
const PDF_WITHIN = 1024, ZIP_LIST_WITHIN = 22 + 0xffff;

const opensAsAnother = (bytes: Buffer, beside: readonly Buffer[]): boolean =>
  bytes.subarray(0, PDF_WITHIN).includes("%PDF-") || bytes.subarray(-ZIP_LIST_WITHIN).includes("PK\x05\x06")
  || beside.some((part) => ANOTHER_FORMAT.test(part.toString("latin1")));

function served(path: string, type: string): boolean {
  let fd: number | undefined;
  try {
    fd = openSync(path, "r");
    return unplayable(fd, path, type) === null;
  } catch { return false; }
  finally { if (fd !== undefined) closeSync(fd); }
}

/** What a genuine picture or video says beside what it shows; null for any other
 *  file. `bytes` is the whole of the file at `path`. */
export function besideGenuineMedia(path: string, bytes: Buffer): Buffer[] | null {
  const ext = extname(path).slice(1).toLowerCase();
  const kind = IMAGE_EXTS.has(ext) ? "image" : VIDEO_EXTS.has(ext) ? "video" : null;
  if (kind === null || !bytesAreOfKind(kind, bytes) || !served(path, (kind === "image" ? IMAGE_MIME : VIDEO_MIME)[ext])) return null;
  const beside = kind === "image" ? besideThePixels(bytes) : besideTheFrames(bytes);
  return beside === null || opensAsAnother(bytes, beside) ? null : beside;
}
