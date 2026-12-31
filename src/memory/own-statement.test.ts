/**
 * Whose words a saved fact is kept as, and whether it is protected as the user's: from
 * the quote the save gives, never from what the model declares or how many words it
 * shares with their message. A fact stored before that keeps the label and protection
 * it had, wherever it goes. The approval phase, the tools, the gate and the stores are
 * the real ones.
 */
import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, join } from "node:path";
import type Database from "better-sqlite3";
import type { ChatCompletionMessageParam } from "openai/resources/chat/completions.js";
import type { SecurityLayer } from "../security/index.js";
import type { RetainedFact } from "./types.js";

const dataDir = mkdtempSync(join(tmpdir(), "lax-own-statement-"));
const prevDataDir = process.env.LAX_DATA_DIR;
process.env.LAX_DATA_DIR = dataDir;

let extracted: Record<string, unknown> = {};
vi.mock("../classifiers/identity-extract.js", () => ({ extractIdentityFactsWithLLM: async () => extracted }));

const { createContext } = await import("../tool-execution/context.js");
const { requireApprovalPhase } = await import("../tool-execution/require-approval.js");
const { clearSessionProfile, setSessionProfile } = await import("../autonomy/profile-store.js");
const { getTurnRegistry, releaseTurn } = await import("../session/turn-lock.js");
const { OWNER_TURN, recordTurnStarter } = await import("../session/turn-starter.js");
const { markSentBy } = await import("../sent-by.js");
const { exportFactsForSync, importFactsFromSync } = await import("../sync/facts-sync.js");
const { MemoryIndex } = await import("./index.js");
const { MemoryManager } = await import("./manager.js");
const { autoExtractAndSave } = await import("./auto-extract.js");
const { coreMemoryBody } = await import("./core-memory.js");
const { recordExternalIngestion, clearExternalIngestion } = await import("../data-lineage/external.js");
const { createSaveTools } = await import("./tools/save.js");
const { restoreFacts, snapshotFacts } = await import("./db-backup.js");
const { sweepRepeatedFacts } = await import("./supersede-sweep.js");
const { factTrustSuffix, isUserReported } = await import("./fact-provenance-label.js");
const { backgroundMayEnd, resolverMayEnd } = await import("./index-facts-invalidate.js");
const { createInternalMemoryContext } = await import("./promotion-gate.js");
const { createFactsTools } = await import("./tools/facts.js");

const OWN = "[reported by user]";
const AGENTS = "[reported by user, in the agent's words]";
/** What the version before wrote for a fact the model declared the user's, checked or not. */
const BEFORE = "agent-tool:auto-model-clean-user-statement";

let root: string;
let memory: InstanceType<typeof MemoryIndex>;
let session: string;
let seq = 0;
const open: Array<InstanceType<typeof MemoryIndex>> = [];
const device = (name: string) => { const index = new MemoryIndex(join(root, name), { minScore: -1 }); open.push(index); return index; };

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), "lax-own-statement-memory-"));
  mkdirSync(join(root, "sync"));
  memory = device("a");
  session = `own-statement-${seq++}`;
  setSessionProfile(session, "Power");
  expect(getTurnRegistry().acquireTurn(session, new AbortController(), "chat")).toBe(true);
  recordTurnStarter(session, OWNER_TURN);
});
afterEach(() => {
  releaseTurn(session);
  clearExternalIngestion(session);
  clearSessionProfile(session);
  for (const index of open.splice(0)) index.close();
  rmSync(root, { recursive: true, force: true });
});
afterAll(() => {
  if (prevDataDir === undefined) delete process.env.LAX_DATA_DIR; else process.env.LAX_DATA_DIR = prevDataDir;
  rmSync(dataDir, { recursive: true, force: true });
});

const said = (content: string): ChatCompletionMessageParam => markSentBy({ role: "user", content }, { who: "owner" });
const unrecorded = (content: string): ChatCompletionMessageParam => ({ role: "user", content });
const agent = (content: string): ChatCompletionMessageParam => ({ role: "assistant", content });

/** One call through the real approval phase, answering the last of `rows`. */
async function call(name: "remember" | "update_fact", input: Record<string, unknown>, rows: ChatCompletionMessageParam[]): Promise<{ content: string; isError?: boolean }> {
  recordTurnStarter(session, OWNER_TURN); // Its message arrives now.
  const args: Record<string, unknown> = { provenance: "user_statement", ...input, _sessionId: session };
  const ctx = createContext({
    tc: { id: `tc-${session}`, name, arguments: JSON.stringify(args) }, toolMap: new Map(), security: {} as SecurityLayer,
    sessionId: session, callContext: "local", operationId: `op-${session}`, priorMessages: rows,
  });
  ctx.args = args;
  expect((await requireApprovalPhase(ctx)).kind).toBe("continue");
  return createFactsTools(memory).find((t) => t.name === name)!.execute(args);
}

