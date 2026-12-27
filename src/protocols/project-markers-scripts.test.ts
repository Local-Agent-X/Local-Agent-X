// The project folders a message names, when the folder's name is not ASCII.
import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { mkdirSync, mkdtempSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, dirname, join } from "node:path";
import { projectDirsNamedIn, projectMarkerHitIn } from "./project-markers.js";
import type { Protocol } from "./types.js";

const looked = vi.hoisted(() => ({ at: [] as string[] }));
vi.mock("node:fs", async (importOriginal) => {
  const fs = await importOriginal<typeof import("node:fs")>();
  return { ...fs, statSync: (path: string) => { looked.at.push(path); return fs.statSync(path); } };
});

/** The lookup as it was when it read ASCII names only, kept to compare with. */
function asciiDirsNamedIn(message: string, root: string): string[] {
  const dirs = [root];
  const seen = new Set<string>();
  for (const raw of message.split(/\s+/).slice(0, 200)) {
    const token = raw.replace(/^[^\w.-]+|[^\w.-]+$/g, "");
    if (!token || token.length > 80 || seen.has(token) || token.includes("..") || /^[.-]/.test(token)) continue;
    seen.add(token);
    const dir = join(root, token);
    try { if (statSync(dir).isDirectory()) dirs.push(dir); } catch { /* not a directory */ }
    if (dirs.length >= 12) break;
  }
  return dirs;
}

const made: string[] = [];
let root: string;
beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), "lax-project-markers-scripts-"));
  made.push(root);
});
afterEach(() => { looked.at = []; });
afterAll(() => { for (const dir of made) rmSync(dir, { recursive: true, force: true }); });

const folder = (name: string): string => {
  mkdirSync(join(root, name), { recursive: true });
  writeFileSync(join(root, name, "marker.json"), "{}");
  return join(root, name);
};
const marked = { projectMarkers: ["marker.json"] } as Protocol;
const lookups = (run: () => string[]): string[] => {
  looked.at = [];
  run();
  return looked.at;
};

/** The same pseudo-random numbers on every run. */
function randomFrom(seed: number): (below: number) => number {
  let state = seed;
  return (below) => {
    state = (Math.imul(state, 1664525) + 1013904223) >>> 0;
    return Math.floor((state / 2 ** 32) * below);
  };
}
const textFrom = (alphabet: readonly string[], length: number, next: (below: number) => number): string =>
  Array.from({ length }, () => alphabet[next(alphabet.length)]).join("");

describe("a folder named in another script", () => {
  it.each([
    ["Russian", "проект-магазин", "Добавь таблицу в проект-магазин, пожалуйста"],
    ["Russian, quoted", "магазин", "открой «магазин»!"],
    ["Chinese", "商店", "打开 （商店）。 谢谢"],
    ["Arabic", "متجر", "افتح مشروع متجر، من فضلك"],
    ["Hindi, ending in a vowel sign", "मेरी-दुकानें", "खोलो मेरी-दुकानें।"],
    ["Korean", "가게", "프로젝트 '가게' 열어줘"],
    ["accented Latin", "tienda-café", "abre «tienda-café», por favor"],
  ])("is found: %s", (_script, name, message) => {
    const dir = folder(name);
    const dirs = projectDirsNamedIn(message, root);
    expect(dirs).toEqual([root, dir]);
    expect(projectMarkerHitIn(dirs)(marked)).toBe(true);
  });

  it.each([
    ["at the end", "tienda-café"],
    ["in the middle", "café-tienda"],
  ])("is found when disk and message spell an accent differently: %s", (_where, name) => {
    for (const [stored, written] of [["NFC", "NFD"], ["NFD", "NFC"], ["NFD", "NFD"], ["NFC", "NFC"]] as const) {
      rmSync(join(root, name.normalize("NFC")), { recursive: true, force: true });
      rmSync(join(root, name.normalize("NFD")), { recursive: true, force: true });
      folder(name.normalize(stored));
      const dirs = projectDirsNamedIn(`abre (${name.normalize(written)})`, root);
      expect(dirs, `${stored} on disk, ${written} in the message`).toHaveLength(2);
      expect(projectMarkerHitIn(dirs)(marked)).toBe(true);
    }
  });

  it("is the one spelled as written when both spellings exist, once however often it is named", () => {
    folder("café".normalize("NFC"));
    const written = folder("café".normalize("NFD"));
    const word = "café".normalize("NFD");
    expect(projectDirsNamedIn(`${word}, ${word} «${word}»`, root)).toEqual([root, written]);
  });

  it("comes after every folder found by its ASCII name, and never takes one's place", () => {
    const shop = folder("магазин");
    const ascii = Array.from({ length: 11 }, (_, i) => folder(`app-${i}`));
    expect(projectDirsNamedIn("магазин app-0 app-1", root)).toEqual([root, ascii[0], ascii[1], shop]);
    expect(projectDirsNamedIn(`магазин ${ascii.map((d) => basename(d)).join(" ")}`, root)).toEqual([root, ...ascii]);
  });

  it("is held to the same caps", () => {
    const names = Array.from({ length: 14 }, (_, i) => `магазин-${i}я`);
    const all = names.map(folder);
    expect(projectDirsNamedIn(names.join(" "), root)).toEqual([root, ...all.slice(0, 11)]);
    const late = (before: number) => projectDirsNamedIn(`${"x ".repeat(before)}${names[0]}`, root);
    expect(late(199)).toEqual([root, all[0]]);
    expect(late(200)).toEqual([root]);
    expect(lookups(() => projectDirsNamedIn("я".repeat(81), root))).toEqual([]);
    expect(lookups(() => projectDirsNamedIn("я".repeat(80), root))).toHaveLength(1);
  });
});

