/** What a picture carries beside its pixels in the forms its formats share: camera
 *  data (Exif), a colour profile (ICC), a description (XMP) and Photoshop's own
 *  blocks (IPTC). Each is read whole into a reading (reading.ts), or stops it. */
import { isUtf8 } from "node:buffer";
import { allTaken, isZeros, wideText, type MediaReading } from "./reading.js";

/** The wrapper every XMP packet opens and closes with; its id is the same in all. */
const XMP_OPENS = /<\?xpacket begin=(["'])\ufeff?\1 id=(["'])W5M0MpCehiHzreSzNTczkc9d\2 ?\?>/, XMP_CLOSES = /<\?xpacket end=(["'])[rw]\1 ?\?>/;

export function readXmp(r: MediaReading, bytes: Buffer): void {
  const text = bytes.toString("utf8").replace(XMP_OPENS, "").replace(XMP_CLOSES, "");
  r.text("description", text);
  r.need(isUtf8(bytes), "a description in another encoding");
}

// Exif: the tags of the standard that hold words or a few numbers. A camera's own
// block (MakerNote) and any tag not listed is not read, so it stops the reading.
const EXIF_WIDTHS = [0, 1, 1, 2, 4, 8, 1, 1, 2, 4, 8, 4, 8];
const POINTS_ON = new Set([0x8769, 0x8825, 0xa005]);
const THUMB_AT = 0x201, THUMB_SIZE = 0x202, COMMENT = 0x9286, PADDING = 0xea1c, MPF_ENTRIES = 0xb002;
export const EXIF_BYTES: Record<number, number> = { 0x9000: 4, 0xa000: 4, 0x9101: 4, 0xa300: 1, 0xa301: 1, 0: 4, 2: 4, 5: 1, 0xb000: 4 };
const inRange = (tag: number, ...ranges: number[][]): boolean => ranges.some(([from, to]) => tag >= from && tag <= to);
const isStandard = (tag: number): boolean => inRange(tag, [0, 0x1f], [0x100, 0x11c], [0x128, 0x128], [0x131, 0x132], [0x13b, 0x13f], [0x201, 0x203], [0x211, 0x214],
  [0x1001, 0x1002], [0x4746, 0x4749], [0x8298, 0x829d], [0x8822, 0x8835], [0x9003, 0x9012], [0x9102, 0x9292], [0x9400, 0x9405], [0xa001, 0xa004], [0xa20b, 0xa217], [0xa401, 0xa40a], [0xa40c, 0xa462], [0xa500, 0xa500], [0xb001, 0xb001], [0xea1d, 0xea1d]);

/** Those of the standard that are more than four numbers: the whites and colours. */
const SIX = new Set([0x13f, 0x214]);
/** How the colours lie on the sensor: how wide, how high, and one of seven for each. */
const SENSOR = 0xa302, MOST_LISTS = 8;

function isSensor(value: Buffer): boolean {
  const colours = value.subarray(4);
  return [value.readUInt16BE(0) * value.readUInt16BE(2), value.readUInt16LE(0) * value.readUInt16LE(2)].includes(colours.length) && colours.length <= 64 && colours.every((colour) => colour <= 6);
}

