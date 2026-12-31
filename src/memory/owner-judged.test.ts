// A change of mind in loose words ("actually, back to tea") counts once a model judged that
// the user's newest message says it. It is asked only when the outcome hangs on it, once for
// a save, and only a yes that rests on words standing in the message changes anything.
// The approval phase, the tools, the gate and the stores are the real ones; the model is not.
import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { ChatCompletionMessageParam } from "openai/resources/chat/completions.js";
import type { SecurityLayer } from "../security/index.js";

const dataDir = mkdtempSync(join(tmpdir(), "lax-owner-judged-"));
const prevDataDir = process.env.LAX_DATA_DIR;
process.env.LAX_DATA_DIR = dataDir;
mkdirSync(join(dataDir, "memory"), { recursive: true });
writeFileSync(join(dataDir, "memory", "USER.md"), "# About Me\n\n- Name: Peter\n", "utf-8");

interface Asked { user_name: string; earlier: Array<{ from: string; text: string }>; newest_message: string; statements: Array<{ n: number; statement: string; replaces_opposite?: true }> }
/** The questions put to the model, and what it replies to each: null, no reply came. */
let asked: Asked[] = [];
let reply: (input: Asked) => unknown = () => null;
let model = "claude-opus-5-6";
/** The chats whose model was asked for. */
let chats: unknown[] = [];
type Fields = Partial<Record<"speaker" | "mood" | "before", string>>;
const CLEAR = { speaker: "the user", mood: "holds now", before: "no longer holds" };
const says = (fields: Fields, quote: string) => (input: Asked) => ({ answers: input.statements.map(({ n }) => ({ n, ...CLEAR, ...fields, quote })) });
const yes = (quote: string) => says({}, quote);

vi.mock("../providers/resolve-provider-context.js", () => ({ resolveProviderContext: async (chat?: string) => { chats.push(chat); return model === "none" ? null : { provider: "anthropic", apiKey: "k", model }; } }));
vi.mock("../classifiers/classify-with-llm.js", async (original) => ({
  ...(await original<typeof import("../classifiers/classify-with-llm.js")>()),
  classifyWithLLM: async (call: { category: string; role: string; providerOverride: { model: string }; userPrompt: string; parse: (raw: string) => unknown }) => {
    expect([call.category, call.role, call.providerOverride.model]).toEqual(["owner-now-says", "review", model]);
    asked.push(JSON.parse(call.userPrompt) as Asked);
    const given = await reply(asked.at(-1)!);
    return given === null ? null : call.parse(typeof given === "string" ? given : JSON.stringify(given));
  },
}));
vi.mock("../classifiers/contradiction-confirm.js", () => ({ confirmContradictionPair: async () => true }));
/** What the resolver says of a statement and the facts near it. */
type Decide = (content: string, near: Array<{ id: number; content: string }>) => { op: string; targetId?: number; reason: string };
const add: Decide = () => ({ op: "ADD", reason: "new" });
let decide = add;
vi.mock("./resolver.js", async (original) => ({ ...(await original<typeof import("./resolver.js")>()), resolveFact: async (...given: Parameters<Decide>) => decide(...given) }));
let extracted: unknown = null;
vi.mock("../classifiers/identity-extract.js", () => ({ extractIdentityFactsWithLLM: async () => extracted }));

const { createContext } = await import("../tool-execution/context.js");
const { requireApprovalPhase } = await import("../tool-execution/require-approval.js");
const { clearSessionProfile, setSessionProfile } = await import("../autonomy/profile-store.js");
const { getTurnRegistry, releaseTurn } = await import("../session/turn-lock.js");
const { noteOwnerMessage, noteTypedMidTurn, OWNER_TURN, recordTurnStarter } = await import("../session/turn-starter.js");
const { markSentBy } = await import("../sent-by.js");
const { exportFactsForSync, importFactsFromSync } = await import("../sync/facts-sync.js");
const { MemoryIndex } = await import("./index.js");
const { addAgentNote, AGENT_NOTES_TARGET, agentNotesText } = await import("./agent-notes.js");
const { autoExtractAndSave } = await import("./auto-extract.js");
const { updateProjectBrief } = await import("./project-brief.js");
const { createInternalMemoryContext, describeMemoryPromotionRequest, promotionContextFromToolArgs } = await import("./promotion-gate.js");
const { createChangesTool } = await import("./tools/changes.js");
const { createFactsTools } = await import("./tools/facts.js");
const { createSaveTools } = await import("./tools/save.js");
const { sweepSupersededFacts } = await import("./supersede-sweep.js");

type Memory = InstanceType<typeof MemoryIndex>;
type Row = { id: number; content: string; valid_to: number | null; invalidated_by: number | null; invalidation_reason: string | null };
let root: string;
let memory: Memory;
let session: string;
let seq = 0;

const open = (at: string): Memory => {
  const opened = new MemoryIndex(at, { minScore: -1 });
  mkdirSync(opened.getMemoryDir(), { recursive: true });
  return opened;
};
beforeEach(() => {
  [asked, reply, model, extracted, chats, decide] = [[], () => null, "claude-opus-5-6", null, [], add];
  root = mkdtempSync(join(tmpdir(), "lax-owner-judged-memory-"));
  memory = open(root);
  session = `owner-judged-${seq++}`;
  setSessionProfile(session, "Power");
  expect(getTurnRegistry().acquireTurn(session, new AbortController(), "chat")).toBe(true);
  recordTurnStarter(session, OWNER_TURN);
});
afterEach(() => {
  releaseTurn(session);
  clearSessionProfile(session);
  memory.close();
  rmSync(root, { recursive: true, force: true });
});
afterAll(() => {
  if (prevDataDir === undefined) delete process.env.LAX_DATA_DIR; else process.env.LAX_DATA_DIR = prevDataDir;
  rmSync(dataDir, { recursive: true, force: true });
});

const said = (content: string): ChatCompletionMessageParam => markSentBy({ role: "user", content }, { who: "owner" });
const agent = (content: string): ChatCompletionMessageParam => ({ role: "assistant", content });
let messages = 0;

