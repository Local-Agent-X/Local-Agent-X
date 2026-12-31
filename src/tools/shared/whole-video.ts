/**
 * Is a file a video from its first byte to its last, and what does it say beside
 * its frames? As whole-picture.ts for pictures: each container is walked by its
 * own lengths, and one with a part it does not have, bytes after its end, a file
 * attached to it, or a place elsewhere to fetch its frames from is not whole. The
 * frames themselves are not looked into.
 */
import type { BesideTheMedia } from "./whole-picture.js";

interface Part { type: string; data: Buffer }
const nameAt = (bytes: Buffer, at: number): string => bytes.toString("latin1", at, at + 4);

/** The boxes of an MP4 or MOV, one after the other to the end; null when they
 *  don't come out even. */
function boxesOf(bytes: Buffer): Part[] | null {
  const boxes: Part[] = [];
  let at = 0;
  while (at + 8 <= bytes.length) {
    const short = bytes.readUInt32BE(at), long = short === 1 && at + 16 <= bytes.length;
    const size = short === 0 ? bytes.length - at : long ? Number(bytes.readBigUInt64BE(at + 8)) : short;
    const head = long ? 16 : 8;
    if (size < head || at + size > bytes.length) return null;
    boxes.push({ type: nameAt(bytes, at + 4), data: bytes.subarray(at + head, at + size) });
    at += size;
  }
  return at === bytes.length ? boxes : null;
}

const MP4_PARTS = new Set(["ftyp", "styp", "moov", "moof", "mfra", "mdat", "free", "skip", "wide", "pnot", "sidx", "ssix", "emsg", "prft", "pdin", "meta", "udta", "uuid"]);
const HOLDS_BOXES = new Set(["moov", "trak", "mdia", "minf", "dinf"]);

/** Does a movie's own description send the player elsewhere, or hide itself? */
function leadsAway({ type, data }: Part): boolean {
  if (["rmra", "cmov"].includes(type)) return true;
  if (type === "dref") {
    const places = boxesOf(data.subarray(8));
    // The last bit of its flags says the frames are in this very file.
    return places === null || places.some((place) => (place.data[3] & 1) !== 1);
  }
  // An old MOV ends a list of boxes with four zeros.
  return HOLDS_BOXES.has(type) && (boxesOf(data) ?? boxesOf(data.subarray(0, -4)))?.some(leadsAway) !== false;
}

function mp4(bytes: Buffer): BesideTheMedia {
  const boxes = boxesOf(bytes);
  if (!boxes || !boxes.every(({ type }) => MP4_PARTS.has(type)) || boxes.some(leadsAway)) return null;
  if (!["moov", "mdat"].every((type) => boxes.some((box) => box.type === type))) return null;
  return boxes.filter(({ type }) => type !== "mdat").map(({ data }) => data);
}

const EBML = 0x1a45dfa3, SEGMENT = 0x18538067, CLUSTER = 0x1f43b675, TRACKS = 0x1654ae6b;
/** Seek head, info, tracks, chapters, cues, tags, free space, checksum. */
const MKV_BESIDE = new Set([0x114d9b74, 0x1549a966, TRACKS, 0x1043a770, 0x1c53bb6b, 0x1254c367, 0xec, 0xbf]);
/** What a cluster holds: its time, its frames, its position and size. */
const IN_CLUSTER = new Set([0xe7, 0xa3, 0xa0, 0xa7, 0xab, 0xaf, 0x5854, 0xec, 0xbf]);

/** One element: its id, where its data starts and ends. `end` is null when it
 *  says it does not know, as a live recording's do. */
function elementAt(bytes: Buffer, at: number): { id: number; from: number; end: number | null } | null {
  const width = (byte: number): number => Math.clz32(byte) - 23;
  const idWidth = width(bytes[at] ?? 0), sizeAt = at + idWidth, sizeWidth = width(bytes[sizeAt] ?? 0), from = sizeAt + sizeWidth;
  if (idWidth > 4 || sizeWidth > 8 || from > bytes.length) return null;
  const id = bytes.readUIntBE(at, idWidth);
  let size = BigInt(bytes[sizeAt] & (0xff >> sizeWidth));
  for (let i = 1; i < sizeWidth; i++) size = size * 256n + BigInt(bytes[sizeAt + i]);
  if (size === (1n << BigInt(7 * sizeWidth)) - 1n) return { id, from, end: null };
  return BigInt(from) + size <= BigInt(bytes.length) ? { id, from, end: from + Number(size) } : null;
}

/** A track whose words are packed: anything but a header left off each frame. */
function packsItsWords(tracks: Buffer): boolean {
  for (let at = tracks.indexOf("5034", 0, "hex"); at >= 0; at = tracks.indexOf("5034", at + 2, "hex")) {
    if (tracks.subarray(at + 3, at + 7).toString("hex") !== "42548103") return true;
  }
  return false;
}

function matroska(bytes: Buffer): BesideTheMedia {
  const head = elementAt(bytes, 0), segment = head?.end ? elementAt(bytes, head.end) : null;
  if (!head?.end || head.id !== EBML || segment?.id !== SEGMENT || (segment.end ?? bytes.length) !== bytes.length) return null;
  const beside = [bytes.subarray(head.from, head.end)];
  let frames = false, tracks = false, openCluster = false;
  for (let at = segment.from; at < bytes.length;) {
    const element = elementAt(bytes, at);
    if (!element) return null;
    const { id, from, end } = element;
    if (id === CLUSTER) { frames = true; openCluster = end === null; at = end ?? from; continue; }
    if (end === null) return null;
    if (openCluster && IN_CLUSTER.has(id)) { at = end; continue; }
    const data = bytes.subarray(from, end);
    if (!MKV_BESIDE.has(id) || (id === TRACKS && packsItsWords(data))) return null;
    tracks ||= id === TRACKS;
    beside.push(data);
    at = end;
  }
  return frames && tracks ? beside : null;
}

const AVI_PARTS = new Set(["LIST:hdrl", "LIST:INFO", "LIST:movi", "JUNK", "idx1", "IDIT", "ISMP"]);

function avi(bytes: Buffer): BesideTheMedia {
  const beside: Buffer[] = [];
  let frames = false;
  // A long one goes on in more parts of the same kind.
  for (let start = 0; start < bytes.length;) {
    if (start + 12 > bytes.length || nameAt(bytes, start) !== "RIFF" || nameAt(bytes, start + 8) !== (start === 0 ? "AVI " : "AVIX")) return null;
    const stop = start + 8 + bytes.readUInt32LE(start + 4);
    if (stop > bytes.length) return null;
    let at = start + 12;
    while (at + 8 <= stop) {
      const size = bytes.readUInt32LE(at + 4), end = at + 8 + size;
      const type = nameAt(bytes, at) === "LIST" ? `LIST:${nameAt(bytes, at + 8)}` : nameAt(bytes, at);
      if (end > stop || !AVI_PARTS.has(type)) return null;
      if (type === "LIST:movi") frames = true;
      else beside.push(bytes.subarray(at + 8, end));
      at = end + (size % 2);
    }
    if (at < stop) return null;
    start = Math.max(at, stop);
  }
  return frames ? beside : null;
}

/** What a video says beside its frames, or null when it is not whole. */
export function besideTheFrames(bytes: Buffer): BesideTheMedia {
  if (bytes.length < 12) return null;
  if (bytes.readUInt32BE(0) === EBML) return matroska(bytes);
  return nameAt(bytes, 0) === "RIFF" ? avi(bytes) : mp4(bytes);
}
