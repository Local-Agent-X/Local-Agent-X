// Each byte of a picture or video is its pixels or frames, its format's structure,
// or words that are handed over; anything else and the file is not whole.
import { afterEach, describe, expect, it, vi } from "vitest";
import { crc32, deflateRawSync, deflateSync, gzipSync } from "node:zlib";
import { REAL_MEDIA } from "../tools/shared/real-media.test-helper.js";
import { readMedia } from "./index.js";
import { box, inAvi, inGif, inJpeg, inMatroska, inMovie, inMp4, inPng, inWebp, l32, pngPart, riffPart, sized, u16, u32 } from "./notes.test-helper.js";
import { MEDIA_BUDGET, MediaReading } from "./reading.js";

const { png, jpg, gif, webp, bmp, mp4, mov, webm, mkv, avi } = REAL_MEDIA;
const cat = (...parts: Array<Buffer | string>): Buffer => Buffer.concat(parts.map((part) => (typeof part === "string" ? Buffer.from(part, "latin1") : part)));
const PACKED = deflateSync("a private sentence nobody unpacks"), BASE64 = Buffer.from("a private sentence, long enough to be worth packing into letters like these").toString("base64");
const XMP = "http://ns.adobe.com/xap/1.0/\0", PACKET = ['<?xpacket begin="\xef\xbb\xbf" id="W5M0MpCehiHzreSzNTczkc9d"?>', '<?xpacket end="w"?>'];
const patched = (bytes: Buffer, at: number, to: Buffer): Buffer => { const out = Buffer.from(bytes); to.copy(out, at); return out; };
/** A tag of camera data: its number, its type, how many, and its value. */
const camera = (...tags: Array<[number, number, number, Buffer]>): Buffer => {
  let at = 14 + 12 * tags.length;
  const rows = [], values = [];
  for (const [tag, type, many, value] of tags) {
    const short = value.length <= 4;
    rows.push(u16(tag), u16(type), u32(many), short ? cat(value, Buffer.alloc(4 - value.length)) : u32(at));
    if (!short) { values.push(value); at += value.length; }
  }
  return cat("MM\0*", u32(8), u16(tags.length), ...rows, u32(0), ...values);
};
const exif = (...tags: Array<[number, number, number, Buffer]>): Buffer => inJpeg(0xe1, cat("Exif\0\0", camera(...tags)));
const profile = (tag: Buffer): Buffer => {
  const icc = cat(Buffer.alloc(36), "acsp", Buffer.alloc(88), u32(1), "test", u32(144), u32(tag.length), tag);
  return patched(icc, 0, u32(icc.length));
};
const whole = async (bytes: Buffer): Promise<boolean> => (await readMedia(bytes)).whole;

afterEach(() => { vi.restoreAllMocks(); });

describe("is whole", () => {
  it.each(Object.entries(REAL_MEDIA))("a real %s", async (_ext, bytes) => { expect(await whole(bytes)).toBe(true); });

  it.each<[string, Buffer]>([
    ["a JPEG with a description in its usual wrapper", inJpeg(0xe1, cat(XMP, PACKET[0], '<x:xmpmeta xmp:Rating="4" xmpMM:DocumentID="xmp.did:5a3f2c1e-8b7d-4e6f-9a0b-1c2d3e4f5a6b"/>', " ".repeat(2000), PACKET[1]))],
    ["a JPEG rated in Windows, with room for more", exif([0x4746, 3, 1, u16(4)], [0x4749, 3, 1, u16(75)], [0xea1c, 7, 2060, Buffer.alloc(2060)])],
    ["a JPEG with zeros after its end", cat(jpg, Buffer.alloc(512))],
    ["a JPEG with a line's end after its end", cat(jpg, "\r\n")],
    ["a JPEG with a second one after it", cat(jpg, jpg)],
    ["a JPEG with the moment around it", cat(jpg, mp4)],
    ["a JPEG with Photoshop's notes", inJpeg(0xed, cat("Photoshop 3.0\0", "8BIM", u16(0x404), u16(0), u32(12), "\x1c\x02\x78\0\x07harbour", "8BIM", u16(0x425), u16(0), u32(16), Buffer.alloc(16, 7)))],
    ["a PNG with numbers of other programs", inPng("caNv", Buffer.alloc(16, 1), inPng("vpAg", Buffer.alloc(9, 1), inPng("orNT", Buffer.from([1]), inPng("sTER", Buffer.from([1])))))],
    ["a PNG with a profile", inPng("iCCP", cat("name\0\0", deflateSync(profile(cat("text", u32(0), "made here\0")))))],
    ["an MP4 with zeros at its end", cat(mp4, Buffer.alloc(8))],
    ["an MP4 with four zeros at its end", cat(mp4, Buffer.alloc(4))],
    ["an MP4 with room in it", inMp4("free", Buffer.alloc(64))],
    ["an AVI with zeros at its end", cat(avi, Buffer.alloc(64))],
  ])("%s", async (_what, bytes) => { expect(await whole(bytes)).toBe(true); });
});

