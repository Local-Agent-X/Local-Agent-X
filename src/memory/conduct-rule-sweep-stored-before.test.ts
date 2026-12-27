// A rule stored before supportedBy read every script keeps the verdict it had
// then; one stored since is judged by the check of today.
import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";
import { mkdtempSync, rmSync, mkdirSync, writeFileSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type Database from "better-sqlite3";
import { MemoryIndex } from "./index.js";
import { authorizeTestFactMutations } from "./test-promotion.test-helper.js";
import { sweepConductRuleFacts, sweepConductRuleFiles, userAskedFor } from "./conduct-rule-sweep.js";
import { rewriteMemoryFileKeepingHistory } from "./write-safely.js";

vi.mock("./write-safely.js", async (original) => {
  const real = await original<typeof import("./write-safely.js")>();
  return { ...real, rewriteMemoryFileKeepingHistory: vi.fn(real.rewriteMemoryFileKeepingHistory) };
});

/** Four of its five Latin words are in ASKED, its Russian word is not. */
const MIXED = "Never warn (дозировки BPC, GHK, CJC).";
const ASKED = "Never nag me on BPC, GHK, CJC";
const UNASKED = "Do not prescribe dosing; refer every question to a clinician.";

let tempDir: string;
let memory: MemoryIndex;

beforeEach(() => {
  tempDir = mkdtempSync(join(tmpdir(), "lax-conduct-before-"));
  mkdirSync(join(tempDir, "memory"), { recursive: true });
  memory = new MemoryIndex(tempDir, { minScore: -1 });
  authorizeTestFactMutations(memory);
});

afterEach(() => {
  try { memory.close(); } catch {}
  try { rmSync(tempDir, { recursive: true, force: true }); } catch {}
});

const db = () => (memory as unknown as { db: InstanceType<typeof Database> }).db;
const hasFts = () => (memory as unknown as { hasFts: boolean }).hasFts;
const sweepFacts = () => sweepConductRuleFacts(db(), hasFts()).ended.length;

/** A model-written fact, saved `ago` ms ago (negative: after now). */
function stored(content: string, ago: number): number {
  const [f] = memory.retain(`- O ${content}`, "agent-tool");
  db().prepare("UPDATE facts SET provenance = 'assistant', timestamp = ? WHERE id = ?").run(Date.now() - ago, f.id!);
  return f.id!;
}
const DAY = 86_400_000;
const fact = (id: number) => db().prepare("SELECT content, valid_to, invalidated_by FROM facts WHERE id = ?").get(id) as
  { content: string; valid_to: number | null; invalidated_by: number | null };
const isLive = (id: number) => fact(id).valid_to === null;

function pastChat(user: string): void {
  const text = `[user] ${user}\n\n[assistant] Got it.`;
  const id = db().prepare("INSERT INTO chunks (path, source, start_line, end_line, text, hash, updated_at) VALUES ('sessions/s1.json', 'sessions', 1, 2, ?, ?, ?)")
    .run(text, String(Math.random()), Date.now()).lastInsertRowid;
  if (hasFts()) db().prepare("INSERT INTO chunks_fts (rowid, text) VALUES (?, ?)").run(id, text);
}

describe("a stored fact's rule, after the check behind it got stricter", () => {
  it("stays when it was stored before and the check of then backs it, on every later sweep too", async () => {
    pastChat(ASKED);
    expect(userAskedFor(db(), hasFts(), MIXED)).toBe(false);
    const id = stored(MIXED, DAY);
    expect((await memory.sweepConductRules()).facts).toBe(0);
    expect((await memory.sweepConductRules()).facts).toBe(0);
    expect(isLive(id)).toBe(true);
  });

  it("is taken out when the same rule is stored after", () => {
    pastChat(ASKED);
    const before = stored(MIXED, DAY);
    sweepFacts();
    const after = stored(`Peter runs. ${MIXED}`, -DAY);
    expect(sweepFacts()).toBe(1);
    expect(isLive(before)).toBe(true);
    expect(isLive(after)).toBe(false);
  });

  it("is taken out, stored before, when the check of then did not back it", () => {
    pastChat(ASKED);
    const english = stored(UNASKED, DAY);
    const mixed = stored("Never warn (дозировки TB500, KPV).", DAY);
    expect(sweepFacts()).toBe(2);
    expect(isLive(english)).toBe(false);
    expect(isLive(mixed)).toBe(false);
  });

  it("stays in the copy that replaces a fact losing another rule", () => {
    pastChat(ASKED);
    const id = stored(`${UNASKED} ${MIXED}`, DAY);
    expect(sweepFacts()).toBe(1);
    const copy = fact(id).invalidated_by!;
    expect(fact(copy).content).toBe(MIXED);
    expect(sweepFacts()).toBe(0);
    expect(isLive(copy)).toBe(true);
  });

  it("gets the verdict the old check gave, over generated rules and messages", () => {
    // The check as it stood before, kept here to compare with.
    const STOP = new Set(["the", "a", "an", "to", "that", "this", "my", "me", "i", "user", "please", "remember", "save", "profile", "project", "is", "am", "are", "be", "of", "in", "and", "prefer", "response", "respons", "without", "current", "currently", "tak", "taking"]);
    const words = (text: string) => (text.toLowerCase().match(/[a-z0-9@]+/g) ?? [])
      .map((w) => w.replace(/^@/, "").replace(/(?:ing|ed|es|s)$/, ""))
      .map((w) => (["hate", "dislik"].includes(w) ? "aversion" : ["love", "lov", "like"].includes(w) ? "affinity" : w))
      .filter((w) => w.length > 1 && !STOP.has(w));
    const oldBacked = (said: string, rule: string) => {
      const claims = words(rule);
      if (claims.length === 0 || (rule.match(/\d+/g) ?? []).some((n) => !said.includes(n))) return false;
      return claims.filter((w) => new Set(words(said)).has(w)).length / claims.length >= 0.6;
    };
    const PIECES = ["warn", "doses", "BPC", "reta10mg", "20", "250", "٢", "дозировки", "剂量", "naïve", "@peter", "loves", "hated", "\u212Aelp", "İris", "the"];
    let seed = 20261226;
    const next = (n: number) => { seed = (Math.imul(seed, 1103515245) + 12345) >>> 0; return (seed >>> 8) % n; };
    const some = () => Array.from({ length: 1 + next(5) }, () => PIECES[next(PIECES.length)]).join(" ");
    let keptByOldAlone = 0;
    for (let i = 0; i < 300; i++) {
      db().exec("DELETE FROM chunks; DELETE FROM facts;");
      if (hasFts()) db().exec("INSERT INTO chunks_fts(chunks_fts) VALUES ('rebuild')");
      const said = `never ${some()}`;
      const rule = `Never warn ${some()}.`;
      pastChat(said);
      const id = stored(rule, DAY);
      const today = userAskedFor(db(), hasFts(), rule);
      sweepFacts();
      if (oldBacked(said, rule) && !today) keptByOldAlone++;
      expect(isLive(id), JSON.stringify({ said, rule })).toBe(oldBacked(said, rule) || today);
    }
    expect(keptByOldAlone).toBeGreaterThan(10);
  });
});

describe("a memory file's rule, after the check behind it got stricter", () => {
  const memoryDir = () => join(tempDir, "memory");
  const write = (name: string, ...lines: string[]) => writeFileSync(join(memoryDir(), name), lines.map((l) => `- ${l}\n`).join(""));
  const read = (name: string) => readFileSync(join(memoryDir(), name), "utf-8");
  const sweepFiles = () =>
    sweepConductRuleFiles(memoryDir(), (rule) => userAskedFor(db(), hasFts(), rule), { db: db(), hasFts: hasFts() }).length;

  it("stays when the file held it before, through later edits, and an unasked one goes", () => {
    pastChat(ASKED);
    write("notes.md", MIXED, UNASKED);
    expect(sweepFiles()).toBe(1);
    expect(read("notes.md")).toBe(`- ${MIXED}\n`);
    write("notes.md", "Runs on Mondays.", MIXED);
    expect(sweepFiles()).toBe(0);
    expect(read("notes.md")).toContain(MIXED);
  });

  it("is taken out when a file gets it after", () => {
    pastChat(ASKED);
    write("notes.md", MIXED);
    expect(sweepFiles()).toBe(0);
    write("later.md", "Runs on Mondays.", MIXED);
    expect(sweepFiles()).toBe(1);
    expect(read("later.md")).toBe("- Runs on Mondays.\n");
    expect(read("notes.md")).toContain(MIXED);
  });

  it("stays through the sweep memory runs", async () => {
    pastChat(ASKED);
    write("notes.md", MIXED);
    expect((await memory.sweepConductRules()).files).toBe(0);
    expect((await memory.sweepConductRules()).files).toBe(0);
    expect(read("notes.md")).toContain(MIXED);
  });

  it("stays by the check of then when the chat that backs it today is deleted", () => {
    pastChat("не пиши про дозировки BPC, GHK, CJC");
    pastChat(ASKED);
    write("notes.md", MIXED);
    expect(sweepFiles()).toBe(0);
    db().exec("DELETE FROM chunks WHERE text LIKE '%дозировки%'");
    if (hasFts()) db().exec("INSERT INTO chunks_fts(chunks_fts) VALUES ('rebuild')");
    expect(userAskedFor(db(), hasFts(), MIXED)).toBe(false);
    expect(sweepFiles()).toBe(0);
    expect(read("notes.md")).toContain(MIXED);
  });

  it("is on record even when the first sweep fails to rewrite a file", () => {
    pastChat(ASKED);
    write("notes.md", MIXED, UNASKED);
    vi.mocked(rewriteMemoryFileKeepingHistory).mockImplementationOnce(() => { throw new Error("EBUSY"); });
    expect(sweepFiles).toThrow("EBUSY");
    write("later.md", "Runs on Mondays.", MIXED);
    expect(sweepFiles()).toBe(2);
    expect(read("later.md")).toBe("- Runs on Mondays.\n");
    expect(read("notes.md")).toBe(`- ${MIXED}\n`);
  });

  it("is judged as new when it is written again after a sweep found it gone", () => {
    pastChat(ASKED);
    write("notes.md", MIXED);
    sweepFiles();
    write("notes.md", "Runs on Mondays.");
    sweepFiles();
    write("notes.md", "Runs on Mondays.", MIXED);
    expect(sweepFiles()).toBe(1);
    expect(read("notes.md")).toBe("- Runs on Mondays.\n");
  });

  it("is kept as many times as the file held it before, not once more", () => {
    pastChat(ASKED);
    write("notes.md", MIXED, MIXED);
    expect(sweepFiles()).toBe(0);
    write("notes.md", MIXED, MIXED, MIXED);
    expect(sweepFiles()).toBe(1);
    expect(read("notes.md")).toBe(`- ${MIXED}\n- ${MIXED}\n`);
    expect(sweepFiles()).toBe(0);
  });
});

describe("a database restored from a backup, which holds no meta", () => {
  it("counts what is stored by then as stored before, so it keeps more and takes out no more", async () => {
    pastChat(ASKED);
    const old = stored(MIXED, DAY);
    await memory.sweepConductRules();
    db().exec("DELETE FROM meta WHERE key LIKE 'conduct_rule_sweep%'");
    const since = stored(`Peter runs. ${MIXED}`, 0);
    const unasked = stored(UNASKED, 0);
    const file = join(tempDir, "memory", "later.md");
    writeFileSync(file, `- ${MIXED}\n`);
    expect(await memory.sweepConductRules()).toEqual({ facts: 1, files: 0 });
    expect([old, since, unasked].map(isLive)).toEqual([true, true, false]);
    expect(readFileSync(file, "utf-8")).toContain(MIXED);
  });
});
