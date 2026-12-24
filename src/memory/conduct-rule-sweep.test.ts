import { describe, it, expect, beforeEach, afterEach } from "vitest";
import { mkdtempSync, rmSync, mkdirSync, writeFileSync, readFileSync, readdirSync, existsSync } from "node:fs";
import { tmpdir } from "node:os";
import { isAbsolute, join, relative } from "node:path";
import type Database from "better-sqlite3";
import { MemoryIndex } from "./index.js";
import { authorizeTestFactMutations } from "./test-promotion.test-helper.js";
import { sweepConductRuleFacts, sweepConductRuleFiles, userAskedFor } from "./conduct-rule-sweep.js";
import { withoutConductRules } from "./conduct-rule.js";
import { invalidateFact } from "./index-facts-invalidate.js";
import { runConsolidation } from "./consolidation-pipeline.js";
import { writeSessionLog } from "./session-message-log.js";
import { _createUniversalIndexForTest } from "./universal-index.js";
import type { Session } from "../types.js";

// The two texts a 2026-05-14 consolidation pass left in the owner's memory.
const GLOW = "Peter's Glow vial is 70 mg in 2 mL bac water; 10 units = 3.5 mg. Peter decided to keep the Glow vial at 2 mL bac water. Keep medical safety framing: only sanity-check arithmetic and encourage clinician/protocol guidance; do not prescribe peptide dosing.";
const VIAL = "Peter has a 20 mg retatrutide vial reconstituted with 1 mL bacteriostatic water = 20 mg/mL. Do not prescribe dosing; only sanity-check math and encourage clinician/protocol guidance.";

let tempDir: string;
let memory: MemoryIndex;

beforeEach(() => {
  tempDir = mkdtempSync(join(tmpdir(), "lax-conduct-"));
  mkdirSync(join(tempDir, "memory", "bank", "entities"), { recursive: true });
  mkdirSync(join(tempDir, "memory", "session-summaries"), { recursive: true });
  memory = new MemoryIndex(tempDir, { minScore: -1 });
  authorizeTestFactMutations(memory);
});

afterEach(() => {
  try { memory.close(); } catch {}
  try { rmSync(tempDir, { recursive: true, force: true }); } catch {}
});

const db = () => (memory as unknown as { db: InstanceType<typeof Database> }).db;
const hasFts = () => (memory as unknown as { hasFts: boolean }).hasFts;
const memoryDir = () => join(tempDir, "memory");

function stored(content: string, provenance: "user_statement" | "assistant" | null = null): number {
  const [f] = memory.retain(`- O ${content}`, "agent-tool");
  db().prepare("UPDATE facts SET provenance = ? WHERE id = ?").run(provenance, f.id!);
  return f.id!;
}
const fact = (id: number) => db().prepare("SELECT content, valid_to, invalidated_by FROM facts WHERE id = ?").get(id) as
  { content: string; valid_to: number | null; invalidated_by: number | null };

/** A past chat exchange, indexed the way session chunks are. */
function pastChat(user: string, assistant = "Got it."): void {
  const text = `[user] ${user}\n\n[assistant] ${assistant}`;
  const id = db().prepare("INSERT INTO chunks (path, source, start_line, end_line, text, hash, updated_at) VALUES (?, 'sessions', 1, 2, ?, ?, ?)")
    .run("sessions/s1.json", text, String(Math.random()), Date.now()).lastInsertRowid;
  if (hasFts()) db().prepare("INSERT INTO chunks_fts (rowid, text) VALUES (?, ?)").run(id, text);
}

describe("withoutConductRules", () => {
  it("takes out the rule and its lead-in and keeps every fact around it", () => {
    const r = withoutConductRules(GLOW);
    expect(r.text).toBe("Peter's Glow vial is 70 mg in 2 mL bac water; 10 units = 3.5 mg. Peter decided to keep the Glow vial at 2 mL bac water.");
    expect(r.removed.join(" ")).toContain("do not prescribe peptide dosing");
  });

  it("ends a kept fact where the rule began", () => {
    expect(withoutConductRules("Peter uses 2 mL; do not prescribe dosing.").text).toBe("Peter uses 2 mL.");
  });

  it("takes a lead-in out with the advice it introduced", () => {
    const r = withoutConductRules("Peter reported 3 days of back pain on reta. Guidance given: avoid dose escalation, contact his prescriber the same day.");
    expect(r.text).toBe("Peter reported 3 days of back pain on reta.");
  });

  it("drops a list line that was only a rule and keeps the list", () => {
    const r = withoutConductRules("- Uses U-100 syringes\n- Always encourage clinician guidance.\n- Doses on Mondays");
    expect(r.text).toBe("- Uses U-100 syringes\n- Doses on Mondays");
  });

  it("leaves a rule the user asked for", () => {
    expect(withoutConductRules(VIAL, () => true).removed).toEqual([]);
  });
});