/** The real PNG, saying it is of another size. */
const ofSize = (wide: number, high: number): Buffer => { const body = cat("IHDR", u32(wide), u32(high), png.subarray(24, 29)); return cat(png.subarray(0, 12), body, u32(crc32(body)), png.subarray(33)); };

describe("is not whole", () => {
  const long = (piece: string): Buffer => inJpeg(0xe1, cat("http://ns.adobe.com/xmp/extension/\0", "A".repeat(32), u32(500), u32(0), piece));
  const rect = Buffer.from(jpg.subarray(0)), frameAt = jpg.indexOf("ffc0", 0, "hex");
  const url = mp4.indexOf("url "), mdat = mp4.indexOf("mdat");
  it.each<[string, Buffer]>([
    // Packed where nothing unpacks it.
    ["a second packed text", inPng("zTXt", cat("Comment\0\0", deflateSync("one"), PACKED))],
    ["a text that says it is not packed, and is", inPng("iTXt", cat("Comment\0\0\0en\0\0", PACKED))],
    ["a text packed in a way there is not", inPng("iTXt", cat("Comment\0\x02\0en\0\0", PACKED))],
    ["packed data in a plain text", inPng("tEXt", cat("Comment\0", deflateRawSync("a private sentence nobody unpacks")))],
    ["a JPEG's segment of a program's own", inJpeg(0xef, PACKED)],
    ["a box of a program's own", inMp4("uuid", cat(Buffer.alloc(16, 1), PACKED))],
    ["free space with something in it", inMp4("free", PACKED)],
    ["an AVI's free space with something in it", sized(cat(avi, riffPart("JUNK", PACKED)))],
    ["an MKV's free space with something in it", inMatroska("ec", PACKED)],
    ["a gap before a bitmap's pixels", (() => { const from = bmp.readUInt32LE(10); return patched(cat(bmp.subarray(0, from), PACKED, bmp.subarray(from)), 10, l32(from + PACKED.length)); })()],
    ["a part it does not have in a WebP's frame", sized(cat(webp.subarray(0, 12), riffPart("ANMF", cat(Buffer.alloc(16), webp.subarray(12), riffPart("zzzz", PACKED)))))],
    ["pixels in two places", (() => { const end = png.length - 12; return cat(png.subarray(0, end), pngPart("tIME", Buffer.alloc(7)), pngPart("IDAT", PACKED), png.subarray(end)); })()],
    ["pixels in two halves with a part between", (() => { const size = png.readUInt32BE(33), pixels = png.subarray(41, 41 + size); return cat(png.subarray(0, 33), pngPart("IDAT", pixels.subarray(0, 20)), pngPart("tIME", Buffer.alloc(7)), pngPart("IDAT", pixels.subarray(20)), pngPart("IEND", Buffer.alloc(0))); })()],
    ["fewer pixels than it says", ofSize(24, 17)],
    ["a description in one of a WebP's frames", sized(cat(webp.subarray(0, 12), riffPart("ANMF", cat(Buffer.alloc(16), webp.subarray(12), riffPart("XMP ", Buffer.from("<x>words</x>"))))))],
    ["a JPEG far larger than its data", patched(jpg, frameAt + 5, cat(u16(60_000), u16(60_000)))],
    ["camera data no standard names", exif([0x9999, 3, 1, u16(7)])],
    ["a note among the frames that is not read", patched(mp4, mdat + 9, Buffer.from([4]))],
    ["a unit among the frames that is not read", patched(mp4, mdat + 12 + mp4.readUInt32BE(mdat + 4), Buffer.from([12]))],
    ["more pixels after the pixels", (() => { const end = png.length - 12; return cat(png.subarray(0, end), pngPart("IDAT", PACKED), png.subarray(end)); })()],
    ["a frame where nothing moves", (() => { const end = png.length - 12; return cat(png.subarray(0, end), pngPart("fdAT", cat(u32(0), PACKED)), png.subarray(end)); })()],
    ["a PNG's pixels that are none", cat(png.subarray(0, 33), pngPart("IDAT", Buffer.from("no pixels here")), pngPart("IEND", Buffer.alloc(0)))],
    ["a part that does not add up", patched(png, 29, Buffer.from([1, 2, 3, 4]))],
    ["parts of other programs that hold what they like", inPng("prVW", Buffer.from("anything"))],
    ["a signed record of who made it", inPng("caBX", Buffer.from("jumb c2pa"))],
    // Letters that carry other bytes.
    ["base64 in a PNG's text", inPng("tEXt", cat("Comment\0", BASE64))],
    ["base64 in a packed text, in lines", inPng("zTXt", cat("Comment\0\0", deflateSync((BASE64 + BASE64 + BASE64).replace(/(.{48})/g, "$1\n"))))],
    ["base64 in an MP4's tag", inMovie("udta", box("\xa9cmt", cat(u16(BASE64.length), u16(0), BASE64)))],
    ["base64 in a profile's text", inPng("iCCP", cat("name\0\0", deflateSync(profile(cat("text", u32(0), BASE64)))))],
    ["data in a profile", inPng("iCCP", cat("name\0\0", deflateSync(profile(cat("data", u32(0), PACKED)))))],
    ["a profile with something between its parts", inPng("iCCP", cat("name\0\0", deflateSync(patched(cat(profile(cat("text", u32(0), "made here\0")), PACKED), 0, u32(154 + PACKED.length))))) ],
    // What a camera keeps to itself.
    ["a camera's own block", exif([0x927c, 7, PACKED.length, PACKED])],
    ["camera data in the padding", exif([0xea1c, 7, PACKED.length, PACKED])],
    ["camera data between its values", inJpeg(0xe1, cat("Exif\0\0", camera([0x10f, 2, 4, Buffer.from("cam\0")]), PACKED))],
    ["a long description that is not all there", long("<x>piece</x>")],
    ["Photoshop's blocks of another kind", inJpeg(0xed, cat("Photoshop 3.0\0", "8BIM", u16(0x40c), u16(0), u32(4), "abcd"))],
    ["a phone's trailer", cat(jpg, "\0\0\x01\x0a\x0e\0\0\0Image_UTC_Data1700000000000SEFH", l32(107), l32(1), "\0\0\x01\x0a", l32(35), l32(35), l32(24), "SEFT")],
    // Not what it says it is.
    ["a JPEG without an end", jpg.subarray(0, jpg.length - 2)],
    ["a JPEG of a frame and a letter", cat(patched(rect, frameAt + 5, cat(u16(8), u16(8))).subarray(0, jpg.indexOf("ffda", 0, "hex")), Buffer.from("ffda000c03010002110311003f00", "hex"), "Dear Sir, this is a letter and no picture at all, however it is called.", Buffer.from("ffd9", "hex"))],
    ["a page in the place of frames", patched(mp4, mdat + 4, Buffer.from("<html><body>a page of words where the frames are"))],
    ["frame data no track points at", cat(mp4, box("mdat", Buffer.from("anything at all")))],
    ["a movie with nothing in it", cat(mp4.subarray(0, mdat - 4), box("mdat", Buffer.from("#EXTM3U")), box("moov", Buffer.alloc(0)))],
    ["frames named elsewhere", patched(mp4, url + 4, u32(0))],
    ["frames named elsewhere while it says here", (() => {
      const at = mp4.indexOf("dref") - 4, named = box("dref", cat(u32(0), u32(1), box("url ", cat(u32(1), "http://media.example/a\0")))), out = cat(mp4.subarray(0, at), named, mp4.subarray(at + 28));
      for (const around of ["moov", "trak", "mdia", "minf", "dinf"]) { const from = out.indexOf(around) - 4; u32(out.readUInt32BE(from) + named.length - 28).copy(out, from); }
      return out;
    })()],
    ["a list of movies elsewhere", inMovie("udta", box("rmra", box("rmda", Buffer.from("http://media.example/a.mov"))))],
    ["a box it does not have", inMp4("sefd", Buffer.from("anything"))],
    ["a file in fragments", cat(mp4, box("moof", Buffer.alloc(16)))],
    ["an attached file", inMatroska("1941a469", Buffer.from("anything at all"))],
    ["a track that packs its frames", patched(mkv, mkv.indexOf("22b59c83", 0, "hex"), Buffer.from("50348442548103", "hex"))],
    ["a track of words", patched(mkv, mkv.indexOf(Buffer.from([0x83, 0x81, 1])) + 2, Buffer.from([0x11]))],
    ["an AVI's list it does not have", inAvi("zzzz", Buffer.from("anything"))],
    ["a WebP longer than it says", cat(webp, riffPart("EXIF", Buffer.from("more")))],
    ["an MKV longer than it says", cat(mkv, Buffer.from([0xec, 0x84]), "more")],
    ["an AVI with a sound file after it", cat(avi, "RIFF", l32(16), "WAVEJUNK", l32(4), "more")],
    ["a GIF with a part of a program's own", (() => { const at = gif.length - 1; return cat(gif.subarray(0, at), Buffer.from([0x21, 0xff, 11]), "PROGRAM1.00", Buffer.from([4]), "more", Buffer.from([0, 0x3b])); })()],
    ["a packed file in a JPEG's comment", inJpeg(0xfe, gzipSync("a private sentence"))],
  ])("%s", async (_what, bytes) => { expect(await whole(bytes)).toBe(false); });

  it.each(Object.entries(REAL_MEDIA))("a %s with a second file after it, or cut short", async (_ext, bytes) => {
    expect(await whole(cat(bytes, PACKED))).toBe(false);
    expect(await whole(bytes.subarray(0, bytes.length - 9))).toBe(false);
  });
});

