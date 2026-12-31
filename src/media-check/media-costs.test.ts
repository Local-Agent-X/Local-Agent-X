// What a file may cost, whatever is in it: no reader takes longer for each letter the
// more of them there are, and no part of a file is read twice. And what a picture may
// carry as numbers: no more than its format has a place for.
import { crc32, deflateSync } from "node:zlib";
import { describe, expect, it } from "vitest";
import { REAL_MEDIA } from "../tools/shared/real-media.test-helper.js";
import { IN_FRAGMENTS } from "./fragments.test-helper.js";
import { readMedia } from "./index.js";
import { box, inAvi, inGif, inJpeg, inMatroska, inMovie, inPng, inWebp, l32, pngPart, u16, u32 } from "./notes.test-helper.js";

const { png, jpg, mp4 } = REAL_MEDIA;
const cat = (...parts: Array<Buffer | string>): Buffer => Buffer.concat(parts.map((part) => (typeof part === "string" ? Buffer.from(part, "latin1") : part)));
const whole = async (bytes: Buffer): Promise<boolean> => (await readMedia(bytes)).whole;
const XMP = "http://ns.adobe.com/xap/1.0/\0", MANY = 1_000_000, SEGMENT = 65_000;
const timed = async (bytes: Buffer): Promise<number> => { const from = performance.now(); await readMedia(bytes); return performance.now() - from; };

/** Every place of words, holding `w`: whole where it fits, else as much as does. */
const PLACES: Array<[string, (w: Buffer) => Buffer]> = [
  ["a PNG's text", (w) => inPng("tEXt", cat("Comment\0", w))],
  ["a PNG's packed text", (w) => inPng("zTXt", cat("Comment\0\0", deflateSync(w)))],
  ["a PNG's description", (w) => inPng("iTXt", cat("XML:com.adobe.xmp\0\x01\0\0\0", deflateSync(w)))],
  ["a PNG's camera data", (w) => inPng("eXIf", cat("MM\0*", u32(8), u16(1), u16(0x010e), u16(2), u32(w.length), u32(26), u32(0), w))],
  ["a PNG's packed profile", (w) => inPng("iCCP", cat("name\0\0", deflateSync(w)))],
  ["a PNG's signed record", (w) => inPng("caBX", box("jumb", cat(box("jumd", cat(Buffer.alloc(16), Buffer.from([0]))), box("json", w))))],
  ["a JPEG's comment", (w) => inJpeg(0xfe, w.subarray(0, SEGMENT))],
  ["a JPEG's description", (w) => inJpeg(0xe1, cat(XMP, w.subarray(0, SEGMENT)))],
  ["a JPEG's notes", (w) => inJpeg(0xed, cat("Photoshop 3.0\0", "8BIM", u16(0x404), u16(0), u32(w.subarray(0, 32_000).length + 5), "\x1c\x02\x78", u16(w.subarray(0, 32_000).length), w.subarray(0, 32_000)))],
  ["a GIF's comment", (w) => inGif(w, 255)],
  ["a WebP's description", (w) => inWebp("XMP ", w)],
  ["an MP4's tag", (w) => inMovie("udta", box("\xa9cmt", cat(...Array.from({ length: Math.ceil(w.length / SEGMENT) }, (_, i) => { const some = w.subarray(i * SEGMENT, (i + 1) * SEGMENT); return cat(u16(some.length), u16(0), some); }))))],
  ["an MP4's free space", (w) => cat(mp4, box("free", w))],
  ["an MKV's codec", (w) => inMatroska("86", w.subarray(0, 16_000))],
  ["an AVI's comment", (w) => inAvi("INFO", cat("ICMT", l32(w.length), w, Buffer.alloc(w.length % 2)))],
];