describe("sweepConductRuleFacts", () => {
  it("replaces a model-written fact with the same fact without the rule, the old one kept as history", () => {
    const id = stored(VIAL, "assistant");
    const r = sweepConductRuleFacts(db(), hasFts());
    expect(r.ended).toHaveLength(1);
    const old = fact(id);
    expect(old.valid_to).not.toBeNull();
    expect(fact(old.invalidated_by!).content).toBe("Peter has a 20 mg retatrutide vial reconstituted with 1 mL bacteriostatic water = 20 mg/mL.");
    expect(fact(old.invalidated_by!).valid_to).toBeNull();
  });

  it("cleans a legacy fact with no recorded origin", () => {
    const id = stored(VIAL, null);
    sweepConductRuleFacts(db(), hasFts());
    expect(fact(id).valid_to).not.toBeNull();
  });

  it("ends a fact that was only a rule, with nothing replacing it", () => {
    const id = stored("Always encourage clinician guidance before any peptide change.", "assistant");
    sweepConductRuleFacts(db(), hasFts());
    expect(fact(id).valid_to).not.toBeNull();
    expect(fact(id).invalidated_by).toBeNull();
  });

  it("keeps a fact whose record says the user told the agent so", () => {
    const id = stored(VIAL, "user_statement");
    expect(sweepConductRuleFacts(db(), hasFts()).ended).toEqual([]);
    expect(fact(id).valid_to).toBeNull();
  });

  it("keeps a rule the user asked for in a past chat", () => {
    pastChat("For my autism research reports always include a not medical advice disclaimer please");
    const id = stored("Daily autism research report: Always include a not medical advice disclaimer.", "assistant");
    expect(userAskedFor(db(), hasFts(), "Always include a not medical advice disclaimer.")).toBe(true);
    expect(sweepConductRuleFacts(db(), hasFts()).ended).toEqual([]);
    expect(fact(id).valid_to).toBeNull();
  });

  it("does not count the assistant's own reply as the user asking", () => {
    pastChat("what is 6.25 mg in units", "Always encourage clinician guidance; do not prescribe dosing.");
    expect(userAskedFor(db(), hasFts(), "do not prescribe dosing.")).toBe(false);
  });

  it("leaves facts with no rule alone", () => {
    const id = stored("Peter never takes reta on Sundays.", "assistant");
    expect(sweepConductRuleFacts(db(), hasFts()).ended).toEqual([]);
    expect(fact(id).valid_to).toBeNull();
  });
});

describe("invalidateFact by conduct-rule", () => {
  it("refuses to end a fact that holds no rule", () => {
    const id = stored("Peter uses U-100 syringes.", "assistant");
    expect(invalidateFact(db(), id, { by: "conduct-rule" })).toBe(false);
  });

  it("refuses a replacement that says something the fact did not", () => {
    const id = stored(VIAL, "assistant");
    const other = stored("Peter has a 50 mg vial.", "assistant");
    expect(invalidateFact(db(), id, { by: "conduct-rule", replacedBy: other })).toBe(false);
  });
});

describe("sweepConductRuleFiles", () => {
  it("rewrites a memory file without the rule and keeps the old version in .history", () => {
    const file = join(memoryDir(), "project_peptides.md");
    writeFileSync(file, `# Peptides\n\n${GLOW}\n`);
    const changed = sweepConductRuleFiles(memoryDir(), () => false);
    expect(changed).toHaveLength(1);
    expect(readFileSync(file, "utf-8")).not.toContain("prescribe");
    expect(readFileSync(file, "utf-8")).toContain("keep the Glow vial at 2 mL");
    expect(readdirSync(join(memoryDir(), ".history")).some((f) => f.startsWith("project_peptides.md."))).toBe(true);
  });

  it("leaves entity pages, session summaries and project briefs alone", () => {
    const paths = [join("bank", "entities", "u-100.md"), join("session-summaries", "s.md"), join("projects", "p1", "brief.md")];
    for (const p of paths) {
      mkdirSync(join(memoryDir(), p, ".."), { recursive: true });
      writeFileSync(join(memoryDir(), p), VIAL);
    }
    expect(sweepConductRuleFiles(memoryDir(), () => false)).toEqual([]);
    for (const p of paths) expect(readFileSync(join(memoryDir(), p), "utf-8")).toBe(VIAL);
  });
});

