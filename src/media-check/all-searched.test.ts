// Whatever a reader unpacks, decodes, puts together or takes for numbers is searched
// before the file can count as whole. The fields come from the readers' own tables: one
// added there is tried here, and a new table fails until it is.
import { readdirSync, readFileSync } from "node:fs";
import { deflateSync } from "node:zlib";
import { afterEach, describe, expect, it, vi } from "vitest";
import { REAL_MEDIA } from "../tools/shared/real-media.test-helper.js";
import { readMedia } from "./index.js";
import { MKV_NAMES, MKV_NUMBERS } from "./matroska.js";
import { MP4_NUMBERS, MP4_PARTS } from "./mp4.js";
import { box, iccOf, inJpeg, inMatroska, inPng, recordLabel, u16, u32 } from "./notes.test-helper.js";
import { EXIF_BYTES, ICC_SIZES, PHOTOSHOP_SIZES } from "./picture-notes.js";
import { PNG_NUMBERS } from "./png.js";
import { MediaReading } from "./reading.js";

afterEach(() => { vi.restoreAllMocks(); });
const cat = (...parts: Array<Buffer | string>): Buffer => Buffer.concat(parts.map((part) => (typeof part === "string" ? Buffer.from(part, "latin1") : part)));
const planted = (size: number): Buffer => Buffer.from(Array.from({ length: size }, (_, i) => 0x41 + ((i * 11) % 57)));
const packed = (data: Buffer): Buffer => cat("name\0\0", deflateSync(data));
const camera = (tag: number, type: number, many: number, value: Buffer): Buffer => cat("MM\0*", u32(8), u16(1), u16(tag), u16(type), u32(many), value.length > 4 ? u32(26) : cat(value, Buffer.alloc(4 - value.length)), u32(0), value.length > 4 ? value : "");
const rawProfile = (kind: string, data: Buffer): Buffer => inPng("zTXt", cat(`Raw profile type ${kind}\0\0`, deflateSync(`\n${kind}\n    ${data.length}\n${data.toString("hex").replace(/.{72}/g, "$&\n")}\n`)));
const photoshop = (id: number, data: Buffer): Buffer => cat("8BIM", u16(id), u16(0), u32(data.length), data, Buffer.alloc(data.length % 2));
const record = (value: Buffer): Buffer => inPng("caBX", box("jumb", cat(recordLabel("c2pa", "c2pa"), box("jumb", cat(recordLabel("cbor", "note"), box("cbor", value))))));

/** A movie's part, in the parts that hold it; of a kind of frame or sound, in that. */
function inItsPlace(type: string, value: Buffer): Buffer {
  const part = box(type, value), [parent] = Object.entries(MP4_PARTS).find(([, holds]) => holds.split(" ").includes(type))!;
  if (type === "moov" || parent === "moov") return type === "moov" ? part : box("moov", part);
  const entry = (kind: string, head: number): Buffer => inItsPlace("stsd", cat(u32(0), u32(1), box(kind, cat(Buffer.alloc(head), part))));
  return parent === "visual" ? entry("avc1", 78) : parent === "sound" ? entry("mp4a", 28) : inItsPlace(parent, part);
}

/** What the search was given of a file, all of it. */
async function searched(bytes: Buffer): Promise<{ all: Buffer; whole: boolean }> {
  const all: Buffer[] = [];
  const { whole } = await readMedia(bytes, { take: (some) => { all.push(Buffer.from(some)); return null; }, next: () => {}, end: () => null });
  return { all: Buffer.concat(all), whole };
}