describe("the time a reading takes", () => {
  // Every letter the readers cut off, split at or look for, and pairs of them.
  const units = ["\0", " ", "\n", "\t", "a", "<", ">", "&", "%", "\\", "=", "\xff", "\xef\xbb\xbf", "<!--", "-->", "<a", "&#", "&#x41", "%4", "%41", "\\u", "\\u0041", "<![CDATA[", "<?xpacket ", "aA0", "8BIM", "\0\0\x01", "\x1c\x02"];
  it.each(PLACES)("is short for a million of any letter in %s", async (_where, put) => {
    // Past what is read, and just within it.
    for (const unit of units) for (const [many, end] of [[MANY, ""], [500_000, "x"]] as const) {
      const took = await timed(put(cat(unit.repeat(Math.ceil(many / unit.length)), end)));
      expect(took, `${JSON.stringify(unit)} ${many}`).toBeLessThan(3_500);
    }
  }, 240_000);

  it("is short for one large frame listed over and over", async () => {
    const frame = Buffer.alloc(9_000_000, "\x01\xfe\x80\x10\xc3"), many = 5_000, table = (type: string, ...rest: Buffer[]): Buffer => box(type, cat(u32(0), ...rest));
    const lists = [table("stts", u32(1), u32(many), u32(1)), table("stsc", u32(1), u32(1), u32(1), u32(1)), table("stsz", u32(frame.length), u32(many)), table("stco", u32(many), Buffer.alloc(4 * many, u32(8)))];
    const entry = table("stsd", u32(1), box("mp4a", cat(Buffer.alloc(28))));
    const track = box("trak", cat(box("tkhd", Buffer.alloc(84)), box("mdia", cat(table("hdlr", u32(0), Buffer.from("vide"), Buffer.alloc(13)), box("minf", box("stbl", cat(entry, ...lists)))))));
    const video = cat(box("mdat", frame), box("moov", track));
    expect(video.length).toBeGreaterThan(9_000_000);
    expect((await readMedia(video)).whole).toBe(false);
    expect(await timed(video)).toBeLessThan(1_500);
  });

  it("is short for pixels in very many pieces, and very many frames", async () => {
    const empty = pngPart("IDAT", Buffer.alloc(0)), pieces = cat(png.subarray(0, 33), Buffer.concat(Array.from({ length: 190_000 }, () => empty)), png.subarray(33));
    expect(await timed(pieces)).toBeLessThan(3_500);
    const frame = (n: number): Buffer => cat(pngPart("fcTL", cat(u32(2 * n), u32(1), u32(1), Buffer.alloc(14))), pngPart("fdAT", cat(u32(2 * n + 1), deflateSync(Buffer.alloc(5)))));
    const end = png.length - 12, moving = cat(png.subarray(0, 33), pngPart("acTL", cat(u32(60_000), u32(0))), png.subarray(33, end), Buffer.concat(Array.from({ length: 60_000 }, (_, i) => frame(i))), png.subarray(end));
    expect(await timed(moving)).toBeLessThan(3_500);
  }, 60_000);

  it("ends when the call it belongs to must be judged", async () => {
    expect((await readMedia(png, performance.now() + 60_000)).whole).toBe(true);
    expect((await readMedia(png, performance.now() - 1)).whole).toBe(false);
  });
});

