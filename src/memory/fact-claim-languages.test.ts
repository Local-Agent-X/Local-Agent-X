// Two facts neither of which shows it is English repeat only as the same text: the words
// that turn it round ("не", "pas", "nicht") are not among those the code knows.
import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import Database from "better-sqlite3";
import fc from "fast-check";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { MemoryIndex } from "./index.js";
import { alreadySaid, claimWords, repeatMayEnd, repeatsFact, savedFromMessage } from "./index-facts-invalidate.js";
import { authorizeTestFactMutations } from "./test-promotion.test-helper.js";

const said = (content: string, known: string) => alreadySaid(content, [{ content: known }]);

/** alreadySaid as it was when every language was read by the words rule. */
function saidBefore(content: string, knownContent: string): boolean {
  const now = claimWords(content);
  const known = claimWords(knownContent);
  for (const n of now.numbers) if (!known.numbers.has(n)) return false;
  if (now.negations.size !== known.negations.size) return false;
  for (const w of now.negations) if (!known.negations.has(w)) return false;
  if (now.words.size === 0) return true;
  let shared = 0;
  for (const w of now.words) if (known.words.has(w)) shared++;
  return shared / now.words.size >= 0.8;
}

/** [language, the stored fact, the user's correction of it]. */
const CORRECTED: Array<[string, string, string]> = [
  ["Russian", "Пользователь владеет лодкой", "Пользователь не владеет лодкой"],
  ["Russian, back", "Пользователь не владеет лодкой", "Пользователь владеет лодкой"],
  ["Chinese", "用户喝咖啡，但是已经戒了", "用户喝咖啡"],
  ["Arabic", "المستخدم يملك قاربا", "المستخدم لا يملك قاربا"],
  ["Hindi", "उपयोगकर्ता के पास नाव नहीं है", "उपयोगकर्ता के पास नाव है"],
  ["French", "L'utilisateur n'a pas de bateau", "L'utilisateur a un bateau"],
  ["German", "Der Nutzer raucht nicht", "Der Nutzer raucht"],
  ["Spanish, an English title", "El usuario nunca ve The Office", "El usuario ve The Office"],
  ["Polish, an English title", "Użytkownik nie lubi The Beatles", "Użytkownik lubi The Beatles"],
  ["German, a loan word", "Der User mag keinen Kaffee", "Der User mag Kaffee"],
  ["German, a question", "Peter raucht?", "Peter raucht"],
];

/** Facts in English that say again what an older one says. */
const ENGLISH_REPEATS: Array<[string, string]> = [
  ["User likes tea", "User likes green tea"],
  ["The user lives in Lisbon", "The user lives in Lisbon, near the river"],
  ["Peter keeps the boat at slip 31", "Peter keeps his boat at slip 31 in Port Avila"],
  ["The user does not own a boat", "User does not own a boat."],
  ["The user's café is in Évora", "The user's café is in Évora, by the station"],
  ["Peter prefers dark mode", "Peter prefers dark mode in every app"],
  ["Peter keeps the ledger in Excel", "Peter keeps ledger backups in Excel"],
  ["The user takes 5 µg of vitamin D", "User takes 5 µg vitamin D"],
];

/** The one pair above that is the same text. */
const SAME_TEXT = new Set(["The user does not own a boat"]);

describe("a correction in a language whose negations the code does not know", () => {
  let dir: string;
  let memory: MemoryIndex;
  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), "lax-fact-language-"));
    mkdirSync(join(dir, "memory", "bank", "entities"), { recursive: true });
    mkdirSync(join(dir, "memory", "session-summaries"), { recursive: true });
    memory = new MemoryIndex(dir, { minScore: -1 });
    authorizeTestFactMutations(memory);
  });
  afterEach(() => {
    memory.close();
    rmSync(dir, { recursive: true, force: true });
  });

  it.each(CORRECTED)("%s: is saved, and the sweep may not end it", (_language, known, correction) => {
    const first = memory.rememberFact(known);
    const second = memory.rememberFact(correction);
    expect(second.alreadySaved).toBeFalsy();
    expect(second.newFactId).toBeDefined();
    expect(repeatMayEnd(memory["db"], second.newFactId!, first.newFactId!)).toBe(false);
  });

  it.each(CORRECTED)("%s: the same text is still one fact", (_language, known) => {
    const first = memory.rememberFact(known);
    for (const again of [known, `${known}.`, `${known}。`, known.toUpperCase(), known.replaceAll(" ", "  ")]) {
      expect(memory.rememberFact(again), again).toMatchObject({ alreadySaved: true, fact: { id: first.fact!.id } });
    }
  });

  it.each(ENGLISH_REPEATS)("English: %s, after: %s: is not saved again only when it is the same text", (content, known) => {
    const first = memory.rememberFact(known);
    const second = memory.rememberFact(content);
    if (SAME_TEXT.has(content)) expect(second).toMatchObject({ alreadySaved: true, fact: { id: first.fact!.id } });
    else expect(second.alreadySaved).toBeFalsy();
  });

  // Nothing in "Peter owns a boat" shows it is English and "Peter raucht" is
  // not, so a shorter copy of either is kept.
  it("a pair with no word that shows its language is dropped only for the same text", () => {
    memory.rememberFact("Peter owns a boat in McKinney");
    expect(memory.rememberFact("Peter owns a boat").alreadySaved).toBeFalsy();
    expect(memory.rememberFact("Peter owns a boat.").alreadySaved).toBe(true);
    memory.rememberFact("Peter raucht nicht");
    expect(memory.rememberFact("Peter raucht").alreadySaved).toBeFalsy();
  });

  it("the extraction of an English statement is judged against all the message's facts together", () => {
    const db = memory["db"];
    const save = (id: string, texts: string[]) => {
      for (const text of texts) db.prepare("UPDATE facts SET source_message_id = ? WHERE id = ?").run(id, memory.rememberFact(text).newFactId);
    };
    save("mixed", ["The user likes strong black coffee every morning", "The user does not smoke", "Пользователь живёт в Бонне"]);
    // The joined facts hold a negation this statement lacks, so it is kept, as it was.
    expect(savedFromMessage(db, "The user likes strong green coffee every morning", "mixed")).toBe(false);
    save("split", ["The user owns a sailboat named Kestrel", "The user docks at slip 14", "Пользователь любит чай"]);
    expect(savedFromMessage(db, "The user owns a sailboat named Kestrel, slip 14", "split")).toBe(true);
  });

  it("the extraction of a message is dropped only for a text the agent saved from it", () => {
    const db = memory["db"];
    for (const text of ["Пользователь владеет лодкой", "Пользователь живёт в Лиссабоне"]) {
      db.prepare("UPDATE facts SET source_message_id = 'm1' WHERE id = ?").run(memory.rememberFact(text).newFactId);
    }
    expect(savedFromMessage(db, "Пользователь не владеет лодкой", "m1")).toBe(false);
    expect(savedFromMessage(db, "Пользователь живёт в Лиссабоне.", "m1")).toBe(true);
    // An English fact saved from the same message says nothing about the others.
    for (const text of ["Der Nutzer raucht nicht", "The user lives in Bonn"]) {
      db.prepare("UPDATE facts SET source_message_id = 'm2' WHERE id = ?").run(memory.rememberFact(text).newFactId);
    }
    expect(savedFromMessage(db, "Der Nutzer raucht", "m2")).toBe(false);
  });
});

