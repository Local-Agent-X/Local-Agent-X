// A number written with a decimal point is one number: "3.5 kg" does not say
// "5 kg", and neither does ".5 kg". Glued to letters it is not the bare number:
// "3.15rc1" does not say "3.15". Nothing is refused that was saved before.
import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import fc from "fast-check";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { MemoryIndex } from "./index.js";
import { alreadySaid, claimWords, repeatMayEnd, repeatsFact, savedFromMessage } from "./index-facts-invalidate.js";
import { authorizeTestFactMutations } from "./test-promotion.test-helper.js";
import { tokenizeStrict } from "./text-utils.js";

const said = (content: string, known: string) => alreadySaid(content, [{ content: known }]);

/** claimWords and alreadySaid as they were when "3.5" was the numbers 3 and 5. */
function asciiDigitsBefore(text: string): string {
  return text.replace(/\p{Nd}/gu, (digit) => {
    const code = digit.codePointAt(0)!;
    let start = code;
    while (/\p{Nd}/u.test(String.fromCodePoint(start - 1))) start--;
    return String((code - start) % 10);
  });
}
function claimWordsBefore(text: string): ReturnType<typeof claimWords> {
  const NUMBER = /(?<![a-z0-9])\d+(?![a-z0-9])/g;
  const NEGATION = /(?<![a-z0-9])(?:not|no|never)(?![a-z0-9])/g;
  const words = tokenizeStrict(text);
  words.delete("user");
  const lower = text.toLowerCase();
  return {
    words,
    numbers: new Set([...(lower.match(NUMBER) ?? []), ...(asciiDigitsBefore(lower).match(NUMBER) ?? [])]),
    negations: new Set(lower.match(NEGATION) ?? []),
  };
}
function saidBefore(content: string, knownContent: string): boolean {
  const now = claimWordsBefore(content);
  const known = claimWordsBefore(knownContent);
  for (const n of now.numbers) if (!known.numbers.has(n)) return false;
  if (now.negations.size !== known.negations.size) return false;
  for (const w of now.negations) if (!known.negations.has(w)) return false;
  if (now.words.size === 0) return true;
  let shared = 0;
  for (const w of now.words) if (known.words.has(w)) shared++;
  return shared / now.words.size >= 0.8;
}

/** [script, the stored fact, a new fact with the number after its point]. */
const AFTER_THE_POINT: Array<[string, string, string]> = [
  ["ASCII", "The user's weight dropped 3.5 kg", "The user's weight dropped 5 kg"],
  ["Devanagari", "उपयोगकर्ता का वजन ३.५ किलो घटा", "उपयोगकर्ता का वजन ५ किलो घटा"],
  ["Arabic-Indic", "انخفض وزن المستخدم ٣.٥ كيلو", "انخفض وزن المستخدم ٥ كيلو"],
];

