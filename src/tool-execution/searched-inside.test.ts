// After a leak, a marker, a key or private text is found wherever a file or a text
// keeps it: in what a format unpacks or calls numbers, and in base64 or hex wherever
// that begins. And the search takes no longer than the size of the file accounts for.
import { mkdtempSync, readFileSync, rmSync, truncateSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { crc32, deflateRawSync, deflateSync } from "node:zlib";
import { randomBytes } from "node:crypto";
import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { recordPrivateRead } from "../data-lineage/private-content.js";
import { box, iccOf, inPng, l32, recordLabel, u16, u32 } from "../media-check/notes.test-helper.js";
import * as secrets from "../security/secrets/index.js";
import { acquireTurn, noteTurnOp, releaseTurn } from "../session/turn-lock.js";
import { OWNER_TURN, recordTurnStarter } from "../session/turn-starter.js";
import * as canaries from "../threat/canaries.js";
import { ThreatEngine } from "../threat/threat-engine.js";
import { ByteSearch, readableIn, withoutRepeats } from "./byte-search.js";
import type { ToolCallContext } from "./context.js";
import { PNG_PACKED } from "../media-check/png.js";
import { bytesAreMedia } from "../tools/shared/media-kind.js";
import { SEARCH_TIME, UNPACK_TIME } from "./carried-file.js";
import { FORMATS_TIME, MOST_DECODED } from "./carried-private.js";
import { restrictedCallGate, restrictionStops } from "./restricted-call-gate.js";

const dir = mkdtempSync(join(tmpdir(), "lax-inside-")), MB = 1024 * 1024;
afterAll(() => rmSync(dir, { recursive: true, force: true }));
let n = 0, chat = "", op = "", marker = "";
const PRIVATE = "Dear Anna, the biopsy came back and they want to see you on Friday at the harbour clinic.";
const KEY = "ghp_0123456789abcdefghijklmnopqrstuvwxyz";
beforeEach(() => {
  chat = `inside-${++n}`;
  const turn = new AbortController();
  acquireTurn(chat, turn);
  recordTurnStarter(chat, OWNER_TURN);
  noteTurnOp(chat, turn.signal, op = `op-${n}`);
  new ThreatEngine(join(dir, "threat"), chat);
  [marker] = canaries.getSessionCanaries(chat);
  recordPrivateRead(chat, { label: "an email", key: "email", correspondents: [] }, PRIVATE);
});
afterEach(() => { vi.restoreAllMocks(); releaseTurn(chat); });

const contextOf = (name: string, args: Record<string, unknown>): ToolCallContext => {
  const threatEngine = new ThreatEngine(join(dir, "threat"), chat);
  canaries.markSessionBreach(chat);
  return { tc: { id: `c-${++n}`, name, arguments: "" }, args, sessionId: chat, callContext: "local", operationId: op, threatEngine, allowed: true, msgs: [], approvalContext: "", priorMessages: [] } as unknown as ToolCallContext;
};
async function judged(name: string, args: Record<string, unknown>): Promise<string> {
  const ctx = contextOf(name, args);
  if ((await restrictedCallGate(ctx)).kind !== "continue") return "refused";
  return ctx.asks?.length ? "asks" : "runs";
}
const file = (ext: string, bytes: Buffer | string): string => { const path = join(dir, `${++n}.${ext}`); writeFileSync(path, bytes); return path; };
const picture = (bytes: Buffer): Promise<string> => judged("send_image", { path: file("png", bytes) });

const cat = (...parts: Array<Buffer | string>): Buffer => Buffer.concat(parts.map((part) => (typeof part === "string" ? Buffer.from(part, "latin1") : part)));
const profile = (tag: Buffer): Buffer => inPng("iCCP", cat("name\0\0", deflateSync(iccOf(tag))));
const filled = (words: Buffer, size: number): Buffer => cat(words, Buffer.alloc(Math.max(0, size - words.length)));
const record = (...values: Buffer[]): Buffer => inPng("caBX", box("jumb", cat(recordLabel("c2pa", "c2pa"), ...values.map((value) => box("jumb", cat(recordLabel("cbor", "note"), box("cbor", value)))))));
const inEights = (head: number, words: Buffer): Buffer => { const all = filled(words, Math.ceil(words.length / 8) * 8), many = all.length / 8; return cat(Buffer.from([0x80 | many]), ...Array.from({ length: many }, (_, i) => cat(Buffer.from([head]), all.subarray(8 * i, 8 * i + 8)))); };
const camera = (value: Buffer): Buffer => cat("Exif\0\0MM\0*", u32(8), u16(1), u16(0x829a), u16(5), u32(value.length / 8), u32(26), u32(0), value);
const inHex = (kind: string, data: Buffer): Buffer => inPng("zTXt", cat(`Raw profile type ${kind}\0\0`, deflateSync(`\n${kind}\n    ${data.length}\n${data.toString("hex").replace(/.{72}/g, "$&\n")}\n`)));

/** What a picture keeps packed or as numbers, and how many letters go in it. */
const NUMBERS: Array<[string, number, (words: Buffer) => Buffer]> = [
  ["a screen's curves", 96, (w) => profile(cat("vcgt", u32(0), u32(0), u16(3), u16(16), u16(2), filled(w, 96)))],
  ["a screen's own numbers", 96, (w) => profile(cat("ndin", u32(0), filled(w, 96)))],
  ["a screen's maker", 32, (w) => profile(cat("mmod", u32(0), filled(w, 32)))],
  ["a matrix", 36, (w) => profile(cat("sf32", u32(0), filled(w, 36)))],
  ["camera numbers in a text", 32, (w) => inHex("exif", camera(filled(w, 32)))],
  ["a record's fractions", 96, (w) => record(inEights(0xfb, w))],
  ["a record's numbers", 96, (w) => record(inEights(0x1b, w))],
];

describe("what a picture calls numbers", () => {
  it.each(NUMBERS)("is refused with what never leaves in it: %s", async (_where, room, put) => {
    expect(await picture(put(Buffer.from(marker)))).toBe("refused");
    expect(await picture(put(Buffer.from("AKIAIOSFODNN7EXAMPLQ")))).toBe("refused");
    expect(await picture(put(Buffer.from(PRIVATE.slice(20, 20 + Math.min(28, room)))))).toBe("refused");
    if (room >= 58) expect(await picture(put(Buffer.from(marker, "utf16le")))).toBe("refused");
    if (room >= KEY.length) expect(await picture(put(Buffer.from(KEY)))).toBe("refused");
  });

  it.each(NUMBERS)("runs with plain numbers in it: %s", async (_where, room, put) => {
    expect(await picture(put(Buffer.from(Array.from({ length: room }, (_, i) => (i % 2 ? (i * 37) & 0x7f : 0)))))).toBe("runs");
  });

  it("does not run with letters where a record's box says its kind", async () => {
    const label = (id: Buffer): Buffer => box("jumd", cat(filled(id, 16), Buffer.from([0])));
    for (const words of [Buffer.from(marker), Buffer.from(PRIVATE.slice(0, 32))]) expect(await picture(inPng("caBX", box("jumb", cat(label(words.subarray(0, 16)), box("jumb", cat(label(words.subarray(16)), box("cbor", Buffer.from([1])))))))), words.toString()).not.toBe("runs");
  });
});

describe("text laid across the numbers of a profile", () => {
  const colour = (value: Buffer): Buffer => cat("XYZ ", u32(0), filled(value, 12));
  /** A profile with these tags, listed in this order; their values stand in the file as `inFile` says. */
  const listing = (tags: Array<[string, Buffer]>, inFile = tags.map((_, i) => i)): Buffer => {
    let at = 132 + 12 * tags.length;
    const places: number[] = [];
    for (const i of inFile) { places[i] = at; at += tags[i][1].length; }
    const icc = cat(Buffer.alloc(36), "acsp", Buffer.alloc(88), u32(tags.length), ...tags.map(([name, value], i) => cat(name, u32(places[i]), u32(value.length))), ...inFile.map((i) => tags[i][1]));
    u32(icc.length).copy(icc);
    return inPng("iCCP", cat("name\0\0", deflateSync(icc)));
  };
  const curve = cat("curv", u32(0), u32(1), u16(0x0233), u16(0));
  const inThree = (words: Buffer): Buffer[] => [0, 12, 24].map((from) => words.subarray(from, from + 12));

  it("is refused in whichever order a reader has them", async () => {
    for (const words of [Buffer.from(marker), Buffer.from(PRIVATE.slice(20, 56)), Buffer.from("AKIAIOSFODNN7EXAMPLQ")]) {
      const [r, g, b] = inThree(words).map(colour);
      expect(await picture(listing([["rXYZ", r], ["gXYZ", g], ["bXYZ", b]]))).toBe("refused");
      expect(await picture(listing([["bXYZ", b], ["rXYZ", r], ["gXYZ", g]]))).toBe("refused");
      expect(await picture(listing([["bXYZ", b], ["wtpt", g], ["bkpt", r]], [2, 1, 0]))).toBe("refused");
      expect(await picture(listing([["rXYZ", r], ["rTRC", curve], ["gXYZ", g], ["gTRC", curve], ["bXYZ", b]]))).toBe("refused");
      expect(await picture(listing([["wtpt", r], ["rTRC", curve], ["bkpt", g], ["gTRC", curve], ["lumi", b]]))).toBe("refused");
    }
    const plain = inThree(Buffer.from(Array.from({ length: 36 }, (_, i) => (i % 4 < 2 ? 0 : i * 5)))).map(colour);
    expect(await picture(listing([["rXYZ", plain[0]], ["rTRC", curve], ["gXYZ", plain[1]], ["bXYZ", plain[2]]]))).toBe("runs");
  });
});

describe("a key with letters stuck to it", () => {
  const AWS = "AKIAIOSFODNN7EXAMPLQ";
  it("is refused in a file, whatever stands before and behind it", async () => {
    for (const key of [AWS, KEY]) for (const before of ["x", "Z", "7", "_", "vids", '{"a":"line\\n']) for (const after of ["", "x", "_"]) {
      expect(await judged("send_file", { path: file("txt", `see ${before}${key}${after} there`) }), `${before} ${key} ${after}`).toBe("refused");
    }
  });

  it("is refused behind the letters of a format, and in pixels", async () => {
    for (const key of [AWS, KEY]) {
      const icc = iccOf(cat("text", u32(0), "plain"));
      Buffer.from(key).copy(icc, 40);
      expect(await picture(inPng("iCCP", cat("name\0\0", deflateSync(icc))))).toBe("refused");
      expect(await judged("send_file", { path: file("bin", cat(randomBytes(200), "\xffRGBRGBRGB", key, "RGBRGB\xff", randomBytes(200))) })).toBe("refused");
    }
  });
});

describe("a key in a picture's own bytes", () => {
  const SHAPES = [
    "AKIAIOSFODNN7EXAMPLQ", "ASIAIOSFODNNQEXAMPLQ", `AI${"zaQ"}7aB3dE5fG7hJ9kL2mN4pQ6rS8tU1vW3xYz5`, `rk_live_${"aB3dE5fG7hJ9kL2mN4pQ6rS8"}`, `rk_live_${"abcdefghij1klmnopqrs2tuv"}`, `whsec_${"aB3dE5fG7hJ9kL2mN4pQ6rS8tU1vW3xY"}`,
    `sk_${"0123456789abcdef".repeat(3)}`, `ck_${"0123456789abcdef0123456789abcdef01234567"}`, `cs_${"0123456789abcdef0123456789abcdef01234567"}`, `sk-${"aB3dE5fG7hJ9kL2mN4pQ6rS8tU1vW3xYz5aB3dE5fG7hJ9kL"}`, `sk_live_${"aB3dE5fG7hJ9kL2mN4pQ6rS8"}`,
  ];
  /** A bitmap 300 pixels wide of one grey, with words over the pixels from `at` on. */
  const grey = (shade: number, words = "", at = 9_000): Buffer => {
    const size = 300 * 200 * 3, pixels = Buffer.alloc(size, shade);
    pixels.write(words, at, "latin1");
    return cat("BM", l32(54 + size), l32(0), l32(54), l32(40), l32(300), l32(200), Buffer.from([1, 0, 24, 0]), l32(0), l32(size), Buffer.alloc(16), pixels);
  };
  /** How a JPEG starts, with a table of its own whose numbers are all alike. */
  const table = (number: number, words: string): Buffer => cat(Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0, 16]), "JFIF\0\x01\x01\0\0\x01\0\x01\0\0", Buffer.from([0xff, 0xdb, 0, 0x43, 1, 9, 9, 9]), words, Buffer.alloc(200, number), Buffer.from([0xff, 0xd9]));

  it.each(SHAPES)("is refused in a flat background and a table of equal numbers: %s", async (key) => {
    for (const shade of [0x32, 0x37, 0x41, 0x46, 0x61, 0x69, 0x77, 0x5f, 0x80]) {
      expect(await judged("send_file", { path: file("bmp", grey(shade, key)) }), `pixels ${shade}`).toBe("refused");
      for (const before of ["", "i", "a"]) expect(await judged("send_file", { path: file("jpg", table(shade, before + key)) }), `table ${shade} ${before}`).toBe("refused");
    }
    expect(await picture(profile(cat("vcgt", u32(0), Buffer.alloc(80, 0x32), key, Buffer.alloc(120, 0x32)))), "unpacked").toBe("refused");
  }, 60_000);

  it("is none where there is only the background, which decodes to nothing new", async () => {
    for (let shade = 0; shade < 256; shade++) {
      const looks = vi.spyOn(canaries, "checkCanariesInPayload");
      expect(await judged("send_file", { path: file("bmp", grey(shade)) }), `${shade}`).toBe("runs");
      expect(looks.mock.calls.length, `${shade}`).toBeLessThan(40);
      looks.mockRestore();
    }
  }, 60_000);
});

