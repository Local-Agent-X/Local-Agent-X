/**
 * Is a file really a picture, or really a video? Told by its own first bytes,
 * never by its name: what shows a file as a video runs whatever format it finds
 * in it, and some of those (a playlist) are text that sends the player elsewhere.
 *
 * The one answer for every tool that hands a file over to be shown as one or the
 * other, for the routes that serve it, and for the leak restriction
 * (PathArgSpec.kind). A picture is what detectMime knows of the raster formats,
 * and BMP, which the chat shows and the vision models do not take. An SVG is a
 * document, so it is no picture here. A video is one of the containers of
 * VIDEO_EXTS (media-formats.ts); what is inside the container is the player's to
 * judge.
 */
import { closeSync, openSync, readSync } from "node:fs";
import { detectMime } from "./image-binary-meta.js";
import { IMAGE_EXTS, VIDEO_EXTS } from "./media-formats.js";

export type MediaKind = "image" | "video";

/** Enough of a file to tell: a Matroska header names its format a little way in. */
const HEAD_BYTES = 4096;
const asciiAt = (bytes: Buffer, at: number, length = 4): string => bytes.toString("latin1", at, at + length);

function isBitmap(bytes: Buffer): boolean {
  // "BM" alone is how a sentence can start: the four reserved bytes are zero and
  // the size of the header that follows is one of the few there are.
  return bytes.length >= 18 && asciiAt(bytes, 0, 2) === "BM" && bytes.readUInt32LE(6) === 0
    && [12, 40, 52, 56, 64, 108, 124].includes(bytes.readUInt32LE(14));
}

function isVideoContainer(bytes: Buffer): boolean {
  if (bytes.length < 12) return false;
  // MP4, M4V, MOV: a file type box, a short one, or a QuickTime file older than that box.
  if (asciiAt(bytes, 4) === "ftyp") { const size = bytes.readUInt32BE(0); return size >= 16 && size <= HEAD_BYTES; }
  if (["moov", "mdat", "wide"].includes(asciiAt(bytes, 4))) return true;
  // WebM, MKV: an EBML header that says which.
  if (bytes.readUInt32BE(0) === 0x1a45dfa3) return /webm|matroska/.test(asciiAt(bytes, 0, HEAD_BYTES));
  return asciiAt(bytes, 0) === "RIFF" && asciiAt(bytes, 8) === "AVI ";
}

/** Whether these bytes, a whole file or its start, are of that kind. */
export function bytesAreOfKind(kind: MediaKind, bytes: Buffer): boolean {
  if (kind === "video") return isVideoContainer(bytes);
  const mime = detectMime(bytes);
  return mime === null ? isBitmap(bytes) : mime !== "image/svg+xml";
}

/** The same of the file at `path`. One that can't be read is of no kind. */
export function fileIsOfKind(kind: MediaKind, path: string): boolean {
  let fd: number | undefined;
  try {
    fd = openSync(path, "r");
    const head = Buffer.alloc(HEAD_BYTES);
    return bytesAreOfKind(kind, head.subarray(0, readSync(fd, head, 0, HEAD_BYTES, 0)));
  } catch { return false; }
  finally { if (fd !== undefined) closeSync(fd); }
}

/** Why a file is not shown, for a tool's error. */
export function notOfKind(kind: MediaKind, name: string): string {
  return kind === "video"
    ? `${name} is not a video: its contents are not one of the formats sent as a video (${[...VIDEO_EXTS].join(", ")}), whatever its name says. Nothing was sent.`
    : `${name} is not a picture: its contents are not one of the formats sent as a picture (${[...IMAGE_EXTS].join(", ")}), whatever its name says. Nothing was sent.`;
}