describe("a decimal is one number", () => {
  it.each(AFTER_THE_POINT)("%s: the number after the point is another number", (_script, known, content) => {
    expect(said(content, known)).toBe(false);
    expect(repeatsFact(content, { content: known })).toBe(false);
    expect(said(known, known)).toBe(true);
  });

  it("neither part, nor the parts swapped or apart, is the decimal", () => {
    const dose = (n: string) => `The user's weekly dose is ${n} units`;
    expect(said(dose("3"), dose("3.5"))).toBe(false);
    expect(said(dose("5.3"), dose("3.5"))).toBe(false);
    expect(said(dose("3.5"), dose("3 or 5"))).toBe(false);
    expect(said(dose("3.5"), dose("3.5"))).toBe(true);
  });

  it("is the same number in any script's digits", () => {
    for (const written of ["3.5", "३.५", "٣.٥", "３.５", "3.५", "３．５", "3．5", "३．५"]) {
      expect([...claimWords(`x ${written} x`).numbers], written).toEqual(["3.5"]);
      expect(said(`dose ${written} mg`, "dose 3.5 mg"), written).toBe(true);
      expect(said("dose 3.5 mg", `dose ${written} mg`), written).toBe(true);
    }
  });

  // Whether what is glued on is a unit or a suffix is not known, so "3.5kg" and
  // "3.5 kg" are kept as two facts: a second copy is harmless, a lost one is not.
  it("glued to a letter it is another number than the bare one, both ways", () => {
    for (const [glued, bare] of [["3.5kg", "3.5 kg"], ["3.15rc1", "3.15"], ["v3.11", "3.11"], ["EUR3.50", "3.50"]]) {
      expect(said(`the value is ${bare}`, `the value is ${glued}`), glued).toBe(false);
      expect(said(`the value is ${glued}`, `the value is ${bare}`), glued).toBe(false);
      expect(said(`the value is ${glued}`, `the value is ${glued}`), glued).toBe(true);
    }
    expect(said("weight dropped 3.7kg this month overall", "weight dropped 3.5kg this month overall")).toBe(false);
  });

  it("ends a sentence, and stands in a range, a price and a list", () => {
    expect([...claimWords("It was 3.5.").numbers]).toEqual(["3.5"]);
    expect([...claimWords("1.5-2.5, $9.99, 4").numbers].sort()).toEqual(["1.5", "2.5", "4", "9.99"]);
  });

  it("with only zeros after the point still says its whole number", () => {
    expect(said("The user's dose is 3 units", "The user's dose is 3.0 units")).toBe(true);
    expect(said("The user's dose is 0 units", "The user's dose is 3.0 units")).toBe(false);
  });

  it("with three zeros after the point may be a thousand, and does not say 1", () => {
    expect(said("The user's rent is 1 euro", "The user's rent is 1.000 euro")).toBe(false);
    expect(said("The user's rent is 1.000 euro", "The user's rent is 1.000 euro")).toBe(true);
  });

  it("beside a sentence's full stop, a date, a grouped number and a list", () => {
    expect([...claimWords("The boat is at slip 31.").numbers]).toEqual(["31"]);
    expect(said("The user's exam is on 05.12", "The user's exam is on 12.05")).toBe(false);
    expect(said("The user's exam is on 12.05", "The user's exam is on 12.05")).toBe(true);
    expect([...claimWords("owes 1,234.5 euro").numbers]).toEqual(["234.5", "1"]);
    expect(said("The user takes 5 mg", "The user takes 3.5 and 5 mg")).toBe(true);
    expect(said("The user takes 3 mg", "The user takes 3.5 and 5 mg")).toBe(false);
  });

  it("after an abbreviation's point is the same number as without it", () => {
    expect(said("The user pays 3.50", "The user pays Rs.3.50")).toBe(true);
    expect([...claimWords("approx.3.5 mg").numbers]).toEqual(["3.5"]);
    expect([...claimWords("v3.11, EUR3.50").numbers]).toEqual(["v3.11", "eur3.50"]);
  });

  it("is compared as written: 3.10 is not 3.1", () => {
    expect(said("The project runs on Python 3.10", "The project runs on Python 3.1")).toBe(false);
    expect(said("The project runs on Python 3.1", "The project runs on Python 3.10")).toBe(false);
  });
});

/** [the stored fact, a new fact it does not say]. */
const ANOTHER_NUMBER: Array<[string, string]> = [
  ["The user runs Python 3.15rc1", "The user runs Python 3.15"],
  ["The user is on version 2.0b1", "The user is on version 2.0"],
  ["The user works in room 2.5a", "The user works in room 2.5"],
  ["The user takes .5 mg", "The user takes 5 mg"],
  ["The user takes .25 mg", "The user takes 25 mg"],
  ["The user takes .٥ mg", "The user takes ٥ mg"],
  ["The user pays EUR3.50", "The user pays 50"],
  ["The user pays EUR.50", "The user pays 50"],
  ["体重が ３．５ キロ 減った", "体重が ５ キロ 減った"],
  ["The user pays Rs.3.50", "The user pays 50"],
  ["The user takes approx.3.5 mg", "The user takes 5 mg"],
  ["उपयोगकर्ता रु.३.५० देता है", "उपयोगकर्ता ५० देता है"],
  ["The meeting is at 14:30", "The meeting is at 14.30"],
  ["The exam is on 12.05.2026", "The exam is on 12.05"],
];

describe("saving a fact whose stored neighbour has a decimal", () => {
  let dir: string;
  let memory: MemoryIndex;
  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), "lax-fact-decimal-"));
    mkdirSync(join(dir, "memory", "bank", "entities"), { recursive: true });
    mkdirSync(join(dir, "memory", "session-summaries"), { recursive: true });
    memory = new MemoryIndex(dir, { minScore: -1 });
    authorizeTestFactMutations(memory);
  });
  afterEach(() => {
    memory.close();
    rmSync(dir, { recursive: true, force: true });
  });

  it.each(AFTER_THE_POINT)("%s: remember saves the other number, and one copy of each", (_script, known, content) => {
    const first = memory.rememberFact(known);
    const second = memory.rememberFact(content);
    expect(second.alreadySaved).toBeFalsy();
    expect(second.newFactId).toBeDefined();
    // Said again after the other number, it is the newest, and still one copy.
    const again = memory.rememberFact(`${known}.`);
    expect(again.alreadySaved).toBeFalsy();
    const row = memory["db"].prepare("SELECT invalidated_by FROM facts WHERE id = ?");
    expect(row.get(first.fact!.id)).toEqual({ invalidated_by: again.newFactId });
    expect(memory.rememberFact(known)).toMatchObject({ alreadySaved: true, fact: { id: again.newFactId } });
  });

  it.each(ANOTHER_NUMBER)("%s, then: %s: both are saved, and the sweep may end neither", (known, content) => {
    const first = memory.rememberFact(known);
    const second = memory.rememberFact(content);
    expect(second.alreadySaved).toBeFalsy();
    expect(second.newFactId).toBeDefined();
    expect(repeatMayEnd(memory["db"], second.newFactId!, first.newFactId!)).toBe(false);
    expect(memory.rememberFact(`${content}.`).alreadySaved).toBe(true);
  });

  it("the extraction of a message keeps a number the agent did not save from it", () => {
    const [, known, content] = AFTER_THE_POINT[0];
    const { newFactId } = memory.rememberFact(known);
    const db = memory["db"];
    db.prepare("UPDATE facts SET source_message_id = 'm1' WHERE id = ?").run(newFactId);
    expect(savedFromMessage(db, content, "m1")).toBe(false);
    expect(savedFromMessage(db, known, "m1")).toBe(true);
  });
});

