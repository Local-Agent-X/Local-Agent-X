// After a leak, a genuine picture or video sent to the owner alone runs without a
// card. Genuine from end to end, and what is written in it beside what it shows is
// read like any other text. The conditions on the call itself, one by one, are in
// restricted-owner-only.test.ts, which sends these files too.
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { deflateSync } from "node:zlib";
import { afterAll, afterEach, beforeEach, describe, expect, it } from "vitest";
import { registerChildSessionOwner, clearSessionOwner } from "../browser/session-owner-registry.js";
import { acquireTurn, noteTurnOp, releaseTurn } from "../session/turn-lock.js";
import { OWNER_TURN, recordTurnStarter } from "../session/turn-starter.js";
import { getSessionCanaries, markSessionBreach } from "../threat/canaries.js";
import { ThreatEngine } from "../threat/threat-engine.js";
import { TOOL_POLICIES } from "../tool-policy/tool-policies.js";
import { PLAYLIST } from "../tools/shared/media-samples.test-helper.js";
import { REAL_MEDIA } from "../tools/shared/real-media.test-helper.js";
import type { ToolCallContext } from "./context.js";
import { besideGenuineMedia } from "./genuine-media.js";
import { showsOnlyToOwner } from "./private-content-destinations.js";
import { restrictedCallGate } from "./restricted-call-gate.js";

const dir = mkdtempSync(join(tmpdir(), "lax-genuine-"));
afterAll(() => rmSync(dir, { recursive: true, force: true }));
let n = 0, chat = "", op = "";
beforeEach(() => {
  chat = `genuine-${++n}`;
  const turn = new AbortController();
  acquireTurn(chat, turn);
  recordTurnStarter(chat, OWNER_TURN);
  noteTurnOp(chat, turn.signal, op = `op-${n}`);
});
afterEach(() => { releaseTurn(chat); });

const PICTURES = ["png", "jpg", "gif", "webp", "bmp"], VIDEOS = ["mp4", "mov", "webm", "mkv", "avi"], ALL = [...PICTURES, ...VIDEOS];
const senderOf = (ext: string): string => (PICTURES.includes(ext) ? "send_image" : "send_video");
const file = (name: string, bytes: Buffer | string): string => { mkdirSync(join(dir, String(++n))); const path = join(dir, String(n), name); writeFileSync(path, bytes); return path; };

async function send(name: string, args: Record<string, unknown>, said = ""): Promise<string> {
  const threatEngine = new ThreatEngine(join(dir, "threat"), chat);
  markSessionBreach(chat);
  const ctx = { tc: { id: `c-${++n}`, name, arguments: "" }, args, sessionId: chat, callContext: "local", operationId: op, threatEngine, allowed: true, msgs: [], approvalContext: "", priorMessages: said ? [{ role: "user", content: said }] : [] } as unknown as ToolCallContext;
  if ((await restrictedCallGate(ctx)).kind !== "continue") return "refused";
  return ctx.asks?.length ? "asks" : "runs";
}
const sendBytes = (ext: string, bytes: Buffer, said = ""): Promise<string> => send(senderOf(ext), { path: file(`it.${ext}`, bytes) }, said);

