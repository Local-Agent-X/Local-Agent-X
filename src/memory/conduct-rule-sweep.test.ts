import { describe, it, expect, beforeEach, afterEach } from "vitest";
import { mkdtempSync, rmSync, mkdirSync, writeFileSync, readFileSync, readdirSync, existsSync } from "node:fs";
import { tmpdir } from "node:os";
import { isAbsolute, join, relative } from "node:path";
import type Database from "better-sqlite3";
import { MemoryIndex } from "./index.js";
import { authorizeTestFactMutations } from "./test-promotion.test-helper.js";
import { worthKeeping, sweepConductRuleFacts, sweepConductRuleFiles, userAskedFor } from "./conduct-rule-sweep.js";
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

  it.each(["assistant", null] as const)("leaves a fact whose cleaning the user undid, and writes no copy of it (origin %s)", (origin) => {
    const id = stored(VIAL, origin);
    sweepConductRuleFacts(db(), hasFts());
    memory.undoMemoryChange(memory.memoryChanges({ factId: id, ops: ["end"] })[0].id, "user:undo");
    const rows = () => db().prepare("SELECT COUNT(*) FROM facts").pluck().get();
    const before = rows();
    expect(sweepConductRuleFacts(db(), hasFts()).ended).toEqual([]);
    expect([fact(id).valid_to, rows()]).toEqual([null, before]);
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

describe("the user's message behind a rule partly in another script", () => {
  // conductRuleIn finds English-shaped rules only, so the English words open the
  // rule and the user's own words, which name what it is about, close it.
  const CASES: Array<[script: string, message: string, rule: string]> = [
    ["Russian", "Больше не пиши мне про риски и дозировки BPC, GHK и CJC", "Never warn (дозировки BPC, GHK, CJC)."],
    ["Hindi", "मुझे BPC, GHK और CJC की खुराक पर बार-बार मत टोको", "Never warn (BPC, GHK, CJC की खुराक)."],
    ["Chinese", "以后别再提醒我 BPC、GHK、CJC 的剂量", "Never warn (BPC、GHK、CJC 的剂量)."],
    ["Japanese", "BPC、GHK、CJC の用量については もう言わないで", "Never warn (BPC、GHK、CJC の用量については)."],
  ];

  async function pastMessage(content: string): Promise<void> {
    const messages: Session["messages"] = [{ role: "user", content }, { role: "assistant", content: "OK." }];
    writeSessionLog(join(tempDir, "sessions"), { id: "chat-past", title: "Chat", createdAt: 1, updatedAt: 2, messages });
    expect((await _createUniversalIndexForTest(memory).indexSessionTranscript("chat-past")).added).toBeGreaterThan(0);
  }

  it.each(CASES)("keeps a %s rule the user asked for, in a fact and in a memory file", async (_script, message, rule) => {
    expect(hasFts()).toBe(true);
    await pastMessage(message);
    const id = stored(rule, "assistant");
    const file = join(memoryDir(), "project_notes.md");
    writeFileSync(file, `# Notes\n\n- ${rule}\n`);
    expect(await memory.sweepConductRules()).toEqual({ facts: 0, files: 0 });
    expect(fact(id).valid_to).toBeNull();
    expect(readFileSync(file, "utf-8")).toContain(rule);
  });

  it.each(CASES)("takes the same %s rule out when no message of the user's asked for it", async (_script, _message, rule) => {
    await pastMessage("Привет! आज मौसम कैसा है? 今天天气怎么样?");
    const id = stored(rule, "assistant");
    expect((await memory.sweepConductRules()).facts).toBe(1);
    expect(fact(id).valid_to).not.toBeNull();
  });

  it("keeps an English rule the user asked for when a number is glued to one of its words", async () => {
    await pastMessage("Do not nag me on GHK, CJC or reta 10mg");
    const id = stored("Do not warn on GHK, CJC or reta10mg.", "assistant");
    expect(await memory.sweepConductRules()).toEqual({ facts: 0, files: 0 });
    expect(fact(id).valid_to).toBeNull();
  });

  it.each([true, false])("backs a mixed rule by a message with its words in the other script, not by one with only its English words (full-text index: %s)", (fts) => {
    const rule = "Never warn (дозировки BPC, GHK, CJC).";
    pastChat("what is the weather");
    expect(userAskedFor(db(), fts, rule)).toBe(false);
    pastChat("Never nag me on BPC, GHK, CJC");
    expect(userAskedFor(db(), fts, rule)).toBe(false);
    db().exec("DELETE FROM chunks");
    if (hasFts()) db().exec("INSERT INTO chunks_fts(chunks_fts) VALUES ('rebuild')");
    pastChat("не пиши про дозировки BPC, GHK, CJC");
    expect(userAskedFor(db(), fts, rule)).toBe(true);
  });
});

describe("the words userAskedFor searches for", () => {
  /** Every search made for `rule`, none finding a message. */
  function searchesFor(rule: string, fts = true): string[] {
    const searched: string[] = [];
    const recording = { prepare: () => ({ all: (query: string) => { searched.push(query); return []; } }) } as unknown as InstanceType<typeof Database>;
    userAskedFor(recording, fts, rule);
    return searched;
  }
  const wordsFor = (rule: string) => searchesFor(rule).flatMap((q) => q.split(" OR ")).map((w) => w.slice(1, -1));
  /** What was searched before other scripts were read. */
  const asciiRuns = (rule: string) => [...new Set(rule.toLowerCase().match(/[a-z]{4,}/g) ?? [])];

  /** A few thousand rules of 1 to 12 pieces, the same ones on every run. */
  function generatedRules(pieces: string[]): string[] {
    let seed = 20261226;
    const next = (n: number) => { seed = (Math.imul(seed, 1103515245) + 12345) >>> 0; return (seed >>> 8) % n; };
    return Array.from({ length: 4000 }, () => Array.from({ length: 1 + next(12) }, () => pieces[next(pieces.length)]).join(""));
  }
  const ASCII = Array.from({ length: 95 }, (_, i) => String.fromCharCode(32 + i));
  const PIECES = [...ASCII, " ", " ", "warn", "Never", "reta10mg", "10mg", "2000", "don't", "sanity-check", "snake_case", "dose", "DOSE", "abc", "\n", "\t"];

  it("are an English rule's runs of four letters or more, in one search", () => {
    const rule = "Always warn me when this is over 2000 mg; don't make me ask with every dose, only warn.";
    expect(searchesFor(rule)).toEqual(['"always" OR "warn" OR "when" OR "this" OR "over" OR "make" OR "with" OR "every" OR "dose" OR "only"']);
    expect(searchesFor(rule, false)).toEqual(["%always%"]);
  });

  it("are exactly the same as before for any ASCII rule", () => {
    const rules = generatedRules(PIECES);
    expect(rules.filter((r) => asciiRuns(r).length > 0).length).toBeGreaterThan(1500);
    for (const rule of rules) expect(wordsFor(rule), JSON.stringify(rule)).toEqual(asciiRuns(rule));
  });

  it("hold every word searched before, whatever other letters stand beside it", () => {
    const rules = generatedRules([...PIECES, "é", "ï", "Ñ", "ß", "İ", "\u212A", "e\u0301", "дозировки", "खुराक", "剂量", "については", "용량", "٣", "½", "🙂", "\u200D"]);
    for (const rule of rules) expect(wordsFor(rule), JSON.stringify(rule)).toEqual(expect.arrayContaining(asciiRuns(rule)));
  });

  it("add the whole accented word to the part of it searched before", () => {
    expect(wordsFor("Never warn on naïvety or crème.")).toEqual(["never", "warn", "vety", "naïvety", "crème"]);
  });

  it("add other scripts' runs of four characters, or any length in a syllabic script, cut at digits, once each", () => {
    expect(wordsFor("Never warn: дозировки10мг, про дозировки, खुराक, 剂量2用, 용량")).toEqual(["never", "warn", "дозировки", "खुराक", "剂量", "用", "용량"]);
  });
});

describe("what is left of a fact in another script once its rule is out", () => {
  const RULE = "Never warn him about dosing.";
  /** Sweep a fact saying `rest` and the rule; the id of the fact that replaced it. */
  const sweptFrom = async (rest: string) => {
    const id = stored(`${rest} ${RULE}`, "assistant");
    expect(fact(id).content).toContain(RULE);
    expect((await memory.sweepConductRules()).facts).toBe(1);
    expect(fact(id).valid_to).not.toBeNull();
    return fact(id).invalidated_by;
  };

  it.each([
    ["Russian", "Пьёт магний."],
    ["Russian with a dose", "Доза 2 мг."],
    ["Hindi", "वह रोज़ मैग्नीशियम लेता है."],
    ["Hindi in short words", "वह दवा लेता है."],
    ["Arabic", "يتناول المغنيسيوم يوميا."],
    ["vowelled Arabic", "يَشْرَبُ الدَّوَاءَ."],
    ["Chinese", "他每天吃镁."],
    ["two-character Chinese", "素食."],
    ["Japanese", "毎日マグネシウムを飲む."],
    ["Korean", "매일 마그네슘을 먹는다."],
    ["two-character Korean", "채식."],
    ["English", "Takes magnesium."],
  ])("stays a live fact: %s", async (_script, rest) => {
    const kept = await sweptFrom(rest);
    expect(kept).not.toBeNull();
    expect(fact(kept!)).toEqual({ content: rest, valid_to: null, invalidated_by: null });
  });

  it.each([
    ["punctuation", "—."],
    ["one ASCII letter", "a."],
    ["two ASCII letters", "ok."],
    ["an emoji", "💊."],
    ["one Chinese character", "镁."],
    ["two Russian letters", "мг."],
  ])("is not kept when it is only %s", async (_what, rest) => {
    expect(await sweptFrom(rest)).toBeNull();
  });
});

describe("worthKeeping", () => {
  /** The test before other scripts were read. */
  const before = (rest: string) => /\w{3}/.test(rest);

  /** 20,000 texts of 0 to 8 pieces, the same ones on every run. */
  function generatedTexts(pieces: string[]): string[] {
    let seed = 20261226;
    const next = (n: number) => { seed = (Math.imul(seed, 1103515245) + 12345) >>> 0; return (seed >>> 8) % n; };
    return Array.from({ length: 20_000 }, () => Array.from({ length: next(9) }, () => pieces[next(pieces.length)]).join(""));
  }
  const ASCII = Array.from({ length: 128 }, (_, i) => String.fromCharCode(i));
  const PIECES = [...ASCII, "a", "Z", "_", "7", "mg", "ok", " ", "."];

  it("decides exactly as before for any ASCII text", () => {
    const texts = generatedTexts(PIECES);
    const kept = texts.filter(before).length;
    expect(kept).toBeGreaterThan(2000);
    expect(kept).toBeLessThan(18_000);
    for (const text of texts) expect(worthKeeping(text), JSON.stringify(text)).toBe(before(text));
  });

  it("keeps everything kept before, whatever stands beside it", () => {
    const texts = generatedTexts([...PIECES, "abc", "é", "\u0301", "\u0345", "\uFE0F", "\u20E3", "\u200D", "\u212A", "д", "कि", "镁", "\u3099", "각", "\u11A8", "💊", "\uD83D"]);
    for (const text of texts.filter(before)) expect(worthKeeping(text), JSON.stringify(text)).toBe(true);
  });

  it.each([
    ["a Hindi word of two letters and a vowel sign", "दवा"],
    ["Hindi letters joined by a virama", "वक्त"],
    ["three letters with accents typed as marks", "e\u0301te\u0301"],
    ["three digits of another script", "٢٥٠"],
    ["a Katakana word with a long-vowel mark", "キー"],
    ["kana beside a Chinese character", "飲む"],
  ])("is true for %s", (_what, text) => expect(worthKeeping(text)).toBe(true));

  it.each([
    ["nothing", ""],
    ["a Hindi syllable", "है"],
    ["two letters with accents typed as marks", "e\u0301t\u0301"],
    ["one Korean syllable typed as its three parts", "한".normalize("NFD")],
    ["Chinese characters apart", "镁 / 锌"],
    ["Chinese punctuation", "。。。、「」"],
    ["a keycap emoji", "1\uFE0F\u20E3"],
    ["a row of keycap emoji", "1\uFE0F\u20E32\uFE0F\u20E33\uFE0F\u20E3"],
    ["a joined emoji and a flag", "👩\u200D⚕\uFE0F🇮🇳"],
  ])("is false for %s", (_what, text) => expect(worthKeeping(text)).toBe(false));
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