async function approved(name: string, input: Record<string, unknown>, rows: ChatCompletionMessageParam[], callContext = "local"): Promise<Record<string, unknown>> {
  // Each save here answers a message of its own.
  recordTurnStarter(session, OWNER_TURN);
  const args: Record<string, unknown> = { ...input, _sessionId: session, _userMessageId: `um-${messages++}` };
  const ctx = createContext({
    tc: { id: `tc-${session}`, name, arguments: JSON.stringify(args) }, toolMap: new Map(), security: {} as SecurityLayer,
    sessionId: session, callContext: callContext as "local", operationId: `op-${session}`, priorMessages: rows,
  });
  ctx.args = args;
  expect((await requireApprovalPhase(ctx)).kind).toBe("continue");
  return args;
}
/** The message has arrived and its save is allowed; what is returned runs it. */
async function begun(name: string, input: Record<string, unknown>, rows: ChatCompletionMessageParam[], callContext?: string): Promise<() => Promise<string>> {
  const args = await approved(name, input, rows, callContext);
  const tool = [...createFactsTools(memory), ...createSaveTools(memory)].find((t) => t.name === name)!;
  return async () => {
    const result = await (tool.execute as (a: Record<string, unknown>) => Promise<{ content: string; isError?: boolean }>)(args);
    expect(result.isError, result.content).toBeFalsy();
    return result.content;
  };
}
const call = async (...given: Parameters<typeof begun>): Promise<string> => (await begun(...given))();
/** Run `fn` in another chat of the user's, a moment later. */
async function elsewhere<T>(fn: () => Promise<T>): Promise<T> {
  const here = session;
  await new Promise((done) => setTimeout(done, 5));
  session = `${here}-other`;
  setSessionProfile(session, "Power");
  getTurnRegistry().acquireTurn(session, new AbortController(), "chat");
  try { return await fn(); } finally {
    releaseTurn(session);
    session = here;
    await new Promise((done) => setTimeout(done, 5));
  }
}
const remember = (content: string, quote: string, rows: ChatCompletionMessageParam[] = [said(quote)], callContext?: string) =>
  call("remember", { content, quote, kind: "opinion", provenance: "user_statement" }, rows, callContext);
const rows = (of = memory) => of["db"].prepare("SELECT * FROM facts ORDER BY id").all() as Row[];
const current = (of = memory) => rows(of).filter((r) => r.valid_to === null).map((r) => r.content);

const TEA = "User prefers tea";
const COFFEE = "User prefers coffee";
/** Tea, then coffee, each word for word: nobody is asked. */
async function teaThenCoffee(): Promise<void> {
  await remember(TEA, "I prefer tea");
  await remember(COFFEE, "I prefer coffee");
  expect(current()).toEqual([TEA, COFFEE]);
  expect(asked).toEqual([]);
}
const BACK = "actually, back to tea";
const update = (content: string, message: string, quote = message, query = "coffee", more = {}) =>
  call("update_fact", { query, content, quote, provenance: "user_statement", ...more }, [said(message)]);

