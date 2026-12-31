/** A GIF, a WebP and a BMP from end to end (reading.ts). */
import { readColourProfile, readExif, readXmp } from "./picture-notes.js";
import { readJpeg } from "./jpeg.js";
import { isZeros, type MediaReading } from "./reading.js";

const nameAt = (bytes: Buffer, at: number): string => bytes.toString("latin1", at, at + 4);
/** More than any coder makes of so many points. */
const mostFor = (points: number): number => 1024 + points * 4;

/** The same for a GIF, whose codes have twelve bits at most. */
const mostForGif = (points: number): number => 16 + points * 2;

/** A GIF's description lies there as it is, with this ladder after it, which a
 *  reader of pieces climbs down: 1, 255, 254 ... 0. */
const XMP_LADDER = Buffer.from([1, ...Array.from({ length: 256 }, (_, i) => 255 - i)]);

export function readGif(r: MediaReading, bytes: Buffer): void {
  const palette = (flags: number): number => (flags & 0x80 ? 3 * 2 ** ((flags & 7) + 1) : 0);
  const wide = bytes.readUInt16LE(6), high = bytes.readUInt16LE(8), profile: Buffer[] = [];
  let pictures = 0, at = 13 + palette(bytes[10]);
  /** The pieces that start at `at`, joined; and past them. */
  const pieces = (): Buffer => {
    const all: Buffer[] = [];
    for (; bytes[at] > 0; at += 1 + bytes[at]) { r.part(); all.push(bytes.subarray(at + 1, at + 1 + bytes[at])); }
    r.need(at < bytes.length, "a picture without an end");
    at++;
    return r.joined(all);
  };
  r.numbers(bytes.subarray(6, at), at < bytes.length, "a picture without an end");
  r.need(/^GIF8[79]a/.test(bytes.toString("latin1", 0, 6)), "a picture that is none");
  while (bytes[at] !== 0x3b) {
    r.part();
    const mark = bytes[at], kind = bytes[at + 1];
    if (mark === 0x2c) {
      const w = bytes.readUInt16LE(at + 5), h = bytes.readUInt16LE(at + 7);
      r.need(w > 0 && h > 0 && bytes.readUInt16LE(at + 1) + w <= wide && bytes.readUInt16LE(at + 3) + h <= high, "a frame past the edge");
      const own = palette(bytes[at + 9]);
      r.numbers(bytes.subarray(at + 1, at + 10 + own), true, "a frame");
      // Colours of its own, and no more than it has points for.
      r.need(own <= 3 * Math.max(4, 4 * w * h), "a palette that is none");
      at += 10 + own;
      r.need(bytes[at] >= 2 && bytes[at] <= 8, "a frame that is none");
      at++;
      const data = pieces();
      r.need(data.length > 0 && data.length <= mostForGif(w * h), "a frame that is none");
      r.coded(data);
      pictures++;
      continue;
    }
    r.need(mark === 0x21, "a part that is not read");
    at += 2;
    if (kind === 0xf9) { const data = pieces(); r.numbers(data, data.length === 4, "a part that is not read"); }
    else if (kind === 0xfe) r.text("comment", pieces());
    else {
      const name = bytes.toString("latin1", at + 1, at + 12);
      r.need(kind === 0xff && bytes[at] === 11, "a part that is not read");
      at += 12;
      if (name === "XMP DataXMP") {
        const end = bytes.indexOf(XMP_LADDER, at);
        r.need(end >= 0, "a description without an end");
        readXmp(r, bytes.subarray(at, end));
        at = end + XMP_LADDER.length;
        r.need(bytes[at++] === 0, "a description without an end");
      } else if (name === "ICCRGBG1012") profile.push(pieces());
      else { const data = pieces(); r.numbers(data, ["NETSCAPE2.0", "ANIMEXTS1.0"].includes(name) && [3, 8].includes(data.length), "a part that is not read"); }
    }
  }
  r.need(pictures > 0 && isZeros(bytes.subarray(at + 1)), "data after the picture");
  if (profile.length > 0) readColourProfile(r, r.joined(profile));
}

