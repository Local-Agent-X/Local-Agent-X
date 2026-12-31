/**
 * Is a file a picture from its first byte to its last, and what does it say
 * beside its pixels? media-kind.ts tells a picture by how it starts; a file can
 * start as one and go on as something else. Each format is walked by its own
 * lengths: a part it does not have, or bytes after its end, and it is not whole.
 * The pixels themselves are not looked into.
 */
import { inflateSync } from "node:zlib";

/** What stands in a file beside its picture or its frames, unpacked where the
 *  format packs it: titles, comments, camera data, tags. Null for a file that is
 *  not one of its format all the way through. */
export type BesideTheMedia = Buffer[] | null;

const MOST_UNPACKED = 4 * 1024 * 1024;
const NAME = (bytes: Buffer, at: number): string => bytes.toString("latin1", at, at + 4);
export const onlyZeros = (bytes: Buffer): boolean => bytes.every((byte) => byte === 0);

const PNG_PARTS = new Set(["IHDR", "PLTE", "IDAT", "IEND", "tRNS", "gAMA", "cHRM", "sRGB", "sBIT", "bKGD", "hIST", "pHYs", "sPLT", "tIME", "tEXt", "zTXt", "iTXt", "iCCP", "eXIf", "acTL", "fcTL", "fdAT", "cICP", "mDCV", "cLLI", "oFFs", "pCAL", "sCAL", "iDOT", "caBX"]);
const PIXELS = new Set(["IDAT", "fdAT"]);

/** A text part of a PNG with its packed half unpacked. Throws when it can't be. */
function pngWords(type: string, data: Buffer): Buffer {
  const name = data.indexOf(0);
  if (type === "zTXt" || type === "iCCP") return Buffer.concat([data.subarray(0, name + 1), inflateSync(data.subarray(name + 2), { maxOutputLength: MOST_UNPACKED })]);
  if (type !== "iTXt" || data[name + 1] !== 1) return data;
  const text = data.indexOf(0, data.indexOf(0, name + 3) + 1) + 1;
  return Buffer.concat([data.subarray(0, name + 1), data.subarray(name + 3, text), inflateSync(data.subarray(text), { maxOutputLength: MOST_UNPACKED })]);
}

function png(bytes: Buffer): BesideTheMedia {
  const beside: Buffer[] = [];
  let pixels = false;
  for (let at = 8; at + 12 <= bytes.length;) {
    const size = bytes.readUInt32BE(at), type = NAME(bytes, at + 4), end = at + 12 + size;
    if (end > bytes.length || !PNG_PARTS.has(type) || (at === 8) !== (type === "IHDR")) return null;
    if (type === "IEND") return size === 0 && end === bytes.length && pixels ? beside : null;
    if (PIXELS.has(type)) pixels = true;
    else beside.push(pngWords(type, bytes.subarray(at + 8, at + 8 + size)));
    at = end;
  }
  return null;
}

/** Where the picked-up picture data of a JPEG ends: at the next marker. */
function afterScan(bytes: Buffer, from: number): number {
  let at = from;
  while (at + 1 < bytes.length && !(bytes[at] === 0xff && bytes[at + 1] !== 0 && bytes[at + 1] !== 0xff && !(bytes[at + 1] >= 0xd0 && bytes[at + 1] <= 0xd7))) at++;
  return at;
}

function jpeg(bytes: Buffer): BesideTheMedia {
  const beside: Buffer[] = [], comments: Buffer[] = [];
  let frame = false, scan = false;
  for (let at = 2; at + 1 < bytes.length;) {
    if (bytes[at] !== 0xff) return null;
    const marker = bytes[at + 1];
    if (marker === 0xff) { at++; continue; }
    if (marker === 0xd9) {
      const rest = bytes.subarray(at + 2);
      if (!frame || !scan) return null;
      beside.push(Buffer.concat(comments));
      if (onlyZeros(rest)) return beside;
      // A camera puts a second picture, a preview or a depth map, after the first.
      const next = rest[0] === 0xff && rest[1] === 0xd8 ? jpeg(rest) : null;
      return next && [...beside, ...next];
    }
    if (at + 4 > bytes.length) return null;
    const size = bytes.readUInt16BE(at + 2), end = at + 2 + size;
    const isFrame = marker >= 0xc0 && marker <= 0xcf && ![0xc4, 0xc8, 0xcc].includes(marker);
    const known = isFrame || [0xc4, 0xcc, 0xda, 0xdb, 0xdc, 0xdd, 0xfe].includes(marker) || (marker >= 0xe0 && marker <= 0xef);
    if (!known || size < 2 || end > bytes.length) return null;
    frame ||= isFrame;
    const data = bytes.subarray(at + 4, end);
    if (marker >= 0xe0) (marker === 0xfe ? comments : beside).push(data);
    if (marker === 0xda) { scan = true; at = afterScan(bytes, end); } else at = end;
  }
  return null;
}

