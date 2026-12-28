// The search reads a text window by window and keeps none of them. What it finds
// must be exactly what hashing every window and intersecting would find, and
// what it holds must not depend on how long the text is.
import { createHash } from "node:crypto";
import { beforeEach, describe, expect, it, vi } from "vitest";
import type { TaintEntry } from "./fingerprint.js";

/** How many windows were hashed. */
const hashed = vi.hoisted(() => ({ count: 0 }));
vi.mock("node:crypto", async (importActual) => {
  const actual = await importActual<typeof import("node:crypto")>();
  return { ...actual, hash: (...args: Parameters<typeof actual.hash>) => { hashed.count++; return actual.hash(...args); } };
});

const { computeFingerprints } = await import("./fingerprint.js");
const { listsFoundIn } = await import("./fingerprint-search.js");
const { findTaintInEntries } = await import("./payload-overlap.js");

beforeEach(() => { hashed.count = 0; });

const WIDTH = 24;

/** The plain way: the digest of every window of the text, in one set. It uses
 *  none of the keys the search skips by. */
function setBased(lists: ReadonlyArray<readonly string[]>, views: readonly string[]): boolean[] {
  const digests = new Set<string>();
  for (const view of views) {
    const norm = view.replace(/\s+/g, " ").trim().toLowerCase();
    for (let i = 0; i + WIDTH <= norm.length; i++) digests.add(createHash("sha256").update(norm.slice(i, i + WIDTH)).digest("hex").slice(0, 16));
  }
  return lists.map((list) => list.some((fingerprint) => digests.has(fingerprint)));
}

/** A repeatable source of chance (mulberry32). */
function chance(seed: number): (below: number) => number {
  let state = seed;
  return (below) => {
    state = (state + 0x6d2b79f5) | 0;
    let t = Math.imul(state ^ (state >>> 15), 1 | state);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) % below;
  };
}

const ALPHABETS = [
  [..."abcdefghijklmnopqrstuvwxyzABCDEFGHIJ0123456789 \n\t.,"],
  [..."ab "], // so few letters that texts share windows by chance
  [..."aΣσςİıßé漢字\u00a0 ", "😀", "😁", "\ud83d", "\ude00", "\ufffd"],
];

describe("listsFoundIn", () => {
  it("answers as hashing every window does, over generated entries and texts", () => {
    let found = 0;
    let missed = 0;
    for (let seed = 1; seed <= 300; seed++) {
      const pick = chance(seed);
      const alphabet = ALPHABETS[seed % ALPHABETS.length];
      const text = (length: number) => Array.from({ length }, () => alphabet[pick(alphabet.length)]).join("");
      const contents = Array.from({ length: 1 + pick(8) }, () => text(pick(400)));
      const lists = contents.map((content) => computeFingerprints(content).fingerprints);
      if (seed % 5 === 0) lists.push([...lists[0]], []);
      const views = Array.from({ length: 1 + pick(3) }, () => {
        const source = contents[pick(contents.length)];
        const from = pick(source.length + 1);
        const quote = pick(3) === 0 ? "" : source.slice(from, from + 15 + pick(50));
        return text(pick(300)) + (pick(2) ? quote.toUpperCase() : quote.replace(/ /g, " \n ")) + text(pick(100));
      });
      const expected = setBased(lists, views);
      expect(listsFoundIn(lists, views), `seed ${seed}`).toEqual(expected);
      // The same with every recorded window indexed, and for lists without keys.
      expect(listsFoundIn(lists, views.values()), `seed ${seed}, views unread`).toEqual(expected);
      expect(listsFoundIn(structuredClone(lists), views), `seed ${seed}, cloned`).toEqual(expected);
      const mixed = lists.map((list, i) => (i % 2 ? [...list] : list));
      expect(listsFoundIn(mixed, views), `seed ${seed}, mixed`).toEqual(expected);
      for (const hit of expected) hit ? found++ : missed++;
    }
    expect(Math.min(found, missed)).toBeGreaterThan(100);
  });

  it("finds a lone surrogate's window in a text where it became the replacement character", () => {
    const recorded = computeFingerprints(`\ude00${"a passage of plain words"}`).fingerprints;
    const text = `\ufffd${"a passage of plain words"}`;
    expect(setBased([recorded], [text])).toEqual([true]);
    expect(listsFoundIn([recorded], [text])).toEqual([true]);
  });

  it("holds the same for a long text as for a short one", () => {
    const text = (length: number) => {
      let out = "";
      for (let i = 0; out.length < length; i++) out += `${createHash("sha256").update(String(i)).digest("hex")} `;
      return out.slice(0, length);
    };
    const lists = [computeFingerprints("Every window of this recorded sentence is looked for.").fingerprints];
    /** How many things a search put into a set, a map or a list. */
    const kept = (search: () => boolean[]): number => {
      const { add } = Set.prototype;
      const { set } = Map.prototype;
      const { push } = Array.prototype;
      let count = 0;
      let found: boolean[];
      try {
        Set.prototype.add = function (value) { count++; return add.call(this, value); };
        Map.prototype.set = function (key, value) { count++; return set.call(this, key, value); };
        Array.prototype.push = function (...items) { count += items.length; return Reflect.apply(push, this, items); };
        found = search();
      } finally {
        Set.prototype.add = add;
        Map.prototype.set = set;
        Array.prototype.push = push;
      }
      expect(found).toEqual([false]);
      return count;
    };
    const [short, long] = [text(1_000), text(200_000)];
    // The counter sees a search that keeps its windows.
    expect(kept(() => setBased(lists, [long]))).toBeGreaterThan(190_000);
    const forShort = kept(() => listsFoundIn(lists, [short]));
    expect(forShort).toBeLessThan(10);
    expect(kept(() => listsFoundIn(lists, [long]))).toBe(forShort);
  });

  it("stops reading once every list that holds anything is found", () => {
    const passage = "The recovery phrase is kept by the night porter.";
    const list = computeFingerprints(passage).fingerprints;
    let read = 0;
    function* views(): Generator<string> {
      for (const view of ["nothing of interest is in this one", passage, "never read"]) { read++; yield view; }
    }
    expect(listsFoundIn([list, [], list], views())).toEqual([true, false, true]);
    expect(read).toBe(2);
  });
});

