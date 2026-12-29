// A correction uses the words of what it corrects, so only a copy, the same
// words in the same order, may be dropped as a repeat.
import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("./resolver.js", async (original) => ({ ...(await original<typeof import("./resolver.js")>()), resolveFact: vi.fn() }));

import { MemoryIndex } from "./index.js";
import { repeatsFact } from "./index-facts-invalidate.js";
import { resolveFact } from "./resolver.js";
import { sweepRepeatedFacts } from "./supersede-sweep.js";
import { authorizeTestFactMutations } from "./test-promotion.test-helper.js";

/** Two facts that cannot both be so; each corrects the other. */
const OPPOSITES: Array<[string, string]> = [
  ["User can swim", "User can't swim"],
  ["User can swim", "User can’t swim"],
  ["User sleeps well", "User hardly sleeps well"],
  ["User drinks coffee with milk", "User drinks coffee without milk"],
  ["User plays the piano", "User stopped, no longer plays the piano"],
  ["User eats meat", "User refuses to eat meat, eats fish"],
  ["User likes tea", "User pretends he likes tea"],
  ["User is married", "User is almost married"],
  ["User has few friends", "User has a few friends"],
  ["The dog bit the user's cat", "The user's cat bit the dog"],
  ["Peter reports to Dana at work", "Dana reports to Peter at work"],
  ["User is 5' tall", "User is 5\" tall"],
  ["User's balance is -5", "User's balance is 5"],
  ["User smokes", "User smokes?"],
  ["The gap is 6''", "The gap is 6'"],
  ["The gap is 5½\"", "The gap is 5½'"],
  ["Ο χρήστης καπνίζει.", "Ο χρήστης καπνίζει;"],
  ["User works at The Office", "User works at Office"],
  ["User weighs 3५.5 kg", "User weighs ٣५.5 kg"],
  ["Der Nutzer kann schwimmen", "Der Nutzer kann kaum schwimmen"],
  ["Пользователь умеет плавать", "Пользователь едва умеет плавать"],
];

/** The same words in the same order. */
const COPIES: Array<[string, string]> = [
  ["User can't swim", "User can't swim."],
  ["User can't swim", "the user CAN’T  swim!"],
  ["The user lives in Lisbon, near the river", "User lives in Lisbon near river"],
  ["User calls his boat “Kestrel”", "User calls his boat Kestrel"],
  ["User takes 5 mg", "User takes ５ mg"],
  ["Пользователь живёт в Бонне", "пользователь живёт в Бонне."],
];

describe("a copy is the same words in the same order", () => {
  it.each(OPPOSITES)("%s | %s: neither repeats the other", (a, b) => {
    expect([repeatsFact(a, { content: b }), repeatsFact(b, { content: a })]).toEqual([false, false]);
  });
  it.each(COPIES)("%s | %s: each repeats the other", (a, b) => {
    expect([repeatsFact(a, { content: b }), repeatsFact(b, { content: a })]).toEqual([true, true]);
  });
});

it("a fact that is one long row of marks is compared at once", () => {
  const started = performance.now();
  for (const row of [".".repeat(100_000) + "x", "x" + '"'.repeat(100_000) + "x"]) repeatsFact(row, { content: "User can swim" });
  expect(performance.now() - started).toBeLessThan(1_000);
});