describe("the numbers a picture may carry", () => {
  const steps = (id: number): Buffer => cat(Buffer.from([id]), Buffer.alloc(64, 7));
  const codes = (counts: number[], values: number[]): Buffer => Buffer.from([0, ...counts, ...Array(16 - counts.length).fill(0), ...values]);
  /** The real one, one point large, with colours of its own. */
  const point = (own: number): Buffer => cat("GIF89a", Buffer.from([1, 0, 1, 0, 0, 0, 0]), Buffer.from([0x2c, 0, 0, 0, 0, 1, 0, 1, 0, 0x80 | own]), Buffer.alloc(3 * 2 ** (own + 1)), Buffer.from([2, 2, 0x44, 1, 0, 0x3b]));
  const palette = (kind: number, bits: number, colours: number): Buffer => {
    const head = cat("IHDR", u32(1), u32(1), Buffer.from([bits, kind, 0, 0, 0]));
    return cat(png.subarray(0, 8), u32(13), head, u32(crc32(head)), pngPart("PLTE", Buffer.alloc(3 * colours)), pngPart("IDAT", deflateSync(Buffer.alloc(1 + [1, 0, 3, 1][kind]))), pngPart("IEND", Buffer.alloc(0)));
  };
  it.each<[string, boolean, Buffer]>([
    ["a table of steps its picture has not", true, inJpeg(0xdb, steps(3))],
    ["a table of steps given twice", false, inJpeg(0xdb, cat(steps(3), steps(3)))],
    ["a table of codes", true, inJpeg(0xc4, codes([0, 2], [1, 2]))],
    ["more codes than there is room for", false, inJpeg(0xc4, codes([3], [1, 2, 3]))],
    ["two codes for one value", false, inJpeg(0xc4, codes([0, 2], [1, 1]))],
    ["very many tables of codes", false, inJpeg(0xc4, Buffer.concat(Array.from({ length: 65 }, () => codes([0, 2], [1, 2]))))],
    ["its first segment twice", false, (() => { const jfif = cat("JFIF\0", Buffer.from([1, 1, 0, 0, 1, 0, 1, 0, 0])); return inJpeg(0xe0, jfif, inJpeg(0xe0, jfif)); })()],
    ["a point with four colours", true, point(1)],
    ["a point with two hundred and fifty-six", false, point(7)],
    ["a point with two hundred and fifty-five bytes", false, cat(point(1).subarray(0, -5), Buffer.from([255]), Buffer.alloc(255, 0x91), Buffer.from([0, 0x3b]))],
    ["sixteen colours of four bits", true, palette(3, 4, 16)],
    ["more colours than its bits can name", false, palette(3, 4, 17)],
    ["colours in a grey picture", false, palette(0, 8, 2)],
    ["more moving frames than it has", false, inPng("acTL", cat(u32(3), u32(0)))],
  ])("%s: %s", async (_what, runs, bytes) => { expect(await whole(bytes)).toBe(runs); });
});