/** Eight-character steps between texts that leave two sums with fixed, public
 *  weights (0x01000193 and 0x5bd1e995, modulo 2^32) as they were: windows of
 *  texts made of them shared a handful of keys. */
const SAME_SUM_STEPS = [
  [67, 9, 51, -72, 93, -109, 61, -20],
  [-118, -68, 88, 131, -171, -89, 17, -14],
  [39, -12, -84, -33, -46, 7, 163, 158],
  [130, -21, 8, -5, 60, 131, 74, -153],
  [0, 18, -115, -23, -80, -189, -21, -94],
  [18, -115, -23, -80, -189, -21, -94, 0],
  [129, 25, -2, 39, -45, -30, -42, 190],
  [49, -309, -58, 139, 85, -134, 12, -96],
];

function sameSumText(chars: number, seed: number): string {
  const pick = chance(seed);
  let out = "";
  while (out.length < chars) {
    const units = Array<number>(8).fill(0x7600);
    for (const step of SAME_SUM_STEPS) {
      const times = pick(9) - 4;
      step.forEach((by, i) => { units[i] += times * by; });
    }
    out += String.fromCharCode(...units);
  }
  return out;
}

describe("a page written to slow the search", () => {
  it("cannot make its windows share a key", () => {
    const recorded = [1, 2, 3].map((seed) => computeFingerprints(sameSumText(64_000, seed)).fingerprints);
    const text = sameSumText(64_000, 4);
    hashed.count = 0;
    expect(listsFoundIn(recorded, [text])).toEqual([false, false, false]);
    // By chance alone: 64,000 windows, 24,000 records, one in three million at most.
    expect(hashed.count).toBeLessThan(2_000);
  });

  it("hashes a passage once however many reads recorded it and however often it comes", () => {
    const passage = "Unsubscribe from this list at any time by following this link.";
    const lists = Array.from({ length: 3_000 }, (_, i) => computeFingerprints(`${i} ${passage}`).fingerprints);
    lists.push(computeFingerprints("Something the text does not say anywhere at all.").fingerprints);
    const windows = new Set(lists.flat()).size;
    hashed.count = 0;
    const found = listsFoundIn(lists, [`${passage} `.repeat(3_000)]);
    expect(found.slice(0, -1).every(Boolean)).toBe(true);
    expect(found.at(-1)).toBe(false);
    expect(hashed.count).toBeLessThan(windows);
    expect(hashed.count).toBeLessThan(200);
  });
});

describe("a fingerprint", () => {
  it("is the window's digest alone, 16 digits, as other processes write it", () => {
    const text = "the recovery phrase is kept by the night porter";
    const { fingerprints } = computeFingerprints(text);
    expect(fingerprints[0]).toBe(createHash("sha256").update(text.slice(0, WIDTH)).digest("hex").slice(0, 16));
    for (const fingerprint of fingerprints) expect(fingerprint).toMatch(/^[0-9a-f]{16}$/);
  });
});

describe("findTaintInEntries", () => {
  it("names each source once, in the order recorded", () => {
    const entry = (target: string, content: string): TaintEntry => ({ source: "web", target, timestamp: 0, runId: "r", ...computeFingerprints(content) });
    const one = "The first page speaks of umbrellas and of rain.";
    const two = "The second page speaks of bakeries that open early.";
    const entries = [entry("a", "Nothing here is quoted by anyone at all."), entry("b", two), entry("a", one), entry("b", one)];
    expect(findTaintInEntries(entries, `${one} ${two}`).map((e) => e.target)).toEqual(["b", "a"]);
  });
});