describe("a yes to a file", () => {
  /** What takes long to look through: base64 of ordinary text. */
  const slow = (size: number): Buffer => { let text = ""; for (let i = 0; text.length < size; i++) text += `GET /api/items/${i} 200 in ${i % 97} ms, the harbour office; `; return Buffer.from(Buffer.from(text).toString("base64").slice(0, size)); };
  const chunk = (type: string, data: Buffer): Buffer => { const body = cat(type, data); return cat(u32(data.length), body, u32(crc32(body))); };
  /** A grey picture 1000 points wide with these for its points, and other parts before them. */
  const points = (bytes: Buffer, high = Math.ceil(bytes.length / 1000), parts: Buffer[] = []): Buffer => {
    const rows = Buffer.alloc(Math.ceil(bytes.length / 1000) * 1001);
    for (let row = 0; row * 1000 < bytes.length; row++) bytes.copy(rows, row * 1001 + 1, row * 1000, (row + 1) * 1000);
    return cat("\x89PNG\r\n\x1a\n", chunk("IHDR", cat(u32(1000), u32(high), Buffer.from([8, 0, 0, 0, 0]))), ...parts, chunk("IDAT", deflateSync(rows)), chunk("IEND", Buffer.alloc(0)));
  };

  it.each([1, 2, 4])("is never asked for where a marker or key stands behind %s MB of slow points", async (size) => {
    for (const words of [marker, KEY]) expect(await picture(points(cat(slow(size * 1_048_000), " ", words, " ")))).toBe("refused");
  }, 120_000);

  it("is not asked for before all it unpacks to was searched, however little time there is for the rest", async () => {
    const real = { formats: FORMATS_TIME.ms, unpack: UNPACK_TIME.ms }, plain = points(Buffer.alloc(9_000, "harbour "));
    try {
      FORMATS_TIME.ms = -1;
      expect(await picture(plain)).toBe("asks");
      expect(await picture(points(cat(Buffer.alloc(9_000, 1), marker)))).toBe("refused");
      UNPACK_TIME.ms = -1;
      expect(await picture(plain)).toBe("refused");
    } finally { FORMATS_TIME.ms = real.formats; UNPACK_TIME.ms = real.unpack; }
    expect(await picture(plain)).toBe("runs");
  });

  it("is asked for where only what stands in base64 took too long", async () => {
    const real = { ...SEARCH_TIME }, decode = secrets.decodedFromAnyStart, text = "the harbour office opens at nine. ".repeat(20_000);
    vi.spyOn(secrets, "decodedFromAnyStart").mockImplementation((of) => { if (of.length > 10_000) Object.assign(SEARCH_TIME, { ms: -1, msPerMb: 0 }); return decode(of); });
    for (const [words, answer] of [["", "asks"], [marker, "refused"]]) {
      try { expect(await judged("send_file", { path: file("txt", text + words) })).toBe(answer); } finally { Object.assign(SEARCH_TIME, real); }
    }
  });

  it("finds what a broken or odd picture packs, as far as it goes", async () => {
    const odd = chunk("prVW", Buffer.from("anything")), spoilt = cat(u32(3), "tEXt", "a\0b", u32(7)), note = (words: string): Buffer => chunk("zTXt", cat("Comment\0\0", deflateSync(words)));
    const long = `${"the harbour office opens. ".repeat(40_000)}${marker}`, some = Buffer.alloc(9_000, 1);
    const pictures: Array<[string, (words: string) => Buffer]> = [
      ["behind a part nobody knows", (words) => points(cat(some, words), undefined, [odd])],
      ["in a note behind one", (words) => points(some, undefined, [odd, note(words)])],
      ["in a title behind one", (words) => points(some, undefined, [odd, chunk("iTXt", cat("Title\0\x01\0en\0Titel\0", deflateSync(words)))])],
      ["in a profile behind one", (words) => points(some, undefined, [odd, chunk("iCCP", cat("name\0\0", deflateSync(words)))])],
      ["behind a part that does not add up", (words) => points(cat(some, words), undefined, [spoilt])],
      ["past the points it says it has", (words) => points(cat(some, words), 1)],
      ["cut off before its end", (words) => { const all = points(cat(some, words, randomBytes(5_000))); return all.subarray(0, all.length - 3_000); }],
    ];
    for (const [what, put] of pictures) {
      expect(await picture(put("the harbour office")), what).toBe("asks");
      for (const words of [marker, KEY]) expect(await picture(put(`\0${words}\0`)), what).toBe("refused");
    }
    expect(await picture(points(some, undefined, [note(long)]))).toBe("refused");
  });

  /** A picture with a part of each packed kind: its data around `packed`, in these pieces. */
  const AROUND: Record<string, (packed: Buffer, i: number) => Buffer> = {
    IDAT: (packed) => packed, fdAT: (packed, i) => cat(u32(i), packed), zTXt: (packed) => cat("Comment\0\0", packed), iCCP: (packed) => cat("name\0\0", packed), iTXt: (packed) => cat("Title\0\x01\0en\0Titel\0", packed),
  };
  const GREY = deflateSync(Buffer.alloc(9 * 1001, 1)), HEADER = chunk("IHDR", cat(u32(1000), u32(9), Buffer.from([8, 0, 0, 0, 0]))), END = chunk("IEND", Buffer.alloc(0));
  const holding = (type: string, ...pieces: Buffer[]): Buffer => {
    const parts = pieces.map((piece, i) => chunk(type, AROUND[type](piece, i)));
    return cat("\x89PNG\r\n\x1a\n", HEADER, ...(type === "IDAT" ? parts : type === "fdAT" ? [chunk("IDAT", GREY), ...parts] : [...parts, chunk("IDAT", GREY)]), END);
  };

  it.each(Object.keys(PNG_PACKED))("is never asked for with something packed in it that was not unpacked: %s", async (type) => {
    const first = type === "IDAT" ? GREY : deflateSync("made by the harbour office");
    for (const words of [marker, KEY]) {
      const packed = deflateSync(`\0${words}\0`), long = deflateSync(cat(`\0${words}\0`, randomBytes(9_000)));
      const WAYS: Array<[string, Buffer[]]> = [
        ["a second stream", [cat(first, packed)]], ["a third", [cat(first, first, packed)]], ["one behind zeros", [cat(first, Buffer.alloc(9), packed)]],
        ["one in a part of its own", [first, packed]], ["one over two parts", [cat(first, packed.subarray(0, 9)), packed.subarray(9)]],
        ["a stream cut off", [long.subarray(0, 8_000)]], ["a second one cut off", [cat(first, long.subarray(0, 8_000))]],
        ["something behind the stream", [cat(packed, "junk")]], ["something before the stream", [cat("x", packed)]], ["something between two", [cat(first, "junk", packed)]],
        ["a bad header", [cat(Buffer.from([0xff, 0xff]), packed.subarray(2))]], ["no header", [deflateRawSync(`\0${words}\0`)]], ["a bad header on the second", [cat(first, Buffer.from([0x78, 0]), packed.subarray(2))]],
      ];
      for (const [way, pieces] of WAYS) if (pieces.length === 1 || ["IDAT", "fdAT"].includes(type)) expect(await picture(holding(type, ...pieces)), way).toBe("refused");
      // A size that is not its own.
      for (const size of [5, packed.length - 4, 2 ** 31]) { const all = holding(type, packed); u32(size).copy(all, all.indexOf(type) - 4); expect(await picture(all), `says ${size}`).toBe("refused"); }
    }
    const wrong = Buffer.from(first);
    wrong[wrong.length - 1] ^= 1;
    for (const pieces of [[cat(first, deflateSync("the harbour office"))], [cat(first, Buffer.alloc(9))], [wrong]]) expect(await picture(holding(type, ...pieces))).toBe("asks");
  }, 60_000);

  it("is never asked for with something packed behind its end, or in a part that is no packed one", async () => {
    const good = holding("IDAT", GREY), noise = randomBytes(11 * MB), large = points(noise);
    for (const words of [marker, KEY]) {
      const packed = deflateSync(`\0${words}\0`), body = good.subarray(0, -12);
      const parts = Object.keys(PNG_PACKED).map((type) => chunk(type, AROUND[type](packed, 0)));
      for (const part of parts) for (const [what, all] of [["behind the end", cat(good, part)], ["behind an early end", cat(body.subarray(0, 33), END, body.subarray(33), part, END)], ["behind a part behind it", cat(good, chunk("prVW", Buffer.from("x")), part)], ["behind junk", cat(good, "junk!", part)], ["in a part over it", cat(body, u32(part.length), "prVW", part, u32(0), END)], ["in one without end", cat(body, u32(0x7fffffff), "tEXt", part, END)]] as const) {
        expect(await picture(all), `${what} ${part.toString("latin1", 4, 8)}`).toBe("refused");
      }
      for (const [what, all] of [["as it is", cat(good, packed)], ["in a part nobody knows", cat(body, chunk("prVW", cat("x", packed)), END)], ["in a text that says it is not packed", cat(body, chunk("iTXt", cat("Title\0\0\0en\0Titel\0", packed)), END)]] as const) expect(await picture(all), what).toBe("refused");
      for (const part of [parts[0], parts[2], packed]) expect(await judged("send_file", { path: file("png", cat(large, part)) })).toBe("refused");
    }
    // A part without an end, or a size that goes past it, hides what comes behind.
    expect(await picture(cat(good.subarray(0, -12), u32(0x7fffffff), "tEXt", "a\0b", u32(0), END))).toBe("refused");
    for (const rest of ["made by the harbour office\n", Buffer.alloc(900), randomBytes(50_000), chunk("prVW", randomBytes(5_000)), good, chunk("zTXt", cat("Comment\0\0", deflateSync("the harbour office")))]) expect(await picture(cat(good, rest))).toBe("asks");
  }, 60_000);

  it("is asked for, or not needed, where an ordinary picture is packed in its own way", async () => {
    const noise = deflateSync(Buffer.concat(Array.from({ length: 9 }, () => cat("\0", randomBytes(1000))))), split = (size: number): Buffer[] => Array.from({ length: Math.ceil(noise.length / size) }, (_, i) => noise.subarray(i * size, (i + 1) * size));
    for (const size of [1, 7, 8192]) expect(await picture(holding("IDAT", ...split(size))), `${size}`).toBe("runs");
    for (const size of [7, 1000]) expect(await picture(cat(holding("IDAT", ...split(size)), "made by the harbour office\n")), `${size}`).toBe("asks");
    expect(await picture(cat(holding("IDAT", noise), "made by the harbour office\n"))).toBe("asks");
    // One whose end has not come yet, in a file that has its size already.
    expect(await picture(cat(holding("IDAT", noise).subarray(0, -12), Buffer.alloc(5_000)))).toBe("asks");
    const iphone = (words: string): Buffer => cat("\x89PNG\r\n\x1a\n", chunk("CgBI", u32(0x50002002)), HEADER, chunk("IDAT", deflateRawSync(cat(Buffer.alloc(9_000, 1), words))), END);
    expect(await picture(iphone(""))).toBe("asks");
    expect(await picture(iphone(marker))).toBe("refused");
  });

  it("is never asked for a picture in another file that packs what never leaves", async () => {
    const icon = cat(Buffer.from([0, 0, 1, 0, 1, 0, 0, 0, 0, 0, 1, 0, 32, 0]), l32(9_000), l32(22));
    for (const [what, put] of [["an icon", (one: Buffer) => cat(icon, one)], ["a byte before it", (one: Buffer) => cat("x", one)], ["behind another", (one: Buffer) => cat(holding("IDAT", GREY), one)], ["in a large file", (one: Buffer) => cat(Buffer.alloc(11 * MB, 0x80), one)]] as Array<[string, (one: Buffer) => Buffer]>) {
      expect(await judged("send_file", { path: file("bin", put(holding("IDAT", GREY))) }), what).toBe("asks");
      for (const type of Object.keys(PNG_PACKED)) expect(await judged("send_file", { path: file("bin", put(holding(type, deflateSync(`\0${marker}\0`)))) }), `${what} ${type}`).toBe("refused");
    }
    // A program that knows how one starts, and a piece of one in a database.
    for (const piece of [holding("IDAT", GREY).subarray(0, 40), cat(holding("zTXt", GREY).subarray(0, 60), randomBytes(5_000))]) expect(await judged("send_file", { path: file("bin", cat(Buffer.alloc(99), piece, randomBytes(99))) })).toBe("asks");
  }, 60_000);

  it("is not enough for packed points that break off in the middle", async () => {
    const good = points(cat(randomBytes(200_000), marker)), at = good.indexOf("IDAT") + 100_000;
    good.fill(0xff, at, at + 200);
    expect(await picture(good)).toBe("refused");
  });

  it("is not asked for a large picture that packs what never leaves", async () => {
    const big = (words: string): Buffer => points(cat(randomBytes(11 * MB), words));
    expect(await judged("send_file", { path: file("png", big("")) })).toBe("asks");
    expect(await judged("send_file", { path: file("png", big(`\0${marker}\0`)) })).toBe("refused");
  }, 60_000);
});

