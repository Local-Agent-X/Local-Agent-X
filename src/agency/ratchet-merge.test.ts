/**
 * Merging a shrink-only list three ways: each entry keeps its lower number,
 * an entry either side took out is gone, and anything that is not a shrink
 * on both sides is refused.
 */
import { describe, it, expect } from "vitest";
import { mergeRatchetText } from "./ratchet-merge.js";

const HEADER = "# Code-size ratchet: entries only shrink.\n";
const file = (...lines: string[]) => HEADER + lines.map((l) => `${l}\n`).join("");

describe("merging a ratchet", () => {
  it("keeps each side's tightening of neighbouring entries", () => {
    const base = file("a.ts#f 120", "a.ts#g 130", "b.ts 400");
    expect(mergeRatchetText(base, file("a.ts#f 110", "a.ts#g 130", "b.ts 400"), file("a.ts#f 120", "a.ts#g 125", "b.ts 400")))
      .toBe(file("a.ts#f 110", "a.ts#g 125", "b.ts 400"));
  });

  it("keeps the lower number when both sides lowered one entry", () => {
    const base = file("a.ts#f 120");
    expect(mergeRatchetText(base, file("a.ts#f 110"), file("a.ts#f 115"))).toBe(file("a.ts#f 110"));
    expect(mergeRatchetText(base, file("a.ts#f 117"), file("a.ts#f 104"))).toBe(file("a.ts#f 104"));
  });

  it("drops an entry either side took out, even when the other lowered it", () => {
    const base = file("a.ts#f 120", "c.ts 380");
    expect(mergeRatchetText(base, file("c.ts 380"), file("a.ts#f 111", "c.ts 370"))).toBe(file("c.ts 370"));
  });

  it("keeps an entry a side added, in the place that side put it", () => {
    const base = file("a 2", "c 2");
    expect(mergeRatchetText(base, file("a 2", "b 3", "c 2"), file("a 2", "c 1"))).toBe(file("a 2", "b 3", "c 1"));
  });

  it("reads the canonical-drift shape: the count after the roots, the note kept with its line", () => {
    const base = file("Claim src,desktop x3  # both apps need it", "Other src x2");
    expect(mergeRatchetText(base, file("Claim src x2  # both apps need it", "Other src x2"), file("Claim src,desktop x3  # both apps need it", "Other src x1")))
      .toBe(file("Claim src x2  # both apps need it", "Other src x1"));
  });

  it("refuses what is a decision: two notes, a line with no number, two headers", () => {
    const base = file("Claim src x2  # old reason");
    expect(mergeRatchetText(base, file("Claim src x2  # mine"), file("Claim src x2  # theirs"))).toBeNull();
    expect(mergeRatchetText(file("a 2"), file("a two"), file("a 1"))).toBeNull();
    expect(mergeRatchetText(file("a 2"), `# mine\na 2\n`, `# theirs\na 2\n`)).toBeNull();
  });

  it("takes the side that changed the header", () => {
    expect(mergeRatchetText(file("a 2"), `# new header\na 2\n`, file("a 1"))).toBe("# new header\na 1\n");
  });
});
