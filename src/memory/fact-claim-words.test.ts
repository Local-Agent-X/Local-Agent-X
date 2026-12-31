// What a stored fact says, read for whether a new one repeats it: its words,
// its numbers and its negations, in every script.
import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import fc from "fast-check";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { MemoryIndex } from "./index.js";
import { alreadySaid, claimWords, repeatsFact, savedFromMessage } from "./index-facts-invalidate.js";
import { authorizeTestFactMutations } from "./test-promotion.test-helper.js";
import { tokenizeStrict } from "./text-utils.js";

const said = (content: string, known: string) => alreadySaid(content, [{ content: known }]);

/** claimWords as it was when it cut the text at every non-ASCII character. */
function claimWordsBefore(text: string): ReturnType<typeof claimWords> {
  const words = tokenizeStrict(text);
  words.delete("user");
  const raw = text.toLowerCase().split(/[^a-z0-9]+/);
  return {
    words,
    numbers: new Set(raw.filter((w) => /^\d+$/.test(w))),
    negations: new Set(raw.filter((w) => ["not", "no", "never"].includes(w))),
  };
}

/** The same sentence with two numbers, in the digits its readers use. */
const OTHER_NUMBER: Array<[string, string, string]> = [
  ["Arabic", "قارب المستخدم في الرصيف ٣١", "قارب المستخدم في الرصيف ١٤"],
  ["Persian", "قایق کاربر در اسکله ۳۱ است", "قایق کاربر در اسکله ۱۴ است"],
  ["Hindi", "उपयोगकर्ता की नाव घाट ३१ पर है", "उपयोगकर्ता की नाव घाट १४ पर है"],
  ["Bengali", "ব্যবহারকারীর নৌকা ঘাট ৩১ নম্বরে", "ব্যবহারকারীর নৌকা ঘাট ১৪ নম্বরে"],
  ["Japanese, full-width", "船は桟橋 ３１ にある", "船は桟橋 １４ にある"],
];

describe("a number in another script's digits", () => {
  it.each(OTHER_NUMBER)("%s: another number is another fact", (_language, content, known) => {
    expect(said(content, known)).toBe(false);
    expect(said(known, content)).toBe(false);
    expect(repeatsFact(content, { content: known })).toBe(false);
    expect(said(content, content)).toBe(true);
  });

  it("is found glued to a letter of its script", () => {
    expect(said("قارب المستخدم في الرصيف رقم ٣١ب", "قارب المستخدم في الرصيف رقم ١٤ب")).toBe(false);
    expect([...claimWords("३१वाँ घाट").numbers]).toEqual(["31"]);
  });

  it("is the number its digits write", () => {
    for (const system of ["arab", "arabext", "deva", "beng", "thai", "tamldec", "fullwide", "mathsans"]) {
      const digits = new Intl.NumberFormat("en", { numberingSystem: system, useGrouping: false }).format(1234567890);
      expect(digits, system).not.toBe("1234567890");
      expect([...claimWords(`x ${digits} x`).numbers], system).toEqual(["1234567890"]);
    }
  });
});

describe("a number written once in ASCII digits and once in another script's", () => {
  it("is one number", () => {
    expect(said("घाट ३१ पर नाव", "घाट 31 पर नाव")).toBe(true);
    expect(said("घाट 31 पर नाव", "घाट ३१ पर नाव")).toBe(true);
  });
});

describe("saving a fact whose number is in another script's digits", () => {
  let dir: string;
  let memory: MemoryIndex;
  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), "lax-fact-claim-"));
    mkdirSync(join(dir, "memory", "bank", "entities"), { recursive: true });
    mkdirSync(join(dir, "memory", "session-summaries"), { recursive: true });
    memory = new MemoryIndex(dir, { minScore: -1 });
    authorizeTestFactMutations(memory);
  });
  afterEach(() => {
    memory.close();
    rmSync(dir, { recursive: true, force: true });
  });

  it.each(OTHER_NUMBER)("%s: remember keeps both numbers, and one copy of each", (_language, content, known) => {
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

  it("the extraction of a message keeps a number the agent did not save from it", () => {
    const [, content, known] = OTHER_NUMBER[0];
    const { newFactId } = memory.rememberFact(known);
    const db = memory["db"];
    db.prepare("UPDATE facts SET source_message_id = 'm1' WHERE id = ?").run(newFactId);
    expect(savedFromMessage(db, content, "m1")).toBe(false);
    expect(savedFromMessage(db, known, "m1")).toBe(true);
  });
});

describe("what was already read right", () => {
  it.each([
    ["Russian", "Одалис живёт в Лиссабоне", "Кестрел любит зелёный чай"],
    ["Hindi", "उपयोगकर्ता को हिंदी पसंद है", "ओडालिस लिस्बन में रहती है"],
    ["Arabic", "المستخدم يحب القهوة", "أوداليس تسكن في لشبونة"],
    ["Chinese", "用户喜欢喝绿茶", "表妹住在里斯本"],
  ])("%s: two facts with no number are two facts", (_language, content, known) => {
    expect(claimWords(content).words.size).toBeGreaterThan(0);
    expect(said(content, known)).toBe(false);
    expect(said(content, content)).toBe(true);
  });

  it("an ASCII number beside another script's letter is one, and one glued to a Latin letter is not", () => {
    expect([...claimWords("桟橋31号").numbers]).toEqual(["31"]);
    expect([...claimWords("the 31st, reta10mg").numbers]).toEqual([]);
    expect([...claimWords("не not我 no").negations]).toEqual(["not", "no"]);
  });
});

describe("against the reading before", () => {
  const pieces = (alphabet: string[]) => fc.array(fc.constantFrom(...alphabet), { maxLength: 14 }).map((p) => p.join(""));
  const LATIN = [
    " ", " ", " ", "-", "'", "’", "_", ".", ",", "/", "\n", "a", "st", "mg", "reta", "é", "ñ", "ü", "ß", "İ", "\u0301", "\u212a",
    "0", "7", "31", "2026", "not", "No", "NEVER", "user", "User", "the", "café", "Évora", "sailboat", "don't", "slip",
  ];
  const OTHER = ["号", "桟橋", "не", "лодка", "घाट", "की", "قارب", "서울"];
  const DIGITS = ["٣", "١٤", "३१", "３", "𝟗"];

  it("ASCII and accented-Latin facts read exactly the same, and so does every fact without other digits", () => {
    fc.assert(fc.property(pieces(LATIN), (text) => { fc.pre(!/\.\p{Nd}/u.test(text)); expect(claimWords(text)).toEqual(claimWordsBefore(text)); }), { numRuns: 5000 });
    fc.assert(fc.property(pieces([...LATIN, ...OTHER]), (text) => { fc.pre(!/\.\p{Nd}/u.test(text)); expect(claimWords(text)).toEqual(claimWordsBefore(text)); }), { numRuns: 5000 });
  });

  it("no word, number or negation found before is lost, whatever the digits", () => {
    fc.assert(fc.property(pieces([...LATIN, ...OTHER, ...DIGITS]), (text) => {
      const [now, before] = [claimWords(text), claimWordsBefore(text)];
      expect(now.words).toEqual(before.words);
      expect(now.negations).toEqual(before.negations);
      fc.pre(!/\.\p{Nd}/u.test(text));
      for (const n of before.numbers) expect(now.numbers.has(n), `${n} in ${JSON.stringify(text)}`).toBe(true);
    }), { numRuns: 5000 });
  });
});
