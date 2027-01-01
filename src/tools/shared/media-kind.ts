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
 *
 * And is a file a playlist (isPlaylist): text, or XML, that tells a player where
 * to fetch what it plays. Not one of the two kinds, whatever its name; the shared
 * file sender (server/byte-range.ts) hands none to anyone.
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

const SMALL_FIRST_BOXES = new Set(["free", "skip", "pnot", "moof", "sidx", "emsg", "prft"]);
const TS_PACKET = 188;

function isVideoContainer(bytes: Buffer): boolean {
  if (bytes.length < 12) return false;
  // MP4, M4V, MOV: a file type box, a short one, or a QuickTime file older than that box.
  // A stream's segment opens with a segment type box in its place.
  if (["ftyp", "styp"].includes(asciiAt(bytes, 4))) { const size = bytes.readUInt32BE(0); return size >= 16 && size <= HEAD_BYTES; }
  if (["moov", "mdat", "wide"].includes(asciiAt(bytes, 4))) return true;
  // The small boxes a file or a segment may open with instead: free space, a
  // preview, a fragment or its index. Their size is a number, never text.
  if (SMALL_FIRST_BOXES.has(asciiAt(bytes, 4)) && bytes[0] === 0 && bytes.readUInt32BE(0) >= 8) return true;
  // A transport stream, which a recording under an .mp4 name may be: its packets
  // are 188 bytes, each opening with the same byte.
  if (bytes.length > 2 * TS_PACKET && [0, TS_PACKET, 2 * TS_PACKET].every((at) => bytes[at] === 0x47)) return true;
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

/** How pictures and sound start that are neither of the two kinds: icons, TIFF and a
 *  camera's own, Photoshop, JPEG XL and 2000, OpenEXR, DDS, QOI, an icon of a Mac; WAV
 *  and all else in RIFF or AIFF, MP3 with its notes, FLAC, Ogg, MIDI, AMR, CAF, Flash
 *  video, Windows Media, an MPEG stream, and EBML of any name. */
const MEDIA_START = /^(?:\0\0[\x01\x02]\0[^\0][\s\S]{4}\0|II[*+]\0|MM\0[*+]|8BPS\0|\xff\x0a|\0\0\0\x0c(?:JXL |jP {2})|\xffO\xffQ|v\/1\x01|DDS |qoif|icns|RIFF|RIFX|RF64|FORM[\s\S]{4}AIF|ID3[\x02-\x04]|fLaC|OggS|MThd|#!AMR|caff|FLV\x01|\x30\x26\xb2\x75|\0\0\x01[\xb3\xba]|\x1a\x45\xdf\xa3)/;

/** The first bytes of MPEG sound without notes: layer 2 or 3, or AAC, at a rate there is. */
const isSoundFrame = (bytes: Buffer): boolean => bytes.length >= 4 && bytes[0] === 0xff
  && (((bytes[1] & 0xe0) === 0xe0 && [2, 4].includes(bytes[1] & 6) && (bytes[1] & 0x18) !== 8 && (bytes[2] & 0xf0) !== 0xf0 && (bytes[2] & 0x0c) !== 0x0c)
    || ((bytes[1] & 0xf6) === 0xf0 && (bytes[2] & 0x3c) < 0x34));

/** Whether these bytes, a whole thing or its start, are a picture, sound or a video of
 *  any format, shown by this app or not: bytes that are no prose. */
export function bytesAreMedia(bytes: Buffer): boolean {
  return bytesAreOfKind("image", bytes) || bytesAreOfKind("video", bytes) || isSoundFrame(bytes) || MEDIA_START.test(asciiAt(bytes, 0, 16));
}

/** The same of the file at `path`. One that can't be read is of no kind. */
export function fileIsOfKind(kind: MediaKind, path: string): boolean {
  let fd: number | undefined;
  try {
    fd = openSync(path, "r");
    return openFileIsOfKind(kind, fd);
  } catch { return false; }
  finally { if (fd !== undefined) closeSync(fd); }
}

/** Text that is a playlist by how it starts: HLS and M3U, PLS, the older ASX, the
 *  two QuickTime text forms, and a session description. */
const PLAYLIST_TEXT = /^(?:#EXTM3U|\[playlist\]|\[reference\]|RTSPtext|SMILtext|v=0[ \t]*\r?\n[ \t]*o=)/i;
/** The root element of a playlist in XML: DASH, SMIL, Smooth Streaming, ASX, XSPF. */
const PLAYLIST_ROOTS = new Set(["mpd", "smil", "smoothstreamingmedia", "asx", "playlist"]);
/** What may stand before the root of an XML file: blanks, a processing
 *  instruction, a comment, a document type with its own declarations. */
const BEFORE_ROOT = /^(?:\s+|<\?[\s\S]*?\?>|<!--[\s\S]*?-->|<!doctype(?:[^>[]|\[[\s\S]*?\]\s*(?=>))*>)/i;
/** How far in the first word of a file is looked for. */
const MOST_BEFORE_FIRST_WORD = 64 * 1024;

/** The text of a file's first bytes, in the encoding its first bytes show. */
function startAsText(bytes: Buffer): string {
  const even = bytes.subarray(0, bytes.length - (bytes.length % 2));
  const [a, b] = bytes;
  const text = (a === 0xff && b === 0xfe) || (a !== 0 && b === 0) ? even.toString("utf16le")
    : (a === 0xfe && b === 0xff) || (a === 0 && b !== 0 && b !== undefined) ? Buffer.from(even).swap16().toString("utf16le")
    : bytes.toString("utf8");
  return text.replace(/^\ufeff/, "").trimStart();
}

/** Whether text is a playlist; null when it ends before saying what it is. */
function saysPlaylist(text: string): boolean | null {
  if (PLAYLIST_TEXT.test(text)) return true;
  let rest = text;
  for (let before = BEFORE_ROOT.exec(rest); before; before = BEFORE_ROOT.exec(rest)) {
    if (/^<\?quicktime\b/i.test(before[0])) return true;
    rest = rest.slice(before[0].length);
  }
  const root = /^<(?:[\w.-]+:)?([\w.-]+)(?=[\s/>])/.exec(rest);
  if (root) return PLAYLIST_ROOTS.has(root[1].toLowerCase());
  return rest === "" || /^<(?:[?!]|[\w.:-]*$)/.test(rest) ? null : false;
}

/** Whether the open file is a playlist by its own first words, told without
 *  moving where the file is read from. One that says nothing as far as it is
 *  looked at, and goes on, is taken for one. */
export function isPlaylistFile(fd: number): boolean {
  const start = (length: number): Buffer => { const bytes = Buffer.alloc(length); return bytes.subarray(0, readSync(fd, bytes, 0, length, 0)); };
  const head = start(HEAD_BYTES);
  const said = saysPlaylist(startAsText(head));
  if (said !== null || head.length < HEAD_BYTES) return said === true;
  const more = start(MOST_BEFORE_FIRST_WORD);
  return saysPlaylist(startAsText(more)) ?? more.length === MOST_BEFORE_FIRST_WORD;
}

/** Whether the open file is of that kind, told the same way. */
export function openFileIsOfKind(kind: MediaKind, fd: number): boolean {
  const head = Buffer.alloc(HEAD_BYTES);
  return bytesAreOfKind(kind, head.subarray(0, readSync(fd, head, 0, HEAD_BYTES, 0)));
}

/** Why a file is not shown, for a tool's error. */
export function notOfKind(kind: MediaKind, name: string): string {
  return kind === "video"
    ? `${name} is not a video: its contents are not one of the formats sent as a video (${[...VIDEO_EXTS].join(", ")}), whatever its name says. Nothing was sent.`
    : `${name} is not a picture: its contents are not one of the formats sent as a picture (${[...IMAGE_EXTS].join(", ")}), whatever its name says. Nothing was sent.`;
}
