/** How old a re-indexed chunk reads (chunk-clock.ts), case by case. */
import { describe, expect, it } from "vitest";
import { chunkClocks, type PriorChunk } from "./chunk-clock.js";
import { retiredSectionCut, retiredWindowCut } from "./chunk-corpus.test-helper.js";
import { chunkMemoryFile } from "./chunk-documents.js";
import { pageRebuiltLine } from "./entity-page-lines.js";
import type { Chunk } from "./types.js";
import { sha256 } from "./utils.js";

const NOW = 1_000_000;
const OLD = 10;
const cut = (text: string): Chunk[] => chunkMemoryFile("entity", "p", text, { maxChunkChars: 1600, overlapChars: 320 });
const aged = (chunks: readonly Chunk[], age: number | ((c: Chunk) => number) = OLD): PriorChunk[] => chunks.map((c) => {
  const at = typeof age === "number" ? age : age(c);
  return { hash: c.hash, text: c.text, startLine: c.startLine, endLine: c.endLine, age: at, changed: at };
});
/** Each chunk of `after` as [age, changed]. */
const clocks = (before: PriorChunk[], after: string) => {
  const next = cut(after);
  const clockOf = chunkClocks(before, next, "entity", NOW);
  return next.map((c) => { const { age, changed } = clockOf(c); return [age, changed]; });
};
const KEPT = [OLD, OLD];
const GAINED = [OLD, NOW];
const FRESH = [NOW, NOW];

const facts = (from: number, n: number, pad = 0) => Array.from({ length: n }, (_, i) => `- fact ${from - i}${pad ? ` ${"x".repeat(pad)}` : ""}`).join("\n");

describe("a document's chunks", () => {
  it.each<[string, string, string, number[][]]>([
    ["unchanged", "## F\n- tea\n- boat", "## F\n- tea\n- boat", [KEPT]],
    ["a fact appended", "## F\n- tea\n- boat", "## F\n- tea\n- boat\n- new", [GAINED]],
    ["a fact put first, as an entity page does", "## F\n- tea\n- boat", "## F\n- new\n- tea\n- boat", [GAINED]],
    ["a fact pushed out at the 15-fact cap", `## F\n${facts(15, 15)}`, `## F\n${facts(16, 15)}`, [GAINED]],
    ["one fact edited", "## F\n- tea\n- boat\n- car", "## F\n- coffee\n- boat\n- car", [GAINED]],
    ["the only fact edited", "## F\n- tea", "## F\n- coffee", [FRESH]],
    ["one section edited, not its neighbour", "## F\n- tea\n\n## G\n- sail", "## F\n- coffee\n\n## G\n- sail", [FRESH, KEPT]],
    ["reordered", "## F\n- a\n- b\n- c", "## F\n- c\n- a\n- b", [KEPT]],
    ["a fact removed", "## F\n- tea\n- boat", "## F\n- boat", [KEPT]],
    ["a heading renamed", "## F\n- tea\n- boat", "## Facts\n- tea\n- boat", [KEPT]],
    ["a heading renamed and a fact added", "## F\n- tea\n- boat", "## Facts\n- new\n- tea\n- boat", [GAINED]],
    ["the title and every fact replaced", "# P\n\n## F\n- tea", "# Q\n\n## F\n- new\n- new2\n- tea and more", [FRESH, FRESH]],
    ["a brand-new section", "## F\n- tea", "## F\n- tea\n\n## G\n- boat", [KEPT, FRESH]],
    ["a brand-new section sharing a short line", "## Jan\n- Status: done\n- moved house", "## Jan\n- Status: done\n- moved house\n\n## Dec\n- Status: done\n- bought a boat\n- sold the car", [KEPT, FRESH]],
    ["a new section that is only a shared short line", "## Jan\n- Status: done\n- moved house", "## Jan\n- Status: done\n- moved house\n\n## Dec\n- Status: done", [KEPT, FRESH]],
    ["a new section repeating a line every section has", "## Jan\n- Attendees: Ann, Bob and the finance team\n- a\n\n## Feb\n- Attendees: Ann, Bob and the finance team\n- b",
      "## Jan\n- Attendees: Ann, Bob and the finance team\n- a\n\n## Feb\n- Attendees: Ann, Bob and the finance team\n- b\n\n## Mar\n- Attendees: Ann, Bob and the finance team\n- c", [KEPT, KEPT, FRESH]],
    ["an old fact copied into a new section", "## F\n- the boat is moored at slip 31 in Port Avila", "## F\n- the boat is moored at slip 31 in Port Avila\n\n## G\n- new\n- the boat is moored at slip 31 in Port Avila", [KEPT, GAINED]],
    ["a section split under a second heading", "## F\n- tea\n- boat\n- car\n- dog", "## F\n- tea\n- boat\n\n## G\n- car\n- dog\n- new", [KEPT, GAINED]],
    ["the same heading used again over new facts", "## Update\n- tea", "## Update\n- tea\n\n## Update\n- boat", [KEPT, FRESH]],
    ["a heading that held nothing gets its first fact", "## F", "## F\n- boat", [FRESH]],
    ["a title cut off on its own", "# P\n- tea", "# P\n\n## F\n- tea", [KEPT, KEPT]],
    ["only the page's own date line changed", `# P\n\n${pageRebuiltLine("2026-12-20")}\n\n## F\n- tea`, `# P\n\n${pageRebuiltLine("2026-12-24")}\n\n## F\n- tea`, [KEPT, KEPT]],
    ["white space only", "## F\n- tea\n- boat", "## F\n\n  - tea   \n\n- boat\n\n", [KEPT]],
  ])("%s", (_name, before, after, expected) => {
    expect(clocks(aged(cut(before)), after)).toEqual(expected);
  });

  it("a long section that grew: every piece with an old fact is old, one of new facts only is new", () => {
    const before = aged(cut(`## F\n${facts(60, 60, 60)}`));
    const after = clocks(before, `## F\n${facts(90, 90, 60)}`);
    expect(after[0]).toEqual(FRESH);
    expect(after.slice(2)).toEqual(after.slice(2).map(() => KEPT));
    expect(after[1][0]).toBe(OLD);
  });

  it("a very long line keeps the age of its parts when something is added above it", () => {
    const line = Array.from({ length: 700 }, (_, i) => `word${i}`).join(" ");
    const after = clocks(aged(retiredSectionCut("p", "entity", `## F\n${line}`)), `## F\n- new\n${line}`);
    expect(after.map(([age]) => age)).toEqual(after.map(() => OLD));
  });

  it("filler in a log with no headings does not make its new end old", () => {
    const entry = (i: number) => `[10:00:${i}] did thing ${i} ${"pad ".repeat(20)}\n  Status: ok`;
    const log = (n: number) => Array.from({ length: n }, (_, i) => entry(i)).join("\n");
    const after = clocks(aged(cut(log(40))), log(80));
    expect(after[0]).toEqual(KEPT);
    expect(after[after.length - 1]).toEqual(FRESH);
  });

  it("text cut a new way keeps its age, from windows that opened mid-line too", () => {
    const page = `# P\n\n${["A", "B", "C"].map((h, i) => `## ${h}\n${facts(100 * (i + 1), 14, 40)}`).join("\n\n")}`;
    const before = aged(retiredWindowCut("p", "entity", page));
    expect(before.length).toBeGreaterThan(1);
    expect(clocks(before, page)).toEqual(cut(page).map(() => KEPT));
    const [title, a, ...rest] = clocks(before, page.replace("## A\n", "## A\n- new\n"));
    expect([title, a]).toEqual([KEPT, GAINED]);
    expect(rest).toEqual(rest.map(() => KEPT));
  });

  it("several rows of one text: the oldest age, the last change", () => {
    const [row] = aged(cut("## F\n- a"));
    expect(clocks([{ ...row, age: 50, changed: 50 }, { ...row, age: 20, changed: 20 }], "## F\n- a")).toEqual([[20, 50]]);
  });

  it("each stretch of a copied log is as old as the first copy that held it", () => {
    const log = Array.from({ length: 200 }, (_, i) => `[10:00:${i}] did thing ${i} ${"pad ".repeat(20)}`).join("\n");
    const before = aged(retiredSectionCut("p", "entity", log), (c) => c.endLine);
    const after = clocks(before, log);
    const firstCopy = before[0].endLine;
    cut(log).forEach((c, i) => expect(after[i][0]).toBe(Math.max(c.startLine, firstCopy)));
  });
});

