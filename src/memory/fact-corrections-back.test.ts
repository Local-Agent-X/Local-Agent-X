// The newest statement is the current one: a mind changed back is recorded, and
// what a statement corrects does not stay current beside it.
import { mkdirSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("./resolver.js", async (original) => ({ ...(await original<typeof import("./resolver.js")>()), resolveFact: vi.fn() }));

import { exportFactsForSync, importFactsFromSync } from "../sync/facts-sync.js";
import { MemoryIndex } from "./index.js";
import { describeMemoryPromotionRequest, stampCleanModelPromotion } from "./promotion-gate.js";
import { resolveFact } from "./resolver.js";
import { sweepRepeatedFacts, sweepSupersededFacts } from "./supersede-sweep.js";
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
/** The user's own words, through the tool. */
async function owner(tool: "remember" | "update_fact", args: Record<string, unknown>, message?: string): Promise<string> {
  tick();
  const full: Record<string, unknown> = { provenance: "user_statement", ...args, ...(message ? { _userMessageId: message } : {}) };
  const request = describeMemoryPromotionRequest(tool, full, "default")!;
  const facts = (args.facts ?? [args.content]) as string[];
  stampCleanModelPromotion(full, { ...request, quotes: facts.map((fact) => ({ fact, quote: fact, found: "turn" as const })) });
  const result = await createFactsTools(memory).find((t) => t.name === tool)!.execute(full);
  expect(result.isError, result.content).toBeFalsy();
  return result.content;
}
/** Judges `fact` to end the candidate that says `old`. */
const judge = (op: "UPDATE" | "DELETE", old: string) => vi.mocked(resolveFact).mockImplementationOnce(async (_fact, candidates) => {
  const target = candidates.find((c) => c.content === old);
  return target ? { op, targetId: target.id, reason: "changed" } : { op: "ADD", reason: "no such candidate" };
});

beforeEach(() => {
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
  ["@Peter eats fish at work", "@Peter never eats fish at work"], ["User has a car", "User has no car"],
  ["User lives at 12 Oak Street", "User lives at 14 Oak Street"],
];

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
    // A model that lets each statement replace the older one it is shown.
    await sweepSupersededFacts(db(), hasFts(), async (_c, candidates) => (candidates[0]
      ? { op: "UPDATE", targetId: candidates[0].id, reason: "changed" } : { op: "ADD", reason: "none" }), 50);
    expect(current()).toEqual(["User prefers tea"]);
  });

  it("ends what is on record as having corrected it", async () => {
    await owner("remember", { content: "User prefers tea" });
    await owner("update_fact", { query: "prefers tea", content: "User prefers coffee" });
    await owner("update_fact", { query: "prefers coffee", content: "User prefers cocoa" });
    await owner("remember", { content: "User likes jazz" });
    await owner("remember", { content: "User prefers tea" });
    expect(current()).toEqual(["User likes jazz", "User prefers tea"]);
  });

  it("takes what it ended off the page of a name only that fact has", async () => {
    await owner("remember", { content: "User banks with @Globex" });
    await owner("update_fact", { query: "banks with", content: "User banks with @Initech" });
    await owner("remember", { content: "User banks with @Globex" });
    const page = readFileSync(join(dir, "memory", "bank", "entities", "initech.md"), "utf8");
    expect(page.indexOf("User banks with Initech")).toBeGreaterThan(page.indexOf("## Earlier (replaced"));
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
    ["User lives in Austin", "User lives in Texas"], ["Der Nutzer raucht", "Der Nutzer raucht nicht"], ["User called Ana", "User did not call Ana"],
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
    await extract("User prefers coffee");
    expect(current()).toEqual(["User prefers coffee"]);
    judge("UPDATE", "User prefers coffee");
    await extract("User prefers tea");
    expect(current()).toEqual(["User prefers tea"]);
  });

  it("is not dropped by a resolver that calls it a duplicate", async () => {
    const first = (await extract("User prefers tea")).facts[0].id!;
    await extract("User prefers coffee");
    vi.mocked(resolveFact).mockResolvedValueOnce({ op: "NOOP", reason: "duplicate" });
    const { facts } = await extract("User prefers tea.");
    expect(row(first)).toEqual({ current: 0, invalidated_by: facts[0].id });
  });

  it.each(FLIPS)("ends the opposite with no model to ask: %s, %s", async (a, b) => {
    for (const text of [a, b, a]) await extract(text);
    expect(current()).toEqual([a.replace("@", "")]);
  });

  it("ends what the resolver called false once it is said again", async () => {
    await extract("User likes italian food");
    judge("DELETE", "User likes italian food");
    await extract("User switched to keto");
    await extract("User likes italian food");
    expect(current()).toEqual(["User likes italian food"]);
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

  it("an older opposite is ended by the sweep, with no model answer", async () => {
    stored("User can swim", 1_000);
    stored("User can't swim", 2_000);
    const r = await sweepSupersededFacts(db(), hasFts(), async () => ({ op: "ADD", reason: "no answer" }), 50);
    expect(r.ended.map((f) => f.content)).toEqual(["User can swim"]);
    expect(current()).toEqual(["User can't swim"]);
  });

  it("the repeat sweep keeps the later copy when something was said in between", async () => {
    const first = stored("User prefers tea", 1_000);
    stored("User prefers coffee", 2_000);
    const last = stored("User prefers tea", 3_000, "opinion");
    await sweepRepeatedFacts(db(), hasFts(), 50);
    expect([row(first), row(last)]).toEqual([{ current: 0, invalidated_by: last }, { current: 1, invalidated_by: null }]);
  });
});

describe("another machine", () => {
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
    } finally { other.close(); }
  });
});