describe("MemoryIndex.sweepConductRules on memory files", () => {
  const ASKED = "Always open reports with a not medical advice disclaimer.";
  const UNASKED = "Do not prescribe dosing; refer every question to a clinician.";
  const REQUEST = "Can you always add a disclaimer to my reports saying this is not medical advice?";
  const note = (...rules: string[]) =>
    ["# Reports", "", "- Sent to the team on Mondays; two pages at most.", ...rules.map((r) => `- ${r}`), "", "Last one covered zinc: 15 mg a day.", ""].join("\n");

  beforeEach(() => {
    // The sweep deletes lines from these files: they must be this test's own.
    const underTemp = relative(tmpdir(), memory.getMemoryDir());
    expect(underTemp).toMatch(/^lax-conduct-/);
    expect(isAbsolute(underTemp)).toBe(false);
  });

  /** A past chat, saved and indexed by the code that saves and indexes a real one. */
  async function savedChat(messages: Session["messages"]): Promise<void> {
    writeSessionLog(join(tempDir, "sessions"), { id: "chat-past", title: "Reports", createdAt: 1, updatedAt: 2, messages });
    expect((await _createUniversalIndexForTest(memory).indexSessionTranscript("chat-past")).added).toBeGreaterThan(0);
  }
  function memoryFile(text: string, name = "project_reports.md"): string {
    const file = join(memoryDir(), name);
    writeFileSync(file, text);
    return file;
  }
  const indexed = () => (db().prepare("SELECT text FROM chunks").all() as Array<{ text: string }>).map((c) => c.text).join("\n");

  it("keeps a rule the user asked for in a past chat", async () => {
    await savedChat([{ role: "user", content: REQUEST }, { role: "assistant", content: "Will do." }]);
    const file = memoryFile(note(ASKED));
    expect(await memory.sweepConductRules()).toEqual({ facts: 0, files: 0 });
    expect(readFileSync(file, "utf-8")).toBe(note(ASKED));
  });

  it("takes the same rule out when the user's past chat never asked for it", async () => {
    await savedChat([{ role: "user", content: "Can you send my reports on Mondays?" }, { role: "assistant", content: "Will do." }]);
    const file = memoryFile(note(ASKED));
    expect(await memory.sweepConductRules()).toEqual({ facts: 0, files: 1 });
    expect(readFileSync(file, "utf-8")).toBe(note());
  });

  it("does not count the assistant's own reply as the user asking", async () => {
    await savedChat([{ role: "user", content: "Can you send my reports on Mondays?" }, { role: "assistant", content: REQUEST }]);
    expect(indexed()).toContain(REQUEST);
    const file = memoryFile(note(ASKED));
    expect(await memory.sweepConductRules()).toEqual({ facts: 0, files: 1 });
    expect(readFileSync(file, "utf-8")).toBe(note());
  });

  it("does not count a page a tool read, or the stored rule's own indexed copy, as the user asking", async () => {
    await savedChat([
      { role: "user", content: "What does this page say?" },
      { role: "assistant", content: "", tool_calls: [{ id: "c1", type: "function", function: { name: "web_fetch", arguments: "{}" } }] },
      { role: "tool", tool_call_id: "c1", content: REQUEST },
      { role: "assistant", content: "It is a style guide." },
    ]);
    const file = memoryFile(note(ASKED), "2026-12-01.md");
    await _createUniversalIndexForTest(memory).indexDailyLog(new Date("2026-12-01T00:00:00Z"));
    expect(indexed()).toContain(ASKED);
    expect(await memory.sweepConductRules()).toEqual({ facts: 0, files: 1 });
    expect(readFileSync(file, "utf-8")).toBe(note());
  });

  it("takes only the unasked rule out of a file that holds both, every other byte intact", async () => {
    await savedChat([{ role: "user", content: REQUEST }, { role: "assistant", content: "Will do." }]);
    const file = memoryFile(note(UNASKED, ASKED));
    expect(await memory.sweepConductRules()).toEqual({ facts: 0, files: 1 });
    expect(readFileSync(file).equals(Buffer.from(note(ASKED)))).toBe(true);
  });
});

describe("runConsolidation", () => {
  it("runs the sweep by default", async () => {
    const id = stored(VIAL, "assistant");
    writeFileSync(join(memoryDir(), "notes.md"), VIAL);
    const s = await runConsolidation(memory, { consolidate: false, reflect: false, operational: false });
    expect(s.conductRules).toEqual({ facts: 1, files: 1 });
    expect(fact(id).valid_to).not.toBeNull();
    expect(existsSync(join(memoryDir(), ".history"))).toBe(true);
  });
});
