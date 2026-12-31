/** A JPEG from end to end (reading.ts), and what may follow it in the same file. */
import { readColourProfile, readExif, readPhotoshop, readXmp } from "./picture-notes.js";
import { isZeros, wideText, type MediaReading } from "./reading.js";

const FRAMES = new Set([0xc0, 0xc1, 0xc2]);
const EXIF = "Exif\0\0", XMP = "http://ns.adobe.com/xap/1.0/\0", MORE_XMP = "http://ns.adobe.com/xmp/extension/\0", ICC = "ICC_PROFILE\0", MPF = "MPF\0", PHOTOSHOP = "Photoshop 3.0\0";
const opens = (data: Buffer, name: string): boolean => data.toString("latin1", 0, name.length) === name;

/** Where coded data ends: at the next marker that is not one of its own. */
function afterScan(bytes: Buffer, from: number): number {
  for (let at = bytes.indexOf(0xff, from); at >= 0; at = bytes.indexOf(0xff, at + 1)) {
    const next = bytes[at + 1];
    if (next !== 0 && next !== 0xff && !(next >= 0xd0 && next <= 0xd7)) return at;
  }
  return bytes.length;
}

/** One frame's size: `blocks` of 8 by 8 points over all its colours. */
function frameOf(r: MediaReading, data: Buffer): { blocks: number; colours: number } {
  r.numbers(data, true, "a frame");
  const high = data.readUInt16BE(1), wide = data.readUInt16BE(3), colours = data[5];
  r.need(data[0] === 8 && high > 0 && wide > 0 && [1, 3, 4].includes(colours) && data.length === 6 + 3 * colours, "a frame that is none");
  const shares = Array.from({ length: colours }, (_, i) => [data[7 + 3 * i] >> 4, data[7 + 3 * i] & 15]);
  r.need(shares.every(([h, v]) => h >= 1 && h <= 4 && v >= 1 && v <= 4), "a frame that is none");
  const most = Math.max(...shares.map(([h]) => h)) * Math.max(...shares.map(([, v]) => v));
  return { colours, blocks: shares.reduce((sum, [h, v]) => sum + Math.ceil((high * wide * h * v) / (64 * most)), 0) };
}

/** Tables of steps: a picture has four at most, each given once. Tables of codes:
 *  eight, which a picture that comes in passes may give anew for each. */
const MOST_CODES = 64;

function tables(r: MediaReading, marker: number, data: Buffer, given: Map<string, number>): void {
  let at = 0;
  r.numbers(data, true, "a table");
  const count = (name: string, most: number): void => { const now = (given.get(name) ?? 0) + 1; given.set(name, now); r.need(now <= most, "more tables than a picture has"); };
  while (at < data.length) {
    r.part();
    r.need(data[at] >> 4 <= 1 && (data[at] & 15) <= 3, "a table that is none");
    if (marker === 0xdb) { count(`steps ${data[at] & 15}`, 1); at += data[at] >> 4 ? 129 : 65; continue; }
    const counts = data.subarray(at + 1, at + 17), many = counts.reduce((sum, one) => sum + one, 0), values = data.subarray(at + 17, at + 17 + many);
    count("codes", MOST_CODES);
    // No more codes than their lengths leave room for, and each for a value of its own.
    r.need(counts.length === 16 && counts.reduce((sum, one, i) => sum + one * 2 ** (15 - i), 0) <= 65536 && new Set(values).size === many, "a table that is none");
    at += 17 + many;
  }
  r.need(at === data.length, "a table that is none");
}

/** The notes of an older program: a quality, a comment and a line of rights. */
function readDucky(r: MediaReading, data: Buffer): void {
  let at = 5;
  for (let kind = data.readUInt16BE(at); kind !== 0; kind = data.readUInt16BE(at)) {
    const size = data.readUInt16BE(at + 2), value = data.subarray(at + 4, at + 4 + size);
    if (kind === 1) r.numbers(value, true, "a quality");
    r.need(kind <= 3 && value.length === size && (kind === 1 ? size === 4 : size >= 4 && size === 4 + 2 * value.readUInt32BE(0)), "a segment that is not read");
    if (kind > 1) r.text("comment", wideText(value.subarray(4), true));
    at += 4 + size;
  }
  r.need(at + 2 === data.length, "a segment that is not read");
}

/** Notes that come in several segments, put together before they are read. */
class Pieces {
  private readonly icc: Array<{ no: number; of: number; data: Buffer }> = [];
  private readonly more = new Map<string, { size: number; pieces: Array<{ from: number; data: Buffer }> }>();
  private readonly photoshop: Buffer[] = [];
  private readonly given = new Set<number>();
  constructor(private readonly r: MediaReading) {}