describe("what is not a decimal is read as before", () => {
  it.each([
    "version 1.2.3", "host 192.168.0.12", "192.168.1.5", "12.05.2026", "1．2．3", "on 20.10.2026", "१.२.३", "v1.2.3", "wait...5 boats", "1..5", "slip 31. 5 boats",
    "1,000", "3,5", "1,2,3", "12:30", "2026-10-20", "3/5", "٣٫٥", "31st", "桟橋31号", "31٣",
  ])("%s", (text) => {
    expect(claimWords(text)).toEqual(claimWordsBefore(text));
  });
});

describe("against the reading before, over pairs of facts", () => {
  const PIECES = [
    " ", " ", " ", ".", ".", "．", ",", ":", "-", "\n", "0", "3", "5", "31", "٣", "५", "５", "a", "kg", "v", "rc1", "EUR", "not", "No",
    "user", "weight", "dropped", "घाट", "号", "é",
  ];
  const DECIMALS = ["3.5", "5.3", "3.0", "3.000", "0.5", ".5", "31.5", "३.५", "٣.٥", "５.३", "3५.5", "3.5kg", "3.5rc1", "v3.5", "1.3.5",
    "３．５", "3．5", "．5", "Rs.3.5", "approx.5.3", "रु.३.५", "Rs．３．５", "Rs.5", "v1.3.5"];
  const text = (pieces: string[]) => fc.array(fc.constantFrom(...pieces), { maxLength: 8 }).map((p) => p.join(""));
  /** Pairs that often agree: the second is the first with something put in,
   *  apart from it or glued to it on either side. */
  const pair = (pieces: string[]) => fc.tuple(text(pieces), text(pieces), text(pieces), fc.constantFrom("none", "apart", "glued"))
    .map(([a, b, c, related]): [string, string] =>
      related === "none" ? [a, b] : related === "apart" ? [a + c, `${a} ${b} ${c}`] : [`${a} ${c}`, `${a}${b} ${c}`]);
  const POINT = /[.．]\p{Nd}/u;

  it("no point before a digit: the same answer", () => {
    fc.assert(fc.property(pair(PIECES), ([content, known]) => {
      fc.pre(!POINT.test(content) && !POINT.test(known));
      expect(claimWords(content)).toEqual(claimWordsBefore(content));
      // Only English is judged by its words (fact-claim-languages.test.ts).
      if (said(content, known)) expect(saidBefore(content, known)).toBe(true);
      const [now, stored] = [`the user ${content}`, known].map((t) => t.replace(/घाट|号/g, "slip"));
      expect(said(now, stored)).toBe(saidBefore(now, stored));
    }), { numRuns: 10000 });
  });

  it("nothing is already said, or a repeat, that was not", () => {
    let agreed = 0;
    fc.assert(fc.property(pair([...PIECES, ...DECIMALS]), ([content, known]) => {
      const words = claimWords(known).words;
      const addsNoWord = [...claimWords(content).words].every((w) => words.has(w));
      if (repeatsFact(content, { content: known })) expect(said(content, known) && addsNoWord, JSON.stringify([content, known])).toBe(true);
      if (!said(content, known)) return;
      if (POINT.test(content)) agreed++;
      expect(saidBefore(content, known), JSON.stringify([content, known])).toBe(true);
    }), { numRuns: 50000 });
    expect(agreed).toBeGreaterThan(100);
  });

  it("one number in the same sentence: no longer said only when the numbers differ", () => {
    const number = fc.oneof(
      fc.tuple(fc.integer({ min: 1, max: 12 }), fc.constantFrom("0", "00", "5", "05", "3")).map(([w, f]) => `${w}.${f}`),
      fc.integer({ min: 1, max: 12 }).map(String),
    );
    fc.assert(fc.property(number, number, (a, b) => {
      const [content, known] = [a, b].map((n) => `The weight dropped ${n} kg`);
      if (saidBefore(content, known) && !said(content, known)) expect(Number(a)).not.toBe(Number(b));
    }), { numRuns: 5000 });
  });
});