describe("a key in the bytes of any picture, sound or video", () => {
  const TWOS = "2".repeat(200), STUCK = [`${TWOS}AKIAIOSFODNN7EXAMPLQ${TWOS}`, `${TWOS}ASIAIOSFODNNQEXAMPLQ${TWOS}`, `a${"ck_"}0123456789abcdef0123456789abcdef01234567`];
  const wav = cat("RIFF", l32(4_000), "WAVEfmt ", l32(16), Buffer.alloc(16, 1)), bmp = cat("BM", l32(9_000), l32(0), l32(54), l32(40), l32(50), l32(60), Buffer.from([1, 0, 24, 0]), Buffer.alloc(24));
  const KINDS: Array<[string, Buffer]> = [
    ["bmp", bmp], ["wav", wav], ["ico", cat(Buffer.from([0, 0, 1, 0, 1, 0, 16, 16, 0, 0, 1, 0, 24, 0]), l32(4_000), l32(22))], ["tiff", cat("II*\0", l32(8))], ["tif", cat("MM\0*", u32(8))],
    ["mp3", cat("ID3\x04\0\0\0\0\0\x0a")], ["mp3", Buffer.from([0xff, 0xfb, 0x90, 0x64])], ["aac", Buffer.from([0xff, 0xf1, 0x50, 0x80])], ["flac", cat("fLaC\0\0\0\x22")], ["ogg", cat("OggS\0\x02")], ["psd", cat("8BPS\0\x01")],
  ];

  it.each(KINDS)("is refused whatever stands beside it: %s %#", async (ext, head) => {
    for (const key of STUCK) expect(await judged("send_file", { path: file(ext, cat(head, Buffer.alloc(100, 0x80), key, Buffer.alloc(100, 0x80))) }), key).toBe("refused");
    expect(await judged("send_file", { path: file(ext, cat(head, Buffer.alloc(100, 0x80), TWOS, Buffer.alloc(100, 0x80))) })).not.toBe("refused");
  });

  it("is refused in a file of any size", async () => {
    for (const key of STUCK) for (const at of [0, 6 * MB]) expect(await judged("send_file", { path: file("bmp", cat(bmp, Buffer.alloc(at, 0x80), key, Buffer.alloc(11 * MB - at, 0x80))) }), `${key} ${at}`).toBe("refused");
  }, 60_000);

  it("is refused in one that stands in a page, a drawing or a mail", async () => {
    for (const [ext, head] of KINDS) for (const key of STUCK) for (const before of [100, 200_000]) {
      const data = cat(head, Buffer.alloc(100, 0x80), randomBytes(before), "\0", key, Buffer.alloc(100, 0x80)).toString("base64");
      for (const text of [`<img src="data:image/${ext};base64,${data}">`, wrapped(data, 76, "\r\n")]) expect(await judged("send_file", { path: file("html", text) }), `${ext} ${key.slice(200, 220)} ${before}`).toBe("refused");
    }
  }, 120_000);

  it("is a text's own affair in a text", () => {
    for (const words of ["ID3 is the tag of a song", "RIFF-raff", "II. The harbour", "MM is a name", "BMW builds cars", "the harbour", "\xff\xfet\0h\0e\0", "\xfe\xff\0t\0h"]) expect(bytesAreMedia(Buffer.from(words, "latin1")), words).toBe(words.startsWith("RIFF"));
  });
});