/** `picture`: reads the small picture that may stand in it. */
export function readExif(r: MediaReading, tiff: Buffer, picture: (bytes: Buffer) => void): void {
  const big = tiff.toString("latin1", 0, 4) === "MM\0*";
  r.need(big || tiff.toString("latin1", 0, 4) === "II*\0", "camera data that is none");
  const u16 = (at: number): number => (big ? tiff.readUInt16BE(at) : tiff.readUInt16LE(at)), u32 = (at: number): number => (big ? tiff.readUInt32BE(at) : tiff.readUInt32LE(at));
  const taken: Array<[number, number]> = [[0, 8]], lists = [u32(4)], seen = new Set<number>();
  for (let list = lists.shift(); list !== undefined; list = lists.shift()) {
    r.need(!seen.has(list) && seen.size < MOST_LISTS, "camera data in a circle");
    seen.add(list);
    const count = u16(list), tags = new Set<number>();
    let thumb = 0, thumbSize = 0;
    for (let i = 0; i < count; i++) {
      r.part();
      const at = list + 2 + 12 * i, tag = u16(at), type = u16(at + 2), many = u32(at + 4), size = (EXIF_WIDTHS[type] ?? 0) * many, from = size > 4 ? u32(at + 8) : at + 8;
      r.need(EXIF_WIDTHS[type] && from + size <= tiff.length && !tags.has(tag), "camera data that does not hold together");
      tags.add(tag);
      taken.push([from, from + size]);
      if (size < 4) r.need(isZeros(tiff.subarray(at + 8 + size, at + 12)), "camera data between its values");
      if (POINTS_ON.has(tag)) lists.push(u32(at + 8));
      else if (tag === THUMB_AT) thumb = u32(at + 8);
      else if (tag === THUMB_SIZE) thumbSize = u32(at + 8);
      else exifValue(r, { tag, type, many, value: tiff.subarray(from, from + size), big });
    }
    const end = list + 2 + 12 * count;
    taken.push([list, end + 4]);
    if (u32(end) !== 0) lists.push(u32(end));
    if (thumbSize === 0) continue;
    r.need(thumb + thumbSize <= tiff.length, "a small picture past the end");
    taken.push([thumb, thumb + thumbSize]);
    picture(tiff.subarray(thumb, thumb + thumbSize));
  }
  r.need(allTaken(tiff, taken), "camera data beside its values");
}

function exifValue(r: MediaReading, { tag, type, many, value, big }: { tag: number; type: number; many: number; value: Buffer; big: boolean }): void {
  if (type === 2) return r.text("camera data", value);
  if (inRange(tag, [0x9c9b, 0x9c9f])) return r.text("camera data", wideText(value, false));
  if (tag === COMMENT || (type === 7 && inRange(tag, [0x1b, 0x1c]))) {
    const code = value.toString("latin1", 0, 8), rest = value.subarray(8);
    r.need(/^(?:ASCII\0{3}|UNICODE\0|\0{8})$/.test(code), "a comment in another encoding");
    return r.text("camera data", code.startsWith("U") ? wideText(rest, big) : rest);
  }
  if (tag === PADDING) return r.need(isZeros(value), "camera data in the padding");
  if (tag === MPF_ENTRIES) return r.numbers(value, value.length % 16 === 0 && value.length <= 16 * 16, "a list of pictures that is none");
  if (tag === SENSOR) return r.numbers(value, type === 7 && isSensor(value), "camera data of a camera's own");
  if (type === 1 || type === 7) return r.numbers(value, EXIF_BYTES[tag] === many, "camera data of a camera's own");
  r.numbers(value, isStandard(tag) && many <= (SIX.has(tag) ? 6 : 4), "camera data of a camera's own");
}

export const ICC_SIZES: Record<string, number[]> = { "sf32": [44], "sig ": [12], "meas": [36], "view": [36], "chrm": [36], "XYZ ": [20], "cicp": [12], "mmod": [40], "vcgp": [56] };
/** A screen's own numbers, with a table of its curves or without. */
const MOST_OF_A_SCREEN = 2048;
const PARA_NUMBERS = [1, 3, 4, 5, 7];

/** The three texts of an old description: plain, wide, and a Macintosh one. */
function iccDescription(r: MediaReading, tag: Buffer): void {
  const plain = tag.readUInt32BE(8), wideAt = 12 + plain, wide = tag.readUInt32BE(wideAt + 4) * 2, macAt = wideAt + 8 + wide;
  r.text("colour profile", tag.subarray(12, wideAt));
  r.text("colour profile", wideText(tag.subarray(wideAt + 8, macAt), true));
  r.need(tag.length >= macAt + 3 + 67, "a colour profile cut short");
  r.text("colour profile", tag.subarray(macAt + 3, macAt + 3 + tag[macAt + 2]));
  r.need(tag[macAt + 2] <= 67 && isZeros(tag.subarray(macAt + 3 + tag[macAt + 2])), "a colour profile with more in it");
}

function iccTexts(r: MediaReading, tag: Buffer): void {
  const count = tag.readUInt32BE(8), taken: Array<[number, number]> = [[0, 16 + 12 * count]];
  r.need(tag.readUInt32BE(12) === 12, "a colour profile that does not hold together");
  for (let i = 0; i < count; i++) {
    r.part();
    const size = tag.readUInt32BE(20 + 12 * i), from = tag.readUInt32BE(24 + 12 * i);
    r.need(from + size <= tag.length, "a colour profile cut short");
    r.text("colour profile", wideText(tag.subarray(from, from + size), true));
    taken.push([from, from + size]);
  }
  r.need(allTaken(tag, taken), "a colour profile with more in it");
}

