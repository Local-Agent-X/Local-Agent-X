// What one very long word of a message costs, and where its ends are trimmed.
import { afterAll, afterEach, describe, expect, it, vi } from "vitest";
import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { projectDirsNamedIn } from "./project-markers.js";

const looked = vi.hoisted(() => ({ at: [] as string[] }));
vi.mock("node:fs", async (importOriginal) => {
  const fs = await importOriginal<typeof import("node:fs")>();
  return { ...fs, statSync: (path: string) => { looked.at.push(path); return fs.statSync(path); } };
});

const root = mkdtempSync(join(tmpdir(), "lax-project-markers-long-"));
afterEach(() => { looked.at = []; vi.restoreAllMocks(); });
afterAll(() => rmSync(root, { recursive: true, force: true }));

const cpuMs = (run: () => void): number => {
  const before = process.cpuUsage();
  run();
  const { user, system } = process.cpuUsage(before);
  return (user + system) / 1000;
};

describe("one very long word", () => {
  const words: ReadonlyArray<[string, (length: number) => string]> = [
    ["box-drawing lines", (n) => `я${"═".repeat(n)}я`],
    ["fullwidth punctuation", (n) => `я${"！".repeat(n)}я`],
    ["emoji", (n) => `я${"🎉".repeat(n)}я`],
    ["combining marks", (n) => "\u0301\u0323".repeat(n / 2)],
  ];

  // Trimming that starts again at every character takes seconds of processor
  // time at 20,000 characters and minutes at 200,000; one pass takes
  // milliseconds at both. The short word is checked first so that a slow trim
  // fails here in seconds and never reaches the long one.
  it.each(words)("is read in one pass: %s", (_what, word) => {
    for (const length of [20_000, 200_000]) {
      const message = word(length);
      expect(cpuMs(() => projectDirsNamedIn(message, root)), `${length} characters`).toBeLessThan(1500);
    }
    expect(looked.at).toEqual([]);
  }, 120_000);

  it.each(words)("is dropped before its accents are respelled: %s", (_what, word) => {
    const normalize = vi.spyOn(String.prototype, "normalize");
    projectDirsNamedIn(`${word(2000)} café`, root);
    const lengths = normalize.mock.contexts.map((text) => String(text).length);
    normalize.mockRestore();
    expect(lengths).toContain(4);
    expect(Math.max(...lengths)).toBeLessThanOrEqual(80);
  });
});

describe("the ends of a word", () => {
  it.each([
    ["long runs on both sides", `${"═".repeat(5000)}магазин${"！".repeat(5000)}`, "магазин"],
    ["emoji on both sides", "🎉🎉магазин🎉🎉", "магазин"],
    ["letters written as surrogate pairs", "🎉𠮷野家𠮷🎉", "𠮷野家𠮷"],
    ["one letter written as a surrogate pair", "«𠮷»", "𠮷"],
    ["halves of surrogate pairs", "\udf89\ud83cмагазин\udf89\ud83c", "магазин"],
  ])("are trimmed by whole characters: %s", (_what, word, name) => {
    mkdirSync(join(root, name), { recursive: true });
    expect(projectDirsNamedIn(word, root)).toEqual([root, join(root, name)]);
  });
});