describe("against the words rule for every language", () => {
  const ENGLISH = ["user", "the", "The", "and", "was", "likes", "green", "tea", "boat", "café", "not", "no", "never", "in", "31", "3.5", "µg"];
  const OTHER = ["не", "лодка", "船", "没有", "नाव", "नहीं", "لا", "قارب", "٣١", "pas", "nicht", "bateau", "Boot", "der", "n'a", "The Office", "User", "?"];
  const text = (words: string[]) => fc.array(fc.constantFrom(...words), { maxLength: 7 }).map((w) => w.join(" "));
  const pair = (words: string[]) => fc.tuple(text(words), text(words), text(words), fc.boolean())
    .map(([a, b, c, related]): [string, string] => (related ? [`${a} ${c}`, `${a} ${b} ${c}.`] : [a, b]));

  it("English, shown by either fact: the same answer", () => {
    let repeats = 0;
    fc.assert(fc.property(pair(ENGLISH), fc.boolean(), ([a, b], shownByNew) => {
      const [content, known] = shownByNew ? [`The user ${a}`, b] : [a, `The user ${b}`];
      expect(said(content, known)).toBe(saidBefore(content, known));
      if (said(content, known)) repeats++;
    }), { numRuns: 10000 });
    expect(repeats).toBeGreaterThan(100);
  });

  it("nothing is already said that was not, and in another script only the same text is", () => {
    fc.assert(fc.property(pair([...ENGLISH, ...OTHER]), ([content, known]) => {
      if (!said(content, known)) return;
      expect(saidBefore(content, known), JSON.stringify([content, known])).toBe(true);
      if (!/[\p{Script=Cyrillic}\p{Script=Han}\p{Script=Devanagari}]/u.test(content)) return;
      const plain = (t: string) => t.replace(/\s+/g, " ").replaceAll("٣١", "31").toLowerCase().replace(/^ |[ .]+$/g, "");
      expect(plain(content)).toBe(plain(known));
    }), { numRuns: 20000 });
  });

  it("a message's facts: nothing is newly said, and an English statement is judged as it was", () => {
    const db = new Database(":memory:");
    db.exec("CREATE TABLE facts (content TEXT, source_message_id TEXT, valid_to INTEGER)");
    const insert = db.prepare("INSERT INTO facts VALUES (?, 'm', NULL)");
    const any = text([...ENGLISH, ...OTHER]);
    let dropped = 0;
    fc.assert(fc.property(fc.array(any, { minLength: 1, maxLength: 3 }), text(ENGLISH), any, fc.integer(), (extra, english, other, pick) => {
      const rows = [`The user ${english}`, ...extra];
      db.exec("DELETE FROM facts");
      for (const row of rows) insert.run(row);
      const joined = rows.join("\n");
      const statement = `The user ${english.split(" ").slice(0, 3).join(" ")}`;
      expect(savedFromMessage(db, statement, "m")).toBe(saidBefore(statement, joined));
      if (savedFromMessage(db, statement, "m")) dropped++;
      for (const content of [other, rows[Math.abs(pick % rows.length)]]) {
        if (savedFromMessage(db, content, "m")) expect(saidBefore(content, joined), JSON.stringify([content, rows])).toBe(true);
      }
    }), { numRuns: 3000 });
    db.close();
    expect(dropped).toBeGreaterThan(100);
  });

  it("repeatsFact follows it", () => {
    for (const [, known, correction] of CORRECTED) expect(repeatsFact(correction, { content: known }), correction).toBe(false);
    for (const [content, known] of ENGLISH_REPEATS) expect(repeatsFact(content, { content: known }), content).toBe(SAME_TEXT.has(content));
  });
});