// The copies of one section share their text in memory here; an index that holds
// them for a file this size would be gigabytes.
it("reads the copies of a 1 MB log once, however often a line repeats", () => {
  for (const every of [1, 3, 10]) {
    const text = Array.from({ length: 9_000 }, (_, i) => `[chat-a] [10:00:${i}] did thing ${i} ${"pad ".repeat(20)}${i % every === 0 ? "\n  Status: ok" : ""}`).join("\n");
    expect(text.length).toBeGreaterThan(1_000_000);
    const before: PriorChunk[] = [];
    let line = 1;
    for (let at = text.indexOf("\n"); at >= 0; at = text.indexOf("\n", at + 1), line++) {
      before.push({ hash: null, text: text.slice(0, at), startLine: 1, endLine: line, age: OLD, changed: OLD });
    }
    before.push({ hash: null, text, startLine: 1, endLine: line, age: OLD, changed: OLD });
    const started = performance.now();
    const after = clocks(before, text);
    expect(performance.now() - started).toBeLessThan(15_000);
    expect(after.length).toBeGreaterThan(600);
    expect(after.every(([age, changed]) => age === OLD && changed === OLD)).toBe(true);
  }
}, 60_000);

describe("a conversation's exchanges", () => {
  const exchange = (text: string): Chunk => ({ path: "s", source: "session", startLine: 1, endLine: 1, text, hash: sha256(text) });
  const said = (before: string, after: string[]) => {
    const next = after.map(exchange);
    const clockOf = chunkClocks(aged([exchange(before)]), next, "session", NOW);
    return next.map((c) => { const { age, changed } = clockOf(c); return [age, changed]; });
  };

  it("one that opens with the same words as an old one is new", () => {
    const first = "[user] continue\n\n[assistant] Step one.";
    expect(said(first, [first, "[user] continue\n\n[assistant] Step two."])).toEqual([KEPT, FRESH]);
  });

  it("one whose answer went on keeps its age", () => {
    expect(said("[user] why\n\n[assistant] Because.", ["[user] why\n\n[assistant] Because.\n\nAnd more."])).toEqual([GAINED]);
  });
});