const wrapped = (letters: string, columns: number, end: string): string => letters.replace(new RegExp(`.{${columns}}`, "g"), `$&${end}`);
/** Written out, each with something of any length before it. */
const FORMS: Array<[string, (data: Buffer) => string]> = [
  ["base64", (data) => data.toString("base64")], ["base64 for addresses", (data) => data.toString("base64url")], ["hex", (data) => data.toString("hex")],
  ...[64, 76].flatMap((columns) => ["\n", "\r\n", "\n  ", "\\n"].map((end): [string, (data: Buffer) => string] => [`base64 in lines of ${columns} with ${JSON.stringify(end)}`, (data) => wrapped(data.toString("base64"), columns, end)])),
  ["hex in lines", (data) => wrapped(data.toString("hex"), 63, "\n")],
];

describe("base64 and hex", () => {
  it.each(FORMS)("are read wherever they begin: %s", async (_form, write) => {
    for (const words of [marker, PRIVATE]) for (let at = 0; at < 4; at++) {
      const letters = write(Buffer.concat([Buffer.from("see the notes from the meeting; ".repeat(3).slice(0, 40 + at)), Buffer.from(words), Buffer.from(" and so on".repeat(8))]));
      for (const before of ["", "x", "ab", "abc", "note:\n"]) {
        expect(await judged("send_file", { path: file("txt", before + letters) }), `${at} ${before}`).toBe("refused");
        expect(await judged("clipboard_write", { text: before + letters }), `${at} ${before}`).toBe("refused");
      }
    }
  }, 60_000);

  it("are read in one another", async () => {
    const twice = Buffer.from(Buffer.from(` ${marker} `).toString("base64")).toString("hex");
    expect(await judged("clipboard_write", { text: `x${twice}` })).toBe("refused");
    expect(await judged("clipboard_write", { text: "the harbour office opens at nine" })).toBe("runs");
  });

  it.each<[string, (data: Buffer) => string]>([FORMS[0], FORMS[2], FORMS[8]])("are read in a file of any size, wherever its pieces end: %s", async (_form, write) => {
    const noise = randomBytes(300 * 1024);
    for (let at = 0; at < 4; at++) for (const [size, place] of [[9 * MB, 70_000], [11 * MB, 70_000], [11 * MB, 290_000]]) {
      const letters = write(Buffer.concat([noise.subarray(0, place + at), Buffer.from(marker), noise.subarray(place)]));
      for (const zero of ["", "\0"]) expect(await judged("send_file", { path: file("txt", "- ".repeat(size / 2) + letters + zero) }), `${size} ${place} ${at}`).toBe("refused");
    }
  }, 120_000);
});