const id = (number: number): string => number.toString(16).padStart(number > 0xffffff ? 8 : 2, "0");
const TABLES: Record<string, Array<[string, number, (value: Buffer) => Buffer]>> = {
  PNG_NUMBERS: Object.entries(PNG_NUMBERS).flatMap(([type, sizes]) => sizes.map((size): [string, number, (value: Buffer) => Buffer] => [type, size, (value) => inPng(type, value)])),
  ICC_SIZES: Object.entries(ICC_SIZES).flatMap(([type, sizes]) => sizes.map((size): [string, number, (value: Buffer) => Buffer] => [type, size - 8, (value) => inPng("iCCP", packed(iccOf(cat(type, u32(0), value))))])),
  EXIF_BYTES: Object.entries(EXIF_BYTES).map(([tag, size]) => [tag, size, (value) => inJpeg(0xe1, cat("Exif\0\0", camera(Number(tag), 7, size, value)))]),
  PHOTOSHOP_SIZES: Object.entries(PHOTOSHOP_SIZES).map(([block, size]) => [block, size, (value) => inJpeg(0xed, cat("Photoshop 3.0\0", photoshop(Number(block), value)))]),
  MP4_NUMBERS: Object.entries(MP4_NUMBERS).flatMap(([type, sizes]) => sizes.map((size): [string, number, (value: Buffer) => Buffer] => [type, size, (value) => inItsPlace(type, value)])),
  MKV_NUMBERS: [...MKV_NUMBERS].map((number) => [id(number), 8, (value) => inMatroska(id(number), value)]),
  MKV_NAMES: Object.entries(MKV_NAMES).map(([name, size]) => [id(Number(name)), size, (value) => inMatroska(id(Number(name)), value)]),
};