  segment(marker: number, data: Buffer): void {
    const r: MediaReading = this.r;
    if ([0xe0, 0xec, 0xee].includes(marker)) { r.need(!this.given.has(marker), "a segment twice"); this.given.add(marker); }
    if (marker === 0xe0) r.numbers(data.subarray(5), opens(data, "JFIF\0") && data.length === 14 && data[12] * data[13] === 0, "a first segment that is not read");
    else if (marker === 0xe1 && opens(data, EXIF)) r.later(() => readExif(r, data.subarray(EXIF.length), (small) => r.later(() => readJpeg(r, small))));
    else if (marker === 0xe1 && opens(data, XMP)) readXmp(r, data.subarray(XMP.length));
    else if (marker === 0xe1 && opens(data, MORE_XMP)) {
      const at = MORE_XMP.length, id = data.toString("latin1", at, at + 32), size = data.readUInt32BE(at + 32), one = this.more.get(id) ?? { size, pieces: [] };
      r.numbers(data.subarray(at, at + 32), true, "a name", true);
      this.more.set(id, one);
      r.need(/^[0-9A-Fa-f]{32}$/.test(id) && one.size === size, "a long description that does not hold together");
      one.pieces.push({ from: data.readUInt32BE(at + 36), data: data.subarray(at + 40) });
    } else if (marker === 0xe2 && opens(data, ICC)) this.icc.push({ no: data[12], of: data[13], data: data.subarray(14) });
    else if (marker === 0xe2 && opens(data, MPF)) r.later(() => readExif(r, data.subarray(MPF.length), () => r.need(false, "a small picture in a list of pictures")));
    else if (marker === 0xed && opens(data, PHOTOSHOP)) this.photoshop.push(data.subarray(PHOTOSHOP.length));
    else if (marker === 0xec && opens(data, "Ducky")) readDucky(r, data);
    else if (marker === 0xee) r.numbers(data.subarray(5), opens(data, "Adobe") && data.length === 12, "a segment that is not read");
    else if (marker === 0xfe) r.text("comment", data);
    else r.need(false, "a segment that is not read");
  }

  together(): void {
    const r: MediaReading = this.r, icc = this.icc;
    if (icc.length > 0) {
      icc.sort((a, b) => a.no - b.no);
      const whole = r.joined(icc.map(({ data }) => data));
      r.need(icc.every(({ no, of }, i) => no === i + 1 && of === icc.length), "a colour profile that does not hold together");
      readColourProfile(r, whole);
    }
    for (const { size, pieces } of this.more.values()) {
      let at = 0;
      pieces.sort((a, b) => a.from - b.from);
      readXmp(r, r.joined(pieces.map(({ data }) => data)));
      for (const { from, data } of pieces) { r.need(from === at, "a long description that does not hold together"); at += data.length; }
      r.need(at === size, "a long description that does not hold together");
    }
    if (this.photoshop.length > 0) readPhotoshop(r, r.joined(this.photoshop), (small) => r.later(() => readJpeg(r, small)));
  }
}

/** `after`: reads what follows the picture, when it is more than padding. */
export function readJpeg(r: MediaReading, bytes: Buffer, after?: (rest: Buffer) => void): void {
  const pieces = new Pieces(r), given = new Map<string, number>();
  let frame: { blocks: number; colours: number } | null = null, coded = 0, at = 2;
  r.need(bytes[0] === 0xff && bytes[1] === 0xd8, "a picture that is none");
  for (;;) {
    r.part();
    r.need(at + 1 < bytes.length && bytes[at] === 0xff, "a picture without an end");
    const marker = bytes[at + 1];
    if (marker === 0xff) { at++; continue; }
    if (marker === 0xd9) break;
    const end = at + 2 + bytes.readUInt16BE(at + 2), data = bytes.subarray(at + 4, end);
    r.need(end <= bytes.length && end >= at + 4, "a segment past the end");
    at = end;
    if (marker >= 0xe0) pieces.segment(marker, data);
    else if (FRAMES.has(marker)) { r.need(!frame, "two frames"); frame = frameOf(r, data); }
    else if (marker === 0xdb || marker === 0xc4) tables(r, marker, data, given);
    else if (marker === 0xda) {
      r.numbers(data, true, "a scan");
      r.need(frame && data[0] >= 1 && data[0] <= frame.colours && data.length === 4 + 2 * data[0], "a scan that is none");
      at = afterScan(bytes, end);
      coded += at - end;
      r.coded(bytes.subarray(end, at));
    } else { r.numbers(data, marker === 0xdd && data.length === 2 && !given.has("pauses"), "a segment that is not read"); given.set("pauses", 1); }
  }
  // At least a bit for each block, and no more than a block can come to.
  r.need(frame && coded * 8 >= frame.blocks && coded <= 1024 + frame.blocks * 256, "a picture without its pixels");
  pieces.together();
  const rest = bytes.subarray(at + 2);
  if (isZeros(rest) || /^[\r\n]{1,2}$/.test(rest.toString("latin1", 0, 3))) return;
  r.need(after, "data after the picture");
  after(rest);
}