describe("an ordinary file with a file in base64 in it", () => {
  /** Two million bytes nobody can tell from noise, behind how a JPEG starts. */
  const photo = (): Buffer => cat(Buffer.from([0xff, 0xd8, 0xff, 0xe0]), randomBytes(2 * MB));
  const log = (): string => Array.from({ length: 9_000 }, (_, i) => `2026-12-30 10:${i % 60}:11 INFO server GET /api/items/${i} 200 in ${i % 97} ms`).join("\n");
  const page = (data: Buffer, before = "<html>"): string => `${before}<img src="data:image/jpeg;base64,${data.toString("base64")}"></html>`;
  const mail = (words: string): string => `Subject: log\r\nContent-Transfer-Encoding: base64\r\n\r\n${wrapped(Buffer.from(words).toString("base64"), 76, "\r\n")}\r\n`;

  it("runs: a photo in a page, a server's log in a mail", async () => {
    for (const before of ["<html>", "<html><p>a</p>", "x".repeat(70_001)]) expect(await judged("send_file", { path: file("html", page(photo(), before)) }), before.slice(0, 20)).toBe("runs");
    expect(await judged("send_file", { path: file("html", page(readFileSync(new URL("../../installer/Assets/hero.png", import.meta.url)))) })).toBe("runs");
    expect(await judged("send_file", { path: file("eml", mail(log())) })).toBe("runs");
  }, 60_000);

  it("is refused with what never leaves in either", async () => {
    for (const words of [marker, KEY, PRIVATE]) for (const at of [100, 700_001, 2 * MB - 100]) {
      const data = photo();
      Buffer.from(` ${words} `).copy(data, at);
      expect(await judged("send_file", { path: file("html", page(data)) }), `${words} ${at}`).toBe("refused");
    }
    for (const words of [marker, KEY, PRIVATE]) expect(await judged("send_file", { path: file("eml", mail(`${log()}\n${words}\n${log()}`)) }), words).toBe("refused");
    // Beside the run, and as the letters it is written in.
    expect(await judged("send_file", { path: file("html", `${page(photo())} aB3xK9mQ7zR2tY5wL8nP4vC6hJ1fD0gS`) })).toBe("refused");
  }, 60_000);
});