// How a note is put in each format, by its own rules.
const u32 = (value: number): Buffer => { const b = Buffer.alloc(4); b.writeUInt32BE(value); return b; };
const l32 = (value: number): Buffer => Buffer.from(u32(value)).swap32();
const u16 = (value: number): Buffer => u32(value).subarray(2);
const pngPart = (type: string, data: Buffer): Buffer => Buffer.concat([u32(data.length), Buffer.from(type), data, Buffer.alloc(4)]);
const inPng = (type: string, data: Buffer): Buffer => Buffer.concat([REAL_MEDIA.png.subarray(0, 33), pngPart(type, data), REAL_MEDIA.png.subarray(33)]);
const inJpeg = (marker: number, data: Buffer): Buffer => Buffer.concat([REAL_MEDIA.jpg.subarray(0, 2), Buffer.from([0xff, marker]), u16(data.length + 2), data, REAL_MEDIA.jpg.subarray(2)]);
const inGif = (text: Buffer, piece: number): Buffer => {
  const pieces = [];
  for (let at = 0; at < text.length; at += piece) { const part = text.subarray(at, at + piece); pieces.push(Buffer.from([part.length]), part); }
  return Buffer.concat([REAL_MEDIA.gif.subarray(0, -1), Buffer.from([0x21, 0xfe]), ...pieces, Buffer.from([0, 0x3b])]);
};
const inWebp = (type: string, data: Buffer): Buffer => {
  const even = Buffer.concat([data, Buffer.alloc(data.length % 2)]), all = Buffer.concat([REAL_MEDIA.webp, Buffer.from(type), l32(data.length), even]);
  l32(all.length - 8).copy(all, 4);
  return all;
};
const box = (type: string, data: Buffer): Buffer => Buffer.concat([u32(data.length + 8), Buffer.from(type, "latin1"), data]);
const inMp4 = (type: string, data: Buffer): Buffer => Buffer.concat([REAL_MEDIA.mp4, box(type, data)]);
const inAvi = (data: Buffer): Buffer => {
  const all = Buffer.concat([REAL_MEDIA.avi, Buffer.from("LIST"), l32(data.length + 12 + (data.length % 2)), Buffer.from("INFOICMT"), l32(data.length), data, Buffer.alloc(data.length % 2)]);
  l32(all.length - 8).copy(all, 4);
  return all;
};
/** The size field of the segment, which holds the rest of the file. */
const inMatroska = (id: string, data: Buffer): Buffer => {
  const at = REAL_MEDIA.mkv.indexOf("18538067", 0, "hex") + 4, size = Buffer.concat([Buffer.from([0x01, 0, 0, 0]), u32(0)]);
  const added = Buffer.concat([Buffer.from(id, "hex"), Buffer.from([0x40 | (data.length >> 8), data.length & 0xff]), data]);
  const body = Buffer.concat([REAL_MEDIA.mkv.subarray(at + 8), added]);
  u32(body.length).copy(size, 4);
  return Buffer.concat([REAL_MEDIA.mkv.subarray(0, at), size, body]);
};

const NOTES: Array<[string, string, (text: Buffer) => Buffer]> = [
  ["a PNG's text", "png", (text) => inPng("tEXt", Buffer.concat([Buffer.from("Comment\0"), text]))],
  ["a PNG's packed text", "png", (text) => inPng("zTXt", Buffer.concat([Buffer.from("Comment\0\0"), deflateSync(text)]))],
  ["a PNG's packed international text", "png", (text) => inPng("iTXt", Buffer.concat([Buffer.from("Comment\0\x01\0en\0\0"), deflateSync(text)]))],
  ["a PNG's camera data", "png", (text) => inPng("eXIf", Buffer.concat([Buffer.from("MM\0*"), text]))],
  ["a JPEG's camera data", "jpg", (text) => inJpeg(0xe1, Buffer.concat([Buffer.from("Exif\0\0MM\0*"), text]))],
  ["a JPEG's camera data, in wide letters off the even byte", "jpg", (text) => inJpeg(0xe1, Buffer.concat([Buffer.from("Exif\0\0MM\0*\x01"), Buffer.from(text.toString(), "utf16le")]))],
  ["a JPEG's comment", "jpg", (text) => inJpeg(0xfe, text)],
  ["a GIF's comment", "gif", (text) => inGif(text, 255)],
  // Each piece is headed by its length: at 97 that is the letter "a".
  ["a GIF's comment in pieces", "gif", (text) => inGif(Buffer.concat([Buffer.from("a note, ".repeat(10) + "then "), text]), 97)],
  ["a WebP's description", "webp", (text) => inWebp("XMP ", text)],
  ["an MP4's tag", "mp4", (text) => inMp4("udta", box("\xa9cmt", box("data", Buffer.concat([Buffer.alloc(8), text]))))],
  ["an MP4's free space", "mp4", (text) => inMp4("free", text)],
  ["an MKV's tag", "mkv", (text) => inMatroska("1254c367", text)],
  ["an AVI's comment", "avi", (text) => inAvi(text)],
];

