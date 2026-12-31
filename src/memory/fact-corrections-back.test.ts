// The newest statement is the current one: a mind changed back is recorded, and
// what a statement corrects does not stay current beside it.
import { mkdirSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

/** What the user is proven to say, word for word, in the message a save answers. */
let proven: string[] = [];
vi.mock("./owner-proof.js", async (original) => ({ ...(await original<typeof import("./owner-proof.js")>()), ownerNowSays: (_context: unknown, statement: string) => proven.includes(statement),
  provenNow: (_context: unknown, statement: string) => (proven.includes(statement) ? { at: Date.now(), judged: false } : undefined),
  ownerSaidAt: (_context: unknown, statement: string) => (proven.includes(statement) ? Date.now() : undefined) }));
vi.mock("./resolver.js", async (original) => ({ ...(await original<typeof import("./resolver.js")>()), resolveFact: vi.fn() }));

import { exportFactsForSync, importFactsFromSync } from "../sync/facts-sync.js";
import { MemoryIndex } from "./index.js";
import { createInternalMemoryContext, describeMemoryPromotionRequest, stampCleanModelPromotion } from "./promotion-gate.js";
import { resolveFact } from "./resolver.js";
import { sweepRepeatedFacts, sweepSupersededFacts } from "./supersede-sweep.js";
import type { UndoResult } from "./fact-undo.js";
import { authorizeTestFactMutations } from "./test-promotion.test-helper.js";
import { createFactsTools } from "./tools/facts.js";

let dir: string;
let memory: MemoryIndex;
let clock: number;

const open = (at: string) => {
  mkdirSync(join(at, "memory", "bank", "entities"), { recursive: true });
  mkdirSync(join(at, "memory", "session-summaries"), { recursive: true });
  return new MemoryIndex(at, { minScore: -1 });
};
const db = () => memory["db"];
const hasFts = () => memory["hasFts"] as boolean;
const current = (of = memory) => (of["db"].prepare("SELECT content FROM facts WHERE valid_to IS NULL ORDER BY id").all() as Array<{ content: string }>).map((r) => r.content);
const rowCount = () => (db().prepare("SELECT COUNT(*) AS n FROM facts").get() as { n: number }).n;
const row = (id: number) => db().prepare("SELECT valid_to IS NULL AS current, invalidated_by FROM facts WHERE id = ?").get(id);
const tick = () => { clock += 60_000; vi.setSystemTime(clock); };
/** Saved in a turn of its own. */
const say = (content: string, opts: Parameters<MemoryIndex["rememberFact"]>[1] = {}) => { tick(); return memory.rememberFact(content, opts); };
/** Saved through the tool with a quote of the user's found in their message, which is not
 *  the statement itself. */
const weak: typeof owner = (tool, args, message) => owner(tool, args, message, false);
/** The user's own words, through the tool. */
async function owner(tool: "remember" | "update_fact", args: Record<string, unknown>, message?: string, exactly = true): Promise<string> {
  tick();
  const full: Record<string, unknown> = { provenance: "user_statement", ...args, ...(message ? { _userMessageId: message } : {}) };
  const request = describeMemoryPromotionRequest(tool, full, "default")!;
  const facts = (args.facts ?? [args.content]) as string[];
  stampCleanModelPromotion(full, { ...request, quotes: facts.map((fact) => ({ fact, quote: fact, found: "turn" as const })) });
  proven = exactly ? facts.map((fact) => fact.trim().replace("@", "")) : [];
  const result = await createFactsTools(memory).find((t) => t.name === tool)!.execute(full);
  proven = [];
  expect(result.isError, result.content).toBeFalsy();
  return result.content;
}
/** Judges `fact` to end the candidate that says `old`. */
const judge = (op: "UPDATE" | "DELETE", old: string) => vi.mocked(resolveFact).mockImplementationOnce(async (_fact, candidates) => {
  const target = candidates.find((c) => c.content === old);
  return target ? { op, targetId: target.id, reason: "changed" } : { op: "ADD", reason: "no such candidate" };
});

beforeEach(() => {
  proven = [];
  vi.useFakeTimers({ toFake: ["Date"] });
  clock = Date.UTC(2026, 11, 1);
  vi.setSystemTime(clock);
  vi.mocked(resolveFact).mockReset();
  vi.mocked(resolveFact).mockResolvedValue({ op: "ADD", reason: "new" });
  dir = mkdtempSync(join(tmpdir(), "lax-fact-back-"));
  memory = open(dir);
});
afterEach(() => {
  vi.useRealTimers();
  memory.close();
  rmSync(dir, { recursive: true, force: true });
});

const FLIPS: Array<[string, string]> = [
  ["User can swim", "User can't swim"], ["User can't swim", "User can swim"], ["User smokes", "User doesn't smoke anymore"],
  ["@Peter eats fish at work", "@Peter never eats fish at work"], ["User has a car", "User doesn't have a car"],
];
/** The current facts, oldest statement first. */
const byTime = () => db().prepare("SELECT content FROM facts WHERE valid_to IS NULL ORDER BY timestamp, id").pluck().all();
/** A model that lets each statement replace the older one it is shown. */
const eager = async (_c: string, candidates: Array<{ id: number }>) => (candidates[0]
  ? { op: "UPDATE" as const, targetId: candidates[0].id, reason: "changed" } : { op: "ADD" as const, reason: "none" });

describe("remember", () => {
  it.each(FLIPS)("ends the opposite, there and back twice: %s, %s", async (a, b) => {
    const plain = (text: string) => text.replace("@", "");
    for (const text of [a, b, a, b, a]) {
      await owner("remember", { content: text });
      expect(current()).toEqual([plain(text)]);
    }
    // History, never a deletion.
    expect(rowCount()).toBe(5);
  });

  it("reads the same statement in other case, marks and spacing as said again", async () => {
    for (const text of ["User can swim", "User can't swim", "the user  CAN swim.", "User can’t swim!"]) await owner("remember", { content: text });
    expect(current()).toEqual(["User can’t swim!"]);
  });

  it("records that the tea is the latest though nothing shows the coffee corrected it, and the sweep then ends the coffee", async () => {
    await owner("remember", { content: "User prefers tea" });
    await owner("remember", { content: "User prefers coffee" });
    expect(await owner("remember", { content: "User prefers tea" })).toMatch(/^Remembered /);
    expect(current()).toEqual(["User prefers coffee", "User prefers tea"]);
    await sweepSupersededFacts(db(), hasFts(), eager, 50);
    expect(current()).toEqual(["User prefers tea"]);
  });

  // An update may have added to what it replaced, so both stay, the one said last the newest.
  it.each([
    ["User has a dog", "User's dog Rex is a 3-year-old beagle"], ["User is allergic to nuts", "User carries an EpiPen for a peanut allergy"],
    ["User lives in Austin", "User's home is on Oak Street"], ["User prefers tea", "User prefers coffee"],
  ])("does not end what update_fact put in its place: %s, %s", async (a, b) => {
    await owner("remember", { content: a });
    await owner("update_fact", { query: a, content: b });
    await owner("remember", { content: a });
    expect(byTime()).toEqual([b, a]);
  });

  it("takes what it ended off the page of a name only that fact has", async () => {
    await owner("remember", { content: "User banks with @Globex" });
    await owner("remember", { content: "@Initech never charges fees" });
    await owner("remember", { content: "@Initech charges fees" });
    const page = readFileSync(join(dir, "memory", "bank", "entities", "initech.md"), "utf8");
    expect(page.indexOf("Initech never charges fees")).toBeGreaterThan(page.indexOf("## Earlier (replaced"));
  });

  it("keeps a fact that only added to it", async () => {
    await owner("remember", { content: "User lives in Austin" });
    await owner("update_fact", { query: "lives in Austin", content: "User lives in Austin near the river" });
    await owner("remember", { content: "User lives in Austin" });
    expect(current()).toEqual(["User lives in Austin near the river", "User lives in Austin"]);
  });

  it("is a repeat when the same message says it twice, or nothing was said since", async () => {
    await owner("remember", { content: "User can swim" }, "m1");
    expect(await owner("remember", { content: "User can swim" }, "m2")).toMatch(/^Already saved/);
    await owner("remember", { content: "User can't swim" }, "m3");
    await owner("remember", { content: "User can swim" }, "m4");
    const rows = rowCount();
    expect(await owner("remember", { content: "User can swim" }, "m4")).toMatch(/^Already saved/);
    expect(rowCount()).toBe(rows);
  });

  it("changes nothing when a call with several facts is made twice", async () => {
    const facts = ["User prefers tea", "User prefers trains", "User prefers tents"];
    await owner("remember", { facts }, "m1");
    expect((await owner("remember", { facts }, "m1")).match(/ALREADY SAVED/g)).toHaveLength(3);
    expect(rowCount()).toBe(3);
  });

  it.each([
    ["User likes tea", "User likes coffee"], ["User sleeps well", "User hardly sleeps well"], ["User has 2 cats", "User has 3 cats"],
    ["User lives in Austin", "User lives in Texas"], ["User lives at 12 Oak Street", "User lives at 14 Oak Street"], ["User has a car", "User has no car"], ["Der Nutzer raucht", "Der Nutzer raucht nicht"], ["User called Ana", "User did not call Ana"],
  ])("keeps both when it cannot tell: %s, %s", async (a, b) => {
    await owner("remember", { content: a });
    await owner("remember", { content: b });
    expect(current()).toEqual([a, b]);
  });

  it("keeps both of two events", async () => {
    await owner("remember", { content: "User is at home", kind: "experience" });
    await owner("remember", { content: "User is not at home", kind: "experience" });
    expect(current()).toHaveLength(2);
  });

  it("never ends the user's word for a model's guess, nor moves it for one", async () => {
    await owner("remember", { content: "User can't swim" });
    const id = (db().prepare("SELECT id FROM facts").get() as { id: number }).id;
    await owner("remember", { content: "User likes jazz" });
    authorizeTestFactMutations(memory);
    expect(say("User can't swim")).toMatchObject({ alreadySaved: true, fact: { id } });
    say("User can swim");
    expect(row(id)).toEqual({ current: 1, invalidated_by: null });
  });

  it("takes nothing from a job no user started: it reads old transcripts", () => {
    authorizeTestFactMutations(memory);
    for (const text of ["User can swim", "User can't swim"]) {
      const { newFactId } = say(text);
      db().prepare("UPDATE facts SET provenance = 'assistant' WHERE id = ?").run(newFactId);
    }
    expect(current()).toEqual(["User can't swim"]);
    say("User can swim", { by: "background" });
    expect(current()).toContain("User can't swim");
  });

  it("stores the user's statement where a model's guess has the very text", async () => {
    await owner("remember", { content: "User can swim", provenance: "inference" });
    db().prepare("UPDATE facts SET provenance = 'assistant', source_file = 'agent-tool:inference', user_quote = NULL, label_source = NULL").run();
    await owner("remember", { content: "User can swim" });
    expect(db().prepare("SELECT provenance FROM facts WHERE valid_to IS NULL").pluck().all()).toEqual(["user_statement"]);
  });
});

describe("a fact the user gave, where the save does not prove they say exactly the new one", () => {
  const NEVER = ["@Peter never eats fish at work", "@Peter can't eat fish at work", "@Peter cannot eat fish at work", "@Peter shouldn't eat fish at work", "@Peter mustn't eat fish at work"];
  const PAIRS: Array<[string, string]> = [
    ["User is allergic to nuts", "User is not allergic to nuts"], ["User can't swim", "User can swim"],
    ...NEVER.map((never): [string, string] => [never, never.replace("never ", "").replace(/can't|cannot/, "can").replace("shouldn't", "should").replace("mustn't", "must")]),
  ];
  it.each(PAIRS.flatMap(([a, b]) => ["observation", "opinion", "world"].map((kind) => [kind, a, b])))("stays: %s, %s, then %s", async (kind, a, b) => {
    await owner("remember", { content: a, kind });
    for (const save of [{ content: b }, { content: b, kind: "opinion" }, { facts: [b, "User likes jazz"] }]) await weak("remember", save);
    expect(row(1)).toEqual({ current: 1, invalidated_by: null });
  });

  it.each(PAIRS)("stays when another fact is updated to the opposite: %s, %s", async (a, b) => {
    await owner("remember", { content: a });
    await owner("remember", { content: "User hates water" });
    await weak("update_fact", { query: "hates water", content: b });
    expect(row(1)).toEqual({ current: 1, invalidated_by: null });
  });

  it.each(["opinion", "observation"])("stays when a rule against it is only quoted from them: %s", async (kind) => {
    await owner("remember", { content: "@Peter eats fish at work", kind });
    for (const content of ["@Peter never eats fish at work", "No fish for @Peter at work"]) await weak("remember", { content, kind });
    expect(row(1)).toEqual({ current: 1, invalidated_by: null });
  });

  it("is ended once they do say it, though the opposite was saved before", async () => {
    await owner("remember", { content: "User can't swim" });
    await weak("remember", { content: "User can swim" });
    await owner("remember", { content: "User can swim" });
    expect(current()).toEqual(["User can swim"]);
  });

  it("said again with no proof changes nothing: not its row, its kind or its time", async () => {
    await owner("remember", { content: "@Peter never eats fish at work", kind: "opinion" });
    await owner("remember", { content: "@Peter likes fish on Fridays" });
    await weak("remember", { content: "@Peter never eats fish at work", kind: "observation" });
    expect(byTime()).toEqual(["Peter never eats fish at work", "Peter likes fish on Fridays"]);
    expect(db().prepare("SELECT id, kind FROM facts WHERE content LIKE '%never%'").all()).toEqual([{ id: 1, kind: "opinion" }]);
  });

  it("stays a rule when they say it again and it is saved as another kind", async () => {
    await owner("remember", { content: "@Peter never eats fish at work", kind: "opinion" });
    await owner("remember", { content: "@Peter likes fish on Fridays" });
    await owner("remember", { content: "@Peter never eats fish at work", kind: "observation" });
    expect(db().prepare("SELECT kind FROM facts WHERE valid_to IS NULL AND content LIKE '%never%'").pluck().all()).toEqual(["opinion"]);
  });

  it("takes the place of a fact that is updated to its text", async () => {
    await owner("remember", { content: "User prefers tea" });
    await owner("remember", { content: "User prefers coffee" });
    await weak("update_fact", { query: "prefers coffee", content: "User prefers tea" });
    expect([row(1), row(2)]).toEqual([{ current: 1, invalidated_by: null }, { current: 0, invalidated_by: 1 }]);
  });
});

describe("a repeat nothing proves", () => {
  it("does not make the tea newer than the coffee, so the sweep keeps the coffee", async () => {
    await owner("remember", { content: "User prefers tea" });
    await owner("remember", { content: "User prefers coffee" });
    const events = memory.memoryChanges({ ops: ["create", "change", "end", "reopen", "delete"] }).length;
    await weak("remember", { content: "User prefers tea" });
    expect(memory.memoryChanges({ ops: ["create", "change", "end", "reopen", "delete"] })).toHaveLength(events);
    await sweepSupersededFacts(db(), hasFts(), eager, 50);
    expect(current()).toEqual(["User prefers coffee"]);
  });

  it("proven, is a change the log shows and an undo takes back", async () => {
    for (const text of ["User prefers tea", "User prefers coffee", "User prefers tea"]) await owner("remember", { content: text });
    expect(byTime()).toEqual(["User prefers coffee", "User prefers tea"]);
    memory.undoMemoryChange(memory.memoryChanges({ factId: 3, ops: ["create"] })[0].id, "user:undo");
    expect(byTime()).toEqual(["User prefers tea", "User prefers coffee"]);
  });
});

describe("a proven repeat keeps what its copy knew", () => {
  const latest = () => db().prepare("SELECT * FROM facts WHERE valid_to IS NULL ORDER BY id DESC LIMIT 1").get() as Record<string, unknown>;
  const DATE = Date.UTC(2026, 4, 3);
  const older = async (more = "") => {
    await owner("remember", { content: "User prefers tea", kind: "world" });
    db().prepare(`UPDATE facts SET occurred_at = ?, evidence_for = '["talk.md"]', evidence_against = '["note.md"]', entities = '["reta"]', confidence = 0.7${more} WHERE id = 1`).run(DATE);
    await owner("remember", { content: "User prefers coffee" });
  };

  it("the event date, the evidence, the kind, the names and how sure it was", async () => {
    await older();
    await owner("remember", { content: "User prefers tea" });
    expect(latest()).toMatchObject({ id: 3, kind: "world", occurred_at: DATE, evidence_for: '["talk.md"]', evidence_against: '["note.md"]', entities: '["reta"]', confidence: 0.7, provenance: "user_statement" });
    expect(memory.recallByEntity("reta").map((f) => f.id)).toEqual([3]);
  });

  it("by extraction and by update_fact too", async () => {
    await older();
    tick();
    proven = ["User prefers tea"];
    await memory.retainSmart("- S User prefers tea", "agent-tool:auto-model-clean-user-statement", 0, { saidAt: clock, promotion: createInternalMemoryContext("- S User prefers tea", "memory:retain", "test") });
    await owner("update_fact", { query: "prefers coffee", content: "User prefers tea" });
    expect(current()).toEqual(["User prefers tea"]);
    expect(latest()).toMatchObject({ occurred_at: DATE, evidence_for: '["talk.md"]', confidence: 0.7 });
  });

  it("and is still the newest: the event's date is not when it was said", async () => {
    await older();
    await owner("remember", { content: "User prefers tea" });
    await sweepSupersededFacts(db(), hasFts(), eager, 50);
    expect(current()).toEqual(["User prefers tea"]);
    await owner("remember", { content: "User prefers coffee" });
    await owner("remember", { content: "User prefers tea" });
    expect(latest()).toMatchObject({ content: "User prefers tea", occurred_at: DATE });
    expect(byTime()).toEqual(["User prefers coffee", "User prefers tea"]);
  });

  it("but a model's guess gives way to the user's own confidence", async () => {
    await owner("remember", { content: "User prefers tea" });
    db().prepare("UPDATE facts SET provenance = 'assistant', source_file = 'agent-tool:inference', confidence = 0.6, user_quote = NULL, label_source = NULL").run();
    await owner("remember", { content: "User prefers tea" });
    expect(latest()).toMatchObject({ confidence: 1 });
  });
});

describe("a rule and its prohibition, where the user says exactly the new one", () => {
  const KINDS = ["observation", "opinion", "world"];
  it.each(KINDS.flatMap((a) => KINDS.map((b) => [a, b])))("the old one is ended whatever the kinds: %s, then %s", async (first, second) => {
    await owner("remember", { content: "Never greet @Peter in Spanish", kind: first });
    await weak("remember", { content: "Greet @Peter in Spanish", kind: second });
    expect(current()).toContain("Never greet Peter in Spanish");
    await owner("remember", { content: "Greet @Peter in Spanish", kind: second });
    expect(current()).toEqual(["Greet Peter in Spanish"]);
    await owner("remember", { content: "Never greet @Peter in Spanish", kind: first });
    expect(current()).toEqual(["Never greet Peter in Spanish"]);
  });
});

describe("a fact with no recorded origin, which may be the user's", () => {
  const unknown = () => db().prepare("UPDATE facts SET provenance = NULL, source_file = 'agent-tool' WHERE id = 1").run();

  it("is ended by its opposite only with the proof", async () => {
    await owner("remember", { content: "User can't swim" });
    unknown();
    await weak("remember", { content: "User can swim" });
    await sweepSupersededFacts(db(), hasFts(), async () => ({ op: "ADD", reason: "no answer" }), 50);
    expect(row(1)).toEqual({ current: 1, invalidated_by: null });
    await owner("remember", { content: "User can swim" });
    expect(current()).toEqual(["User can swim"]);
  });

  it("is not renewed by a repeat without it", async () => {
    await owner("remember", { content: "User prefers tea" });
    unknown();
    await owner("remember", { content: "User prefers coffee" });
    expect(await weak("remember", { content: "User prefers tea" })).toMatch(/^Already saved as #1/);
    expect(byTime()).toEqual(["User prefers tea", "User prefers coffee"]);
    await owner("remember", { content: "User prefers tea" });
    expect(byTime()).toEqual(["User prefers coffee", "User prefers tea"]);
  });

  it("ends nothing the user gave", async () => {
    await owner("remember", { content: "User can't swim" });
    await owner("remember", { content: "User likes jazz" });
    db().prepare("UPDATE facts SET content = 'User can swim', provenance = NULL, source_file = 'agent-tool' WHERE id = 2").run();
    await sweepSupersededFacts(db(), hasFts(), async () => ({ op: "ADD", reason: "no answer" }), 50);
    expect(row(1)).toEqual({ current: 1, invalidated_by: null });
  });
});

describe("two facts of one message", () => {
  it.each([
    ["@Peter has a friend who can't swim", "@Peter has a friend who can swim"], ["@Peter can swim", "@Peter can't swim"],
    ["Always greet @Peter in Spanish", "Never greet @Peter in Spanish at work"],
  ])("both stay, in one call or two: %s, %s", async (a, b) => {
    const plain = [a, b].map((text) => text.replace("@", ""));
    await owner("remember", { facts: [a, b], kind: "opinion" }, "m1");
    expect(current()).toEqual(plain);
    for (const content of [a, b]) await owner("remember", { content, kind: "opinion" }, "m1");
    expect(current()).toEqual(plain);
  });
});

describe("undo", () => {
  const undo = (factId: number, op: "create" | "end"): UndoResult => {
    tick();
    return memory.undoMemoryChange(memory.memoryChanges({ factId, ops: [op] })[0].id, "user:undo");
  };

  it("of a save brings back what the save ended", async () => {
    await owner("remember", { content: "User can swim" });
    await owner("remember", { content: "User can't swim" });
    expect(undo(2, "create")).toMatchObject({ ok: true, message: expect.stringContaining('Memory #1 is current again: "User can swim"') });
    expect(current()).toEqual(["User can swim"]);
  });

  it("of a statement said again brings back what stood between, and of that the first", async () => {
    for (const text of ["User can swim", "User can't swim", "User can swim"]) await owner("remember", { content: text });
    undo(3, "create");
    expect(current()).toEqual(["User can't swim"]);
  });

  it("of an update brings back the fact it corrected and any other it ended", async () => {
    await owner("remember", { content: "User can swim" });
    await owner("remember", { content: "User hates water" });
    await owner("update_fact", { query: "hates water", content: "User can't swim" });
    expect(current()).toEqual(["User can't swim"]);
    undo(3, "create");
    expect(current()).toEqual(["User can swim", "User hates water"]);
  });

  it("of an end holds against the sweep and an unproven repeat, and gives way to what they say after it", async () => {
    await owner("remember", { content: "User can swim" });
    await owner("remember", { content: "User can't swim" });
    expect(undo(1, "end").ok).toBe(true);
    await sweepSupersededFacts(db(), hasFts(), eager, 50);
    await weak("remember", { content: "User can't swim" });
    expect(current()).toEqual(["User can swim", "User can't swim"]);
    await owner("remember", { content: "User can't swim" });
    expect(current()).toEqual(["User can't swim"]);
  });

  it("of an end holds against a message sent before it and read after", async () => {
    await owner("remember", { content: "User can swim" });
    await owner("remember", { content: "User can't swim" });
    const sent = clock;
    undo(1, "end");
    tick();
    proven = ["User can't swim"];
    await memory.retainSmart("- S User can't swim", "agent-tool:auto-model-clean-user-statement", 0, { saidAt: sent, promotion: createInternalMemoryContext("- S User can't swim", "memory:retain", "test") });
    expect(current()).toContain("User can swim");
  });

  const undoEvent = (id: number) => { tick(); return memory.undoMemoryChange(id, "user:undo"); };
  const last = (factId: number, op: "create" | "end" | "reopen") => memory.memoryChanges({ factId, ops: [op] })[0].id;

  it.each([["remember", { content: "User can't swim" }], ["update_fact", { query: "can swim", content: "User can't swim" }]] as const)("of a save made with %s restores what it ended after its end was undone and that undone too", async (tool, args) => {
    await owner("remember", { content: "User can swim" });
    await owner(tool, args);
    undoEvent(last(1, "end"));
    undoEvent(last(1, "reopen"));
    expect(row(1)).toEqual({ current: 0, invalidated_by: 2 });
    undoEvent(last(2, "create"));
    expect(current()).toEqual(["User can swim"]);
    // Nor does taking that back leave neither.
    expect(undoEvent(last(1, "reopen"))).toMatchObject({ ok: false, message: expect.stringMatching(/#2, which had replaced #1, was itself undone.*Undo change #\d+ first/) });
    const step = Number(/Undo change #(\d+) first/.exec(undoEvent(last(1, "reopen")).message)![1]);
    expect(current()).toEqual(["User can swim"]);
    // The step it names makes it work.
    expect(undoEvent(step).ok).toBe(true);
    expect(undoEvent(last(1, "reopen")).ok).toBe(true);
    expect(current()).toEqual(["User can't swim"]);
  });

  it("of a save restores what stood before it, though an identical later statement held its place", async () => {
    for (const text of ["User can swim", "User can't swim", "User can swim"]) await owner("remember", { content: text });
    undoEvent(last(2, "end"));
    undoEvent(last(2, "create"));
    undoEvent(last(3, "create"));
    expect(current()).toEqual(["User can swim"]);
  });

  it.each(["remember", "update_fact"] as const)("in any order never leaves a fact ended for a save that is undone (%s)", async (tool) => {
    let seed = 7;
    const pick = (n: number) => (seed = (seed * 1103515245 + 12345) % 2147483648) % n;
    for (let round = 0; round < 25; round++) {
      memory.close();
      memory = open(join(dir, `round-${round}`));
      await owner("remember", { content: "User can swim" });
      await owner(tool, { content: "User can't swim", query: "can swim" });
      await owner("remember", { content: "User can swim" });
      for (let step = 0; step < 8; step++) {
        const open = memory.memoryChanges({ ops: ["create", "end", "reopen"] }).filter((e) => e.undoneBy === null);
        undoEvent(open[pick(open.length)].id);
        const lost = db().prepare(`SELECT f.id FROM facts f JOIN facts r ON r.id = f.invalidated_by
          WHERE f.valid_to IS NOT NULL AND r.valid_to IS NOT NULL AND r.invalidation_reason LIKE 'undid change #% (create)'`).all();
        expect(lost).toEqual([]);
      }
    }
  });

  it("of a save does not bring back a later copy of its text, and brings back what that copy ended", async () => {
    await weak("remember", { content: "User doesn't own a boat" });
    await weak("remember", { content: "User owns a boat", kind: "world" });
    const at = clock + 1;
    const copy = db().prepare("INSERT INTO facts (kind, content, entities, source_file, timestamp, last_updated, provenance) VALUES ('observation', 'User owns a boat', '[]', 'agent-tool:user-statement', ?, ?, 'user_statement')").run(at, at).lastInsertRowid as number;
    db().prepare("UPDATE facts SET valid_to = ?, invalidated_by = ?, invalidation_reason = 'judged' WHERE id = 1").run(at, copy);
    await sweepRepeatedFacts(db(), hasFts(), 50);
    expect(row(copy)).toEqual({ current: 0, invalidated_by: 2 });
    undoEvent(last(2, "create"));
    expect(current()).toEqual(["User doesn't own a boat"]);
  });

  it("holds for what a model wrote, which the sweep may otherwise end with no model answer", async () => {
    await owner("remember", { content: "User can swim" });
    db().prepare("UPDATE facts SET provenance = 'assistant', source_file = 'auto-extract', user_quote = NULL").run();
    await weak("remember", { content: "User can't swim" });
    expect(current()).toEqual(["User can't swim"]);
    undo(1, "end");
    await sweepSupersededFacts(db(), hasFts(), eager, 50);
    expect(current()).toEqual(["User can swim", "User can't swim"]);
  });

  it("of an end by the repeat sweep holds too", async () => {
    await owner("remember", { content: "User prefers tea" });
    db().prepare("INSERT INTO facts (kind, content, entities, source_file, timestamp, last_updated, provenance) VALUES ('world', 'User prefers tea', '[]', 'agent-tool:user-statement', ?, ?, 'user_statement')").run(clock + 1, clock + 1);
    await sweepRepeatedFacts(db(), hasFts(), 50);
    expect(row(2)).toEqual({ current: 0, invalidated_by: 1 });
    undo(2, "end");
    db().prepare("DELETE FROM meta WHERE key LIKE 'repeat_sweep%'").run();
    await sweepRepeatedFacts(db(), hasFts(), 50);
    expect(row(2)).toEqual({ current: 1, invalidated_by: null });
  });
});

describe("update_fact", () => {
  it("corrects to a text that is already a fact of its own", async () => {
    await owner("remember", { content: "User prefers tea" });
    await owner("remember", { content: "User prefers coffee" });
    await owner("update_fact", { query: "prefers coffee", content: "User prefers tea", kind: "observation" });
    expect(current()).toEqual(["User prefers tea"]);
  });

  it("ends another fact that says the opposite of the correction", async () => {
    await owner("remember", { content: "User can swim" });
    await owner("remember", { content: "User hates water" });
    await owner("update_fact", { query: "hates water", content: "User can't swim" });
    expect(current()).toEqual(["User can't swim"]);
  });
});

describe("background extraction", () => {
  const extract = (content: string, opts: Parameters<MemoryIndex["retainSmart"]>[3] = {}) => {
    tick();
    return memory.retainSmart(`- S ${content}`, "agent-tool:auto-model-clean-user-statement", 0, { saidAt: clock, ...opts });
  };
  beforeEach(() => authorizeTestFactMutations(memory));

  it("records a mind changed back, and lets the resolver end what stands between", async () => {
    await extract("User prefers tea");
    judge("UPDATE", "User prefers tea");
    proven = ["User prefers coffee"];
    await extract("User prefers coffee");
    expect(current()).toEqual(["User prefers coffee"]);
    judge("UPDATE", "User prefers coffee");
    proven = ["User prefers tea"];
    await extract("User prefers tea");
    expect(current()).toEqual(["User prefers tea"]);
    proven = [];
    // Where the tea still stood, only proof that they say it again moves it.
    await extract("User prefers trains");
    expect((await extract("User prefers tea")).facts).toEqual([]);
    expect(byTime()).toEqual(["User prefers tea", "User prefers trains"]);
    proven = ["User prefers tea"];
    judge("UPDATE", "User prefers trains");
    expect((await extract("User prefers tea")).facts).toHaveLength(1);
    expect(current()).toEqual(["User prefers tea"]);
  });

  it("proven said again, is not dropped by a resolver that calls it a duplicate", async () => {
    const first = (await extract("User prefers tea")).facts[0].id!;
    await extract("User prefers coffee");
    vi.mocked(resolveFact).mockResolvedValueOnce({ op: "NOOP", reason: "duplicate" });
    proven = ["User prefers tea."];
    const { facts } = await extract("User prefers tea.");
    expect(row(first)).toEqual({ current: 0, invalidated_by: facts[0].id });
    expect(byTime()).toEqual(["User prefers coffee", "User prefers tea."]);
  });

  it.each(FLIPS)("with no model to ask and no proof keeps both of the user's as they were: %s, %s", async (a, b) => {
    for (const text of [a, b, a]) await extract(text);
    expect(byTime()).toEqual([a, b].map((text) => text.replace("@", "")));
  });

  it.each(FLIPS)("ends the opposite a model wrote, with no model to ask: %s, %s", async (a, b) => {
    await extract(a);
    db().prepare("UPDATE facts SET provenance = 'assistant', source_file = 'auto-extract'").run();
    await extract(b);
    expect(current()).toEqual([b.replace("@", "")]);
  });

  it.each([["assistant", ["User likes italian food"]], ["user_statement", ["User switched to keto", "User likes italian food"]]])("ends what the resolver put in its place as false, once it is said again, where that is not the user's: %s", async (wrote, left) => {
    await extract("User likes italian food");
    judge("DELETE", "User likes italian food");
    proven = ["User switched to keto"];
    await extract("User switched to keto");
    proven = [];
    if (wrote === "assistant") db().prepare("UPDATE facts SET provenance = 'assistant', source_file = 'auto-extract' WHERE content LIKE '%keto'").run();
    await extract("User likes italian food");
    expect(current()).toEqual(left);
  });

  it("does not end what corrected such a correction: it need not deny the statement", async () => {
    for (const [text, op] of [["User has a dog", undefined], ["User has only cats", "DELETE"], ["User's dog Rex is a beagle", "DELETE"]] as const) {
      if (op) judge(op, current()[0]);
      await extract(text);
      db().prepare("UPDATE facts SET provenance = 'assistant', source_file = 'auto-extract'").run();
    }
    expect(current()).toEqual(["User's dog Rex is a beagle"]);
    await extract("User has a dog");
    expect(current()).toEqual(["User's dog Rex is a beagle", "User has a dog"]);
  });

  it("of an older message, or one of unknown time, does not undo a later correction", async () => {
    await extract("User can swim");
    const asked = clock;
    await extract("User can't swim");
    await extract("User can swim", { saidAt: asked });
    expect(current()).toContain("User can't swim");
    await extract("User can swim", { saidAt: undefined });
    expect(current()).toContain("User can't swim");
  });

  it("of the message the agent saved it from adds nothing", async () => {
    say("User can't swim");
    const { newFactId } = say("User can swim", { sourceMessageId: "m2" });
    expect((await extract("User can swim", { sourceMessageId: "m2" })).facts).toEqual([]);
    expect(row(newFactId!)).toMatchObject({ current: 1 });
  });
});

describe("facts already stored", () => {
  const stored = (content: string, at: number, kind = "observation") => {
    const id = db().prepare("INSERT INTO facts (kind, content, entities, source_file, timestamp, last_updated, provenance) VALUES (?, ?, '[]', 'agent-tool:user-statement', ?, ?, 'user_statement')")
      .run(kind, content, at, at).lastInsertRowid as number;
    db().prepare("INSERT INTO facts_fts (rowid, content) VALUES (?, ?)").run(id, content);
    return id;
  };

  it("an older opposite is ended by the sweep, with no model answer, unless the user gave it", async () => {
    const [guess] = [stored("User can swim", 1_000), stored("User smokes", 1_500), stored("User can't swim", 2_000), stored("User doesn't smoke", 2_500)];
    db().prepare("UPDATE facts SET provenance = 'assistant', source_file = 'auto-extract' WHERE id = ?").run(guess);
    const r = await sweepSupersededFacts(db(), hasFts(), async () => ({ op: "ADD", reason: "no answer" }), 50);
    expect(r.ended.map((f) => f.content)).toEqual(["User can swim"]);
    expect(current()).toEqual(["User smokes", "User can't swim", "User doesn't smoke"]);
  });

  it("the repeat sweep leaves both copies when something was said in between: ending one would lose when it was said", async () => {
    const first = stored("User prefers tea", 1_000);
    stored("User prefers coffee", 2_000);
    const last = stored("User prefers tea", 3_000, "opinion");
    await sweepRepeatedFacts(db(), hasFts(), 50);
    expect([row(first), row(last)]).toEqual([{ current: 1, invalidated_by: null }, { current: 1, invalidated_by: null }]);
  });
});

describe("another machine", () => {
  it("keeps what is said again where the clock is behind the one that ended it, and drops what is forgotten there", async () => {
    const [sync, there] = [join(dir, "sync"), join(dir, "there")];
    mkdirSync(sync);
    open(there).close();
    await owner("remember", { content: "User can swim" });
    await owner("remember", { content: "User can't swim" });
    await owner("remember", { content: "User likes jazz" });
    exportFactsForSync(dir, sync);
    importFactsFromSync(there, sync);
    clock -= 3_600_000;
    await owner("remember", { content: "User can swim" });
    tick();
    memory.forgetFact("likes jazz");
    exportFactsForSync(dir, sync);
    importFactsFromSync(there, sync);
    const other = open(there);
    try {
      expect(current(other)).toContain("User can swim");
      expect(current(other)).not.toContain("User likes jazz");
    } finally { other.close(); }
  });

  it("holds the same after a mind changed back, whichever line comes first, and keeps it on a second import", async () => {
    const [sync, there] = [join(dir, "sync"), join(dir, "there")];
    mkdirSync(sync);
    let other = open(there);
    const send = () => { exportFactsForSync(dir, sync); other.close(); importFactsFromSync(there, sync); other = open(there); };
    try {
      // Extraction writes valid_from, remember does not, and the file is in its order.
      await owner("remember", { content: "User can swim" });
      db().prepare("UPDATE facts SET valid_from = timestamp").run();
      send();
      await owner("remember", { content: "User can't swim" });
      send();
      expect(current(other)).toEqual(["User can't swim"]);
      await owner("remember", { content: "User can swim" });
      send();
      send();
      expect(current(other)).toEqual(["User can swim"]);
      expect(other["db"].prepare("SELECT timestamp FROM facts WHERE valid_to IS NULL").pluck().get()).toBe(clock);
    } finally { other.close(); }
  });

  it("knows a statement was made again there after another, so its sweep does not end it", async () => {
    const [sync, there] = [join(dir, "sync"), join(dir, "there")];
    mkdirSync(sync);
    open(there).close();
    for (const text of ["User prefers tea", "User prefers coffee"]) await owner("remember", { content: text });
    exportFactsForSync(dir, sync);
    importFactsFromSync(there, sync);
    await owner("remember", { content: "User prefers tea" });
    exportFactsForSync(dir, sync);
    importFactsFromSync(there, sync);
    const other = open(there);
    try {
      expect(other["db"].prepare("SELECT content FROM facts WHERE valid_to IS NULL ORDER BY timestamp").pluck().all()).toEqual(["User prefers coffee", "User prefers tea"]);
      // The new time is a change the log shows.
      expect(other.memoryChanges({ ops: ["change"], contains: "User prefers tea" })).toEqual(expect.arrayContaining([expect.objectContaining({ actor: "sync" })]));
      // Nothing to put back: undone, the tea would look older than the coffee it answered.
      const [moved] = other.memoryChanges({ ops: ["change"], contains: "User prefers tea" }).filter((e) => e.before!.timestamp !== e.after!.timestamp);
      expect(other.undoMemoryChange(moved.id, "user:undo")).toMatchObject({ ok: false, message: expect.stringContaining("only noted that memory #") });
      expect(other["db"].prepare("SELECT content FROM facts WHERE valid_to IS NULL ORDER BY timestamp").pluck().all()).toEqual(["User prefers coffee", "User prefers tea"]);
    } finally { other.close(); }
  });
});