describe("a correction is kept", () => {
  let dir: string;
  let memory: MemoryIndex;
  const db = () => memory["db"];
  const current = () => (db().prepare("SELECT content FROM facts WHERE valid_to IS NULL ORDER BY id").all() as Array<{ content: string }>).map((r) => r.content);
  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), "lax-fact-corrections-"));
    mkdirSync(join(dir, "memory", "bank", "entities"), { recursive: true });
    mkdirSync(join(dir, "memory", "session-summaries"), { recursive: true });
    memory = new MemoryIndex(dir, { minScore: -1 });
    authorizeTestFactMutations(memory);
  });
  afterEach(() => {
    memory.close();
    rmSync(dir, { recursive: true, force: true });
  });

  it.each([...OPPOSITES, ...OPPOSITES.map(([a, b]): [string, string] => [b, a])])("by remember: %s, then %s", (known, correction) => {
    memory.rememberFact(known);
    expect(memory.rememberFact(correction)).toMatchObject({ ok: true, newFactId: expect.any(Number) });
    expect(current()).toContain(correction);
  });

  it.each(COPIES)("while a copy is saved once: %s, then %s", (known, copy) => {
    const first = memory.rememberFact(known);
    expect(memory.rememberFact(copy)).toMatchObject({ alreadySaved: true, fact: { id: first.fact!.id } });
    expect(current()).toHaveLength(1);
  });

  it.each(OPPOSITES)("by the sweep over stored facts: %s, then %s", async (known, correction) => {
    memory.rememberFact(known);
    const { newFactId } = memory.rememberFact(correction);
    db().prepare("UPDATE facts SET timestamp = timestamp + 1000 WHERE id = ?").run(newFactId);
    expect((await sweepRepeatedFacts(db(), memory["hasFts"], 50)).ended).toEqual([]);
  });

  it("by background extraction, when the resolver may not end what it corrects", async () => {
    const { newFactId } = memory.rememberFact("@Peter can swim");
    db().prepare("UPDATE facts SET provenance = 'user_statement' WHERE id = ?").run(newFactId);
    vi.mocked(resolveFact).mockResolvedValueOnce({ op: "UPDATE", targetId: newFactId!, reason: "corrected" });
    await memory.retainSmart("- W @Peter can't swim", "auto-extract");
    expect(current()).toContain("Peter can't swim");
  });

  it("by background extraction, when the copy already stored is one nobody vouches for", async () => {
    const story = memory.rememberFact("@Peter can't swim in the sea").newFactId!;
    db().prepare("UPDATE facts SET provenance = 'user_statement' WHERE id = ?").run(story);
    const doubtful = memory.rememberFact("@Peter can't swim").newFactId!;
    db().prepare("UPDATE facts SET provenance = 'tainted-external', source_file = 'agent-tool:tainted-external' WHERE id = ?").run(doubtful);
    vi.mocked(resolveFact).mockResolvedValueOnce({ op: "UPDATE", targetId: story, reason: "same" });
    await memory.retainSmart("- W @Peter can't swim.", "auto-extract");
    expect(current().filter((c) => c.startsWith("Peter can't swim"))).toHaveLength(3);
  });

  it("by background extraction, when the resolver says the old one is false", async () => {
    const old = memory.rememberFact("@Peter likes italian food").newFactId!;
    db().prepare("UPDATE facts SET provenance = 'assistant', source_file = 'auto-extract' WHERE id = ?").run(old);
    vi.mocked(resolveFact).mockResolvedValueOnce({ op: "DELETE", targetId: old, reason: "no longer" });
    const { facts } = await memory.retainSmart("- W @Peter switched to keto", "auto-extract");
    expect(current()).toEqual(["Peter switched to keto"]);
    expect(db().prepare("SELECT invalidated_by FROM facts WHERE id = ?").get(old)).toEqual({ invalidated_by: facts[0].id });
  });

  /** A rule, its correction, and a later save about something else. */
  it.each([
    ["@Peter never eats fish at work", "@Peter eats fish at work", "@Peter likes jazz"],
    ["@Peter never eats fish at work", "@Peter eats fish at work", "@Peter never plays golf"],
    ["Do not greet @Peter in Spanish", "Greet @Peter in Spanish", "Use metric units for @Peter"],
    ["@Peter doesn't want meeting reminders by email", "@Peter wants meeting reminders by email", "@Peter prefers short answers"],
  ])("when something else is saved later: %s, %s, then %s", (rule, correction, other) => {
    for (const text of [rule, correction, other, "@Peter collects stamps"]) memory.rememberFact(text, { kind: "opinion" });
    expect(current()).toContain(correction.replace("@", ""));
  });

  it("when what a model wrote is corrected and something else is saved later", () => {
    for (const text of ["@Peter never eats fish at work", "@Peter eats fish at work"]) {
      const { newFactId } = memory.rememberFact(text);
      db().prepare("UPDATE facts SET provenance = 'assistant', source_file = 'auto-extract' WHERE id = ?").run(newFactId);
    }
    memory.rememberFact("@Peter likes jazz");
    expect(current()).toEqual(["Peter never eats fish at work", "Peter eats fish at work", "Peter likes jazz"]);
  });

  it("when an older fact comes up again after it, and something else is saved", () => {
    for (const text of ["@Peter works at Google", "@Peter works at Microsoft", "@Peter works at Google", "@Peter likes jazz"]) memory.rememberFact(text, { kind: "opinion" });
    expect(current()).toContain("Peter works at Google");
  });

  it("while a new rule still ends every older one it contradicts", () => {
    for (const text of ["Always greet @Peter in Spanish", "Greet @Peter in Spanish every morning", "@Peter likes jazz", "No Spanish greetings for @Peter"]) memory.rememberFact(text, { kind: "opinion" });
    expect(current()).toEqual(["Peter likes jazz", "No Spanish greetings for Peter"]);
  });

  it("by the reread of a message is still what the agent saved from that message", async () => {
    memory.rememberFact("@Odalys can't swim in the open sea", { sourceMessageId: "m1" });
    const { decisions } = await memory.retainSmart("- W @Odalys can't swim in the sea", "auto-extract", 0, { sourceMessageId: "m1" });
    expect(decisions[0]).toMatchObject({ op: "NOOP", reason: "already saved from the same message" });
  });
});