describe("the words it hands over", () => {
  const found = async (bytes: Buffer): Promise<string> => (await readMedia(bytes)).words.join("\n");
  it("are put together as a reader of each kind would", async () => {
    expect(await found(inPng("tEXt", cat("Comment\0har"), inPng("zTXt", cat("Comment\0\0", deflateSync("bour")))))).toContain("harbour");
    expect(await found(inGif(Buffer.from("har"), 255, inGif(Buffer.from("bour"), 255)))).toContain("harbour");
    expect(await found(inJpeg(0xe1, cat(XMP, "<x>har<!-- not -->b&#111;u&amp;#x72;</x>")))).toContain("harbour");
    expect(await found(inJpeg(0xe1, cat(XMP, "<x>har</x><x>bour</x>")))).toContain("harbour");
    expect(await found(exif([0x9c9c, 1, 16, Buffer.from("harbour\0", "utf16le")]))).toContain("harbour");
    expect(await found(exif([0x9286, 7, 15, cat("ASCII\0\0\0", "harbour")]))).toContain("harbour");
  });
  it("are kept when the file turns out not to be whole", async () => {
    const read = await readMedia(cat(inPng("zTXt", cat("Comment\0\0", deflateSync("harbour office"))), PACKED));
    expect(read.whole).toBe(false);
    expect(read.words.join("\n")).toContain("harbour office");
  });
});

