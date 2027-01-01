/** A PNG from end to end (reading.ts). */
import { crc32 } from "node:zlib";
import { readColourProfile, readExif, readPhotoshop, readXmp } from "./picture-notes.js";
import { readJpeg } from "./jpeg.js";
import { isZeros, type MediaReading } from "./reading.js";
import { readSignedRecord } from "./signed-record.js";

/** The parts that are a few numbers, and their sizes. Any other part that is not
 *  handled below is not read. */
export const PNG_NUMBERS: Record<string, number[]> = {
  gAMA: [4], cHRM: [32], sRGB: [1], sBIT: [1, 2, 3, 4], bKGD: [1, 2, 6], pHYs: [9], tIME: [7], cICP: [4], mDCV: [24], cLLI: [8],
  oFFs: [9], gIFg: [4], sTER: [1], vpAg: [9], caNv: [16], orNT: [1], iDOT: [28], acTL: [8],
};
const CHANNELS: Record<number, number> = { 0: 1, 2: 3, 3: 1, 4: 2, 6: 4 };
/** One colour that is see-through; a picture of a palette has one for each. */
const SEE_THROUGH: Record<number, number> = { 0: 2, 2: 6 };
/** The seven passes of an interlaced picture: where each starts, and its steps. */
const PASSES = [[0, 0, 8, 8], [4, 0, 8, 8], [0, 4, 4, 8], [2, 0, 4, 4], [0, 2, 2, 4], [1, 0, 2, 2], [0, 1, 1, 2]];

interface Header { wide: number; high: number; bits: number; kind: number; interlaced: boolean }

function headerOf(r: MediaReading, data: Buffer): Header {
  const wide = data.readUInt32BE(0), high = data.readUInt32BE(4), channels = CHANNELS[data[9]];
  r.need(data.length === 13 && wide > 0 && high > 0 && channels && [1, 2, 4, 8, 16].includes(data[8]) && data[10] === 0 && data[11] === 0 && data[12] <= 1, "a header that is none");
  return { wide, high, bits: data[8] * channels, kind: data[9], interlaced: data[12] === 1 };
}

function pixelBytes({ bits, interlaced }: Header, wide: number, high: number): number {
  const passes = interlaced ? PASSES.map(([x, y, dx, dy]) => [Math.ceil((wide - x) / dx), Math.ceil((high - y) / dy)]) : [[wide, high]];
  return passes.reduce((sum, [w, h]) => sum + (w > 0 && h > 0 ? h * (1 + Math.ceil((w * bits) / 8)) : 0), 0);
}

const keyword = (r: MediaReading, data: Buffer): number => { const at = data.indexOf(0); r.need(at > 0 && at <= 79, "a text without a name"); return at; };

/** What an older program keeps in a text, in hex: a name, how long it is, and lines. */
const RAW_PROFILE = "Raw profile type ";

function readRawProfile(r: MediaReading, kind: string, text: string): void {
  const [, name, size] = /^\n([a-z0-9]{1,16})\n {0,8}(\d{1,7})\n/.exec(text) ?? [], from = text.indexOf("\n", text.indexOf("\n", 1) + 1) + 1;
  const letters = text.slice(from).replaceAll("\n", ""), data = r.spelled(letters, "hex");
  r.need(name === kind && data.length === Number(size) && data.length * 2 === letters.length, "a text packed another way");
  const small = (picture: Buffer): void => r.later(() => readJpeg(r, picture));
  if (["exif", "APP1"].includes(kind) && data.toString("latin1", 0, 6) === "Exif\0\0") return readExif(r, data.subarray(6), small);
  if (["icc", "icm"].includes(kind)) return readColourProfile(r, data);
  if (["iptc", "8bim"].includes(kind)) return readPhotoshop(r, data, small);
  r.need(kind === "xmp", "a text packed another way");
  readXmp(r, data);
}

function readText(r: MediaReading, type: string, data: Buffer): void {
  const name = keyword(r, data), called = data.toString("latin1", 0, name);
  let words = data.subarray(name + 1);
  if (type === "zTXt") { r.need(words[0] === 0, "a text packed another way"); words = r.unpack(words.subarray(1)); }
  if (type === "iTXt") {
    const packed = words[0], language = words.indexOf(0, 2), title = words.indexOf(0, language + 1);
    r.need(packed <= 1 && words[1] === 0 && language > 0 && title > 0, "a text packed another way");
    r.text("text names", words.subarray(2, language));
    r.text("text names", words.subarray(language + 1, title));
    words = packed ? r.unpack(words.subarray(title + 1)) : words.subarray(title + 1);
  }
  r.text("text names", called);
  if (called.startsWith(RAW_PROFILE)) return readRawProfile(r, called.slice(RAW_PROFILE.length), words.toString("latin1"));
  if (called === "XML:com.adobe.xmp") readXmp(r, words); else r.text("text", words);
}

/** Where the bytes of `data` start that stand behind `zeros` zeros, or -1. */
function behind(data: Buffer, zeros: number): number {
  let at = 0;
  for (let i = 0; i < zeros; i++) { at = data.indexOf(0, at) + 1; if (at === 0) return -1; }
  return at;
}

/** The parts that are packed, and where in each that begins: -1 when it can't be told,
 *  null for one that says it is not packed. */