describe("a fact the user goes back to in loose words", () => {
  it.each([
    [BACK, "back to tea"],
    ["I went back to tea, can you update that?", "I went back to tea"],
    ["tea again for me from now on 😊", "tea again for me from now on"],
    ["I've switched back to tea", "I've switched back to tea"],
    ["Yes, I'm back on tea now.", "I'm back on tea now"],
    ["I'm drinking tea again", "drinking tea again"],
    ["going back to tea", "going back to tea"],
    ["I'm back on tea", "I'm back on tea"],
    ["I changed my mind \u2014 back to tea, thanks!", "back to tea"],
    ["I prefer tea again", "I prefer tea again"],
  ])("is the newest again, on one question: %s", async (message, quote) => {
    await teaThenCoffee();
    reply = yes(quote);
    const told = await remember(TEA, quote, [said("I prefer coffee"), agent("Noted."), said(message)]);
    expect(current()).toEqual([COFFEE, TEA]);
    expect(rows()[0]).toMatchObject({ content: TEA, invalidated_by: rows()[2].id, invalidation_reason: `superseded by #${rows()[2].id} (judged from the user's message): said again` });
    expect(told).toContain(`The user's newest message was judged to say "${TEA}"`);
    expect(asked).toEqual([{
      user_name: "Peter", newest_message: message, statements: [{ n: 1, statement: TEA }],
      earlier: [{ from: "user", text: "I prefer coffee" }, { from: "assistant", text: "Noted." }],
    }]);
    expect(chats).toEqual([session]);
  });

  it("through update_fact, which ends the other no more than a save does", async () => {
    await teaThenCoffee();
    reply = yes("I went back to tea");
    const told = await update(TEA, "I went back to tea, can you update that?", "I went back to tea");
    expect(current()).toEqual([COFFEE, TEA]);
    expect(rows()).toHaveLength(3);
    expect(told).toMatch(/^Saved #3 beside #2: .*Ask the user which one stands\./s);
    expect(told).toContain("judged to go back to");
    expect(asked).toHaveLength(1);
  });

  it("the model is told only what the user typed and the agent said before", async () => {
    await teaThenCoffee();
    reply = yes("back to tea");
    await remember(TEA, "back to tea", [
      { role: "user", content: "a row with no record" }, markSentBy({ role: "user", content: "from somebody else" }, { who: "other" }),
      said('look at this <pasted_content id="1">my colleague drinks tea</pasted_content>'), agent("Tea or coffee?"), said(BACK),
    ]);
    expect(asked[0].earlier).toEqual([{ from: "user", text: "look at this" }, { from: "assistant", text: "Tea or coffee?" }]);
  });

  it("can be undone like one said word for word", async () => {
    await teaThenCoffee();
    reply = yes("back to tea");
    await remember(TEA, "back to tea", [said(BACK)]);
    const saved = memory.memoryChanges({ ops: ["create"] })[0];
    expect(memory.undoMemoryChange(saved.id, "user").ok).toBe(true);
    expect(current()).toEqual([TEA, COFFEE]);
  });

  it("reads the same on the user's other machine", async () => {
    await teaThenCoffee();
    const [carried, elsewhere] = [join(root, "sync"), mkdtempSync(join(tmpdir(), "lax-owner-judged-other-"))];
    mkdirSync(carried);
    let there = open(elsewhere);
    const sync = () => { exportFactsForSync(root, carried); there.close(); importFactsFromSync(elsewhere, carried); there = open(elsewhere); };
    try {
      sync();
      reply = yes("back to tea");
      await remember(TEA, "back to tea", [said(BACK)]);
      sync();
      expect(current(there).sort()).toEqual([COFFEE, TEA]);
    } finally { there.close(); rmSync(elsewhere, { recursive: true, force: true }); }
  });
});

describe("what does not count, so both stay and the agent is told to ask", () => {
  const unproven = async (message = BACK, quote = "back to tea") => {
    await teaThenCoffee();
    const told = await remember(TEA, quote, [said(message)]);
    expect(rows().filter((r) => r.valid_to === null)).toHaveLength(2);
    expect(rows()).toHaveLength(2);
    expect(asked).toHaveLength(1);
    expect(told).toMatch(/What the user said before stays: .*Ask the user which one stands\./);
    return told;
  };

  it.each<[string, (input: Asked) => unknown]>([
    ...["someone else", "unclear", "The user", "user"].map((speaker): [string, typeof reply] => [`clear but for who speaks: ${speaker}`, says({ speaker }, "back to tea")]),
    ...["question", "condition", "denied", "sarcasm", "mentioned", "unclear", "yes"].map((mood): [string, typeof reply] => [`clear but for the mood: ${mood}`, says({ mood }, "back to tea")]),
    ...["still holds", "unclear", ""].map((before): [string, typeof reply] => [`clear but for what was said before: ${before}`, says({ before }, "back to tea")]),
    ["without a field", (input) => ({ answers: input.statements.map(({ n }) => ({ n, speaker: "the user", mood: "holds now", quote: "back to tea" })) })],
    ["with a field more", (input) => ({ answers: input.statements.map(({ n }) => ({ n, ...CLEAR, quote: "back to tea", note: "though it may be a joke" })) })],
    ["yes, on words that are not in the message", yes("I prefer tea")],
    ["yes, on no words", yes("")],
    ["yes, on a mark", yes(",")],
    ["yes, on half a word", yes("back to te")],
    ["yes, on one word", yes("tea")],
    ["given twice", () => ({ answers: [{ n: 1, ...CLEAR, quote: "back to tea" }, { n: 1, ...CLEAR, mood: "denied", quote: "" }] })],
    ["about another statement", () => ({ answers: [{ n: 2, ...CLEAR, quote: "back to tea" }] })],
  ])("the answer is %s", async (_what, given) => {
    reply = given;
    expect(await unproven()).toContain("was not judged to say it");
  });

  it.each<[string, (input: Asked) => unknown]>([
    ["no answer came", () => null],
    ["the call failed", () => { throw new Error("overloaded"); }],
    ["the answer is no list", () => ({ answer: "yes" })],
    ["there is text round the answer", (input) => `They went back to tea.\n${JSON.stringify(yes("back to tea")(input))}`],
  ])("%s", async (_what, given) => {
    reply = given;
    expect(await unproven()).toContain("could not be judged");
  });

  // Here the model is wrong in every field.
  it.each([
    ["sarcasm", "as if I'd ever drink tea", "ever drink tea"],
    ["a hypothetical", "if I went back to tea I would sleep better", "back to tea"],
    ["another person", "my brother is back to tea", "back to tea"],
    ["the topic alone", "tea is on the shopping list", "tea"],
    ["sarcasm", "as if I'd ever go back to tea", "go back to tea"],
    ["another person", "my wife went back to tea", "went back to tea"],
    ["a question without its mark", "should I go back to tea", "go back to tea"],
    ["a question without its mark", "have I gone back to tea", "gone back to tea"],
    ["a denial", "I will never go back to tea", "go back to tea"],
    ["the other way round", "I moved on from tea", "I moved on from tea"],
    ["a denial after it", "back to tea, not", "back to tea"],
    ["a report", "My wife said, back to tea", "back to tea"],
    ["a report", 'My wife said "back to tea"', "back to tea"],
    ["a question about it", "I'm back to tea, right?", "I'm back to tea"],
    ["a link", "see https://x.com/tea", "tea"],
    ["a greeting", "good morning", "good morning"],
    ["a word", "ok", "ok"], ["a word", "no", "no"], ["a number", "12 eggs", "12"], ["a number", "12 eggs", "eggs"],
    ["thanks", "thanks 👍", "thanks"], ["a sum", "a + b", "a"], ["a sign", "hello $", "hello"], ["an article", "I am learning a language", "a"],
  ])("%s, though judged to say it: %s", async (_what, message, quote) => {
    reply = yes(quote);
    await unproven(message, quote);
  });

  // Whatever stands beside the change, the model being wrong in every field.
  it.each([
    "tea again for me from now on 🍵 my stomach hates coffee", "Yes, I'm back on tea now. Coffee upsets my stomach",
    "I have tea today", "back to tea today", "back to tea for today, my coffee machine broke", "tea for me now, coffee again next week",
    "I went back to tea, then back to coffee", "back to tea, then I switched back to coffee", "my wife shouted, back to tea", "back to tea, my wife begs",
    "it is tea again", "please drink tea", "back to tea, yeah right", "back to tea, nein", "back to tea, das war ein Witz", "back to tea 🙄",
    "back to tea this week", "back to tea at work", "back to tea on Sundays", "back to tea in the evenings", "I'm drinking tea now", "tea again", "back to tea?", "zur\u00fcck zu tea",
    "back to tea, can you believe it?", "back to coffee",
  ])("said with something beside it, or not in a way that is known: %s", async (message) => {
    reply = yes(message);
    await unproven(message, message.replace(/[?!.]$/, ""));
  });

  it("a scope the statement does not have", async () => {
    await remember("User prefers tea", "I prefer tea");
    await remember("User prefers coffee", "I prefer coffee");
    reply = yes("back to tea in the mornings");
    await remember("User prefers tea", "back to tea in the mornings", [said("back to tea in the mornings")]);
    expect(rows()).toHaveLength(2);
  });

  it("what is not something the user holds to is not gone back to by its name", async () => {
    await remember("User never drinks tea", "I never drink tea");
    await remember("User never drinks cocoa", "I never drink cocoa");
    reply = yes("back to tea");
    await remember("User never drinks tea", "back to tea", [said(BACK)]);
    expect(rows()).toHaveLength(2);
  });

  it("what the user said in another chat while the model was asked stays the newest", async () => {
    await teaThenCoffee();
    const COCOA = "User prefers cocoa";
    reply = async () => {
      await new Promise((done) => setTimeout(done, 5));
      const here = session;
      session = `${here}-elsewhere`;
      setSessionProfile(session, "Power");
      getTurnRegistry().acquireTurn(session, new AbortController(), "chat");
      await remember(COCOA, "I prefer cocoa");
      releaseTurn(session);
      session = here;
      return says({}, "back to tea")(asked.at(-1)!);
    };
    const told = await remember(TEA, "back to tea", [said(BACK)]);
    expect(current()).toEqual([TEA, COFFEE, COCOA]);
    expect(told).toContain("Ask the user which one stands.");
  });

  it("nothing counts once the user has typed another message meanwhile", async () => {
    await teaThenCoffee();
    reply = () => { noteTypedMidTurn(`op-${session}`, "no wait, coffee"); return yes("back to tea")(asked.at(-1)!); };
    expect(await remember(TEA, "back to tea", [said(BACK)])).toContain("Ask the user which one stands.");
    expect(current()).toEqual([TEA, COFFEE]);
  });

  it.each<[string, () => unknown]>([
    ["started a turn in another chat", () => {
      const elsewhere = `${session}-elsewhere`;
      getTurnRegistry().acquireTurn(elsewhere, new AbortController(), "chat");
      recordTurnStarter(elsewhere, OWNER_TURN);
      releaseTurn(elsewhere);
    }],
    ["waits for a running turn, in whichever chat", () => noteOwnerMessage()],
  ])("nothing counts once a message of the user's %s", async (_what, send) => {
    await teaThenCoffee();
    reply = () => { send(); return yes("back to tea")(asked.at(-1)!); };
    expect(await remember(TEA, "back to tea", [said(BACK)])).toContain("Ask the user which one stands.");
    expect(current()).toEqual([TEA, COFFEE]);
  });

  it("a question, even where the model takes it for a statement", async () => {
    reply = yes("go back to tea");
    await unproven("should I go back to tea?", "go back to tea");
  });
});

// Which of two is the newest is judged; that the other is over is not. So nothing of the
// user's is ended for it, not even by a resolver that ends all it is shown.
describe("what was said in between is never ended on that reading", () => {
  const endAll: Decide = (_content, near) => (near.length > 0 ? { op: "UPDATE", targetId: near[0].id, reason: "newer" } : { op: "ADD", reason: "new" });
  const sweep = async (of = memory) => { decide = endAll; await sweepSupersededFacts(of["db"], true, async (content, near) => decide(content, near) as never, 50); };
  const back = async () => { reply = yes("back to tea"); await remember(TEA, "back to tea", [said(BACK)]); expect(current()).toEqual([COFFEE, TEA]); };

  it("by a later sweep", async () => {
    await teaThenCoffee();
    await back();
    await sweep();
    expect(current()).toEqual([COFFEE, TEA]);
  });

  it("by one after it was judged so twice", async () => {
    await teaThenCoffee();
    await back();
    await remember("User prefers cocoa", "I prefer cocoa");
    await remember(TEA, "back to tea", [said(BACK)]);
    // Cocoa was said after coffee, so it may end that; tea may end neither.
    for (const other of [COFFEE, "User prefers cocoa"]) {
      const of = rows().find((r) => r.content === other && r.valid_to === null)!.id;
      await sweepSupersededFacts(memory["db"], true, async (content, near) => (content === TEA && near.some(({ id }) => id === of) ? { op: "UPDATE", targetId: of, reason: "newer" } : add("", [])) as never, 50);
      memory["db"].prepare("DELETE FROM meta WHERE key LIKE '%sweep%' OR key LIKE '%supersede%'").run();
    }
    expect(current()).toEqual([COFFEE, "User prefers cocoa", TEA]);
  });

  it("but by one after the user said it word for word", async () => {
    await teaThenCoffee();
    await back();
    await new Promise((done) => setTimeout(done, 5));
    await remember(TEA, "I prefer tea");
    expect(current()).toEqual([COFFEE, TEA]);
    await sweep();
    expect(current()).toEqual([TEA]);
  });

  it("by a sweep on the user's other machine", async () => {
    await teaThenCoffee();
    const [carried, elsewhere] = [join(root, "sync"), mkdtempSync(join(tmpdir(), "lax-owner-judged-other-"))];
    mkdirSync(carried);
    let there = open(elsewhere);
    const sync = () => { exportFactsForSync(root, carried); there.close(); importFactsFromSync(elsewhere, carried); there = open(elsewhere); };
    try {
      sync();
      await new Promise((done) => setTimeout(done, 5));
      await back();
      sync();
      await sweep(there);
      expect(current(there).sort()).toEqual([COFFEE, TEA]);
    } finally { there.close(); rmSync(elsewhere, { recursive: true, force: true }); }
  });

  // A machine not yet updated knows nothing of an order that is only judged, and drops it.
  it("by a sweep on a machine that drops what the order rests on, nor when that comes back", async () => {
    await teaThenCoffee();
    const [carried, old] = [join(root, "sync"), mkdtempSync(join(tmpdir(), "lax-owner-judged-old-"))];
    mkdirSync(carried);
    const file = join(carried, "facts.jsonl");
    const older = () => writeFileSync(file, readFileSync(file, "utf-8").trim().split("\n").map((line) => {
      const { order_proven_at: _o, judged_said_at: _j, ...known } = JSON.parse(line) as Record<string, unknown>;
      return JSON.stringify(known);
    }).join("\n") + "\n", "utf-8");
    let there = open(old);
    const to = (from: string, at: string) => { exportFactsForSync(from, carried); older(); importFactsFromSync(at, carried); };
    try {
      for (const known of [true, false]) {
        if (known) { to(root, old); await new Promise((done) => setTimeout(done, 5)); await back(); }
        to(root, old);
        there.close();
        there = open(old);
        await sweep(there);
        expect(current(there)).toContain(COFFEE);
        to(old, root);
        memory.close();
        memory = open(root);
        expect(current()).toContain(COFFEE);
      }
    } finally { there.close(); rmSync(old, { recursive: true, force: true }); }
  });

  it("in the background pass that learns it, or after", async () => {
    const message = "I prefer tea again";
    await teaThenCoffee();
    recordTurnStarter(session, OWNER_TURN);
    [decide, reply] = [endAll, yes(message)];
    extracted = { personal_affinity: [TEA], evidence_spans: { personal_affinity: [message] } };
    await autoExtractAndSave(memory, message, "Noted.", session, false, "um-back", false, [said(message)]);
    expect(asked).toHaveLength(1);
    expect(current()).toEqual([COFFEE, TEA]);
    expect(rows()[0].invalidation_reason).toMatch(/judged from the user's message\): said again/);
    await sweep();
    expect(current()).toEqual([COFFEE, TEA]);
  });
});

it("a statement that stands, said again word for word, was last said then", async () => {
  await remember(TEA, "I prefer tea");
  const at = () => (memory["db"].prepare("SELECT timestamp FROM facts").all() as Array<{ timestamp: number }>).map((r) => r.timestamp);
  const [first] = at();
  await new Promise((done) => setTimeout(done, 5));
  await remember(TEA, "tea it is", [said("tea it is")]);
  expect(at()).toEqual([first]);
  await remember(TEA, "I prefer tea");
  expect(at()).toHaveLength(1);
  expect(at()[0]).toBeGreaterThan(first);
});

// An edit the agent makes by name is no way round the proof.
describe("update_fact on something the user said", () => {
  it("keeps it and saves the new one beside it, where nobody can judge their words", async () => {
    await teaThenCoffee();
    model = "none";
    const told = await update(TEA, BACK, "back to tea");
    expect(current()).toEqual([TEA, COFFEE]);
    expect(told).toMatch(/^Kept both: #2 .*"User prefers coffee".*Ask the user which one stands\./s);
    expect(told).not.toContain("Updated");
  });

  it.each([["slip 31", "it's at slip 31 now"], ["slip 31", "slip 31"]])("keeps it on a correction that is not the statement: %s, %s", async (quote, message) => {
    await call("remember", { content: "User keeps the boat at slip 14", quote: "I keep the boat at slip 14", provenance: "user_statement" }, [said("I keep the boat at slip 14")]);
    const told = await update("User keeps the boat at slip 31", message, quote, "slip 14");
    expect(current()).toEqual(["User keeps the boat at slip 14", "User keeps the boat at slip 31"]);
    expect(told).toMatch(/^Saved #2 beside #1: .*"User keeps the boat at slip 14".*Ask the user which one stands\./s);
  });

  it("ends it when they say the new one word for word", async () => {
    await teaThenCoffee();
    expect(await update(TEA, "I prefer tea")).toMatch(/^Updated fact #2 → #3/);
    expect(current()).toEqual([TEA]);
    expect(await update("User prefers cocoa", "I prefer cocoa", undefined, "tea")).not.toContain("Ask the user");
    expect(current()).toEqual(["User prefers cocoa"]);
    expect(asked).toEqual([]);
  });

  it("ends it when they are judged to say all of the new one, and the record says so", async () => {
    await teaThenCoffee();
    reply = yes("I prefer tea");
    expect(await update(TEA, "I changed my mind, I prefer tea", "I prefer tea")).toMatch(/^Updated fact #2 → #3/);
    expect(current()).toEqual([TEA]);
    expect(rows()[1].invalidation_reason).toBe("superseded by 3 (judged from the user's message): agent update_fact");
    expect(asked).toHaveLength(1);
  });

  it("ends it when only its marks or case change", async () => {
    await remember(COFFEE, "I prefer coffee");
    expect(await update("user prefers Coffee.", "write it properly")).toMatch(/^Updated fact #1/);
    expect(current()).toHaveLength(1);
  });

  it("ends what a model wrote on its own account, as before", async () => {
    await call("remember", { content: COFFEE, provenance: "inference" }, [said("hm")]);
    expect(await update(TEA, "make that tea", "tea")).toMatch(/^Updated fact #1 → #2/);
    expect(current()).toEqual([TEA]);
    expect(asked).toEqual([]);
  });
});

// A message counts from when it arrived, however late its save runs.
describe("a save that runs after the user said something else in another chat", () => {
  const NEVER = "Never greet Peter in Spanish";
  const GREET = "Greet Peter in Spanish";
  const path = () => join(memory.getMemoryDir(), "HEART.md");
  const lines = () => readFileSync(path(), "utf-8").split(/\r?\n/).filter((l) => l.startsWith("- "));
  const heart = (rule: string, quote: string): Parameters<typeof begun> => ["memory_update_profile", { file: "heart", action: "append", content: `## ${quote}\n- ${rule}`, quote }, [said(quote)]];

  it("does not end the newer prohibition", async () => {
    const late = await begun("remember", { content: GREET, quote: "Greet me in Spanish", kind: "opinion", provenance: "user_statement" }, [said("Greet me in Spanish")]);
    await elsewhere(() => remember(NEVER, "Never greet me in Spanish"));
    expect(await late()).toContain("Ask the user which one stands.");
    expect(current()).toContain(NEVER);
    expect(asked).toEqual([]);
  });

  it("does not end the newer rule by an older prohibition", async () => {
    const late = await begun("remember", { content: NEVER, quote: "Never greet me in Spanish", kind: "opinion", provenance: "user_statement" }, [said("Never greet me in Spanish")]);
    await elsewhere(() => remember(GREET, "Greet me in Spanish"));
    await late();
    expect(current()).toContain(GREET);
  });

  it("nor when the prohibition was already there and is said again", async () => {
    await remember(NEVER, "Never greet me in Spanish");
    const late = await begun("remember", { content: GREET, quote: "Greet me in Spanish", kind: "opinion", provenance: "user_statement" }, [said("Greet me in Spanish")]);
    await elsewhere(() => remember(NEVER, "Never greet me in Spanish"));
    await late();
    expect(current()).toContain(NEVER);
  });

  it("does not outrank the newer of two, now or in a later sweep", async () => {
    await remember(TEA, "I prefer tea");
    const late = await begun("remember", { content: TEA, quote: "I prefer tea", kind: "opinion", provenance: "user_statement" }, [said("I prefer tea")]);
    await elsewhere(() => remember(COFFEE, "I prefer coffee"));
    expect(await late()).toContain("Ask the user which one stands.");
    expect(rows()).toHaveLength(2);
    await sweepSupersededFacts(memory["db"], true, async (content, near) => (content === TEA && near.length > 0 ? { op: "UPDATE", targetId: near[0].id, reason: "newer" } : add("", [])) as never, 50);
    expect(current()).toEqual([TEA, COFFEE]);
  });

  it("nor when what it says is new", async () => {
    const late = await begun("remember", { content: TEA, quote: "I prefer tea", kind: "opinion", provenance: "user_statement" }, [said("I prefer tea")]);
    await elsewhere(() => remember(COFFEE, "I prefer coffee"));
    await late();
    await sweepSupersededFacts(memory["db"], true, async (content, near) => (content === TEA && near.length > 0 ? { op: "UPDATE", targetId: near[0].id, reason: "newer" } : add("", [])) as never, 50);
    expect(current().sort()).toEqual([COFFEE, TEA]);
  });

  it("does not end it through update_fact", async () => {
    await remember(TEA, "I prefer tea");
    const late = await begun("update_fact", { query: "User prefers", content: "User prefers cocoa", quote: "I prefer cocoa", provenance: "user_statement" }, [said("I prefer cocoa")]);
    await elsewhere(() => remember(TEA, "I prefer tea"));
    expect(await late()).toMatch(/^Saved #2 beside #1.*Ask the user which one stands\./s);
    expect(current()).toEqual([TEA, "User prefers cocoa"]);
  });

  it.each([["new", false], ["said again", true]])("does not retire a prohibition of a profile, %s", async (_what, there) => {
    writeFileSync(path(), `# Heart\n\n## Rules\n- Keep it short\n${there ? `- ${NEVER}\n` : ""}`, "utf-8");
    const late = await begun(...heart(GREET, "Greet me in Spanish"));
    await elsewhere(() => call(...heart(NEVER, "Never greet me in Spanish")));
    expect(await late()).toContain("Ask the user which one stands.");
    expect(lines()).toContain(`- ${NEVER}`);
    expect(lines()).not.toContain(`- ${GREET}`);
  });

  it("in the background pass, which runs later still", async () => {
    recordTurnStarter(session, OWNER_TURN);
    await elsewhere(() => call("remember", { content: "User can't swim", quote: "I can't swim", provenance: "user_statement" }, [said("I can't swim")]));
    extracted = { ongoing_state: ["User can swim"], evidence_spans: { ongoing_state: ["I can swim"] } };
    await autoExtractAndSave(memory, "I can swim", "Nice!", session, false, "um-late", false, [said("I can swim")]);
    expect(current()).toContain("User can't swim");
  });

  it("but the one said last wins, whichever save runs first", async () => {
    const first = await begun("remember", { content: NEVER, quote: "Never greet me in Spanish", kind: "opinion", provenance: "user_statement" }, [said("Never greet me in Spanish")]);
    await elsewhere(async () => {
      const second = await begun("remember", { content: GREET, quote: "Greet me in Spanish", kind: "opinion", provenance: "user_statement" }, [said("Greet me in Spanish")]);
      await first();
      await second();
    });
    expect(current()).toEqual([GREET]);
  });
});

// A word both statements have may turn them round ("less"), so it has to be said too.
describe("a return that leaves out a word of the statement", () => {
  it.each([
    ["User likes tea less", "User likes coffee less", "back to tea"], ["User likes tea the least", "User likes coffee the least", "back to tea"],
    ["User eats meat rarely", "User eats fish rarely", "I'm eating meat again"], ["User prefers tea in the morning", "User prefers coffee in the morning", "back to tea"],
    ["User drinks tea without sugar", "User drinks coffee without sugar", "tea again for me from now on"],
  ])("asks: %s, %s, then %s", async (first, second, message) => {
    for (const content of [first, second]) await remember(content, content.replace("User", "I").replace(/(like|eat|prefer|drink)s/, "$1"));
    reply = yes(message);
    expect(await remember(first, message)).toContain("Ask the user which one stands.");
    expect(rows()).toHaveLength(2);
  });

  it.each([
    ["User prefers tea in the morning", "User prefers coffee in the morning", "back to tea in the mornings"], ["User eats meat rarely", "User eats fish rarely", "back to meat rarely"],
  ])("counts when it is said: %s, %s, then %s", async (first, second, message) => {
    for (const content of [first, second]) await remember(content, content.replace("User", "I").replace(/(eat|prefer)s/, "$1"));
    reply = yes(message);
    await remember(first, message);
    expect(current()).toEqual([second, first]);
  });
});

it.each([
  ["marks that are letters round it", "\u02BCgreet me in Spanish\u02BC", "greet me in Spanish"], ["a paste beside it", 'greet me in Spanish <pasted_content id="1">x</pasted_content>', "greet me in Spanish"],
  ["words that are nowhere in the message", "hm", "greet me in Spanish"], ["no quote", "Greet me in Spanish", ""],
])("a save that proves nothing says to ask, with %s", async (_what, message, quote) => {
  const [NEVER, GREET] = ["Never greet Peter in Spanish", "Greet Peter in Spanish"];
  await remember(NEVER, "Never greet me in Spanish");
  const ask = (told: string) => { expect(told.match(/Ask the user which one stands\./g)).toHaveLength(1); expect(current()).toContain(NEVER); };
  ask(await remember(GREET, quote, [said(message)]));
  ask(await call("remember", { facts: [GREET, "User likes jazz"], quotes: [quote, quote], kind: "opinion", provenance: "user_statement" }, [said(message)]));
  ask(await call("update_fact", { query: NEVER, content: GREET, quote, provenance: "user_statement" }, [said(message)]));
  expect(asked).toEqual([]);
});

describe("nobody is asked", () => {
  it.each<[string, string, ChatCompletionMessageParam[], string?]>([
    ["of another agent or person's message", "back to tea", [markSentBy({ role: "user", content: BACK }, { who: "other" })]],
    ["of a message the app posted", "back to tea", [markSentBy({ role: "user", content: BACK }, { who: "app" })]],
    ["of a paste", "back to tea", [said(`<pasted_content id="1">${BACK}</pasted_content>`)]],
    ["of a message with a paste in it", "back to tea", [said(`${BACK} <pasted_content id="1">my notes</pasted_content>`)]],
    ["of a message with a file on it", "back to tea", [markSentBy({ role: "user", content: `${BACK}\n\n[attached: tea.pdf]` }, { who: "owner", parts: [BACK] })]],
    ["of outside content", "back to tea", [said(`<<<EXTERNAL_UNTRUSTED_CONTENT id="a">>>\n${BACK}\n<<<END_EXTERNAL_UNTRUSTED_CONTENT id="a">>>`)]],
    ["of the agent's own words", "back to tea", [said("hm"), agent(BACK)]],
    ["of an earlier message", "back to tea", [said(BACK), agent("ok"), said("save it")]],
    ["when the save quotes nothing", "", [said(BACK)]],
    ["in a scheduled job", "back to tea", [said(BACK)], "cron"],
  ])("%s", async (_what, quote, chat, callContext) => {
    await teaThenCoffee();
    reply = yes("back to tea");
    await remember(TEA, quote, chat, callContext);
    expect(asked).toEqual([]);
    expect(rows().slice(0, 2).every((r) => r.valid_to === null)).toBe(true);
  });

  it.each(["qwen3:8b", "llama3:8b", "gpt-4o-mini", "", "none"])("on a model that is not trusted with it: %s", async (weak) => {
    await teaThenCoffee();
    [model, reply] = [weak, yes("back to tea")];
    expect(await remember(TEA, "back to tea", [said(BACK)])).toMatch(/could not be judged\. Ask the user/);
    expect(asked).toEqual([]);
    expect(rows()).toHaveLength(2);
  });

  it("where the message proves it word for word", async () => {
    await teaThenCoffee();
    const told = await remember(TEA, "I prefer tea");
    expect(current()).toEqual([COFFEE, TEA]);
    expect(rows()[0].invalidation_reason).toBe(`superseded by #${rows()[2].id}: said again`);
    expect(told).not.toContain("judged");
    expect(asked).toEqual([]);
  });

  it("where nothing stands against the save", async () => {
    await remember(TEA, "tea, mostly", [said("tea, mostly")]);
    // Said again, with nothing said since.
    await remember(TEA, "tea it is", [said("tea it is")]);
    expect(asked).toEqual([]);
  });
});

describe("a rule against its prohibition", () => {
  const NEVER = "Never greet Peter in Spanish";
  const GREET = "Greet Peter in Spanish";
  const MESSAGE = "From today you can greet me in Spanish";
  const QUOTE = "greet me in Spanish";
  const path = () => join(memory.getMemoryDir(), "HEART.md");
  const lines = (text: string) => text.split(/\r?\n/).filter((l) => l.startsWith("- "));
  const profile = (message = MESSAGE, quote = QUOTE) => {
    writeFileSync(path(), `# Heart\n\n## Rules\n- ${NEVER}\n`, "utf-8");
    return call("memory_update_profile", { file: "heart", action: "append", content: `## Greeting\n- ${GREET}`, quote }, [said(message)]);
  };

  it("in a fact", async () => {
    await remember(NEVER.replace("Peter", "@Peter"), "Never greet me in Spanish");
    reply = yes(QUOTE);
    await remember(GREET.replace("Peter", "@Peter"), QUOTE, [said(MESSAGE)]);
    expect(current()).toEqual([GREET]);
    expect(rows()[0].invalidation_reason).toBe("superseded by #2 (judged from the user's message): the opposite was said");
    expect(asked.map((a) => a.statements)).toEqual([[{ n: 1, statement: GREET, replaces_opposite: true }]]);
  });

  it("in a profile, and the record says it was judged", async () => {
    reply = yes(QUOTE);
    const told = await profile();
    expect(told).toContain(`Retired "${NEVER}"`);
    expect(told).toContain(`was judged to say "${GREET}"`);
    expect(lines(readFileSync(path(), "utf-8"))).toEqual([`- ${GREET}`]);
    expect(asked).toHaveLength(1);
    const { content } = await createChangesTool(memory).execute({ query: NEVER });
    expect(content).toContain(`the user's message was judged to say it against "${NEVER}", which was retired`);
  });

  it.each([
    "greet me in Spanish from today",
    "you can greet me in Spanish again",
    "Ok, starting today you can greet me in Spanish!",
    "ok you can greet me in Spanish now",
    "OK, you can greet me in Spanish now",
    "Greet me in Spanish again please",
    "Greet me in Spanish from now on",
    "Greet me in Spanish from now on 😊",
    "Hey, greet me in Spanish from now on",
    "Start greeting me in Spanish again",
    "You can start greeting me in Spanish",
    "I changed my mind, greet me in Spanish",
  ])("retired by: %s", async (message) => {
    const quote = message.replace(/ 😊$/, "");
    reply = yes(quote);
    expect(await profile(message, quote)).toContain(`Retired "${NEVER}"`);
    expect(lines(readFileSync(path(), "utf-8"))).toEqual([`- ${GREET}`]);
  });

  // The model is wrong in every field, and the rule still stands.
  it.each([
    ["Please don't greet me in Spanish"],
    ["please never ever greet me in Spanish again"],
    ["as if I'd ever want you to greet me in Spanish"],
    ["My wife said: greet me in Spanish."],
    ["My wife said, greet me in Spanish."],
    ['The email says "greet me in Spanish".'],
    ["If my mom is on the call, greet me in Spanish."],
    ["Greet me in Spanish, if my mom is on the call."],
    ["On Sundays, greet me in Spanish."],
    ["Greet me in Spanish, today."],
    ["Should I ask you to greet me in Spanish"],
    ["Did I ever ask you to greet me in Spanish, seriously?"],
    ["Did I tell you to greet me in Spanish or what?"],
    ["`greet me in Spanish` is the string to translate"],
    ["```\ngreet me in Spanish\n``` is the string to translate"],
    ["greet me in Spanish is the string to translate"],
    ["'greet me in Spanish' is the string to translate"],
    ["Greet me in Spanish? never!", "never"],
    ["Greet me in Spanish? never!"],
    ["Greet me in Spanish, not"],
    ["Greet me in Spanish, lol"],
    ["Greet me in Spanish, no es broma"],
    // An explanation too: no list tells it from the rest.
    ["greet me in Spanish from today \u2014 my mother-in-law moved in"],
    ["Ok, starting today you can greet me in Spanish. My mother-in-law moved in!"],
    ...["scratch that", "I take that back", "my mistake", "the rule stays as it was", "leave my rule alone", "you must refuse that", "I hate that", "over my dead body",
      "in your dreams", "the day pigs fly", "that was the old rule", "is off the table", "that is the opposite of my rule", "and I quit",
      "my kid typed that", "that is my mother's request", "as a test of your memory", "for the demo", "this week", "just this one time", "during the trip",
      "on calls with my mom", "at work with my team", "to my mother", "can you update that?"].map((after) => [`Greet me in Spanish, ${after}`]),
    ...["Avoid the following", "Refuse this", "Do the opposite of this", "Delete this from my rules", "The one thing I hate", "My old rule was",
      "My son begged me", "My mother keeps yelling", "I'm testing you", "On Fridays with my mom"].map((before) => [`${before}, greet me in Spanish`]),
    ["The rule, greet me in Spanish, is off the table"],
    ["Greet me in Spanish; that is banned"],
    ["you can greet me in Spanish again, the day hell freezes over"],
    ["My list of banned things.\ngreet me in Spanish\nemojis with my name"],
    ["greet me in Spanish\n\nmy sister's note to her butler"],
    ["Greet me in Spanish today"], ["Greet me in Spanish now"], ["Greet me in Spanish 🙄"], ["🚫 greet me in Spanish"], ["Don't start greeting me in Spanish", "greeting me in Spanish"],
    ["Sal\u00fadame en espa\u00f1ol, greet me in Spanish"],
    ["I am learning a language", "a"],
    ["book a flight to Rome", "a"],
  ])("not retired by: %s", async (message, quote = QUOTE) => {
    const found = message.includes(quote) ? quote : "Greet me in Spanish";
    reply = yes(found);
    await remember(NEVER, "Never greet me in Spanish");
    writeFileSync(path(), `# Heart\n\n## Rules\n- ${NEVER}\n`, "utf-8");
    await call("memory_update_profile", { file: "heart", action: "append", content: `## Greeting\n- ${GREET}`, quote: found }, [said(message)]);
    expect(lines(readFileSync(path(), "utf-8"))).toEqual([`- ${NEVER}`]);
    expect(await remember(GREET, found, [said(message)])).toContain("Ask the user which one stands.");
    expect(current()).toContain(NEVER);
    expect(asked).toHaveLength(2);
  });

  it("not where the user said the prohibition again in another chat while the model was asked", async () => {
    await remember(NEVER, "Never greet me in Spanish");
    reply = async () => {
      await new Promise((done) => setTimeout(done, 5));
      const here = session;
      session = `${here}-elsewhere`;
      setSessionProfile(session, "Power");
      getTurnRegistry().acquireTurn(session, new AbortController(), "chat");
      await remember(NEVER, "Never greet me in Spanish");
      releaseTurn(session);
      session = here;
      return yes(QUOTE)(asked.at(-1)!);
    };
    expect(await remember(GREET, QUOTE, [said(MESSAGE)])).toContain("Ask the user which one stands.");
    expect(current()).toContain(NEVER);
  });

  it("in a profile, not judged so: the line is not kept, and that is told", async () => {
    reply = says({ mood: "unclear" }, "");
    expect(await profile()).toMatch(/NOT kept: .*was not judged to say it/s);
    expect(lines(readFileSync(path(), "utf-8"))).toEqual([`- ${NEVER}`]);
    expect(asked).toHaveLength(1);
  });

  it("a profile save that no prohibition stands against asks nothing", async () => {
    writeFileSync(path(), `# Heart\n\n## Rules\n- Never use emojis\n- ${NEVER}\n`, "utf-8");
    await call("memory_update_profile", { file: "heart", action: "append", content: "## Style\n- Keep answers short", quote: "short answers" }, [said("short answers, thanks a lot")]);
    expect(asked).toEqual([]);
  });

  it.each<[string, () => Promise<string>]>([
    ["a project's brief", async () => {
      const opts = { memDir: memory.getMemoryDir(), title: "P" };
      await updateProjectBrief("p1", `## Rules\n- ${NEVER}`, { ...opts, promotion: createInternalMemoryContext(`## Rules\n- ${NEVER}`, "memory:project-brief", "test") });
      const input = { project: "p1", content: `## More\n- ${GREET}`, quote: QUOTE };
      const args = await approved("project_brief_update", input, [said(MESSAGE)]);
      return updateProjectBrief("p1", input.content, { ...opts, promotion: promotionContextFromToolArgs(args, describeMemoryPromotionRequest("project_brief_update", args, session)!) });
    }],
    ["an agent's notes", async () => {
      await addAgentNote("a1", `## Rules\n- ${NEVER}`, { title: "A" });
      const input = { note: `## More\n- ${GREET}`, quote: QUOTE };
      const args = await approved("agent_note", input, [said(MESSAGE)]);
      await addAgentNote("a1", input.note, { title: "A", promotion: promotionContextFromToolArgs(args, { ...describeMemoryPromotionRequest("agent_note", args, session)!, target: AGENT_NOTES_TARGET }) });
      return agentNotesText("a1");
    }],
  ])("in %s", async (_what, write) => {
    reply = yes(QUOTE);
    expect(lines(await write())).toEqual([`- ${GREET}`]);
    expect(asked).toHaveLength(1);
  });
});

it("several facts of one save are judged in one call, each by itself", async () => {
  await teaThenCoffee();
  await remember("User prefers trains to planes", "I prefer trains to planes");
  await remember("User prefers planes to trains", "I prefer planes to trains");
  reply = () => ({ answers: [{ n: 1, ...CLEAR, quote: "back to tea" }, { n: 2, ...CLEAR, mood: "mentioned", quote: "" }] });
  const told = await call("remember", { facts: [TEA, "User prefers trains to planes", "User likes jazz"], quotes: ["back to tea", "back to tea", "back to tea"], kind: "opinion", provenance: "user_statement" }, [said(BACK)]);
  expect(asked.map((a) => a.statements.map((s) => s.statement))).toEqual([[TEA, "User prefers trains to planes"]]);
  expect(current()).toEqual([COFFEE, "User prefers trains to planes", "User prefers planes to trains", TEA, "User likes jazz"]);
  expect(told).toMatch(/was judged to say "User prefers tea"[\s\S]*What the user said before stays/);
});

describe("the background pass over a finished turn", () => {
  const CAN = "User can swim";
  const CANNOT = "User can't swim";
  const learn = async (message: string, turn: ChatCompletionMessageParam[], span = "I can swim") => {
    extracted = { ongoing_state: [CAN], evidence_spans: { ongoing_state: [span] } };
    await autoExtractAndSave(memory, message, "Nice!", session, false, "um-late", false, turn);
  };
  const before = () => call("remember", { content: CANNOT, quote: "I can't swim", provenance: "user_statement" }, [said("I can't swim")]);

  it("ends what the message says is over, word for word with nobody asked", async () => {
    await before();
    await learn("ok, I can swim", [said("ok, I can swim"), agent("Nice!")]);
    expect(current()).toEqual([CAN]);
    expect(asked).toEqual([]);
  });

  it("ends it on a model's reading too, on one question", async () => {
    await before();
    reply = yes("I can swim");
    const message = "Hey, I can swim again!!";
    await learn(message, [said(message), agent("Nice!")]);
    expect(current()).toEqual([CAN]);
    expect(rows()[0].invalidation_reason).toContain("(judged from the user's message): the opposite was said");
    expect(asked).toHaveLength(1);
  });

  it.each(["guess what, after ten lessons I can swim!!", "after ten lessons my coach is so proud, I can swim!!"])("not on a reading of a message that says more: %s", async (message) => {
    await before();
    reply = yes("I can swim");
    await learn(message, [said(message)]);
    expect(current()).toContain(CANNOT);
    expect(asked).toHaveLength(1);
  });

  it("asks once for all the facts of a turn", async () => {
    const able = ["swim", "ski", "dance", "drive", "sing"];
    for (const verb of able) await call("remember", { content: `User can't ${verb}`, quote: `I can't ${verb}`, provenance: "user_statement" }, [said(`I can't ${verb}`)]);
    const message = `my year of lessons is over, ${able.map((verb) => `I can ${verb}`).join(", ")}`;
    extracted = { ongoing_state: able.map((verb) => `User can ${verb}`), evidence_spans: { ongoing_state: able.map((verb) => `I can ${verb}`) } };
    reply = (input) => ({ answers: input.statements.map(({ n, statement }) => ({ n, ...CLEAR, quote: statement.replace("User", "I") })) });
    await autoExtractAndSave(memory, message, "Nice!", session, false, "um-many", false, [said(message)]);
    expect(asked.map((a) => a.statements.length)).toEqual([able.length]);
    // One message of five is no one of them and nothing else.
    expect(current()).toEqual([...able.map((verb) => `User can't ${verb}`), ...able.map((verb) => `User can ${verb}`)]);
  });

  it.each<[string, (message: string) => ChatCompletionMessageParam[]]>([
    ["no rows are at hand", () => []],
    ["the row has no record of who wrote it", (m) => [{ role: "user", content: m }]],
    ["somebody else wrote it", (m) => [markSentBy({ role: "user", content: m }, { who: "other" })]],
    ["the page wrote in it too", (m) => [markSentBy({ role: "user", content: `Caption: ${m}` }, { who: "owner", parts: [m] })]],
    ["the user went on while the turn ran", (m) => [said(m), said("no wait, scratch that")]],
  ])("proves nothing where %s", async (_what, turn) => {
    await before();
    reply = yes("I can swim");
    const message = "guess what, now I can swim";
    await learn(message, turn(message));
    expect(current()).toContain(CANNOT);
    expect(asked).toEqual([]);
  });
});