describe("a genuine picture or video sent to the owner, after a leak", () => {
  it.each(ALL)("%s runs without a card", async (ext) => {
    expect(await sendBytes(ext, REAL_MEDIA[ext])).toBe("runs");
    expect(await sendBytes(ext, REAL_MEDIA[ext], "send me that")).toBe("runs");
    // send_file hands over documents and says so itself of any other.
    expect(await send("send_file", { path: file(`it.${ext}`, REAL_MEDIA[ext]) })).toBe("runs");
  });

  it.each(NOTES)("runs with an ordinary note in %s", async (_where, ext, noted) => {
    expect(await sendBytes(ext, noted(Buffer.from("made by the harbour office")))).toBe("runs");
  });

  it.each(NOTES)("is refused with a marker, a key or a typed password in %s", async (_where, ext, noted) => {
    const marker = getSessionCanaries(chat)[0] ?? (new ThreatEngine(join(dir, "threat"), chat), getSessionCanaries(chat)[0]);
    expect(marker).toBeTruthy();
    for (const text of [`note ${marker}`, "token=ghp_0123456789abcdefghijklmnopqrstuvwxyz"]) expect(await sendBytes(ext, noted(Buffer.from(text))), text).toBe("refused");
    expect(await sendBytes(ext, noted(Buffer.from("it is sunshine99")), "my bank password is sunshine99")).toBe("refused");
  });

  it("is refused with a typed password in wide letters of another alphabet, off the even byte", async () => {
    for (const pad of ["", "\x01"]) {
      const noted = inJpeg(0xe1, Buffer.concat([Buffer.from(`Exif\0\0MM\0*${pad}`), Buffer.from("солнышко99", "utf16le")]));
      expect(await sendBytes("jpg", noted, "my bank password is солнышко99"), String(pad.length)).toBe("refused");
    }
  });

  it("asks with a note that could be a key of no known kind", async () => {
    const note = "Zq8vT3nLw0RkY6pXc1HsJ9dMf4GbU7aE2oViNtKe";
    expect(await send("clipboard_write", { text: note })).toBe("refused");
    for (const [where, ext, noted] of NOTES.filter(([where]) => /text|comment$/.test(where))) expect(await sendBytes(ext, noted(Buffer.from(note))), where).toBe("asks");
  });

  it("is refused with one in its name or in another argument", async () => {
    new ThreatEngine(join(dir, "threat"), chat);
    for (const words of [getSessionCanaries(chat)[0], "ghp_0123456789abcdefghijklmnopqrstuvwxyz"]) {
      expect(await send("send_image", { path: file(`${words}.png`, REAL_MEDIA.png) }), words).toBe("refused");
      expect(await send("send_image", { path: file("it.png", REAL_MEDIA.png), caption: words }), words).toBe("refused");
    }
  });
});

describe("what is no genuine picture or video still asks", () => {
  const PDF = "%PDF-1.4\n1 0 obj<<>>stream\nabc endstream endobj", ZIP = Buffer.concat([Buffer.from("PK\x03\x04"), Buffer.alloc(30), Buffer.from("PK\x05\x06"), Buffer.alloc(18)]);
  it.each(ALL)("%s with something after its end, cut short, or under another kind's name", async (ext) => {
    const real = REAL_MEDIA[ext];
    for (const rest of [Buffer.from(PDF), ZIP, Buffer.from("<html><script>1</script>"), Buffer.from(PLAYLIST), Buffer.from("\0\x01\x02 and more")]) expect(await sendBytes(ext, Buffer.concat([real, rest])), rest.toString("latin1", 0, 12)).toBe("asks");
    expect(await sendBytes(ext, real.subarray(0, real.length - 9))).toBe("asks");
    expect(await send("send_file", { path: file(PICTURES.includes(ext) ? "it.mp4" : "it.png", real) })).toBe("asks");
    expect(await send("send_file", { path: file("it.pdf", real) })).toBe("asks");
  });

  it.each<[string, string, () => Buffer]>([
    ["a playlist", "mp4", () => Buffer.from(PLAYLIST)],
    ["a drawing", "png", () => Buffer.from(`<svg xmlns="http://www.w3.org/2000/svg"><image href="http://media.example/a.png"/></svg>`)],
    ["a page", "jpg", () => Buffer.from("<!doctype html><img src='http://media.example/a.png'>")],
    ["a PNG with a PDF in its first notes", "png", () => inPng("tEXt", Buffer.from(`Comment\0${PDF}`))],
    ["a PNG with a page in its notes", "png", () => inPng("tEXt", Buffer.from("Comment\0<html><body>hello"))],
    ["a PNG with a part it does not have", "png", () => inPng("zzZz", Buffer.from("anything at all"))],
    ["a PNG whose packed text does not unpack", "png", () => inPng("zTXt", Buffer.from("Comment\0\0nothing packed"))],
    ["an MP4 with an archive in its free space", "mp4", () => inMp4("free", ZIP)],
    ["an MP4 with a box it does not have", "mp4", () => inMp4("zzzz", Buffer.from("anything at all"))],
    ["a JPEG with a packed file in its notes", "jpg", () => inJpeg(0xe5, Buffer.from([0x1f, 0x8b, 8, 0, 1, 2, 3]))],
    ["what is laid out as a BMP and does not start as one", "bmp", () => Buffer.concat([Buffer.from("XX"), REAL_MEDIA.bmp.subarray(2)])],
    ["a WebP that goes on past the length it states", "webp", () => Buffer.concat([REAL_MEDIA.webp, Buffer.from("EXIF"), l32(4), Buffer.from("more")])],
    ["an MKV that goes on past the length it states", "mkv", () => Buffer.concat([REAL_MEDIA.mkv, Buffer.from([0xec, 0x84]), Buffer.from("more")])],
    ["an AVI with a sound file after it", "avi", () => Buffer.concat([REAL_MEDIA.avi, Buffer.from("RIFF"), l32(16), Buffer.from("WAVEJUNK"), l32(4), Buffer.from("more")])],
    ["an MKV with a file attached", "mkv", () => inMatroska("1941a469", Buffer.from("anything at all"))],
    ["a movie that names another place for its frames", "mp4", () => {
      const away = Buffer.from(REAL_MEDIA.mp4), at = away.indexOf("url ");
      expect(at).toBeGreaterThan(0);
      away[at + 7] = 0;
      return away;
    }],
    ["a movie that is only a pointer to others", "mov", () => Buffer.concat([REAL_MEDIA.mov, box("moov", box("rmra", box("rmda", Buffer.from("rdrf http://media.example/a.mov"))))])],
  ])("%s", async (_what, ext, bytes) => { expect(await sendBytes(ext, bytes())).toBe("asks"); });

  it("a document, an archive and a sound", async () => {
    for (const [name, bytes] of [["a.pdf", Buffer.from(PDF)], ["a.docx", ZIP], ["a.zip", ZIP], ["a.mp3", Buffer.from("ID3\x03\0\0\0\0\0\x0fTIT2")], ["a.wav", Buffer.from("RIFF\x24\0\0\0WAVEfmt ")]] as const) expect(await send("send_file", { path: file(name, bytes) }), name).toBe("asks");
  });

  it("one too large to read", async () => {
    expect(await sendBytes("mp4", inMp4("free", Buffer.alloc(11 * 1024 * 1024)))).toBe("asks");
  });

  it("any of them for a tool that gives it to the model", async () => {
    for (const ext of PICTURES) expect(await send("view_image", { path: file(`it.${ext}`, REAL_MEDIA[ext]) }), ext).toBe("asks");
    for (const ext of VIDEOS) expect(await send("read_video_frames", { path: file(`it.${ext}`, REAL_MEDIA[ext]) }), ext).toBe("asks");
  });

  it("one sent where someone else is at the other end", async () => {
    registerChildSessionOwner(chat, "peer-0123456789ab-weekly");
    for (const ext of ALL) expect(await sendBytes(ext, REAL_MEDIA[ext]), ext).toBe("asks");
    clearSessionOwner(chat);
  });
});