describe("every field of numbers", () => {
  it("is in a table that is tried here", () => {
    const tables = readdirSync(import.meta.dirname).filter((name) => name.endsWith(".ts") && !name.includes(".test")).flatMap((name) => [...readFileSync(`${import.meta.dirname}/${name}`, "utf8").matchAll(/^(?:export )?const ([A-Z0-9_]*(?:NUMBERS|SIZES|BYTES|NAMES))\b[^=]*= (?:\{|ids)/gm)].map((found) => found[1]));
    expect(tables.sort()).toEqual(Object.keys(TABLES).sort());
  });

  it.each(Object.entries(TABLES))("of %s is searched", async (_table, fields) => {
    expect(fields.length).toBeGreaterThan(2);
    for (const [name, size, put] of fields) {
      const value = planted(size), numbers = vi.spyOn(MediaReading.prototype, "numbers"), { all } = await searched(put(value));
      expect(numbers.mock.calls.some(([data]) => data.includes(value)), `${name} ${size}`).toBe(true);
      expect(all.includes(value), `${name} ${size}`).toBe(true);
      numbers.mockRestore();
    }
  });
});

describe("what comes out of a file's bytes", () => {
  const words = planted(40), wide = Buffer.from(planted(16).toString(), "utf16le"), floats = cat(Buffer.from([0x85]), ...[0, 8, 16, 24, 32].flatMap((at) => [Buffer.from([0xfb]), words.subarray(at, at + 8)]));
  it.each<[string, Buffer, Buffer]>([
    ["a packed text", inPng("zTXt", packed(words)), words],
    ["a packed profile, all of it", inPng("iCCP", packed(iccOf(cat("text", u32(0), words)))), words],
    ["a profile in a text", rawProfile("exif", cat("Exif\0\0", camera(0x829a, 5, 2, words.subarray(0, 16)))), words.subarray(0, 16)],
    ["a colour profile in a text", rawProfile("icc", iccOf(cat("mmod", u32(0), words.subarray(0, 32)))), words.subarray(0, 32)],
    ["what a text says is a profile and is none", rawProfile("other", words), words],
    ["a certificate in letters", record(cat(Buffer.from([0x78, 88]), cat(Buffer.from([0x30, 62, 0x04, 60]), planted(60)).toString("base64").slice(0, 88))), planted(60)],
    ["a colour profile in two segments", inJpeg(0xe2, cat("ICC_PROFILE\0\x01\x02", iccOf(cat("text", u32(0), words)).subarray(0, 170)), inJpeg(0xe2, cat("ICC_PROFILE\0\x02\x02", iccOf(cat("text", u32(0), words)).subarray(170)))), words],
    ["a record's fractions", record(floats), words],
    ["a record's numbers", record(cat(Buffer.from([0x85]), ...[0, 8, 16, 24, 32].flatMap((at) => [Buffer.from([0x1b]), words.subarray(at, at + 8)]))), words],
    ["wide letters of a profile", inPng("iCCP", packed(iccOf(cat("mmod", u32(0), wide)))), wide],
  ])("is searched: %s", async (_what, bytes, value) => { expect((await searched(bytes)).all.includes(value)).toBe(true); });

  it("is searched when it is pixels", async () => {
    const { png } = REAL_MEDIA, at = png.indexOf("IDAT"), { inflateSync } = await import("node:zlib");
    expect((await searched(png)).all.includes(inflateSync(png.subarray(at + 4, at + 4 + png.readUInt32BE(at - 4))))).toBe(true);
  });

  it("ends the reading as not whole once something is found, wherever that is", async () => {
    const noted = inPng("zTXt", packed(Buffer.from("made here")));
    for (let stop = 1; stop <= 3; stop++) {
      let calls = 0;
      const read = await readMedia(noted, { take: () => (++calls >= stop ? "it" : null), next: () => {}, end: () => "it" });
      expect(read).toMatchObject({ found: "it", whole: false });
    }
    expect(await readMedia(noted, { take: () => null, next: () => {}, end: () => { throw new Error("no end"); } })).toMatchObject({ found: null, whole: false });
  });

  // Bytes that are not in the file as they are come from reading.ts alone, which
  // searches them.
  it("comes from the one place that searches it", () => {
    for (const name of readdirSync(import.meta.dirname).filter((one) => one.endsWith(".ts") && !one.includes(".test") && one !== "reading.ts")) {
      expect(readFileSync(`${import.meta.dirname}/${name}`, "utf8"), name).not.toMatch(/nflate|unzip|brotli|Buffer\.concat|Buffer\.alloc|Buffer\.from\([^()[]*,|\batob\b|\.swap(?:16|32|64)\(/);
    }
  });
});

describe("a signed record", () => {
  const whole = async (bytes: Buffer): Promise<boolean> => (await searched(bytes)).whole;
  const list = (many: number, one: Buffer): Buffer => cat(Buffer.from([0x99]), u16(many), Buffer.concat(Array.from({ length: many }, (_, i) => cat(one, Buffer.from(Array.from({ length: 8 }, (_none, at) => (i * 151 + at * 37 + (i >> 8) * 11) & 0xff))))));
  it.each([["fractions", 0xfb], ["numbers", 0x1b], ["marks", 0xdb]])("counts its %s", async (_what, head) => {
    const one = Buffer.from([head]), put = (many: number): Buffer => (head === 0xdb ? cat(list(many, one).subarray(0, 3), ...Array.from({ length: many }, (_, i) => cat(one, u32(i * 7919), u32(i * 104729), Buffer.from([0])))) : list(many, one));
    expect(await whole(record(put(1_000)))).toBe(true);
    expect(await whole(record(put(6_000)))).toBe(false);
  });

  it("is of the kinds there are", async () => {
    const named = (kind: Buffer): Buffer => { const label = Buffer.from(recordLabel("cbor", "note")); kind.copy(label, 8); return inPng("caBX", box("jumb", cat(recordLabel("c2pa", "c2pa"), box("jumb", cat(label, box("cbor", Buffer.from([1]))))))); };
    expect(await whole(named(Buffer.alloc(0)))).toBe(true);
    expect(await whole(named(Buffer.from("40cb0c32bb8a489da70b2ad6f47f4369", "hex")))).toBe(true);
    for (const other of [planted(16), Buffer.from("cbor0011001080"), Buffer.alloc(16)]) expect(await whole(named(other))).toBe(false);
  });
});

it("searches the values of a format as one, with the names that stand among them and without", () => {
  const taken: string[] = [], reading: MediaReading = new MediaReading({ take: (bytes) => { taken.push(bytes.toString("latin1")); return null; }, next: () => {}, end: () => null });
  reading.numbers(Buffer.from("harbour "), true, "a number");
  reading.numbers(Buffer.from("rXYZ"), true, "a name", true);
  reading.numbers(Buffer.from("office"), true, "a number");
  reading.finish();
  expect(taken).toEqual(["harbour rXYZoffice", "harbour \nrXYZ\noffice\n", "harbour office"]);
});