export const PNG_PACKED: Record<string, (data: Buffer) => number | null> = {
  IDAT: () => 0,
  fdAT: () => 4,
  zTXt: (data) => { const name = behind(data, 1); return name < 0 ? -1 : name + 1; },
  iCCP: (data) => { const name = behind(data, 1); return name < 0 ? -1 : name + 1; },
  iTXt: (data) => { const name = behind(data, 1); if (name > 0 && !data[name]) return null; const from = name < 0 ? -1 : behind(data.subarray(name + 2), 2); return from < 0 ? -1 : name + 2 + from; },
};
/** What goes on from one part to the next: a picture's pixels, and those of its frames. */
const IN_PIECES = new Set(["IDAT", "fdAT"]);

/** What a PNG keeps packed (`packed`, each in its pieces), and what it does not say is
 *  packed (`loose`): parts of any other kind, and what stands behind its end and is no
 *  part. `told`: every byte up to its end is in a part that has room for it. `raw`: it is
 *  one made for an iPhone. */
export interface PngParts { packed: Buffer[][]; loose: Buffer[]; told: boolean; raw: boolean }

/** The parts of the PNG at the start of `bytes`, whatever else is wrong with it. `alone`:
 *  nothing else is in `bytes`, so what comes behind its end is walked too. */
export function packedInPng(bytes: Buffer, alone: boolean): PngParts {
  const pixels: Record<string, Buffer[]> = {}, others: Buffer[][] = [], loose: Buffer[] = [];
  let told = true, raw = false, ended = false;
  for (let at = 8; at < bytes.length && (alone || !ended);) {
    const rest = bytes.subarray(at), type = rest.toString("latin1", 4, 8), size = rest.length < 8 ? 0 : rest.readUInt32BE(0);
    const data = rest.subarray(8, 8 + size), where = PNG_PACKED[type], fits = 12 + size <= rest.length;
    // A packed part that is cut off has all the rest in it, and is unpacked to there.
    if (!/^[A-Za-z]{4}$/.test(type) || (!fits && !where)) { told = ended || isZeros(rest); loose.push(rest); break; }
    const from = where?.(data) ?? null;
    if (from === null) loose.push(data);
    else if (from < 0) told = false;
    else if (IN_PIECES.has(type)) (pixels[type] ??= []).push(data.subarray(from));
    else others.push([data.subarray(from)]);
    raw ||= type === "CgBI";
    ended ||= type === "IEND";
    at += 12 + size;
  }
  return { packed: [...Object.values(pixels), ...others], loose, told, raw };
}

export async function readPng(r: MediaReading, bytes: Buffer): Promise<void> {
  const once = new Set<string>(), frames: Array<{ size: number; data: Buffer[] }> = [], pixels: Buffer[] = [];
  let header: Header | null = null, last = "", order = 0, moving = -1, colours = 0;
  for (let at = 8; ;) {
    r.part();
    r.need(at + 12 <= bytes.length, "a picture without an end");
    const size = bytes.readUInt32BE(at), type = bytes.toString("latin1", at + 4, at + 8), end = at + 12 + size;
    r.need(end <= bytes.length && crc32(bytes.subarray(at + 4, end - 4)) === bytes.readUInt32BE(end - 4), "a part that does not add up");
    const data = bytes.subarray(at + 8, end - 4);
    r.need(!once.has(type), "a part twice");
    if (at === 8) { r.need(type === "IHDR", "a picture without a header"); header = headerOf(r, data); once.add(type); }
    else if (type === "IDAT") { r.need(last === "IDAT" || pixels.length === 0, "pixels in two places"); pixels.push(data); }
    else if (type === "IEND") { r.need(size === 0 && end === bytes.length, "data after the picture"); break; }
    else if (["tEXt", "zTXt", "iTXt"].includes(type)) readText(r, type, data);
    else if (type === "fcTL") {
      r.numbers(data.subarray(4), moving >= 0 && data.length === 26 && data.readUInt32BE(0) === order++, "a frame out of place");
      frames.push({ size: pixelBytes(header!, data.readUInt32BE(4), data.readUInt32BE(8)), data: [] });
    } else if (type === "fdAT") {
      r.need(frames.length > 0 && pixels.length > 0 && data.readUInt32BE(0) === order++, "a frame out of place");
      frames[frames.length - 1].data.push(data.subarray(4));
    } else {
      once.add(type);
      if (type === "iCCP") { const name = keyword(r, data); r.text("text names", data.subarray(0, name)); r.need(data[name + 1] === 0, "a profile packed another way"); readColourProfile(r, r.unpack(data.subarray(name + 2))); }
      else if (type === "eXIf") readExif(r, data, (small) => r.later(() => readJpeg(r, small)));
      else if (type === "PLTE") { colours = size / 3; r.numbers(data, size % 3 === 0 && colours >= 1 && colours <= (header!.kind === 3 ? 2 ** header!.bits : 256) && (header!.kind & 2) !== 0, "a palette that is none"); }
      else if (type === "tRNS") r.numbers(data, header!.kind === 3 ? size <= colours : size === SEE_THROUGH[header!.kind], "a palette that is none");
      else if (type === "caBX") readSignedRecord(r, data);
      else r.numbers(data, PNG_NUMBERS[type]?.includes(size), "a part that is not read");
      if (type === "acTL") moving = data.readUInt32BE(0);
    }
    last = type;
    at = end;
  }
  r.need(moving < 0 || moving === frames.length, "more frames than there are");
  await r.pixels(pixels, pixelBytes(header!, header!.wide, header!.high));
  for (const [i, { size, data }] of frames.entries()) {
    // The first frame may be the picture itself.
    if (i === 0 && data.length === 0) r.need(size === pixelBytes(header!, header!.wide, header!.high), "a frame without pixels");
    else await r.pixels(data, size);
  }
}