/** A curve goes up: any other list of numbers is none. */
function iccCurve(r: MediaReading, tag: Buffer): void {
  const count = tag.readUInt32BE(8), end = 12 + 2 * count;
  r.numbers(tag.subarray(12), count <= 4096 && end <= tag.length && isZeros(tag.subarray(end)) && tag.length - end < 4, "a curve that is none");
  for (let i = 1; i < count; i++) r.need(tag.readUInt16BE(12 + 2 * i) >= tag.readUInt16BE(10 + 2 * i), "a curve that is none");
}

/** What a graphics card is set to: a table for one or three colours, or nine numbers. */
function iccCardCurves(r: MediaReading, tag: Buffer): void {
  r.numbers(tag.subarray(12), true, "a curve that is none");
  if (tag.readUInt32BE(8) === 1) return r.need(tag.length === 48, "a curve that is none");
  const colours = tag.readUInt16BE(12), count = tag.readUInt16BE(14), width = tag.readUInt16BE(16), end = 18 + colours * count * width;
  r.need(tag.readUInt32BE(8) === 0 && [1, 3].includes(colours) && count <= 1024 && [1, 2].includes(width) && end <= tag.length && tag.length - end < 4 && isZeros(tag.subarray(end)), "a curve that is none");
  r.coded(tag);
}

const COLOURS = ["rXYZ", "gXYZ", "bXYZ"];

export function readColourProfile(r: MediaReading, icc: Buffer): void {
  r.need(icc.length >= 132 && icc.readUInt32BE(0) === icc.length && icc.toString("latin1", 36, 40) === "acsp" && isZeros(icc.subarray(100, 128)), "a colour profile that is none");
  r.numbers(icc.subarray(0, 100), true, "a colour profile that is none", true);
  const values: Array<{ name: string; type: string; from: number; value: Buffer }> = [];
  const count = icc.readUInt32BE(128), taken: Array<[number, number]> = [[0, 132 + 12 * count]];
  r.need(count <= 64 && 132 + 12 * count <= icc.length, "a colour profile that is none");
  for (let i = 0; i < count; i++) {
    const name = icc.subarray(132 + 12 * i, 136 + 12 * i);
    r.numbers(name, true, "a name", true);
    r.part();
    const from = icc.readUInt32BE(136 + 12 * i), to = from + icc.readUInt32BE(140 + 12 * i);
    r.need(to <= icc.length && to - from >= 12 && icc.readUInt32BE(from + 4) === 0, "a colour profile that does not hold together");
    taken.push([from, to]);
    const tag = icc.subarray(from, to), type = tag.toString("latin1", 0, 4);
    values.push({ name: name.toString("latin1"), type, from, value: tag.subarray(8) });
    if (type === "desc") iccDescription(r, tag);
    else if (type === "mluc") iccTexts(r, tag);
    else if (type === "text") r.text("colour profile", tag.subarray(8));
    else if (type === "curv") iccCurve(r, tag);
    else if (type === "vcgt") iccCardCurves(r, tag);
    else if (type === "ndin") { r.numbers(tag.subarray(8), tag.length <= MOST_OF_A_SCREEN, "a colour profile with a part that is not read"); r.coded(tag); }
    else if (type === "para") r.numbers(tag.subarray(12), tag.length === 12 + 4 * (PARA_NUMBERS[tag.readUInt16BE(8)] ?? -1), "a curve that is none");
    else r.numbers(tag.subarray(8), ICC_SIZES[type]?.includes(tag.length), "a colour profile with a part that is not read");
  }
  r.need(allTaken(icc, taken), "a colour profile with more in it");
  // One text may lie across several: as they are listed, as they stand in the file, and
  // red, green, blue; all of them, and those of one kind.
  const inFile = [...values].sort((a, b) => a.from - b.from), inColour = values.filter(({ name }) => COLOURS.includes(name)).sort((a, b) => COLOURS.indexOf(a.name) - COLOURS.indexOf(b.name));
  for (const order of [values, inFile, inColour]) for (const kind of [null, ...new Set(order.map((one) => one.type))]) r.joined(order.filter(({ type }) => kind === null || type === kind).map(({ value }) => value));
}