/** The pieces a GIF keeps its data in, joined, and where they end; null when they
 *  run past the file. */
function gifPieces(bytes: Buffer, from: number): { data: Buffer; end: number } | null {
  const pieces: Buffer[] = [];
  let at = from;
  for (; at < bytes.length && bytes[at] !== 0; at += 1 + bytes[at]) pieces.push(bytes.subarray(at + 1, at + 1 + bytes[at]));
  return at < bytes.length ? { data: Buffer.concat(pieces), end: at + 1 } : null;
}

function gif(bytes: Buffer): BesideTheMedia {
  if (bytes.length < 14 || !/^GIF8[79]a/.test(bytes.toString("latin1", 0, 6))) return null;
  const palette = (flags: number): number => (flags & 0x80 ? 3 * 2 ** ((flags & 7) + 1) : 0);
  const beside: Buffer[] = [];
  let picture = false;
  for (let at = 13 + palette(bytes[10]); at < bytes.length;) {
    if (bytes[at] === 0x3b) return picture && onlyZeros(bytes.subarray(at + 1)) ? beside : null;
    const isPicture = bytes[at] === 0x2c;
    if (!isPicture && !(bytes[at] === 0x21 && [0x01, 0xf9, 0xfe, 0xff].includes(bytes[at + 1]))) return null;
    const from = isPicture ? at + 11 + palette(bytes[at + 9] ?? 0) : at + 2;
    const pieces = gifPieces(bytes, from);
    if (!pieces) return null;
    // As pieces and as it lies: one program writes its text without the pieces.
    if (isPicture) picture = true;
    else beside.push(pieces.data, bytes.subarray(from, pieces.end));
    at = pieces.end;
  }
  return null;
}

const WEBP_PICTURE = new Set(["VP8 ", "VP8L", "ANMF", "ALPH"]), WEBP_BESIDE = new Set(["VP8X", "ANIM", "ICCP", "EXIF", "XMP "]);

function webp(bytes: Buffer): BesideTheMedia {
  if (bytes.length < 20 || bytes.readUInt32LE(4) + 8 !== bytes.length) return null;
  const beside: Buffer[] = [];
  let picture = false, at = 12;
  while (at + 8 <= bytes.length) {
    const type = NAME(bytes, at), size = bytes.readUInt32LE(at + 4), end = at + 8 + size;
    if (end > bytes.length || !(WEBP_PICTURE.has(type) || WEBP_BESIDE.has(type))) return null;
    if (WEBP_BESIDE.has(type)) beside.push(bytes.subarray(at + 8, end));
    else if (type !== "ALPH") picture = true;
    at = end + (size % 2);
  }
  return picture && at === bytes.length ? beside : null;
}

function bitmap(bytes: Buffer): BesideTheMedia {
  if (bytes.length < 26) return null;
  const from = bytes.readUInt32LE(10), header = bytes.readUInt32LE(14), old = header === 12;
  if (!old && bytes.length < 54) return null;
  const width = old ? bytes.readUInt16LE(18) : bytes.readInt32LE(18), height = Math.abs(old ? bytes.readInt16LE(20) : bytes.readInt32LE(22));
  const bits = bytes.readUInt16LE(old ? 24 : 28), packing = old ? 0 : bytes.readUInt32LE(30);
  // 0, 3 and 6 lay the pixels out plainly; 1 and 2 pack them and state the size.
  if (![0, 1, 2, 3, 6].includes(packing) || width <= 0 || height === 0) return null;
  const size = packing === 1 || packing === 2 ? bytes.readUInt32LE(34) : Math.floor((width * bits + 31) / 32) * 4 * height;
  if (size === 0 || from < 14 + header || from + size > bytes.length || !onlyZeros(bytes.subarray(from + size))) return null;
  return [bytes.subarray(14 + header, from)];
}

/** What a picture says beside its pixels, or null when it is not whole. */
export function besideThePixels(bytes: Buffer): BesideTheMedia {
  try {
    if (bytes[0] === 0x89) return png(bytes);
    if (bytes[0] === 0xff) return jpeg(bytes);
    if (bytes[0] === 0x47) return gif(bytes);
    return NAME(bytes, 0) === "RIFF" ? webp(bytes) : bitmap(bytes);
  } catch { return null; /* a packed part that does not unpack */ }
}