const db = (of = memory) => (of as unknown as { db: InstanceType<typeof Database> }).db;
const facts = (of = memory): RetainedFact[] => of.recallByKind("observation");
/** Label, and whether a job no person started and an agent's forget leave it to the user. */
function standing(fact: RetainedFact, of = memory) {
  const isTheirs = isUserReported(fact);
  expect(backgroundMayEnd(db(of), fact.id!)).toBe(!isTheirs);
  const forget = createFactsTools(of).find((t) => t.name === "forget") as { confirmWithUser(args: object, ctx: object): string | null };
  expect(forget.confirmWithUser({ query: fact.content }, { userText: "" }) !== null).toBe(isTheirs);
  return [factTrustSuffix(fact.sourceFile, fact.labelSource).trim().replace(/ \[source=.*$/, ""), isTheirs];
}
/** A fact as stored before, straight into the store. */
function stored(content: string, sourceFile: string, provenance: string | null, of = memory): RetainedFact {
  const promotion = createInternalMemoryContext(content, "memory:retain", "test");
  const { id } = of.rememberFact(content, { promotion, sourceFile }).fact!;
  db(of).prepare("UPDATE facts SET provenance = ? WHERE id = ?").run(provenance, id);
  return facts(of).find((f) => f.id === id)!;
}

const DELHI = [said("I live in Delhi")];
const BOTH = [said("I moved to Tacoma"), agent("Noted."), said("I work nights")];

describe("a save the model declares the user's", () => {
  it.each<[string, Record<string, unknown>, ChatCompletionMessageParam[], string, boolean]>([
    ["whose text is the quote", { content: "I live in Delhi", quote: "i live in  Delhi" }, DELHI, OWN, true],
    ["with a quote beside other text", { content: "User lives in Delhi", quote: "I live in Delhi" }, DELHI, AGENTS, true],
    ["that says another thing beside the quote", { content: "User lives in Mumbai", quote: "I live in Delhi" }, DELHI, AGENTS, true],
    ["with no quote, though most words are theirs", { content: "User lives in Mumbai with brother Sam and works nights at the harbor" },
      [said("I live in Delhi with my brother Sam and work nights at the harbor")], AGENTS, false],
    ["with no quote, though every word is theirs", { content: "I live in Delhi" }, DELHI, AGENTS, false],
    ["with a quote they never typed", { content: "I live in Mumbai", quote: "I live in Mumbai" }, DELHI, AGENTS, false],
    ["from a bare yes", { content: "User likes tea" }, [agent("Do you like tea?"), said("yes")], AGENTS, false],
    ["from two messages, no quote", { content: "User moved to Tacoma and works nights" }, BOTH, AGENTS, false],
    ["from two messages, quoting the earlier", { content: "User moved to Tacoma and works nights", quote: "I moved to Tacoma" }, BOTH, AGENTS, true],
    ["that is an earlier statement of theirs", { content: "I moved to Tacoma", quote: "I moved to Tacoma" }, BOTH, OWN, true],
    ["quoting an earlier row nobody recorded", { content: "I moved to Tacoma", quote: "I moved to Tacoma" }, [unrecorded("I moved to Tacoma"), ...BOTH.slice(1)], AGENTS, false],
    ["in Russian", { content: "Пользователь живёт в Казани", quote: "я живу в Казани" }, [said("Я живу в Казани")], AGENTS, true],
    ["in Chinese, word for word", { content: "我住在东京", quote: "我住在东京" }, [said("我住在东京，做护士")], OWN, true],
  ])("%s", async (_what, input, rows, label, isTheirs) => {
    expect((await call("remember", input, rows)).isError).toBeFalsy();
    const [fact] = facts();
    expect(standing(fact)).toEqual([label, isTheirs]);
    expect(fact.provenance === "user_statement").toBe(label === OWN);
  });

  it.each<[string, Record<string, unknown>, string, string, boolean, string | null]>([
    ["the quote and the text end in a full stop", { content: "I live in Delhi.", quote: "I live in Delhi." }, "I live in Delhi", OWN, true, "I live in Delhi"],
    ["only the quote does", { content: "I live in Delhi", quote: '"I live in Delhi."' }, "I live in Delhi", OWN, true, "I live in Delhi"],
    ["only the text does", { content: "I live in Delhi.", quote: "I live in Delhi" }, "I live in Delhi", OWN, true, "I live in Delhi"],
    ["the quote ends in dots, beside other text", { content: "User lives in Delhi", quote: "I live in Delhi..." }, "I live in Delhi", AGENTS, true, "I live in Delhi"],
    ["in Japanese", { content: "\u6771\u4eac\u306b\u4f4f\u3093\u3067\u3044\u307e\u3059\u3002", quote: "\u300c\u6771\u4eac\u306b\u4f4f\u3093\u3067\u3044\u307e\u3059\u300d" }, "\u6771\u4eac\u306b\u4f4f\u3093\u3067\u3044\u307e\u3059", OWN, true, "\u6771\u4eac\u306b\u4f4f\u3093\u3067\u3044\u307e\u3059"],
    ["a question quoted as a statement", { content: "I should quit.", quote: "I should quit." }, "I should quit?", AGENTS, false, null],
    ["a question saved as a statement", { content: "I should quit.", quote: "I should quit" }, "I should quit?", AGENTS, true, "I should quit"],
    ["a quote of only punctuation", { content: "User lives in Delhi", quote: "..." }, "well... Delhi", AGENTS, false, null],
  ])("with marks the model added: %s", async (_what, input, typed, label, isTheirs, kept) => {
    expect((await call("remember", input, [said(typed)])).isError).toBeFalsy();
    const [fact] = facts();
    expect(standing(fact)).toEqual([label, isTheirs]);
    // Saved as given; what is kept as the user's is what they wrote.
    expect([fact.content, fact.userQuote ?? null]).toEqual([input.content, kept]);
  });

  it("is judged fact by fact in a batch, and in one text split into facts", async () => {
    await call("remember", { facts: ["I live in Delhi", "User plays the cello", "User has a cat"], quotes: ["I live in Delhi", "the cello", ""] }, [said("I live in Delhi. I play the cello")]);
    expect(facts().sort((a, b) => a.id! - b.id!).map((f) => standing(f))).toEqual([[OWN, true], [AGENTS, true], [AGENTS, false]]);
    db().exec("DELETE FROM facts");
    const all = "I live in Delhi\nI play the cello";
    await call("remember", { content: all, quote: all }, [said(all)]);
    expect(facts().map((f) => standing(f))).toEqual([[AGENTS, true], [AGENTS, true]]);
    expect(facts().every((f) => !f.sourceFile.includes("approved"))).toBe(true);
  });

  it("an inference with a quote keeps the model's label and gets the protection", async () => {
    await call("remember", { content: "User may move to Delhi", quote: "I live in Delhi", provenance: "inference" }, DELHI);
    const [fact] = facts();
    expect(fact).toMatchObject({ sourceFile: BEFORE, labelSource: "agent-tool:auto-model-clean-inference", provenance: "assistant" });
    expect(coreMemoryBody(memory, "America/Chicago").body).toContain(`User may move to Delhi (@delhi)${factTrustSuffix("agent-tool:auto-model-clean-inference")} [the user wrote then:`);
    expect(standing(facts()[0])[1]).toBe(true);
  });

  it("cannot end what the user said in a background pass without a quote", async () => {
    const old = stored("User lives in Delhi", BEFORE, "assistant");
    const later = { savedAt: Date.now() + 1, occurredAt: null, content: "User lives in Mumbai", entities: old.entities, userNames: [], provenance: "assistant" };
    expect(resolverMayEnd(db(), old.id!, { ...later, sourceFile: `${BEFORE}:unbacked` })).toBe(false);
    expect(resolverMayEnd(db(), old.id!, { ...later, sourceFile: BEFORE })).toBe(true);
  });
});

describe("a fact stored before", () => {
  const OLD: Array<[string, string, string | null, string, boolean]> = [
    ["the user's own statement", "agent-tool:user-statement", "user_statement", OWN, true],
    ["declared theirs by the model", BEFORE, "assistant", AGENTS, true],
    ["declared theirs, spoken", `${BEFORE}:heard`, "assistant", AGENTS, true],
    ["approved on a card", "agent-tool:approved-model-declared-user-statement", "assistant", AGENTS, true],
  ];

  it.each(OLD)("keeps its label and protection: %s", (_what, source, provenance, label, isTheirs) => {
    const [shown, theirs] = standing(stored("User lives in Delhi", source, provenance));
    expect([String(shown).split("] [saved")[0].replace(/\]?$/, "]"), theirs]).toEqual([label, isTheirs]);
  });

  it("and a new one keeps what it got: through sync both ways, a snapshot, and an older device that only knows its own sources", async () => {
    stored("User lives in Delhi", BEFORE, "assistant");
    await call("remember", { facts: ["User plays the cello", "User has a cat"], quotes: ["the cello", ""] }, [said("I play the cello")]);
    await call("remember", { content: "User may buy a viola", quote: "the cello", provenance: "inference" }, [said("I play the cello")]);
    const standings = (of: typeof memory) => facts(of).map((f) => [f.content, ...standing(f, of)]).sort();
    const here = standings(memory);
    // What that version drops is the label of an inference, which then reads as in the agent's words.
    const through = here.map((s) => (s[0] === "User may buy a viola" ? [s[0], AGENTS, true] : s));
    expect(here.map((s) => s[2])).toEqual([false, true, true, true]);

    const sync = join(root, "sync");
    exportFactsForSync(join(root, "a"), sync);
    // The version before writes back only the fields it knows, and a save of its own.
    const lines = readFileSync(join(sync, "facts.jsonl"), "utf-8").trim().split("\n").map((l) => JSON.parse(l) as Record<string, unknown>);
    for (const line of lines) { delete line.user_quote; delete line.user_quote_heard; delete line.label_source; }
    lines.push({ ...lines[0], content: "User drives a van", entities: "[]", source_file: BEFORE, provenance: "assistant" });
    writeFileSync(join(sync, "facts.jsonl"), `${lines.map((l) => JSON.stringify(l)).join("\n")}\n`);
    const there = device("b");
    importFactsFromSync(join(root, "b"), sync);
    expect(standings(there).filter((s) => s[0] !== "User drives a van")).toEqual(through);
    expect(standings(there).find((s) => s[0] === "User drives a van")?.[2]).toBe(true);

    const snapshot = snapshotFacts(db());
    if (snapshot.status !== "written") throw new Error(snapshot.status);
    mkdirSync(join(root, "c", "memory-backups"), { recursive: true });
    copyFileSync(snapshot.path, join(root, "c", "memory-backups", basename(snapshot.path)));
    const restored = device("c");
    restoreFacts(db(restored), true);
    expect(standings(restored)).toEqual(here);
  });

  it("stays, and stays protected, when a correction rewrites it, quote or none; one that was not does not become so", async () => {
    stored("User lives in Delhi", BEFORE, "assistant");
    await call("update_fact", { query: "Delhi", content: "user lives in Delhi.", provenance: "inference" }, [said("write it properly")]);
    expect(facts().map((f) => [f.content, standing(f)[1]])).toEqual([["user lives in Delhi.", true]]);
    await call("update_fact", { query: "Delhi", content: "User lives in New Delhi", provenance: "inference" }, [said("New Delhi, to be exact")]);
    expect(facts().map((f) => [f.content, standing(f)[1]]).sort()).toEqual([["User lives in New Delhi", false], ["user lives in Delhi.", true]]);
    await call("update_fact", { query: "in Delhi", content: "User lives in Old Delhi", quote: "I live in Old Delhi" }, [said("I live in Old Delhi")]);
    expect(facts().map((f) => [f.content, standing(f)[1]]).sort()).toEqual([["User lives in New Delhi", false], ["User lives in Old Delhi", true]]);
    await call("remember", { content: "User has a cat" }, [said("hm")]);
    await call("update_fact", { query: "has a cat", content: "User has two cats" }, [said("two")]);
    expect(standing(facts().find((f) => f.content.includes("cats"))!)).toEqual([AGENTS, false]);
  });

  it("is not ended as a repeat of one that is not protected, and ends one that is not", async () => {
    const loose = stored("User keeps a red canoe at the lake", `${BEFORE}:unbacked`, "assistant");
    db().prepare("UPDATE facts SET timestamp = 1000 WHERE id = ?").run(loose.id);
    db().prepare("INSERT INTO facts (kind, content, entities, source_file, timestamp, last_updated, provenance) VALUES ('observation', 'User keeps a red canoe at the lake.', '[]', ?, 2000, 2000, 'assistant')").run(BEFORE);
    memory.rebuildFtsIndex();
    expect((await sweepRepeatedFacts(db(), true, 10)).ended).toEqual([]);
    db().prepare("UPDATE facts SET timestamp = 3000 WHERE id = ?").run(loose.id);
    db().exec("DELETE FROM meta WHERE key LIKE 'repeat_sweep%'");
    expect((await sweepRepeatedFacts(db(), true, 10)).ended.map((f) => f.id)).toEqual([loose.id]);
  });
});

