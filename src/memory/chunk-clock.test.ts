/** How old a re-indexed chunk reads (chunk-clock.ts), case by case. */
import { describe, expect, it } from "vitest";
import { chunkClocks, type PriorChunk } from "./chunk-clock.js";
import type { Chunk } from "./types.js";
import { sha256 } from "./utils.js";

const NOW = 1_000_000;
const prior = (text: string, age: number, changed = age): PriorChunk => ({ hash: sha256(text), text, age, changed });
const chunk = (text: string): Chunk => ({ path: "p", source: "entity", startLine: 1, endLine: 1, text, hash: sha256(text) });
const clocks = (before: PriorChunk[], after: string[], source = "entity") => {
  const next = after.map(chunk);
  return next.map(chunkClocks(before, next, source, NOW));
};

describe("a document's chunks", () => {
  it("the same text keeps its clocks, the oldest age of several rows", () => {
    expect(clocks([prior("- a", 50), prior("- a", 20)], ["- a"])).toEqual([{ age: 20, changed: 50 }]);
  });

  it.each([
    ["at the end", "## Facts\n\n- tea\n- boat\n- new"],
    ["at the top, where an entity page puts its newest fact", "## Facts\n\n- new\n- tea\n- boat"],
  ])("a fact added %s leaves the chunk as old as it was, and changed now", (_where, after) => {
    expect(clocks([prior("## Facts\n\n- tea\n- boat", 10)], [after])).toEqual([{ age: 10, changed: NOW }]);
  });

  it("an edited fact makes its chunk new, and not its neighbour", () => {
    expect(clocks(
      [prior("## Facts\n\n- tea\n- boat", 10), prior("## Plans\n\n- sail", 11)],
      ["## Facts\n\n- coffee\n- boat", "## Plans\n\n- sail"],
    )).toEqual([{ age: NOW, changed: NOW }, { age: 11, changed: 11 }]);
  });

  it("removing a fact does not make the rest new", () => {
    expect(clocks([prior("- tea\n- boat", 10)], ["- boat"])).toEqual([{ age: 10, changed: 10 }]);
  });

  it("content pushed from one piece of a long section to the next keeps its age", () => {
    expect(clocks([prior("- a\n- b", 10), prior("- c\n- d", 12)], ["- new\n- a", "- b\n- c", "- d"]))
      .toEqual([{ age: 10, changed: NOW }, { age: 10, changed: 12 }, { age: 12, changed: 12 }]);
  });

  it("text cut a new way keeps its age, also where the old cut opened mid-line", () => {
    const before = [prior("## One\n- first fact\n## Two\n- second fact", 10), prior("ond fact\n- third fact", 11)];
    expect(clocks(before, ["## One\n- first fact", "## Two\n- second fact\n- third fact"]))
      .toEqual([{ age: 10, changed: 10 }, { age: 10, changed: 11 }]);
  });

  it("a title cut off on its own keeps its age", () => {
    expect(clocks([prior("# Bambu\n\n## Facts\n- tea", 10)], ["# Bambu", "## Facts\n- tea"])).toEqual([{ age: 10, changed: 10 }, { age: 10, changed: 10 }]);
  });

  it("a new section is new, though its heading is not", () => {
    expect(clocks([prior("## Update\n\n- tea", 10)], ["## Update\n\n- tea", "## Update\n\n- boat"])[1]).toEqual({ age: NOW, changed: NOW });
    expect(clocks([prior("## Update", 10)], ["## Update\n\n- boat"])).toEqual([{ age: NOW, changed: NOW }]);
  });
});

describe("a conversation's exchanges", () => {
  it("one that opens with the same words as an old one is new", () => {
    const before = [prior("[user] continue\n\n[assistant] Step one.", 10)];
    expect(clocks(before, ["[user] continue\n\n[assistant] Step one.", "[user] continue\n\n[assistant] Step two."], "session"))
      .toEqual([{ age: 10, changed: 10 }, { age: NOW, changed: NOW }]);
  });

  it("one whose answer went on keeps its age", () => {
    expect(clocks([prior("[user] why\n\n[assistant] Because.", 10)], ["[user] why\n\n[assistant] Because.\n\nAnd more."], "session"))
      .toEqual([{ age: 10, changed: NOW }]);
  });
});
