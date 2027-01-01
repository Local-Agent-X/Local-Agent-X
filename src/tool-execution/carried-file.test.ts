// After a leak, what a file of any size shows is looked for before it is sent, or it is
// not sent: a marker, a key, a typed password or private text refuses the call wherever
// in the file it stands, and a yes does not let it out.
import { mkdtempSync, openSync, closeSync, ftruncateSync, rmSync, writeFileSync, writeSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { deflateSync } from "node:zlib";
import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import * as media from "../media-check/index.js";
import { inPng } from "../media-check/notes.test-helper.js";
import { acquireTurn, noteTurnOp, releaseTurn } from "../session/turn-lock.js";
import { OWNER_TURN, recordTurnStarter } from "../session/turn-starter.js";
import { getSessionCanaries, markSessionBreach } from "../threat/canaries.js";
import { ThreatEngine } from "../threat/threat-engine.js";
import { MOST_AT_ONCE, MOST_SEARCHED, openPlainFile, SEARCH_TIME, searchPlainFile } from "./carried-file.js";
import { FORMATS_TIME } from "./carried-private.js";
import type { ToolCallContext } from "./context.js";
import { restrictedCallGate } from "./restricted-call-gate.js";

const dir = mkdtempSync(join(tmpdir(), "lax-carried-")), MB = 1024 * 1024;
afterAll(() => rmSync(dir, { recursive: true, force: true }));
let n = 0, chat = "", op = "";
beforeEach(() => {
  chat = `carried-${++n}`;
  const turn = new AbortController();
  acquireTurn(chat, turn);
  recordTurnStarter(chat, OWNER_TURN);
  noteTurnOp(chat, turn.signal, op = `op-${n}`);
});
afterEach(() => { vi.restoreAllMocks(); releaseTurn(chat); });
const markerOf = (): string => { new ThreatEngine(join(dir, "threat"), chat); return getSessionCanaries(chat)[0]; };

async function judged(name: string, args: Record<string, unknown>, said = ""): Promise<{ answer: string; words: string; checked?: string[] }> {
  const threatEngine = new ThreatEngine(join(dir, "threat"), chat);
  markSessionBreach(chat);
  const ctx = { tc: { id: `c-${++n}`, name, arguments: "" }, args, sessionId: chat, callContext: "local", operationId: op, threatEngine, allowed: true, msgs: [], approvalContext: "", priorMessages: said ? [{ role: "user", content: said }] : [] } as unknown as ToolCallContext;
  const outcome = await restrictedCallGate(ctx);
  if (outcome.kind !== "continue") return { answer: "refused", words: JSON.stringify(ctx.msgs) };
  return { checked: ctx.checkedFiles, answer: ctx.asks?.length ? "asks" : "runs", words: ctx.asks?.map((ask) => ask.reason).join() ?? "" };
}

/** A file of `size` bytes that are mostly zeros, with `words` at `at`. */
function large(size: number, at = 0, words: Buffer | string = ""): string {
  const path = join(dir, `${++n}.mp4`), fd = openSync(path, "w");
  try { writeSync(fd, Buffer.from("\0\0\0\x18ftypisom", "latin1")); ftruncateSync(fd, size); if (words.length > 0) writeSync(fd, Buffer.from(words), 0, words.length, at); } finally { closeSync(fd); }
  return path;
}
const SENDS: Array<[string, (path: string) => Record<string, unknown>]> = [
  ["telegram_send", (path) => ({ text: "m", video: path })], ["email_send", (path) => ({ to: "someone@example.com", subject: "s", body: "b", attachments: JSON.stringify([path]) })], ["send_video", (path) => ({ path })],
];

describe("a file too large to read at once", () => {
  it.each(SENDS)("is refused by %s with a marker or a key, wherever it stands", async (name, args) => {
    const marker = ` ${markerOf()} `, piece = 2 * MB;
    for (const [size, at] of [[MOST_AT_ONCE + 1, 5_000], [MOST_AT_ONCE + 200, MOST_AT_ONCE + 100], [50 * MB, 3 * piece - 10], [50 * MB, 50 * MB - 200]]) {
      expect((await judged(name, args(large(size, at, marker)))).answer, `${size} ${at}`).toBe("refused");
    }
    expect((await judged(name, args(large(MOST_AT_ONCE + 1, 9 * MB, " ghp_0123456789abcdefghijklmnopqrstuvwxyz ")))).answer).toBe("refused");
    expect((await judged(name, args(large(MOST_AT_ONCE + 1)))).answer).toBe("asks");
  }, 120_000);

  it("is refused with a marker in wide letters, or with zeros between its letters across the pieces", async () => {
    const marker = markerOf(), piece = 2 * MB;
    for (const at of [piece - 21, piece - 20]) expect((await judged("send_video", { path: large(12 * MB, at, Buffer.from(` ${marker} `, "utf16le")) })).answer, String(at)).toBe("refused");
    // Letters that only a wide reading shows, over the end of a piece.
    for (const at of [piece - 11, piece - 10]) expect((await judged("send_video", { path: large(12 * MB, at, Buffer.from("солнышко99", "utf16le")) }, "my bank password is солнышко99")).answer, String(at)).toBe("refused");
    const apart = Buffer.from([...` ${marker} `].join("\0".repeat(20_000)));
    expect((await judged("send_video", { path: large(12 * MB, piece - 200_000, apart) })).answer).toBe("refused");
  }, 60_000);

  it("is refused as text with a typed password", async () => {
    const path = join(dir, `${++n}.txt`), line = "the harbour office opens at nine on every day but one\n";
    writeFileSync(path, line.repeat(Math.ceil((11 * MB) / line.length)) + "it is sunshine99\n");
    expect((await judged("send_file", { path }, "my bank password is sunshine99")).answer).toBe("refused");
    expect((await judged("send_file", { path })).answer).toBe("asks");
    const over = join(dir, `${++n}.txt`), start = line.repeat(Math.ceil((2 * MB) / line.length)).slice(0, 2 * MB - 6);
    writeFileSync(over, `${start}\nsunshine99\n${line.repeat(Math.ceil((9 * MB) / line.length))}`);
    expect((await judged("send_file", { path: over }, "my bank password is sunshine99")).answer).toBe("refused");
  }, 120_000);

  it("is not sent past the size that is searched, nor when the search takes too long", async () => {
    const over = await judged("telegram_send", { text: "m", video: large(MOST_SEARCHED + 1) });
    expect(over.answer).toBe("refused");
    expect(over.words).toContain("this telegram_send call carries a file too large to search for passwords, keys and private text (2 GB or more). It has not run, and the user was not asked: a yes would not let it out.");
    const real = { ...SEARCH_TIME };
    try {
      Object.assign(SEARCH_TIME, { ms: -1, msPerMb: 0 });
      const slow = await judged("telegram_send", { text: "m", video: large(MOST_AT_ONCE + 1) });
      expect(slow.answer).toBe("refused");
      expect(slow.words).toContain("a file that could not be searched to its end for passwords, keys and private text");
    } finally { Object.assign(SEARCH_TIME, real); }
  });

  it("is told by the bytes that were searched, and the app goes on meanwhile", async () => {
    const path = large(12 * MB, 11 * MB, "words"), { createHash } = await import("node:crypto"), { readFileSync } = await import("node:fs");
    let turns = 0;
    const ticking = setInterval(() => { turns++; }, 1);
    const searched = await openPlainFile(path, 12 * MB);
    expect(await searchPlainFile(path, searched!, () => null)).toBe(null);
    clearInterval(ticking);
    expect(searched).toEqual({ bytes: null, whole: false, readsAsText: false, digest: createHash("sha256").update(readFileSync(path)).digest("hex") });
    expect(turns).toBeGreaterThan(1);
    // And that is what the tool is held to.
    expect((await judged("send_video", { path })).checked).toEqual([searched!.digest]);
    // One that changed before it was searched is not taken for what it was.
    writeFileSync(path, Buffer.alloc(12 * MB, 7));
    expect(await searchPlainFile(path, searched!, () => null)).toContain("could not be searched to its end");
  });
});

describe("the time a check takes", () => {
  const png = (words: Buffer | string): string => { const path = join(dir, `${++n}.png`); writeFileSync(path, inPng("zTXt", Buffer.concat([Buffer.from("Comment\0\0"), deflateSync(words)]))); return path; };
  it.each(SENDS.filter(([name]) => name !== "send_video").concat([["send_image", (path) => ({ path })]]))("is short in %s for a million zeros and a letter, which asks", async (name, args) => {
    const path = png(Buffer.concat([Buffer.alloc(1_000_000), Buffer.from("x")])), from = performance.now();
    expect((await judged(name, name === "telegram_send" ? { text: "m", image: path } : args(path))).answer).toBe("asks");
    expect(performance.now() - from).toBeLessThan(3_000);
  });

  it("has one limit for all the formats in a call, past which it asks and what the bytes show still refuses", async () => {
    const plain = png("made by the harbour office"), real = FORMATS_TIME.ms, marked = join(dir, `${++n}.png`);
    writeFileSync(marked, inPng("tEXt", Buffer.from(`Comment\0 ${markerOf()}`)));
    expect((await judged("send_image", { path: plain })).answer).toBe("runs");
    try {
      FORMATS_TIME.ms = -1;
      expect((await judged("send_image", { path: plain })).answer).toBe("asks");
      expect((await judged("send_image", { path: marked })).answer).toBe("refused");
    } finally { FORMATS_TIME.ms = real; }
    // The search of the words is inside it as well.
    const read = media.readMedia, late = vi.spyOn(media, "readMedia").mockImplementation(async (bytes, seen, until) => { const all = await read(bytes, seen, until); while (until! < performance.now() + 1_000 && performance.now() <= until!) await new Promise((go) => setTimeout(go, 50)); return all; });
    try { FORMATS_TIME.ms = 300; expect((await judged("send_image", { path: plain })).answer).toBe("asks"); } finally { FORMATS_TIME.ms = real; }
    expect(late).toHaveBeenCalledTimes(2);
  });
});