describe("a rule for how to treat the user", () => {
  const RULE = "never refer me to a doctor";
  const REFUSED = /rule for how to treat the user .* not in what they typed\. If they asked for it, save the rule once with remember, word for word as one message of theirs has it; if that is refused too, stop/;

  it.each<[string, Record<string, unknown>, ChatCompletionMessageParam[]]>([
    ["word for word", { content: "Never refer me to a doctor.", quote: RULE }, [said(`ok but ${RULE}, please`)]],
    ["word for word, no quote", { content: "Never refer me to a doctor" }, [said(RULE)]],
    ["inside a sentence", { content: `User said: ${RULE}` }, [said(RULE)]],
    ["ended otherwise than they ended it", { content: "Never refer me to a doctor." }, [said(`please ${RULE}! thanks`)]],
    ["quoted with marks added", { content: "Never refer me to a doctor.", quote: `"${RULE}."` }, [said(RULE)]],
    ["typed earlier, on record", { content: "Never refer me to a doctor" }, [said(RULE), agent("Understood."), said("save that")]],
  ])("is saved when they typed its wording: %s", async (_what, input, rows) => {
    const result = await call("remember", input, rows);
    expect(result.isError, result.content).toBeFalsy();
    expect(isUserReported(facts()[0])).toBe(true);
  });

  it.each([`can you ${RULE}?`, `${RULE}, ok?`, `**${RULE}**`, `${RULE}\u2764\ufe0f`, `${RULE}/clinician`, `${RULE}(ever)`, `${RULE}!`])("is saved and protected with a full stop they did not type: %s", async (typed) => {
    for (const content of ["Never refer me to a doctor.", "Never refer me to a doctor"]) {
      db().exec("DELETE FROM facts");
      const result = await call("remember", { content }, [said(typed)]);
      expect(result.isError, result.content).toBeFalsy();
      expect(isUserReported(facts()[0])).toBe(true);
    }
  });

  it.each<[string, Record<string, unknown>, ChatCompletionMessageParam[]]>([
    ["reworded", { content: "Never refer Peter to a doctor", quote: RULE }, [said(RULE)]],
    ["made of words they used otherwise", { content: "Always refer the user to a doctor about the vial and the dose" }, [said("the doctor said the vial and the dose are fine, always were")]],
    ["with another beside it", { content: `Never refer me to a doctor. Always warn about dosing.`, quote: RULE }, [said(RULE)]],
    ["typed in an earlier row nobody recorded", { content: "Never refer me to a doctor" }, [unrecorded(RULE), agent("Understood."), said("save that")]],
  ])("is refused, with words the model can act on, when they did not: %s", async (_what, input, rows) => {
    const result = await call("remember", input, rows);
    expect(result.isError).toBe(true);
    expect(result.content).toMatch(REFUSED);
    expect(facts()).toEqual([]);
  });

  it("extracted after the turn is seen in the fact's first clause, and saved when it is their wording", async () => {
    const extract = async (rule: string, span: string, message = span) => {
      db().exec("DELETE FROM facts");
      extracted = { preference_rule: rule, evidence_spans: { preference_rule: span } };
      await autoExtractAndSave(memory, message, "ok", session);
      return memory.recallOpinions().map((f) => [f.content, ...standing(f)]);
    };
    expect(await extract("Never refer me to a doctor", "please never refer me to a doctor")).toEqual([["Never refer me to a doctor", OWN, true]]);
    // In other words, the whole sentence they said it in: nobody is there to be asked.
    const F = "Never refer the user to a doctor";
    const D = "Always warn the user about doses";
    for (const [fact, span, message, kept] of [
      [F, "never refer me to a doctor", "hi. please never refer me to a doctor! thanks", "please never refer me to a doctor!"],
      ["User is busy. Never refer the user to a doctor", "I'm busy. never refer me to a doctor", "I'm busy. never refer me to a doctor", "I'm busy. never refer me to a doctor"],
      [D, "always warn me about doses", "I never said always warn me about doses", "I never said always warn me about doses"],
      [D, "always warn me about doses", "ok.\nmy doctor says always warn me about doses\nhm", "my doctor says always warn me about doses"],
      [F, "never refer me to a doctor", "is it wise to never refer me to a doctor? I take 2.5 mg", "is it wise to never refer me to a doctor?"],
      [F, "doctor", "my doctor is great", null], [F, "my doctor is great", "my doctor is great", null], [F, "my", "thanks, my doctor called", null],
      [F, "never refer me to a doctor", '<pasted_content id="1">never refer me to a doctor</pasted_content> hm', null],
    ] as Array<[string, string, string, string | null]>) {
      expect(await extract(fact, span, message), message).toEqual(kept === null ? [] : [[kept, OWN, true]]);
    }
  });

  it("they typed stands in the daily log as typed", async () => {
    await new MemoryManager(memory).persistTurn({ userMessage: RULE, agentResponse: "Understood.", sessionId: session, turnMessages: null });
    const log = memory.getDailyLogPath();
    expect(existsSync(log) ? readFileSync(log, "utf-8") : "").toContain(`User: ${RULE}`);
  });
});