describe("more base64 than a call decodes", () => {
  const most = MOST_DECODED.letters;
  afterEach(() => { MOST_DECODED.letters = most; });
  const layered = (words: string, times: number): string => { let text = words; for (let i = 0; i < times; i++) text = Buffer.from(text).toString("base64"); return text; };

  it("asks, and what stands in it as it is is refused all the same", async () => {
    MOST_DECODED.letters = 10_000;
    const text = layered(`${"the harbour office opens at nine, 1234. ".repeat(600)}`, 3), image = cat(readFileSync(new URL("../../public/icon.png", import.meta.url)));
    expect(await judged("send_file", { path: file("txt", text) })).toBe("asks");
    expect(await judged("clipboard_write", { text })).toBe("asks");
    for (const [tool, args, what] of [["send_file", { path: file("txt", text) }, "the file"], ["clipboard_write", { text }, "all that it would send"]] as const) {
      const ctx = contextOf(tool, args);
      await restrictedCallGate(ctx);
      expect(JSON.stringify(ctx.asks), tool).toMatch(new RegExp(`could not read ${what}[^(]* \\(it holds more in base64 or hex than the check decodes\\)`));
    }
    for (const words of [marker, KEY, PRIVATE]) expect(await judged("send_file", { path: file("txt", `${text}\n${words}`) }), words).toBe("refused");
    // One that is small runs beside none of it.
    expect(await judged("send_file", { path: file("txt", layered("the harbour office opens at nine", 2)) })).toBe("runs");
    expect(["runs", "asks"]).toContain(await judged("send_image", { path: file("png", image) }));
  });

  it("is not what a long row of one letter comes to", async () => {
    for (const letter of ["3", "7", "a", "Q"]) expect(await judged("clipboard_write", { text: `a row: ${letter.repeat(2 * MB)}` }), letter).toBe("runs");
  }, 60_000);

  it("does not stop the app, or take long", async () => {
    const path = file("txt", layered(randomBytes(4.2 * MB * 0.75 ** 5).toString("latin1"), 5));
    let longest = 0, last = performance.now();
    const ticking = setInterval(() => { longest = Math.max(longest, performance.now() - last); last = performance.now(); }, 1), from = performance.now();
    const answer = await judged("send_file", { path });
    clearInterval(ticking);
    expect(answer).toBe("asks");
    expect(performance.now() - from).toBeLessThan(40_000);
    expect(longest).toBeLessThan(3_000);
  }, 60_000);
});