describe("what everyday programs add", () => {
  const profile = (tag: Buffer): Buffer => { const icc = cat(Buffer.alloc(36), "acsp", Buffer.alloc(88), u32(1), "test", u32(144), u32(tag.length), tag); u32(icc.length).copy(icc, 0); return inPng("iCCP", cat("name\0\0", deflateSync(icc))); };
  const block = (id: number, data: Buffer): Buffer => cat("8BIM", u16(id), u16(0), u32(data.length), data, Buffer.alloc(data.length % 2));
  const photoshop = (...blocks: Buffer[]): Buffer => inJpeg(0xed, cat("Photoshop 3.0\0", ...blocks));
  const small = (picture: Buffer): Buffer => block(0x40c, cat(u32(1), u32(16), u32(16), u32(48), u32(768), u32(picture.length), u16(24), u16(1), picture));
  const wide = (words: string): Buffer => cat(u32(words.length), Buffer.from(words, "utf16le").swap16());
  const camera = (value: Buffer): Buffer => inJpeg(0xe1, cat("Exif\0\0MM\0*", u32(8), u16(1), u16(0xa302), u16(7), u32(value.length), u32(26), u32(0), value));
  const curves = (count: number, data: Buffer = Buffer.alloc(count * 6, 1)): Buffer => cat("vcgt", u32(0), u32(0), u16(3), u16(count), u16(2), data);
  const ducky = (...parts: Buffer[]): Buffer => inJpeg(0xec, cat("Ducky", ...parts, u16(0)));
  const label = (kind: string, name: string): Buffer => box("jumd", cat(kind, Buffer.alloc(12), Buffer.from([3]), name, Buffer.from([0])));
  const record = (...values: Buffer[]): Buffer => inPng("caBX", box("jumb", cat(label("c2pa", "c2pa"), ...values.map((value) => box("jumb", cat(label("cbor", "c2pa.note"), box("cbor", value)))))));
  const noise = (length: number): Buffer => Buffer.from(Array.from({ length }, (_, i) => (i * 151 + (i >> 8) * 37) & 0xff));
  const bytes = (data: Buffer): Buffer => cat(Buffer.from([0x59]), u16(data.length), data);
  it.each<[string, boolean, Buffer]>([
    ["a screen's curves", true, profile(curves(256))],
    ["a screen's curves by numbers", true, profile(cat("vcgt", u32(0), u32(1), Buffer.alloc(36, 1)))],
    ["more curves than a screen has", false, profile(curves(2_000))],
    ["writing in a screen's curves", false, profile(curves(16, cat("a private sentence, as it stands, nothing more", Buffer.alloc(50))))],
    ["a screen's own numbers", true, profile(cat("ndin", u32(0), Buffer.alloc(54, 1)))],
    ["more of a screen's numbers than there are", false, profile(cat("ndin", u32(0), Buffer.alloc(4_000, 1)))],
    ["a screen's maker", true, profile(cat("mmod", u32(0), Buffer.alloc(32, 1)))],
    ["Photoshop's small picture", true, photoshop(small(jpg))],
    ["Photoshop's small picture with more after it", false, photoshop(small(cat(jpg, "and more")))],
    ["Photoshop's version", true, photoshop(block(0x421, cat(u32(1), Buffer.from([1]), wide("Adobe Photoshop"), wide("Adobe Photoshop CC"), u32(1))))],
    ["a Photoshop block twice", false, photoshop(block(0x40d, u32(30)), block(0x40d, u32(30)))],
    ["how the colours lie on a sensor", true, camera(Buffer.from([0, 2, 0, 2, 0, 1, 1, 2]))],
    ["what is no sensor's colour", false, camera(Buffer.from([0, 2, 0, 2, 80, 1, 1, 2]))],
    ["an older program's quality and comment", true, ducky(u16(1), u16(4), u32(60), u16(2), cat(u16(4 + 14), wide("harbour")))],
    ["an older program's segment with more in it", false, inJpeg(0xec, cat("Ducky", u16(0), "more"))],
    ["a signed record", true, record(cat(Buffer.from([0xa1, 0x64]), "hash", bytes(noise(300))))],
    ["a signed record with writing in its bytes", false, record(bytes(Buffer.from("a private sentence, as it stands, nothing more")))],
    ["a signed record with very many bytes", false, record(bytes(noise(30_000)), bytes(noise(30_000)))],
    ["a signed record with more after a value", false, record(Buffer.from([0x01, 0x02]))],
  ])("%s: %s", async (_what, runs, picture) => { expect(await whole(picture)).toBe(runs); });

  it("are words where they are words", async () => {
    const found = async (picture: Buffer): Promise<string> => (await readMedia(picture)).words.join("\n");
    const der = cat(Buffer.from([0x30, 23, 0x0c, 7]), "harbour", Buffer.from([0x04, 12, 0x30, 10, 0x86, 8]), "a letter");
    expect(await found(photoshop(block(0x421, cat(u32(1), Buffer.from([1]), wide("harbour"), wide(""), u32(1)))))).toContain("harbour");
    expect(await found(ducky(u16(2), u16(18), wide("harbour")))).toContain("harbour");
    expect(await found(record(cat(Buffer.from([0x67]), "harbour")))).toContain("harbour");
    for (const put of [bytes(der), cat(Buffer.from([0x78, 36]), der.toString("base64"))]) if (put[0] === 0x59) for (const word of ["harbour", "a letter"]) expect(await found(record(put))).toContain(word);
    expect(await found(inMovie("udta", box("loci", cat(u32(0), u16(0x15c7), "harbour\0", Buffer.alloc(13), "earth\0", "\0"))))).toContain("harbour");
  });

  it("are a video in fragments, each frame where its fragment says", async () => {
    const real = IN_FRAGMENTS;
    expect(await whole(real)).toBe(true);
    for (const [name, at, to] of [["trun", 8, 200], ["trun", 16, 9], ["tfhd", 4, 9], ["sidx", 24, 0x7fffffff], ["tfra", 8, 1], ["tfra", 28, 9]] as const) {
      const other = Buffer.from(real), from = other.indexOf(name) + 4;
      expect(from, name).toBeGreaterThan(4);
      other.writeUInt32BE(to, from + at);
      expect(await whole(other), `${name} ${at}`).toBe(false);
    }
  });
});