describe("a reading that breaks or costs too much", () => {
  it.each(Object.entries(REAL_MEDIA))("of a %s stops as a no, wherever it breaks", async (_ext, bytes) => {
    const real = MediaReading.prototype.part;
    let parts = 0;
    const counted = vi.spyOn(MediaReading.prototype, "part").mockImplementation(function (this: MediaReading) { parts++; real.call(this); });
    expect(await whole(bytes)).toBe(true);
    for (let stop = 1, all = parts; stop <= all; stop++) {
      let at = 0;
      counted.mockImplementation(function (this: MediaReading) { if (++at === stop) throw new RangeError("Maximum call stack size exceeded"); real.call(this); });
      expect(await whole(bytes), `at part ${stop} of ${all}`).toBe(false);
    }
  });

  it("of boxes in boxes does not go down with them", async () => {
    let deep: Buffer = Buffer.alloc(0);
    for (let i = 0; i < 6000; i++) deep = box("moov", deep);
    expect(await whole(cat(mp4, deep))).toBe(false);
    let tracks: Buffer = Buffer.alloc(0);
    for (let i = 0; i < 6000; i++) tracks = box("udta", box("meta", tracks));
    expect(await whole(inMovie("udta", tracks))).toBe(false);
  });

  it("of packed text stops at one limit for the whole file", async () => {
    const bomb = deflateSync(Buffer.alloc(4 * 1024 * 1024, "a ")), half = deflateSync(Buffer.alloc(MEDIA_BUDGET.unpacked * 0.4, "a "));
    let many = png;
    for (let i = 0; i < 80; i++) many = inPng("zTXt", cat("Comment\0\0", bomb), many);
    const unpack = vi.spyOn(MediaReading.prototype, "unpack"), before = process.memoryUsage().rss;
    expect(await whole(many)).toBe(false);
    expect(unpack).toHaveBeenCalledTimes(1);
    expect(process.memoryUsage().rss - before).toBeLessThan(200 * 1024 * 1024);
    unpack.mockClear();
    let few = png;
    for (let i = 0; i < 6; i++) few = inPng("zTXt", cat("Comment\0\0", half), few);
    expect(await whole(few)).toBe(false);
    expect(unpack).toHaveBeenCalledTimes(3);
  });

  it("of pixels stops at the size the picture says, and does not begin one past the limit", async () => {
    const pixels = deflateSync(Buffer.alloc(8 * 1024 * 1024));
    expect(await whole(cat(png.subarray(0, 33), pngPart("IDAT", pixels), pngPart("IEND", Buffer.alloc(0))))).toBe(false);
    expect(await whole(ofSize(60_000, 60_000))).toBe(false);
  });

  it.each(["unpacked", "pixels", "parts", "ms"] as const)("of a file that would run stops past its limit of %s", async (limit) => {
    const limits = MEDIA_BUDGET as Record<string, number>, real = limits[limit], noted = inPng("zTXt", cat("Comment\0\0", deflateSync("made by the harbour office")));
    expect(await whole(noted)).toBe(true);
    try { limits[limit] = limit === "unpacked" ? 30 : limit === "ms" ? -1 : 3; expect(await whole(noted)).toBe(false); } finally { limits[limit] = real; }
  });
});

it("reads the sound beside the pictures too", async () => {
  expect((await readMedia(mov)).words.join("\n")).toContain("SoundHandler");
  expect(await whole(webm)).toBe(true);
});