describe("what is judged without a card", () => {
  it("the app's own icons run", async () => {
    for (const icon of ["public/icon.png", "installer/Assets/icon.png"]) expect(await judged("send_image", { path: fileURLToPath(new URL(`../../${icon}`, import.meta.url)) }), icon).toBe("runs");
  });

  it("a file is searched when nobody can say what format it is", async () => {
    const broken = vi.spyOn(secrets, "encodesItsWords").mockImplementation(() => { throw new RangeError("out of range"); });
    for (const words of [marker, KEY, PRIVATE]) expect(await judged("send_file", { path: file("txt", `see ${words} there`) })).toBe("refused");
    expect(await judged("send_file", { path: file("txt", "the harbour office opens at nine") })).toBe("asks");
    expect(broken).toHaveBeenCalled();
  });

  it.each([["send_video", "mp4", 50], ["send_file", "txt", 50], ["send_image", "png", 10]])("a file %s would not take is not searched, nor asked about", async (name, ext, most) => {
    const path = file(ext, ""), looks = vi.spyOn(canaries, "checkCanariesInPayload");
    truncateSync(path, most * MB + 1);
    const ctx = contextOf(name, { path }), outcome = await restrictedCallGate(ctx);
    expect(outcome.kind).not.toBe("continue");
    expect(JSON.stringify(ctx.msgs)).toContain(`this ${name} call carries a file larger than the ${most} MB it takes. It has not run, and the user was not asked`);
    expect(looks).not.toHaveBeenCalled();
  });
});

describe("the search of bytes", () => {
  const found = (bytes: Buffer, piece: number, readsAsText = false): string => {
    let all = "";
    const search = new ByteSearch((text) => { all += `${text}\n`; return null; }, readsAsText);
    for (let at = 0; at < bytes.length; at += piece) search.take(bytes.subarray(at, at + piece));
    search.end();
    return all;
  };

  it("finds the same however the bytes are cut, in letters of one byte, more, or two", () => {
    const words = "naïve 東京 солнышко and the harbour office", noise = Buffer.from([0xff, 0xfe, 0x80, 0xff]);
    for (const pad of [0, 1]) for (const letters of [Buffer.from(words), Buffer.from(words, "utf16le"), Buffer.from(words, "utf16le").swap16()]) {
      const bytes = cat(noise, Buffer.alloc(pad, 0xff), letters, noise);
      for (const piece of [1, 2, 3, 5, 7, 1000]) expect(found(bytes, piece), `${pad} ${piece}`).toContain("harbour office");
      for (const piece of [40, 41, 1000]) expect(found(bytes, piece)).toContain("солнышко and");
    }
    for (const piece of [1, 2, 3, 5, 1000]) expect(found(Buffer.concat([noise, Buffer.from(words), noise]), piece)).toContain(words);
    // Letters that two scripts have go with both.
    expect(found(Buffer.from("солнышко 12345678 東京", "utf16le"), 1000)).toMatch(/солнышко 12345678 \n(?:.*\n)*.* 12345678 東京/);
    // A gap that comes in a later piece than the letters before it.
    expect(found(Buffer.from("harbouroffice\0nine"), 13)).toContain("harbouroffice nine");
    // Letters before a zero are no part of the word after it, wherever a piece ends.
    for (const piece of [1, 3, 8, 1000]) expect(found(cat("the vcgt", Buffer.alloc(4), "harbour\0office"), piece)).toMatch(/\bharbour\b/);
    expect(found(Buffer.from([..."harbour office"].join("\0\0\0")), 3)).toContain("harbour office");
    expect(found(Buffer.from("東京都の港の事務所は九時に開く", "utf16le"), 1000)).toContain("東京都の港の事務所は九時に開く");
  });

  it("finds letters of two bytes in what has no zero and no other letters", () => {
    const words = "東京都の港の事務所は九時に開く";
    for (const piece of [40, 1000]) expect(found(cat("harbour ".repeat(20), Buffer.from(words, "utf16le")), piece, true)).toContain(words);
    expect(found(Buffer.from("harbour"), 1000, true)).toBe("harbour\n");
    // Whatever stands before them, over the end of what is read at once.
    for (const before of [65_530, 65_536, 131_066]) expect(found(cat(Buffer.alloc(before, "\xff\xfe\x80\xc1\xf9", "latin1"), Buffer.from(words, "utf16le")), 65_536)).toContain(words);
  });

  it("begins every slice of a long run of base64 as the run does, at a group of four", () => {
    const run = cat("\x89PNG\r\n\x1a\n", randomBytes(MB)).toString("base64");
    for (const piece of [65_536, 2 * MB]) for (const before of ["<p>", "x y ".repeat(40_000)]) {
      const slices: string[] = [], search = new ByteSearch((text) => { slices.push(text); return null; }, true), text = Buffer.from(`${before}${run}">`);
      for (let at = 0; at < text.length; at += piece) search.take(text.subarray(at, at + piece));
      search.end();
      const inRun = slices.slice(slices.findIndex((slice) => slice.includes(run.slice(0, 64))) + 1);
      expect(inRun.length).toBeGreaterThan(8);
      for (const slice of inRun) {
        expect(slice.slice(0, 64)).toBe(run.slice(0, 64));
        expect(run.indexOf(slice.slice(64, 164)) % 4).toBe(0);
      }
      expect(slices.at(-1)!.endsWith(`${run.slice(-100)}">`)).toBe(true);
    }
  });

  it("reads each byte a few times at most, repeated or not", () => {
    for (const bytes of [Buffer.alloc(4 * MB, 0x80), Buffer.alloc(4 * MB, "a"), Buffer.alloc(4 * MB)]) expect(found(bytes, 65_536).length).toBeLessThan(400_000);
  });

  it("cuts only what repeats itself, and all that stands beside it is there", () => {
    for (const unit of ["\0", "a", "ab", "abc", "\x01\x02\x03\x04", "abcdefgh", "harbour 1234"]) {
      const long = Buffer.from(unit.repeat(Math.ceil(100_000 / unit.length))), short = withoutRepeats(cat("before it, ", long, " after it"));
      expect(short.length, unit).toBeLessThan(700);
      expect(short.toString("latin1")).toMatch(/^before it, /);
      expect(short.toString("latin1")).toMatch(/ after it$/);
      expect((short.length - 20) % unit.length).toBe(0);
    }
    const noise = randomBytes(100_000);
    expect(withoutRepeats(noise).equals(noise)).toBe(true);
    expect(readableIn(cat(Buffer.alloc(9_000), PRIVATE, Buffer.alloc(9_000)))).toContain(PRIVATE);
  });
});