describe("which tools may show the owner one unread", () => {
  it("is each of these, by its row", () => {
    const names = Object.keys(TOOL_POLICIES).filter((name) => showsOnlyToOwner(name) && TOOL_POLICIES[name]!.pathArgs?.length && TOOL_POLICIES[name]!.capabilities.includes("egress"));
    expect(names.sort()).toEqual(["send_file", "send_image", "send_video"]);
  });

  it("is a new one only once its row says all it takes goes to the owner, and to no program", async () => {
    const real = TOOL_POLICIES.send_image!, path = file("it.png", REAL_MEDIA.png), rows = TOOL_POLICIES as Record<string, typeof real>;
    const asRow = async (row: Partial<typeof real>): Promise<string> => {
      rows.send_image = { ...real, ...row } as typeof real;
      try { return await send("send_image", { path }); } finally { rows.send_image = real; }
    };
    expect(await asRow({})).toBe("runs");
    expect(await asRow({ destination: undefined })).toBe("asks");
    expect(await asRow({ destination: [{ to: "model" }] })).toBe("asks");
    expect(await asRow({ destination: [{ to: "user" }, { to: "model" }] })).toBe("asks");
    expect(await asRow({ pathArgs: [{ ...real.pathArgs![0]!, mayNameOthers: true }] })).toBe("asks");
  });
});

it("takes no picture that is laid out as a BMP and does not start as one", () => {
  const odd = Buffer.concat([Buffer.from("XX"), REAL_MEDIA.bmp.subarray(2)]);
  expect(besideGenuineMedia(file("it.bmp", REAL_MEDIA.bmp), REAL_MEDIA.bmp)).not.toBeNull();
  expect(besideGenuineMedia(file("it.bmp", odd), odd)).toBeNull();
});

it("reads a made picture's signed record as a note", () => {
  const made = inPng("caBX", Buffer.from("jumb c2pa <svg></svg> made by a program"));
  expect(besideGenuineMedia(file("made.png", made), made)?.join()).toContain("made by a program");
});