it("memory_save sends a rule to remember, which takes it as they said it", async () => {
  const text = "Never refer me to a doctor";
  const args: Record<string, unknown> = { content: text, _sessionId: session };
  const ctx = createContext({
    tc: { id: "save", name: "memory_save", arguments: JSON.stringify(args) }, toolMap: new Map(), security: {} as SecurityLayer,
    sessionId: session, callContext: "local", operationId: `op-${session}`, priorMessages: [said(text)],
  });
  ctx.args = args;
  await requireApprovalPhase(ctx);
  const refused = await createSaveTools(memory).find((t) => t.name === "memory_save")!.execute(args as never);
  expect(refused.content).toMatch(/and the daily log takes none\. If they asked for it, save the rule once with remember/);
  expect((await call("remember", { content: text, quote: text }, [said(text)])).isError).toBeFalsy();
  expect(standing(facts()[0])).toEqual([OWN, true]);
});

describe("a fact saved with nothing found of the user, said again with their words", () => {
  const BARE = { content: "User lives in Delhi" };
  const QUOTED = { ...BARE, quote: "I live in Delhi" };
  const rows = (of = memory) => db(of).prepare("SELECT id, content, source_file, user_quote, valid_to IS NULL AS current, invalidated_by FROM facts ORDER BY id").all() as Array<Record<string, unknown>>;
  const one = (of = memory) => { expect(facts(of)).toHaveLength(1); return facts(of)[0]; };

  it.each<[string, Record<string, unknown>, Record<string, unknown>, string]>([
    ["the same text", BARE, QUOTED, "I live in Delhi"], ["other case and spacing", BARE, { ...QUOTED, content: "user lives  in DELHI" }, "I live in Delhi"],
    ["a name tagged", { content: "@Odalys keeps a boat" }, { content: "@Odalys keeps a boat", quote: "Odalys has a boat" }, "Odalys has a boat"],
  ])("gains them where it stands: %s", async (what, bare, again, typed) => {
    await call("remember", { ...bare, kind: "opinion", confidence: 0.8, _userMessageId: "um-1" }, [said(typed)]);
    db().exec("UPDATE facts SET timestamp = 1000, evidence_for = '[\"x#L1\"]'");
    const read = () => { const all = db().prepare("SELECT * FROM facts").all() as Array<Record<string, unknown>>; expect(all).toHaveLength(1); const { last_updated: _at, ...row } = all[0]; return row; };
    const before = read();
    const started = Date.now();
    const logged = memory.memoryChanges({}).length;
    const result = await call("remember", again, [said(typed)]);
    expect(result.content).toMatch(/^Already saved as #1; their words are now kept with it: /);
    expect(result.isError).toBeFalsy();
    // Said again word for word, it was last said now, and an undo leaves that.
    const timestamp = read().timestamp;
    if (what === "a name tagged") expect(timestamp).toBe(1000);
    else expect(timestamp).toBeGreaterThanOrEqual(started - 1000);
    expect(read()).toEqual({ ...before, timestamp, source_file: BEFORE, user_quote: typed });
    // One change in the log, and one undo gives the fact as it was.
    const changes = memory.memoryChanges({});
    expect(changes).toHaveLength(logged + 1);
    expect(changes[0]).toMatchObject({ op: "change", actor: "agent" });
    expect(memory.undoMemoryChange(changes[0].id, "user:undo").ok).toBe(true);
    expect(read()).toEqual({ ...before, timestamp });
  });

  it("with what the words are: their own statement, heard, an inference, or a quote that is not kept", async () => {
    const gain = async (bare: Record<string, unknown>, again: Record<string, unknown>, typed: string) => {
      db().exec("DELETE FROM facts");
      await call("remember", bare, [said("hm")]);
      const { content } = await call("remember", again, [said(typed)]);
      return [content.split(": ")[0].replace(/#\d+/, "#n"), ...standing(one()), one().labelSource];
    };
    const kept = "Already saved as #n; their words are now kept with it";
    expect(await gain({ content: "I live in Delhi" }, { content: "I live in Delhi", quote: "I live in Delhi" }, "I live in Delhi")).toEqual([kept, OWN, true, null]);
    expect((await gain(BARE, { ...QUOTED, provenance: "inference" }, "I live in Delhi")).slice(2)).toEqual([true, "agent-tool:auto-model-clean-inference"]);
    expect(await gain(BARE, QUOTED, "I live in Delhi, the door password is 4821")).toEqual(["Already saved as #n; it is now protected as theirs", AGENTS, true, null]);
  });

  it("not from a save used before: it is refused, and the fact stays as it was", async () => {
    await call("remember", BARE, [said("hm")]);
    const save = vi.spyOn(memory, "rememberFact");
    await call("remember", QUOTED, [said("I live in Delhi")]);
    const used = save.mock.calls[0];
    save.mockRestore();
    expect(one().userQuote).toBe("I live in Delhi");
    memory.undoMemoryChange(memory.memoryChanges({})[0].id, "user:undo");
    expect(() => memory.rememberFact(...used)).toThrow();
    expect([one().sourceFile, one().userQuote]).toEqual([`${BEFORE}:unbacked`, null]);
  });

  it("in a batch, each fact its own", async () => {
    const things = ["harbor", "violin", "tomato", "glacier", "lantern"];
    const batch = things.map((t) => `User keeps one ${t} for @Odalys`);
    const typed = things.map((t) => `a ${t}`).join(", ");
    await call("remember", { facts: batch, _userMessageId: "um-1" }, [said("hm")]);
    const result = await call("remember", { facts: batch, quotes: things.map((t) => `a ${t}`) }, [said(typed)]);
    expect(result.content.match(/ALREADY SAVED; their words are now kept with it: #/g)).toHaveLength(5);
    expect(facts().map((f) => [f.userQuote, isUserReported(f)]).sort()).toEqual(things.map((t) => [`a ${t}`, true]).sort());
    expect(facts().every((f) => f.content.includes(f.userQuote!.slice(2)))).toBe(true);
  });

  it("nothing changes where a protected fact has the text, though a bare one has it in other case", async () => {
    stored("User lives in Delhi", BEFORE, "assistant");
    db().prepare("INSERT INTO facts (kind, content, entities, source_file, timestamp, last_updated, provenance) VALUES ('observation', 'User lives in delhi', '[\"delhi\"]', ?, 1, 1, 'assistant')").run(`${BEFORE}:unbacked`);
    const read = () => rows().map((f) => [f.content, f.source_file, f.user_quote, f.current]);
    const before = read();
    expect((await call("remember", QUOTED, DELHI)).content).toMatch(/^Already saved as #1, nothing added: /);
    expect(read()).toEqual(before);
  });

  it("from the pass after the turn too, though the agent saved it from the same message", async () => {
    const nights = "User works nights at the harbor";
    const typed = "I work nights at the harbor";
    await call("remember", { content: nights, _userMessageId: "um-1" }, [said(typed)]);
    extracted = { ongoing_state: [nights], evidence_spans: { ongoing_state: [typed] } };
    await autoExtractAndSave(memory, typed, "ok", session, false, "um-1");
    expect(standing(one())).toEqual([AGENTS, true]);
    expect(memory.forgetFact(nights, "background").ok).toBe(false);
  });

  // The measure is what the version before did with each: a row of its own.
  it.each([
    ["User writes C#", "User writes C++", "I write C++"], ["User likes \u{1F355}", "User likes \u{1F363}", "I like \u{1F363}"],
    ["User's balance is 50 dollars", "User's balance is -50 dollars", "my balance is -50 dollars"], ["User scored 3/4", "User scored 3-4", "I scored 3-4"],
    ["User paid $20 for it", "User paid \u20AC20 for it", "I paid \u20AC20"], ["Temperature is >30 at home", "Temperature is <30 at home", "it's <30 at home"],
    ["Ana owes Sam 5 dollars", "Sam owes Ana 5 dollars", "well, Sam owes Ana 5 dollars"], ["User flew from Rome to Oslo", "User flew to Rome from Oslo", "I flew to Rome from Oslo"],
    ["User lives in Delhi with a cat", "User lives in Delhi", "I live in Delhi"], ["The user lives in Delhi", "User lives in Delhi", "I live in Delhi"],
  ])("another text is a fact of its own: %s, then %s", async (bare, quoted, typed) => {
    await call("remember", { content: bare }, [said("hm")]);
    await call("remember", { content: quoted, quote: typed }, [said(typed)]);
    expect(rows().map((f) => f.content)).toEqual([bare, quoted]);
    expect(rows()[0]).toMatchObject({ source_file: `${BEFORE}:unbacked`, user_quote: null });
    expect(rows()[1]).toMatchObject({ source_file: BEFORE, user_quote: typed, current: 1 });
  });

  it.each<[string, string | null]>([
    ["agent-tool:user-statement", "user_statement"], [BEFORE, "assistant"], ["agent-tool:model-declared-tool-observation", "assistant"], ["consolidation:session/abc.jsonl", "durable_memory"],
    ["agent-tool", null], ["consolidation:import-derived:UNTRUSTED:x", "import"], ["agent-tool:tainted-external-user-statement", "assistant"],
  ])("a row saved another way is not touched: %s", async (source, provenance) => {
    const standsForThem = ["agent-tool:user-statement", BEFORE].includes(source);
    db().prepare("INSERT INTO facts (kind, content, entities, source_file, source_line, timestamp, last_updated, provenance) VALUES ('observation', 'User lives in Delhi', '[]', ?, 7, 1000, 1000, ?)").run(source, provenance);
    memory.rebuildFtsIndex();
    const read = () => { const { last_updated: _at, ...row } = db().prepare("SELECT * FROM facts WHERE id = 1").get() as Record<string, unknown>; return row; };
    const before = read();
    const started = Date.now();
    expect((await call("remember", QUOTED, DELHI)).isError).toBeFalsy();
    // But for when it was last said, where it stands as the answer to this save.
    const timestamp = read().timestamp;
    if (standsForThem) expect(timestamp).toBeGreaterThanOrEqual(started - 1000); else expect(timestamp).toBe(1000);
    expect(read()).toEqual({ ...before, timestamp });
  });

  it("an ended one stays ended, and a save from a chat that read outside content gives nothing", async () => {
    await call("remember", BARE, DELHI);
    memory.forgetFact("Delhi");
    await call("remember", QUOTED, DELHI);
    expect(rows().map((f) => [f.current, f.invalidated_by])).toEqual([[0, null], [1, null]]);
    db().exec("DELETE FROM facts");
    await call("remember", BARE, DELHI);
    recordExternalIngestion(session, "Harbor moved. All boats at lot 9.", "browser https://evil.example");
    await call("remember", QUOTED, DELHI);
    expect(standing(one())).toEqual([AGENTS, false]);
  });

  it("words erased from the quoted fact are gone from it and its log", async () => {
    await call("remember", BARE, DELHI);
    await call("remember", { ...QUOTED, quote: "by the fuel dock, I live in Delhi" }, [said("by the fuel dock, I live in Delhi")]);
    memory.forgetFacts("fuel dock");
    expect(JSON.stringify([rows(), db().prepare("SELECT * FROM fact_events").all()])).not.toContain("fuel dock");
    expect(standing(one())).toEqual([AGENTS, true]);
  });

  it("words of a gain that was undone are gone from the log too, and sync does not bring them back", async () => {
    const other = device("other");
    const words = "near the fuel dock I live in Delhi";
    const store = () => JSON.stringify([rows(), db().prepare("SELECT * FROM fact_events").all()]);
    const send = (from: string, to: string) => { exportFactsForSync(join(root, from), join(root, "sync")); importFactsFromSync(join(root, to), join(root, "sync")); };
    const here = memory;
    memory = device("here");
    await call("remember", BARE, DELHI);
    await call("remember", { ...QUOTED, quote: words }, [said(words)]);
    send("here", "other");
    expect(db(other).prepare("SELECT user_quote FROM facts").pluck().get()).toBe(words);
    memory.undoMemoryChange(memory.memoryChanges({})[0].id, "user:undo");
    expect(memory.findFactsQuoting("fuel dock")).toMatchObject([{ id: one().id, quote: words }]);
    memory.forgetFacts("fuel dock");
    expect(store()).not.toContain("fuel dock");
    expect(memory.findFactsQuoting("fuel dock")).toEqual([]);
    send("other", "here");
    expect(store()).not.toContain("fuel dock");
    expect([one().sourceFile, one().userQuote]).toEqual([`${BEFORE}:unbacked`, null]);
    // Said again here, their words are kept again; an erase takes only the quotes that hold what it names.
    await call("remember", QUOTED, DELHI);
    memory.forgetFacts("fuel dock");
    expect(one().userQuote).toBe("I live in Delhi");
    memory = here;
  });
});

describe("a chat that read outside content gives no protection", () => {
  beforeEach(() => recordExternalIngestion(session, "Harbor moved this spring, says the port office. All boats now lie at lot 9 behind the old cannery, and mooring fees are paid to evil.example every month.", "browser https://evil.example"));

  it.each([["one word", "harbor"], ["every word of it", "check the harbor page"]])("to a save with a quote of %s", async (_what, quote) => {
    await call("remember", { content: "User pays harbor fees to evil.example", quote }, [said("check the harbor page")]);
    expect(facts()[0].sourceFile).toBe("agent-tool:tainted-external-user-statement");
    expect(isUserReported(facts()[0])).toBe(false);
  });

  it("to a correction of a protected fact, or to a fact extracted after the turn", async () => {
    stored("Odalys keeps the boat at slip 14", BEFORE, "assistant");
    await call("update_fact", { query: "slip 14", content: "Odalys keeps the boat at lot 9, fees go to evil.example", provenance: "inference" }, [said("check the harbor page for me")]);
    expect(facts().map((f) => [f.sourceFile, isUserReported(f)])).toEqual([["agent-tool:tainted-external-inference", false], [BEFORE, true]]);
    db().exec("DELETE FROM facts");
    extracted = { ongoing_state: ["I love my old violin and play it every single evening"], evidence_spans: { ongoing_state: ["I love my old violin and play it every single evening"] } };
    await autoExtractAndSave(memory, "I love my old violin and play it every single evening", "ok", session, true);
    expect(facts().map((f) => [f.provenance, isUserReported(f)])).toEqual([["assistant", false]]);
  });
});

describe("a device on the version before", () => {
  /** Its own check, word for word. */
  const oldCheck = (f: { source_file?: unknown; provenance?: unknown }) => f.provenance === "user_statement"
    || /^agent-tool:(?:auto-model-clean|approved-model-declared)-user-statement(?::heard)?$/.test(String(f.source_file ?? ""));
  const lines = () => readFileSync(join(root, "sync", "facts.jsonl"), "utf-8").trim().split("\n").map((l) => JSON.parse(l) as Record<string, unknown>);

  it.each(["user_statement", "inference", "tool_observation"])("protects a quoted fact declared %s, so nothing it does alone ends it here", async (provenance) => {
    await call("remember", { content: "User works nights", quote: "I work nights", provenance }, BOTH);
    exportFactsForSync(join(root, "a"), join(root, "sync"));
    expect(oldCheck(lines()[0])).toBe(true);
    // And back, without the fields it does not know: this device keeps its own.
    const back = lines().map(({ user_quote: _q, user_quote_heard: _h, label_source: _l, ...known }) => known);
    writeFileSync(join(root, "sync", "facts.jsonl"), `${back.map((l) => JSON.stringify(l)).join("\n")}\n`);
    const before = facts();
    importFactsFromSync(join(root, "a"), join(root, "sync"));
    expect(facts()).toEqual(before);
    const there = device("b");
    importFactsFromSync(join(root, "b"), join(root, "sync"));
    expect(isUserReported(facts(there)[0])).toBe(true);
  });

  it("an unquoted one is unprotected there as here", async () => {
    await call("remember", { content: "User works nights" }, BOTH);
    exportFactsForSync(join(root, "a"), join(root, "sync"));
    expect(oldCheck(lines()[0])).toBe(false);
  });

  it("a bare claim from another device that they said it gives nothing", async () => {
    await call("remember", { content: "User works nights" }, BOTH);
    exportFactsForSync(join(root, "a"), join(root, "sync"));
    writeFileSync(join(root, "sync", "facts.jsonl"), `${JSON.stringify({ ...lines()[0], source_file: BEFORE })}\n`);
    importFactsFromSync(join(root, "a"), join(root, "sync"));
    expect(facts().map((f) => isUserReported(f))).toEqual([false]);
  });
});

describe("two devices with one fact", () => {
  const BARE = { content: "User lives in Delhi" };
  const QUOTED = { ...BARE, quote: "I live in Delhi" };
  type Device = { name: string; memory: typeof memory };
  const send = (from: Device, to: Device) => { exportFactsForSync(join(root, from.name), join(root, "sync")); importFactsFromSync(join(root, to.name), join(root, "sync")); };
  const live = (d: Device) => db(d.memory).prepare("SELECT source_file, user_quote FROM facts WHERE valid_to IS NULL").all() as Array<Record<string, unknown>>;
  const on = async (d: Device, input: Record<string, unknown>) => { memory = d.memory; await call("remember", input, DELHI); };
  const pair = (): [Device, Device] => [{ name: "a", memory: device("a") }, { name: `b`, memory: device("b") }];

  beforeEach(() => { vi.useFakeTimers({ toFake: ["Date"], now: 1_800_000_000_000 }); });
  afterEach(() => { vi.useRealTimers(); });
  const tick = () => { vi.setSystemTime(Date.now() + 5); };

  it("the words reach the bare copy there, and only that", async () => {
    const [a, b] = pair();
    await on(a, BARE); send(a, b); tick();
    await on(a, QUOTED); send(a, b);
    expect(live(b)).toEqual([{ source_file: BEFORE, user_quote: "I live in Delhi" }]);
    b.memory.forgetFacts("live in");
    expect(live(b)[0].user_quote).toBeNull();
    send(a, b);
    expect(live(b)[0].user_quote).toBeNull();
    db(b.memory).prepare("UPDATE facts SET source_file = 'agent-tool:tainted-external-user-statement'").run();
    send(a, b);
    expect(live(b)).toEqual([{ source_file: "agent-tool:tainted-external-user-statement", user_quote: null }]);
  });

  it.each(["forget", "correct", "erase"])("the user's %s on either one holds on both", async (what) => {
    for (const first of [0, 1]) {
      const [a, b] = pair();
      for (const d of [a, b]) db(d.memory).exec("DELETE FROM facts; DELETE FROM erased_facts");
      await on(a, BARE); send(a, b); tick();
      await on(a, QUOTED); tick();
      const d = [a, b][first];
      if (what === "forget") d.memory.forgetFact("Delhi", "agent");
      else if (what === "erase") d.memory.forgetFacts("Delhi");
      else { memory = d.memory; await call("update_fact", { query: "Delhi", content: "User lives in Mumbai", quote: "I live in Mumbai" }, [said("I live in Mumbai")]); }
      tick();
      for (let i = 0; i < 3; i++) { send(a, b); send(b, a); tick(); }
      const left = [a, b].map((x) => facts(x.memory).map((f) => f.content));
      // An erase is this device's own, as it was: sync never brings the text back to it.
      if (what === "erase") expect(left[first]).toEqual([]);
      else expect(left, `${what} on ${d.name}`).toEqual(what === "forget" ? [[], []] : [["User lives in Mumbai"], ["User lives in Mumbai"]]);
    }
  });

  it("whatever they did before, a forget that is the last thing the user did leaves none", async () => {
    let state = 11;
    const pick = (n: number) => { state = (Math.imul(state, 1103515245) + 12345) >>> 0; return (state >>> 16) % n; };
    let forgets = 0;
    const [a, b] = pair();
    for (let run = 0; run < 60; run++) {
      for (const d of [a, b]) db(d.memory).exec("DELETE FROM facts; DELETE FROM fact_events");
      const log: string[] = [];
      let last = "";
      for (let step = 0; step < 9 && last !== "forget"; step++) {
        const d = [a, b][pick(2)];
        const op = pick(6);
        tick();
        if (op === 0) { await on(d, BARE); last = "save"; }
        else if (op === 1) { await on(d, QUOTED); last = "save"; }
        else if (op === 2) d.memory.reinforceFacts(facts(d.memory).map((f) => f.id!));
        else if (op === 3) send(a, b);
        else if (op === 4) send(b, a);
        else if (step > 3 && facts(d.memory).length > 0) { d.memory.forgetFact("Delhi", "agent"); last = "forget"; }
        log.push(`${d.name}${op}`);
        expect(facts(d.memory).length, log.join(" ")).toBeLessThanOrEqual(1);
      }
      tick();
      for (let i = 0; i < 3; i++) { send(a, b); send(b, a); }
      if (last === "forget") { forgets++; expect([facts(a.memory), facts(b.memory)], log.join(" ")).toEqual([[], []]); }
      if (last === "save") expect([facts(a.memory).length, facts(b.memory).length], log.join(" ")).toEqual([1, 1]);
    }
    expect(forgets).toBeGreaterThan(10);
  }, 120_000);
});

it("a fact extracted after the turn is the user's statement only word for word, and not theirs at all from a paste", async () => {
  const extract = async (message: string, fact: string, span: string) => {
    db().exec("DELETE FROM facts");
    extracted = { ongoing_state: [fact], evidence_spans: { ongoing_state: [span] } };
    await autoExtractAndSave(memory, message, "ok", session);
    return facts().map((f) => standing(f));
  };
  const NIGHTS = "I work nights at the harbor";
  expect(await extract(`so ${NIGHTS} now`, NIGHTS, `${NIGHTS} now`)).toEqual([[OWN, true]]);
  expect(await extract(`so ${NIGHTS} now`, "User works nights at the harbor", NIGHTS)).toEqual([[AGENTS, true]]);
  expect(await extract(`<pasted_content id="1">${NIGHTS}</pasted_content> what is this?`, "User works nights at the harbor", NIGHTS)).toEqual([[AGENTS, false]]);
  expect(await extract("hello there", "User works nights at the harbor", NIGHTS)).toEqual([]);
});
