/**
 * Sending a file whole or one piece of it: an HTTP byte range (RFC 9110 §14).
 *
 * A video player asks for a video in pieces (`Range: bytes=0-`, then the next) and
 * plays the first while the rest arrives. The phone reaches these files through its
 * tunnel, which carries one answer of at most 8 MB (vendor/tunnel.ts); a video sent
 * whole over that was refused as too large (2026-11-26). Answered in pieces of at most
 * MAX_RANGE_BYTES, a video of any length streams, and each piece also fits the phone's
 * per-request wait. A request that asks for no range gets the whole file, as before.
 *
 * What a player may be handed is decided here too, for every route that sends a file
 * of the user's or the agent's: a video is one by its bytes, and a playlist, which
 * sends whoever plays it to the addresses it names, goes to no one, whatever its name
 * or type (tools/shared/media-kind.ts). The phone's player runs what it is given with
 * no policy of its own. The bytes looked at and the bytes sent are of one open file.
 */
import { closeSync, fstatSync, openSync, readFileSync, readSync } from "node:fs";
import type { IncomingMessage, ServerResponse } from "node:http";
import { extname } from "node:path";
import { AUDIO_EXTS, IMAGE_EXTS, VIDEO_EXTS } from "../tools/shared/media-formats.js";
import { isPlaylistFile, openFileIsOfKind } from "../tools/shared/media-kind.js";
import { holdsWhatItsNameSays, namesItsContent } from "../tools/shared/staged-name.js";

/** The largest piece one range answer sends: well under the tunnel's 8 MB answer, and
 *  inside the phone's 15 s wait per request even on a 1 Mbit/s link. A player asks
 *  again for the next while it plays this one. */
export const MAX_RANGE_BYTES = 1024 * 1024;

export type ByteRange = { start: number; end: number };

/** The one byte range a `Range` header asks of a file of `size` bytes, capped to
 *  MAX_RANGE_BYTES; null when it asks for none (absent, several ranges, another unit:
 *  the whole file is sent); "unsatisfiable" when it starts past the end. */
export function byteRangeOf(header: string | undefined, size: number): ByteRange | "unsatisfiable" | null {
  const m = /^bytes=(\d*)-(\d*)$/.exec((header ?? "").trim());
  if (!m || (m[1] === "" && m[2] === "")) return null;
  let start: number;
  let end: number;
  if (m[1] === "") {
    // The last N bytes.
    start = Math.max(0, size - Number(m[2]));
    end = size - 1;
  } else {
    start = Number(m[1]);
    end = m[2] === "" ? size - 1 : Math.min(Number(m[2]), size - 1);
  }
  if (start >= size || end < start) return "unsatisfiable";
  return { start, end: Math.min(end, start + MAX_RANGE_BYTES - 1) };
}

function readPiece(fd: number, range: ByteRange): Buffer {
  const piece = Buffer.alloc(range.end - range.start + 1);
  readSync(fd, piece, 0, piece.length, range.start);
  return piece;
}

/** Names of clips media-formats.ts does not list: no tool sends one, a player may try it. */
const OTHER_CLIP_EXTS = new Set(["ogv", "3gp", "3g2", "mpg", "mpeg", "mts", "m2ts", "flv", "wmv", "aif", "caf", "mka", "weba"]);

/** Why this open file is not to be sent, or null. `ownApp`: a page of an app built
 *  here may load the playlist the app ships, under a name that is no clip's, sound's
 *  or picture's; no player of the chat is given an app's file. */
export function unplayable(fd: number, name: string, type: string, ownApp = false): string | null {
  const ext = extname(name).slice(1).toLowerCase();
  const asVideo = /^video\//i.test(type) || VIDEO_EXTS.has(ext);
  if (asVideo && !openFileIsOfKind("video", fd)) return "Not a video";
  const asMedia = asVideo || /^(?:audio|image)\//i.test(type) || AUDIO_EXTS.has(ext) || IMAGE_EXTS.has(ext) || OTHER_CLIP_EXTS.has(ext);
  return (asMedia || !ownApp) && isPlaylistFile(fd) ? "A playlist is not served" : null;
}

/** The answer for a file that is not to be sent. */
export function sendUnplayable(res: ServerResponse, headers: Record<string, string>, why: string): void {
  const { "Content-Disposition": _none, ...rest } = headers;
  res.writeHead(415, { ...rest, "Content-Type": "application/json", "Cache-Control": "no-store" });
  res.end(JSON.stringify({ error: why }));
}

/** Answer with `file`: the piece the request's `Range` asks for (206), or the whole
 *  file (200) when it asks for none. `headers` are the file's own (type, security).
 *  415 for one no player may be handed. */
export function sendFileOrRange(req: IncomingMessage, res: ServerResponse, file: string, headers: Record<string, string>): void {
  const fd = openSync(file, "r");
  try { sendOpenFile(req, res, fd, file, headers); } finally { closeSync(fd); }
}

function sendOpenFile(req: IncomingMessage, res: ServerResponse, fd: number, file: string, headers: Record<string, string>): void {
  const why = unplayable(fd, file, headers["Content-Type"] ?? "");
  if (why !== null) { sendUnplayable(res, headers, why); return; }
  // One staged in a restricted chat is what was checked there, or it is not sent.
  const checked = namesItsContent(file) ? readFileSync(fd) : null;
  if (checked && !holdsWhatItsNameSays(file, checked)) { sendUnplayable(res, headers, "Not the file that was checked"); return; }
  const size = checked ? checked.length : fstatSync(fd).size;
  const range = byteRangeOf(req.headers.range, size);
  const out = { ...headers, "Accept-Ranges": "bytes" };
  if (range === null) {
    res.writeHead(200, out);
    res.end(checked ?? readFileSync(fd));
    return;
  }
  if (range === "unsatisfiable") {
    res.writeHead(416, { ...out, "Content-Range": `bytes */${size}` });
    res.end();
    return;
  }
  res.writeHead(206, { ...out, "Content-Range": `bytes ${range.start}-${range.end}/${size}` });
  res.end(checked ? checked.subarray(range.start, range.end + 1) : readPiece(fd, range));
}