describe("what a word in another script may look up", () => {
  it.each([
    "проект/секрет", "проект\\секрет", "/проект/секрет", "C:проект", "C:\\проект", "я:поток",
    "../проект", "..\\проект", "проект/../../секрет", "проект..", "..проект", "．.проект", ".проект", "-проект",
  ])("adds no lookup for %s", (word) => {
    folder("проект");
    folder(join("проект", "секрет"));
    const before = lookups(() => asciiDirsNamedIn(word, root));
    expect(lookups(() => projectDirsNamedIn(word, root))).toEqual(before);
    expect(projectDirsNamedIn(word, root)).toEqual([root]);
  });

  it("is nothing for dots and slashes of other scripts alone", () => {
    expect(lookups(() => projectDirsNamedIn("．． ․․ ‥ … ．．／ ∕ ＼ 。。 ：", root))).toEqual([]);
  });

  it("is always one name directly under the root, at most six times a word", () => {
    const next = randomFrom(7);
    const alphabet = [..."aя商é한e", ..."．․‥…／∕⧵＼：≮;`", ..."/\\:.-~«»", "\u0301", "\u0338", "\u202e", "\u200d", "\u037e", "\u212b", "\u0000"];
    let added = 0;
    for (let i = 0; i < 4000; i++) {
      const word = textFrom(alphabet, 1 + next(9), next);
      const before = lookups(() => asciiDirsNamedIn(word, root));
      const now = lookups(() => projectDirsNamedIn(word, root));
      expect(now.slice(0, before.length), word).toEqual(before);
      expect(now.length, word).toBeLessThanOrEqual(6);
      for (const path of now.slice(before.length)) {
        added++;
        expect(dirname(path), JSON.stringify(word)).toBe(root);
        expect(basename(path)).not.toMatch(/^[.-]|\.\.|[\\/:]/);
      }
    }
    expect(added).toBeGreaterThan(500);
  });
});

describe("a folder with an ASCII name", () => {
  it("is found with punctuation, or another script's letters, around it", () => {
    const api = folder("acme-api");
    for (const message of ["(acme-api),", "«acme-api»", "/acme-api/", "acme-api에서 표를 추가해줘", "в acme-api!"]) {
      expect(projectDirsNamedIn(message, root), message).toEqual([root, api]);
    }
  });

  it("keeps its place when the word with the letters around it is a folder too", () => {
    const [api, glued, site] = ["acme-api", "acme-api에서", "acme-site"].map(folder);
    expect(projectDirsNamedIn("acme-api에서 acme-site", root)).toEqual([root, api, site, glued]);
  });

  it("is looked up exactly as before in any ASCII message", () => {
    // Many, so that some message names the twelve that fill the cap on Linux too:
    // there `a.` is no folder, while Windows drops the dot and finds `a` again.
    const names = [
      "a", "b", "ab", "a-b", "a.b", "b_a", "1", "a1", "ba", "bb", "aa", "b1", "1a", "11",
      "1b", "aaa", "aab", "aba", "baa", "abb", "bab", "bba", "bbb", "a_", "b_", "1_", "a-", "b-", "1-",
    ];
    names.forEach(folder);
    folder(join("a", "b"));
    const next = randomFrom(11);
    const alphabet = [..."aaabbb11", ..."-_./\\:,;!?()'\"", " ", " ", " ", "\n"];
    let full = 0;
    for (let i = 0; i < 1500; i++) {
      const message = textFrom(alphabet, next(i % 10 === 0 ? 1500 : 40), next);
      let before: string[] = [];
      let now: string[] = [];
      const lookedBefore = lookups(() => (before = asciiDirsNamedIn(message, root)));
      const lookedNow = lookups(() => (now = projectDirsNamedIn(message, root)));
      expect(now, JSON.stringify(message)).toEqual(before);
      expect(lookedNow, JSON.stringify(message)).toEqual(lookedBefore);
      if (now.length === 12) full++;
    }
    expect(full).toBeGreaterThan(0);
  }, 60_000);
});