describe("the time the search takes", () => {
  /** A bitmap of one colour. */
  const flat = (wide: number, high: number): Buffer => { const size = wide * high * 3, head = cat("BM", l32(54 + size), l32(0), l32(54), l32(40), l32(wide), l32(high), Buffer.from([1, 0, 24, 0]), l32(0), l32(size), Buffer.alloc(16)); return cat(head, Buffer.alloc(size, 0x80)); };
  const prose = (size: number): string => { let text = ""; for (let i = 0; text.length < size; i++) text += `${(i * 2654435761 % 4294967296).toString(36)} harbour ${i} `; return text.slice(0, size); };
  const archive = (): Buffer => Buffer.concat(Array.from({ length: 64 }, (_, i) => cat(filled(Buffer.from(`notes/${i}.txt`), 512), prose(100 * 1024 - 512))));
  it.each<[string, string, () => Buffer, string, number]>([
    ["2 MB of one letter and a zero", "bin", () => cat(Buffer.alloc(2 * MB, "a"), "\0"), "asks", 5_000],
    ["a flat picture", "bmp", () => flat(1280, 720), "runs", 5_000],
    ["a larger flat picture", "bmp", () => flat(1920, 1080), "runs", 5_000],
    ["6 MB of text and a zero", "bin", () => cat(prose(6 * MB), "\0"), "asks", 40_000],
    ["an archive of 6.4 MB", "tar", archive, "asks", 40_000],
    ["8.7 MB in wide letters", "txt", () => Buffer.from(prose(4.35 * MB), "utf16le"), "asks", 40_000],
    ["8 MB of noise", "bin", () => randomBytes(8 * MB), "asks", 8_000],
    ["50 MB of noise", "bin", () => randomBytes(50 * MB), "asks", 20_000],
  ])("is short, once for a call, and the app goes on: %s", async (_what, ext, bytes, answer, most) => {
    const path = file(ext, bytes()), ctx = contextOf("send_file", { path }), looks = vi.spyOn(canaries, "checkCanariesInPayload");
    let longest = 0, last = performance.now();
    const ticking = setInterval(() => { longest = Math.max(longest, performance.now() - last); last = performance.now(); }, 1), from = performance.now();
    const outcome = await restrictedCallGate(ctx), took = performance.now() - from, first = looks.mock.calls.length;
    clearInterval(ticking);
    longest = Math.max(longest, performance.now() - last);
    expect(outcome.kind).toBe("continue");
    expect(ctx.asks?.length ? "asks" : "runs").toBe(answer);
    expect(took).toBeLessThan(most);
    expect(longest).toBeLessThan(3_000);
    // Judged again right before it runs: read anew, searched no more.
    await restrictionStops(ctx);
    expect(looks.mock.calls.length - first).toBeLessThanOrEqual(2);
    // Until there is something else in it, or something else to look for.
    if (ext === "bmp") {
      writeFileSync(path, cat(flat(1280, 720), marker));
      expect((await restrictionStops(ctx))?.content).toContain("hidden markers");
    }
  }, 120_000);

  it("is made again when there is more to look for", async () => {
    const path = file("txt", "the boat leaves the northern pier at seven on sunday"), ctx = contextOf("send_file", { path });
    expect((await restrictedCallGate(ctx)).kind).toBe("continue");
    recordPrivateRead(chat, { label: "an email", key: "email", correspondents: [] }, "the boat leaves the northern pier at seven on sunday");
    expect((await restrictionStops(ctx))?.content).toContain("private text the agent read");
  });
});

describe("a check that breaks", () => {
  it("asks where the place it goes to can't be told, and is refused with a marker all the same", async () => {
    const deps = { foregroundApp: async () => { throw new Error("no window"); } };
    const judge = async (text: string): Promise<string> => { const ctx = contextOf("computer", { action: "type", text }); return (await restrictedCallGate(ctx, deps)).kind !== "continue" ? "refused" : ctx.asks?.length ? "asks" : "runs"; };
    expect(await judge("hello")).toBe("asks");
    expect(await judge(`hello ${marker}`)).toBe("refused");
  });

  it("asks where what is recorded can't be read, and is refused with a marker all the same", async () => {
    vi.spyOn(ThreatEngine.prototype, "getRestrictionEvidence").mockImplementation(() => { throw new Error("no record"); });
    expect(await judged("http_request", { url: "https://a.example/", method: "POST", body: "hello" })).toBe("asks");
    expect(await judged("http_request", { url: "https://a.example/", method: "POST", body: marker })).toBe("refused");
  });

  it("is refused where the search itself has no end", async () => {
    vi.spyOn(canaries, "checkCanariesInPayload").mockImplementation(() => { throw new RangeError("too deep"); });
    expect(await judged("clipboard_write", { text: "hello" })).toBe("refused");
    expect(await judged("send_file", { path: file("txt", "hello") })).toBe("refused");
  });
});