/** Photoshop's blocks of a few numbers, and their sizes: resolution, view, print. */
export const PHOTOSHOP_SIZES: Record<number, number> = { 0x3ed: 16, 0x3f3: 9, 0x3f5: 72, 0x3f8: 112, 0x400: 2, 0x406: 7, 0x40a: 1, 0x40d: 4, 0x411: 1, 0x414: 4, 0x416: 2, 0x417: 2, 0x419: 4, 0x425: 16, 0x426: 14, 0x428: 12, 0x2710: 10 };
const THUMBNAIL = 0x40c, VERSION = 0x421, GUIDES = 0x408, WEB_ADDRESS = 0x40b, NOTES = 0x404, PROFILE = 0x40f, DESCRIPTION = 0x424, ADDRESSES = 0x41e;

/** Which program wrote it and which can read it: a number, a yes, two texts, a number. */
function readVersion(r: MediaReading, data: Buffer): void {
  let at = 5;
  for (let i = 0; i < 2; i++) { const size = 2 * data.readUInt32BE(at); r.need(at + 4 + size <= data.length, "a Photoshop block cut short"); r.text("photo notes", wideText(data.subarray(at + 4, at + 4 + size), true)); at += 4 + size; }
  r.need(data[4] <= 1 && at + 4 === data.length, "a Photoshop block with more in it");
}

/** `picture`: reads the small picture that may stand in them. */
export function readPhotoshop(r: MediaReading, blocks: Buffer, picture: (bytes: Buffer) => void): void {
  const once = new Set<number>();
  for (let at = 0; at < blocks.length;) {
    r.part();
    r.need(blocks.toString("latin1", at, at + 4) === "8BIM", "a Photoshop block that is none");
    const id = blocks.readUInt16BE(at + 4), name = blocks[at + 6], sizeAt = at + 6 + name + 1 + ((name + 1) % 2), size = blocks.readUInt32BE(sizeAt), from = sizeAt + 4;
    r.need(from + size <= blocks.length, "a Photoshop block cut short");
    r.text("photo notes", blocks.subarray(at + 7, at + 7 + name));
    r.need(isZeros(blocks.subarray(at + 7 + name, sizeAt)) && isZeros(blocks.subarray(from + size, from + size + (size % 2))), "a Photoshop block with more in it");
    const data = blocks.subarray(from, from + size);
    r.need(!once.has(id), "a Photoshop block twice");
    once.add(id);
    if (id === NOTES) readIptc(r, data);
    else if (id === THUMBNAIL) { r.numbers(data.subarray(4, 20), size > 28 && data.readUInt32BE(0) === 1 && data.readUInt32BE(20) === size - 28 && data.readUInt32BE(24) === 0x180001, "a Photoshop block that is not read"); picture(data.subarray(28)); }
    else if (id === VERSION) readVersion(r, data);
    else if (id === GUIDES) r.numbers(data, size === 16 + 5 * data.readUInt32BE(12) && size <= 336, "a Photoshop block that is not read");
    else if (id === WEB_ADDRESS) r.text("photo notes", data);
    else if (id === ADDRESSES) r.need(size === 4 && isZeros(data), "a Photoshop block that is not read");
    else if (id === DESCRIPTION) readXmp(r, data);
    else if (id === PROFILE) readColourProfile(r, data);
    else r.numbers(data, PHOTOSHOP_SIZES[id] === size, "a Photoshop block that is not read");
    at = from + size + (size % 2);
  }
}

function readIptc(r: MediaReading, notes: Buffer): void {
  const versions = new Set<number>();
  let at = 0;
  while (at + 5 <= notes.length && notes[at] === 0x1c) {
    const record = notes[at + 1], set = notes[at + 2], size = notes.readUInt16BE(at + 3), value = notes.subarray(at + 5, at + 5 + size);
    r.need(value.length === size, "photo notes cut short");
    if (set === 0 && size === 2) r.numbers(value, !versions.has(record) && versions.add(record), "photo notes with more in them");
    else if (!(record === 1 && set === 90 && value.toString("latin1") === "\x1b%G")) r.text("photo notes", value);
    at += 5 + size;
  }
  r.need(isZeros(notes.subarray(at)), "photo notes with more in them");
}