/** The one still picture of a WebP, or of one of its frames. */
function readWebpPixels(r: MediaReading, type: string, data: Buffer): void {
  const lossless = type === "VP8L";
  r.need(lossless ? data[0] === 0x2f && data.length > 5 : data.length > 10 && (data[0] & 1) === 0 && data.readUIntBE(3, 3) === 0x9d012a, "a picture that is none");
  const size = lossless ? data.readUInt32LE(1) : data.readUInt32LE(6);
  r.need(data.length <= mostFor(((size & 0x3fff) + 1) * (((size >>> (lossless ? 14 : 16)) & 0x3fff) + 1)), "a picture that is none");
  r.coded(data);
}

export function readWebp(r: MediaReading, bytes: Buffer): void {
  const once = new Set<string>();
  let pictures = 0;
  const parts = (from: number, to: number, inFrame: boolean): void => {
    let at = from, own = 0;
    while (at < to) {
      r.part();
      const type = nameAt(bytes, at), size = bytes.readUInt32LE(at + 4), data = bytes.subarray(at + 8, at + 8 + size), end = at + 8 + size + (size % 2);
      r.need(end <= to && (size % 2 === 0 || bytes[end - 1] === 0), "a part past the end");
      const start = at + 8;
      if (type === "VP8 " || type === "VP8L") { r.need(++own === 1, "two pictures"); pictures++; readWebpPixels(r, type, data); }
      else if (type === "ALPH") { r.need(own === 0 && !once.has(`ALPH${from}`), "a part out of place"); once.add(`ALPH${from}`); r.coded(data); }
      else {
        r.need(!inFrame, "a part that is not read");
        if (type === "ANMF") { r.numbers(data.subarray(0, 16), size >= 16, "a frame that is none"); r.later(() => parts(start + 16, start + size, true)); }
        else {
          r.need(!once.has(type), "a part twice");
          once.add(type);
          if (type === "ICCP") readColourProfile(r, data);
          else if (type === "XMP ") readXmp(r, data);
          else if (type === "EXIF") readExif(r, nameAt(data, 0) === "Exif" ? data.subarray(6) : data, (small) => r.later(() => readJpeg(r, small)));
          else r.numbers(data, (type === "VP8X" && size === 10) || (type === "ANIM" && size === 6), "a part that is not read");
        }
      }
      at = end;
    }
    r.need(at === to && (!inFrame || own === 1), "a frame without a picture");
  };
  r.need(bytes.readUInt32LE(4) + 8 === bytes.length, "data after the picture");
  parts(12, bytes.length, false);
  r.last(() => r.need(pictures > 0, "a picture without its pixels"));
}

export function readBitmap(r: MediaReading, bytes: Buffer): void {
  const from = bytes.readUInt32LE(10), header = bytes.readUInt32LE(14);
  r.need([40, 108, 124].includes(header) && bytes.length > 14 + header, "a header that is not read");
  const wide = bytes.readInt32LE(18), high = Math.abs(bytes.readInt32LE(22)), bits = bytes.readUInt16LE(28), packing = bytes.readUInt32LE(30), said = bytes.readUInt32LE(46);
  r.numbers(bytes.subarray(6, Math.min(from, bytes.length)), true, "a header");
  r.need(wide > 0 && high > 0 && [1, 4, 8, 16, 24, 32].includes(bits) && [0, 3].includes(packing), "pixels that are not read");
  const colours = bits <= 8 ? said || 2 ** bits : 0, masks = packing === 3 && header === 40 ? 12 : 0, start = 14 + header + masks + 4 * colours;
  r.need(colours <= 256 && from >= start && isZeros(bytes.subarray(start, from)), "data before the pixels");
  // The longer headers name a colour space; the standard ones leave the rest empty.
  if (header > 40) {
    const [space, intent] = [bytes.readUInt32LE(70), header === 124 ? bytes.readUInt32LE(122) : 0];
    r.need([0x73524742, 0x57696e20].includes(space) && isZeros(bytes.subarray(74, 122)) && intent <= 8 && isZeros(bytes.subarray(126, 14 + header)), "a header that is not read");
  }
  const used = Math.ceil((wide * bits) / 8), row = Math.floor((wide * bits + 31) / 32) * 4, end = from + row * high;
  r.need(end <= bytes.length && isZeros(bytes.subarray(end)), "data after the pixels");
  if (row > used) for (let line = 0; line < high; line++) { if (line % 256 === 0) r.part(); r.need(isZeros(bytes.subarray(from + line * row + used, from + (line + 1) * row)), "data between the pixels"); }
}
