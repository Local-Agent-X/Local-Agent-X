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
const { appendOpMessage } = await import("../canonical-loop/public/test-surface.js");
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
  writeFileSync(join(opened.getMemoryDir(), "USER.md"), "# About Me\n\n- Name: Peter\n", "utf-8");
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
/** The turn was taken up again after a restart: nothing of this run says who started it, or when. */
let recovered = false;

async function approved(name: string, input: Record<string, unknown>, rows: ChatCompletionMessageParam[], callContext = "local"): Promise<Record<string, unknown>> {
  // Each save here answers a message of its own.
  if (!recovered) recordTurnStarter(session, OWNER_TURN);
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
const update = (content: string, message: string, quote = message, query = "coffee") =>
  call("update_fact", { query, content, quote, provenance: "user_statement" }, [said(message)]);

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

  it("through update_fact", async () => {
    await teaThenCoffee();
    reply = yes("I went back to tea");
    const told = await call("update_fact", { query: "coffee", content: TEA, quote: "I went back to tea", provenance: "user_statement" }, [said("I went back to tea, can you update that?")]);
    expect(current()).toEqual([TEA]);
    expect(rows().at(-1)).toMatchObject({ content: TEA, valid_to: null });
    expect(told).toContain("was judged to say");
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

// A correction runs without a proof (owner, 2026-12-26), and its reply says what it did.
describe("update_fact on something the user said", () => {
  const replaced = (told: string, ids: string) => { expect(told).toMatch(new RegExp(`^Updated fact ${ids}`)); expect(told).not.toMatch(/stays|Ask the user/); };

  it.each(["none", "claude-opus-5-6"])("replaces it with one that was there before, though nothing proves which is the newest: %s", async (by) => {
    await teaThenCoffee();
    model = by;
    replaced(await update(TEA, BACK, "back to tea"), "#2 → #1");
    expect(current()).toEqual([TEA]);
  });

  it.each([["slip 31", "it's at slip 31 now"], ["slip 31", "slip 31"], ["", "It's at slip 31 now"]])("replaces it on an ordinary correction: %s, %s", async (quote, message) => {
    await call("remember", { content: "User keeps the boat at slip 14", quote: "I keep the boat at slip 14", provenance: "user_statement" }, [said("I keep the boat at slip 14")]);
    replaced(await update("User keeps the boat at slip 31", message, quote, "slip 14"), "#1 → #2");
    expect(current()).toEqual(["User keeps the boat at slip 31"]);
    expect(asked).toEqual([]);
  });

  it("replaces a prohibition with its opposite too", async () => {
    await remember("Never greet Peter in Spanish", "Never greet me in Spanish");
    replaced(await update("Greet Peter in Spanish", "Spanish is fine again", "Spanish is fine", "Never greet"), "#1 → #2");
    expect(current()).toEqual(["Greet Peter in Spanish"]);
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

  it("but a correction by update_fact runs, whenever what it names was said", async () => {
    await remember(TEA, "I prefer tea");
    const late = await begun("update_fact", { query: "User prefers", content: "User prefers cocoa", quote: "I prefer cocoa", provenance: "user_statement" }, [said("I prefer cocoa")]);
    await elsewhere(() => remember(TEA, "I prefer tea"));
    expect(await late()).toMatch(/^Updated fact #1 → #2/);
    expect(current()).toEqual(["User prefers cocoa"]);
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
    await call("update_fact", { query: "tea", content: "User prefers tea at noon", quote: "tea at noon", provenance: "user_statement" }, [said("make that tea at noon")]);
    expect(current()).toEqual(["User prefers tea at noon"]);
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

const later = () => new Promise((done) => setTimeout(done, 5));
/** A resolver that always says the first fact it is shown is stale, and how often it was asked. */
let resolved = 0;
const sweepAll = (of = memory) => sweepSupersededFacts(of["db"], true, async (_content, near) => { resolved++; return { op: "UPDATE", targetId: near[0].id, reason: "newer" }; }, 50, ["Peter"]);
const again = (of = memory) => of["db"].prepare("DELETE FROM meta WHERE key LIKE '%sweep%'").run();

// Whatever ends a fact goes through invalidateFact, so what the save refused stays refused.
describe("a rule of the user's for the agent, or what they are being asked about, is ended by no save that does not prove they said so", () => {
  const NEVER = "Never greet Peter in Spanish";
  const GREET = "Greet Peter in Spanish";

  it.each([
    [NEVER, "Never greet me in Spanish", GREET, "my son begged me, greet me in Spanish", "greet me in Spanish"],
    ["User can't swim", "I can't swim", "User can swim", "my coach jokes I can swim", "I can swim"],
  ])("nor by a sweep after it: %s", async (first, exact, second, message, quote) => {
    reply = says({ mood: "denied" }, quote);
    await remember(first, exact);
    await later();
    await remember(second, quote, [said(message)]);
    resolved = 0;
    for (let run = 0; run < 3; run++) { await sweepAll(); again(); }
    expect(current().sort()).toEqual([first, second].sort());
    // Of a pair that must stay, no model is asked.
    expect(resolved).toBe(0);
  });

  /** The background pass over `message`, with a resolver that always says the first fact near, or `over`, is stale. */
  async function extract(content: string, quote: string, message: string, over?: string): Promise<void> {
    await later();
    recordTurnStarter(session, OWNER_TURN);
    decide = (_content, near) => { const at = near.find((f) => !over || f.content === over); return at ? { op: "UPDATE", targetId: at.id, reason: "newer" } : { op: "ADD", reason: "new" }; };
    extracted = { ongoing_state: [content], evidence_spans: { ongoing_state: [quote] } };
    await autoExtractAndSave(memory, message, "Ok.", session, false, `um-${messages++}`, false, [said(message)]);
  }

  it.each([
    [NEVER, "Never greet me in Spanish", GREET, "my son begged me, greet me in Spanish", "greet me in Spanish"],
    // No exact opposite: the older is a prohibition.
    [NEVER, "Never greet me in Spanish", "Peter wants a Spanish greeting", "my son says I want a Spanish greeting", "I want a Spanish greeting"],
    ["Always reply to Peter in English", "Always reply to me in English", "Peter wants replies in German", "my son says I want replies in German", "I want replies in German"],
  ])("nor by the background pass's resolver: %s, %s, %s", async (first, exact, second, message, quote) => {
    reply = says({ mood: "denied" }, quote);
    await remember(first, exact);
    await extract(second, quote, message);
    expect(current().sort()).toEqual([first, second].sort());
    for (let run = 0; run < 2; run++) { await sweepAll(); again(); }
    expect(current().sort()).toEqual([first, second].sort());
  });

  // The owner's call of 2026-11-04: memory manages itself.
  it("but an ordinary fact by what the background pass learns has changed", async () => {
    await remember("User keeps the boat at slip 14", "I keep the boat at slip 14");
    await extract("User keeps the boat at slip 31", "The boat's at slip 31 now", "The boat's at slip 31 now, by the way");
    expect(current()).toEqual(["User keeps the boat at slip 31"]);
    expect(rows()[0]).toMatchObject({ valid_to: expect.any(Number), invalidated_by: 2 });
  });

  it("and by a sweep, in a store from before any proof was kept too", async () => {
    const older = memory["db"].prepare("UPDATE facts SET proven_at = NULL, ended_as_of = NULL, refused_against = NULL, order_proven_at = NULL");
    for (const [slip, message] of [["User keeps the boat at slip 14", "I keep the boat at slip 14"], ["User keeps the boat at slip 31", "the harbour moved us, slip 31 now"], [NEVER, "Never greet me in Spanish"], [GREET, "my son begged me, greet me in Spanish"]]) {
      await remember(slip, message.includes("slip 31") ? "slip 31" : message.replace(/^my son begged me, /, ""), [said(message)]);
      await later();
    }
    older.run();
    const near = (content: string, facts: Array<{ id: number; content: string }>) => facts.find((f) => f.content.includes("slip") === content.includes("slip"));
    await sweepSupersededFacts(memory["db"], true, async (content, facts) => { const at = near(content, facts); return at ? { op: "UPDATE", targetId: at.id, reason: "newer" } : { op: "ADD", reason: "new" }; }, 50, ["Peter"]);
    expect(current()).toEqual(["User keeps the boat at slip 31", NEVER, GREET]);
  });

  // Tea, then coffee, then tea again in words that prove nothing: the user is asked which stands.
  async function askedAbout(): Promise<void> {
    await remember(TEA, "I prefer tea");
    await later();
    await remember(COFFEE, "coffee", [said("we have all moved to coffee")]);
    await later();
    reply = says({ mood: "denied" }, "I prefer tea");
    expect(await remember(TEA, "I prefer tea", [said("my wife thinks I prefer tea")])).toContain("Ask the user");
    expect(current()).toEqual([TEA, COFFEE]);
  }

  it("a pair the user was asked about waits for their answer, and no model is asked meanwhile", async () => {
    await askedAbout();
    resolved = 0;
    for (let run = 0; run < 2; run++) { await sweepAll(); again(); }
    expect([current(), resolved]).toEqual([[TEA, COFFEE], 0]);
    await later();
    await remember(COFFEE, "I prefer coffee");
    await sweepAll();
    expect(current()).toEqual([COFFEE]);
  });

  it("so does one whose copy stands for it", async () => {
    await askedAbout();
    memory["db"].prepare("INSERT INTO facts (kind, content, entities, confidence, source_file, timestamp, last_updated, provenance) SELECT 'world', content, entities, confidence, source_file, timestamp + 1, last_updated + 1, provenance FROM facts WHERE id = 2").run();
    memory["db"].prepare("UPDATE facts SET refused_against = '[1]' WHERE id = 3").run();
    memory["db"].prepare("UPDATE facts SET refused_against = NULL WHERE id < 3").run();
    memory.rebuildFtsIndex();
    await memory.sweepRepeatedFacts(50);
    await sweepAll();
    expect(current()).toEqual([TEA, COFFEE]);
  });

  // A fact about the user that denies something is a fact like any other.
  const PLAIN: Array<[older: string, exact: string, newer: string, quote: string, ask: boolean]> = [
    ["User does not own a car", "I do not own a car", "User owns a car", "I own a car", true],
    ["User is not on Windows", "I am not on Windows", "User is on Windows", "I am on Windows", true],
    ["User can't drive", "I can't drive", "User can drive", "I can drive", true],
    ["User doesn't eat meat", "I don't eat meat", "User eats meat", "I eat meat", true],
    ["User has no kids", "I have no kids", "User has a daughter named Mia", "I have a daughter named Mia", false],
    ["User never flies", "I never fly", "User flies to Austin monthly for work", "I fly to Austin monthly for work", false],
    ["User doesn't drink coffee", "I don't drink coffee", "User started drinking coffee", "I started drinking coffee", false],
    ["User doesn't have a job", "I don't have a job", "User works at Globex", "I work at Globex", false],
    ["User has not finished the thesis", "I have not finished the thesis", "User finished the thesis", "I finished the thesis", false],
    ["User can't swim", "I can't swim", "User can swim", "I can swim", true],
  ];
  const plain = (content: string, quote: string, message: string) => call("remember", { content, quote, provenance: "user_statement" }, [said(message)]);
  const over = sweepSupersededFacts;
  /** Says the other fact is stale, whichever words they share. */
  const overAll = async () => { await over(memory["db"], true, async (_c, near) => ({ op: "UPDATE", targetId: near[0].id, reason: "newer" }), 50, ["Peter"]); again(); };

  it.each(PLAIN)("a plain fact gives way to a tool save and the sweep, or is asked about: %s, %s", async (older, exact, newer, quote, ask) => {
    reply = says({ mood: "denied" }, "");
    await plain(older, exact, exact);
    await later();
    const told = await plain(newer, quote, `oh and ${quote} these days, by the way`);
    expect(told.includes("Ask the user"), told).toBe(ask);
    // The sweep is shown a pair only where their words are near.
    const { whyKept } = await import("./index-facts-invalidate.js");
    const [old, now] = rows() as Array<Row & { timestamp: number; provenance: string; source_file: string }>;
    const replacing = { provenance: now.provenance, sourceFile: now.source_file, occurredAt: null, savedAt: now.timestamp, content: newer, entities: [], userNames: ["Peter"] };
    expect(whyKept(memory["db"], old.id, { by: "resolver", replacedBy: now.id, replacing }) === undefined).toBe(!ask);
    await overAll();
    if (ask) expect(current()).toEqual([older, newer]);
  });

  it.each(PLAIN)("a plain fact gives way to what the background pass learns: %s, %s", async (older, exact, newer, quote) => {
    reply = says({ mood: "denied" }, "");
    await plain(older, exact, exact);
    await extract(newer, quote, `oh and ${quote} these days, by the way`);
    // The resolver is shown only what is near; what it is shown and calls stale is ended.
    const { invalidateFact } = await import("./index-facts-invalidate.js");
    if (current().includes(older)) {
      const [old, now] = rows() as Array<Row & { timestamp: number; provenance: string; source_file: string }>;
      invalidateFact(memory["db"], old.id, { by: "resolver", replacedBy: now.id, replacing: { provenance: now.provenance, sourceFile: now.source_file, occurredAt: null, savedAt: now.timestamp, content: newer, entities: [], userNames: ["Peter"] } });
    }
    expect(current()).toEqual([newer]);
    expect(JSON.stringify(rows())).not.toMatch(/"refused_against":"/);
  });

  it.each([["I speak Spanish at home", "Peter speaks Spanish at home"], ["I love Spanish music", "Peter loves Spanish music"], ["Always reply to me in Spanish", "Always reply to Peter in Spanish"]])("a rule is not ended by just any later thing they said: %s", async (message, content) => {
    await remember(NEVER, "Never greet me in Spanish");
    await later();
    await remember(content, message);
    for (let run = 0; run < 2; run++) await overAll();
    expect(current()).toEqual([NEVER, content]);
    await later();
    await remember(GREET, "Greet me in Spanish");
    expect(current()).toEqual([content, GREET]);
  });

  it("nor by one they were asked about beside it, once they say that", async () => {
    const aside = "Peter loves Spanish music";
    reply = says({ mood: "denied" }, "");
    await plain(aside, "I love Spanish music", "my wife says I love Spanish music");
    await later();
    await plain(NEVER, "Never greet me in Spanish", "Never greet me in Spanish");
    await later();
    await plain(aside, "I love Spanish music", "my wife says I love Spanish music");
    expect((rows()[0] as unknown as { refused_against: string }).refused_against).toBe("[2]");
    await later();
    await plain(aside, "I love Spanish music", "I love Spanish music");
    await overAll();
    expect(current()).toEqual([NEVER, aside]);
  });

  it("two opposites of which the background pass learned the newer, with nobody to ask, are the sweep's", async () => {
    await plain("User can't swim", "I can't swim", "I can't swim");
    await extract("User can swim", "I can swim", "oh and I can swim these days, by the way", "none");
    expect(current()).toEqual(["User can't swim", "User can swim"]);
    await overAll();
    expect(current()).toEqual(["User can swim"]);
  });

  it.each([
    ["Please never use emojis with me", "Use emojis with me"], ["Never use emojis with me", "Please use emojis with me"], ["Never use emojis with me", "Always use emojis with me"],
    ["Don\u2019t use emojis with me", "Always use emojis with me"], ["Don\u2019t use emojis with me", "Please use emojis with me"], ["Always use emojis with me", "Please never use emojis with me"],
  ])("a rule is ended by its opposite, however politely either is put: %s, %s", async (rule, opposite) => {
    for (const kind of ["opinion", "observation"]) {
      const save = (content: string) => call("remember", { content, quote: content, kind, provenance: "user_statement" }, [said(content)]);
      await save(rule);
      await later();
      expect(await save(opposite)).not.toContain("Ask the user");
      expect(current()).toEqual([opposite]);
      memory.forgetFact("emojis");
    }
  });

  describe("a rule that names nobody", () => {
    const exact = (content: string, kind = "opinion") => call("remember", { content, quote: content, kind, provenance: "user_statement" }, [said(content)]);
    /** Whether the one current fact may not be updated by what a model reads as newer. */
    async function waits(): Promise<boolean> {
      const { whyKept } = await import("./index-facts-invalidate.js");
      const [fact] = rows().filter((row) => row.valid_to === null);
      return whyKept(memory["db"], fact.id, { by: "resolver", replacing: { provenance: "user_statement", sourceFile: "chat", occurredAt: null, savedAt: Date.now() + 60_000, content: "Peter has a boat in Paris", entities: ["peter", "paris"], userNames: ["Peter"] } }) !== undefined;
    }
    beforeEach(() => { reply = says({ mood: "denied" }, ""); });

    it.each([["Always reply in English", "Peter wants replies in German"], ["Avoid emojis", "Peter loves emojis"], ["Use metric units", "Peter prefers imperial units"], ["Keep answers short", "Peter wants long answers"], ["Avoid gluten", "Peter eats gluten"]])(
      "waits for the user where they typed it, and nothing else, themselves: %s, %s", async (rule, later_) => {
        await exact(rule);
        const quote = later_.replace(/^Peter (\w+)s /, "I $1 ");
        await extract(later_, quote, `my son says ${quote}`);
        for (let run = 0; run < 2; run++) await overAll();
        expect(current().sort()).toEqual([rule, later_].sort());
      });

    it.each([["Avoid gluten", "I avoid gluten these days"], ["Always hungry", "I'm always hungry"], ["Avoid emojis", "my son says avoid emojis"], ["Never been to Paris", "I have never been to Paris"], ["Keep kosher at home", "we keep kosher at home"]])(
      "is a fact like any other where a model worded it: %s of \"%s\"", async (content, message) => {
        await plain(content, message.includes(content.toLowerCase()) ? content.toLowerCase() : message, message);
        expect(await waits()).toBe(false);
      });

    it("and so is what they say of themselves word for word, with no \"I\"", async () => {
      await exact("Don't smoke");
      expect(await waits()).toBe(false);
    });

    it("saved by a model first, it is a rule once they type it", async () => {
      await plain("Avoid emojis", "avoid emojis", "my son says avoid emojis");
      expect(await waits()).toBe(false);
      await later();
      await exact("Avoid emojis", "observation");
      expect(await waits()).toBe(true);
    });

    it.each([["Avoid emojis", "Use emojis"], ["Avoid emojis", "You can use emojis again"], ["Never use emojis", "You can use emojis again"], ["Always reply in English", "Reply in any language"], ["Reply in English", "Reply in German"]])(
      "is ended by what they type against it, and the agent is told: %s, %s", async (rule, against) => {
        for (const kind of ["opinion", "observation"]) {
          await exact(rule, kind);
          await later();
          const told = await exact(against, kind);
          expect(told).toContain(`"${rule}"`);
          expect(told).not.toContain("Ask the user");
          expect(current()).toEqual([against]);
          memory.forgetFact(against);
        }
      });

    it("is one through update_fact only in words they typed", async () => {
      await exact("Avoid emojis");
      await later();
      await update("Avoid all emojis", "make that all of them", "all of them", "emojis");
      expect(await waits()).toBe(false);
      await later();
      await update("Avoid emojis", "Avoid emojis", "Avoid emojis", "emojis");
      expect(current()).toEqual(["Avoid emojis"]);
      expect(await waits()).toBe(true);
    });

    it.each([["Avoid emojis", "Use emojis"], ["Always reply in English", "Reply in any language"]])("and asked about where they are not proven to say it: %s, %s", async (rule, against) => {
      await exact(rule);
      await later();
      expect(await plain(against, against.toLowerCase(), `my son says ${against.toLowerCase()}`)).toContain("Ask the user which one stands.");
      expect(current()).toEqual([rule, against]);
    });

    // One word tells no change from one more rule, so what is said again answers nothing.
    it.each([["Keep answers short", "Keep answers formal"], ["Use metric units", "Use imperial units"], ["Use metric units", "Use short units"], ["Never quote me", "Never quote Ana"], ["Always greet me warmly", "Always greet me briefly"]])(
      "changed in one word, no repeat ends the other: %s, %s", async (first, second) => {
        const one = first.startsWith("Never");
        await exact(first);
        for (const [n, said_] of [second, second, first, second].entries()) {
          await later();
          const told = await exact(said_);
          if (!one) expect(told, String(n)).toMatch(/Both stay, also when either is said again\. Ask the user which one stands\. If only one does, `forget` the other\./);
          for (let run = 0; run < 2; run++) await overAll();
          expect(current().sort()).toEqual([first, second].sort());
        }
        if (one) return;
        await later();
        await exact(`Don't ${first[0].toLowerCase()}${first.slice(1)}`);
        expect(current()).toEqual([second, `Don't ${first[0].toLowerCase()}${first.slice(1)}`]);
      });

    it("and of a loosely saved one of the two neither", async () => {
      await exact("Keep answers short");
      await later();
      expect(await plain("Keep answers formal", "keep answers formal", "my boss says keep answers formal")).toContain("Ask the user");
      await later();
      await exact("Keep answers short");
      for (let run = 0; run < 2; run++) await overAll();
      expect(current().sort()).toEqual(["Keep answers formal", "Keep answers short"]);
    });

    it.each(["Reply in detail", "Reply in kind"])("another thing said of replies is no change of their language: %s", async (rule) => {
      await exact("Reply in English");
      for (let run = 0; run < 2; run++) {
        await later();
        expect(await exact(rule)).not.toContain("Ask the user");
      }
      expect(current()).toEqual(["Reply in English", rule]);
    });

    it.each([["Avoid emojis", "Don't avoid emojis"], ["Keep answers short", "Don't keep answers short"], ["Always reply in English", "Don't always reply in English"]])("is ended by its denial: %s, %s", async (rule, denial) => {
      await exact(rule);
      await later();
      expect(await plain(denial, denial.toLowerCase(), `my son says ${denial.toLowerCase()}`)).toContain("Ask the user which one stands.");
      await later();
      expect(await exact(denial)).toContain(`"${denial}" replaces "${rule}"`);
      expect(current()).toEqual([denial]);
    });

    // Typed whole, these may be about the user or for the agent: nothing in them tells.
    it.each([
      ["Use a Mac", "User uses Windows now", "I use Windows now"], ["Use Android", "User uses an iPhone now", "I use an iPhone now"], ["Use insulin twice a day", "User stopped insulin", "I stopped insulin"],
      ["Always use the stairs", "User uses the elevator now", "I use the elevator now"], ["Avoid dairy", "User eats dairy again", "I eat dairy again"], ["Avoid gluten", "User eats gluten again", "I eat gluten again"],
      ["Avoid the highway", "User takes the highway now", "I take the highway now"], ["Limit coffee to one cup", "User drinks three cups of coffee", "I drink three cups of coffee"],
      ["Reply to emails in the morning", "User replies to emails at night", "I reply to emails at night"], ["Answer phones at work", "User stopped answering phones", "I stopped answering phones"],
      ["Address is 5 Oak Street", "User lives at 9 Elm Street", "I live at 9 Elm Street"], ["Be careful with peanuts", "User eats peanuts again", "I eat peanuts again"], ["Never use credit cards", "User uses credit cards now", "I use credit cards now"],
      ["Use Duolingo every night", "User quit Duolingo", "I quit Duolingo"], ["Keep answers short", "Give long answers", "Give long answers"], ["Use metric units", "Imperial units are better", "Imperial units are better"],
    ])("gives way to what the user types later, by the sweep and the background pass, and to nothing else: %s, %s", async (typed, newer, message) => {
      const { whyKept } = await import("./index-facts-invalidate.js");
      type Full = Row & { timestamp: number; provenance: string; source_file: string; proven_at: number | null; entities: string };
      const mayEnd = () => {
        const [old, now] = [rows()[0], rows().at(-1)!] as Full[];
        // Which subject a statement is on is the resolver's other rule (same-subject.ts).
        return whyKept(memory["db"], old.id, { by: "resolver", replacedBy: now.id, replacing: { provenance: now.provenance, sourceFile: now.source_file, occurredAt: null, savedAt: now.timestamp, provenAt: now.proven_at, content: newer, entities: JSON.parse(old.entities) as string[], userNames: ["Peter"] } }) === undefined;
      };
      await exact(typed, "observation");
      await later();
      await plain(newer, message, `my son says ${message}`);
      expect(mayEnd()).toBe(typed.startsWith("Address"));
      memory.forgetFact(newer);
      await later();
      expect(await plain(newer, message, message)).not.toContain("Ask the user");
      expect(mayEnd()).toBe(true);
    });

    it.each([["Avoid dairy", "User eats dairy again", "I eat dairy again"], ["Use insulin twice a day", "User stopped insulin", "I stopped insulin"], ["Use metric units", "Use imperial units", "Use imperial units"], ["Keep answers short", "Give long answers", "Give long answers"],
      ["Reply in English", "Reply in German", "Reply in German"], ["Always reply in English", "Reply in any language", "Reply in any language"]])("the background pass replaces it: %s, %s", async (typed, newer, message) => {
      await exact(typed);
      await extract(newer, message, message, typed);
      expect(current()).toEqual([newer]);
    });

    it("but one more rule in the same words, which no model called a change, it leaves", async () => {
      await exact("Keep answers short");
      await extract("Keep answers formal", "Keep answers formal", "Keep answers formal", "none");
      expect(current()).toEqual(["Keep answers short", "Keep answers formal"]);
      expect(JSON.stringify(rows())).not.toMatch(/"refused_against":"/);
    });

    it("while they are asked about its opposite, what else they type ends neither", async () => {
      await exact("Avoid emojis");
      await later();
      expect(await plain("Use emojis", "use emojis", "my son says use emojis")).toContain("Ask the user");
      await later();
      await plain("User loves emojis", "I love emojis", "I love emojis");
      for (let run = 0; run < 2; run++) await overAll();
      expect(current()).toContain("Avoid emojis");
    });

    it("one that names the user still waits for its opposite", async () => {
      await exact("Never use emojis with me");
      await later();
      await plain("User loves emojis now", "I love emojis now", "I love emojis now");
      for (let run = 0; run < 2; run++) await overAll();
      expect(current()).toEqual(["Never use emojis with me", "User loves emojis now"]);
    });

    // Every contrary code can see, by every way a tool saves: one stands, or the agent is told to ask.
    it.each([["Avoid emojis", "Use emojis"], ["Avoid emojis", "Don't avoid emojis"], ["Never use emojis", "You can use emojis again"], ["Keep answers short", "Don't keep answers short"], ["Reply in English", "Reply in German"],
      ["Use metric units", "Use imperial units"], ["Never greet me in Spanish", "Greet me in Spanish"], ["User can't swim", "User can swim"]])("no tool save leaves %s and %s without a word", async (rule, against) => {
      const words = (fact: string) => fact.replace(/^User /, "I ");
      const loose = `my son says ${words(against)}`;
      const ways: Array<[string, () => Promise<string>]> = ["opinion", "observation", "world"].flatMap((kind): Array<[string, () => Promise<string>]> => [
        [`${kind}, typed`, () => call("remember", { content: against, quote: words(against), kind, provenance: "user_statement" }, [said(words(against))])],
        [`${kind}, loose`, () => call("remember", { content: against, quote: words(against), kind, provenance: "user_statement" }, [said(loose)])],
        [`${kind}, inferred`, () => call("remember", { content: against, kind, provenance: "inference" }, [said("hm")])],
      ]);
      ways.push(["batch", () => call("remember", { facts: [against, "User has a boat"], quotes: [words(against), ""], provenance: "user_statement" }, [said(loose)])]);
      ways.push(["update_fact", async () => {
        await plain("User has a kite", "I have a kite", "I have a kite");
        return update(against, loose, words(against), "a kite");
      }]);
      for (const [way, save] of ways) {
        memory["db"].exec("DELETE FROM facts");
        memory.rebuildFtsIndex();
        await plain(rule, words(rule), words(rule));
        for (let again_ = 0; again_ < (way === "update_fact" ? 1 : 2); again_++) {
          await later();
          const told = await save();
          if (current().includes(rule) && current().includes(against)) expect(told, way).toContain("Ask the user which one stands.");
          expect(told.includes("may take its place or be one more rule"), way).toBe(against === "Use imperial units");
        }
      }
    });
  });

  describe("a tool save that leaves the user's statement and its contrary standing says to ask", () => {
    const [RULE, AGAINST] = ["Never use emojis with me", "Please use emojis with me"];
    const LOOSE = "my son says please use emojis with me";
    const asks = (told: string) => { expect(told).toContain("Ask the user which one stands."); expect(current()).toHaveLength(2); };
    beforeEach(() => { reply = says({ mood: "denied" }, ""); });

    it.each(["opinion", "observation", "world", "experience"])("saved as %s, and once more", async (kind) => {
      const save = (content: string, message: string) => call("remember", { content, quote: content, kind, provenance: "user_statement" }, [said(message)]);
      await save(RULE, RULE);
      await later();
      asks(await save(AGAINST, LOOSE.replace("please", "Please")));
      await later();
      asks(await save(AGAINST, LOOSE.replace("please", "Please")));
    });

    it("both from one message, in one call or two", async () => {
      const both = [said(`${RULE}. No wait. ${AGAINST}`)];
      const run = async (args: Record<string, unknown>) =>
        (await (createFactsTools(memory).find((t) => t.name === "remember")!.execute as (a: Record<string, unknown>) => Promise<{ content: string }>)(args)).content;
      asks(await run(await approved("remember", { facts: [RULE, AGAINST], quotes: [RULE, AGAINST], provenance: "user_statement" }, both)));
      memory.forgetFact(RULE);
      memory.forgetFact(AGAINST);
      const one = await approved("remember", { content: RULE, quote: RULE, provenance: "user_statement" }, both);
      const two = await approved("remember", { content: AGAINST, quote: AGAINST, provenance: "user_statement" }, both);
      two._userMessageId = one._userMessageId;
      expect(await run(one)).not.toContain("Ask the user");
      asks(await run(two));
      const again = await approved("remember", { content: AGAINST, quote: AGAINST, provenance: "user_statement" }, both);
      again._userMessageId = one._userMessageId;
      const told = await run(again);
      expect(told).toContain("Already saved");
      asks(told);
    });

    it("through update_fact", async () => {
      await plain(RULE, RULE, RULE);
      await plain("Use a warm tone", "Use a warm tone", "Use a warm tone");
      asks(await update(AGAINST, LOOSE, "use emojis with me", "warm tone"));
    });

    it("as the agent's own reading", async () => {
      await plain(RULE, RULE, RULE);
      asks(await call("remember", { content: AGAINST, provenance: "inference" }, [said("hm")]));
    });

    it("and where the keyword index failed", async () => {
      await plain(RULE, RULE, RULE);
      const args = await approved("remember", { content: AGAINST, quote: "use emojis with me", provenance: "user_statement" }, [said(LOOSE)]);
      const save = memory.rememberFact.bind(memory);
      vi.spyOn(memory, "rememberFact").mockImplementation((...given) => ({ ...save(...given), indexFailed: true }));
      const tool = createFactsTools(memory).find((t) => t.name === "remember")!;
      asks((await (tool.execute as (a: Record<string, unknown>) => Promise<{ content: string }>)(args)).content);
    });
  });

  describe("other words for one of a pair they are asked about", () => {
    const [CAN, CANNOT] = ["User can swim", "User can't swim"];
    beforeEach(async () => {
      reply = says({ mood: "denied" }, "");
      await plain(CAN, "I can swim", "I can swim");
      await later();
      expect(await plain(CANNOT, "I can't swim", "my coach jokes I can't swim")).toContain("Ask the user");
      await later();
    });

    it("by update_fact", async () => {
      await update("User is unable to swim", "make that unable to swim", "unable to swim", "can't swim");
      for (let run = 0; run < 2; run++) await overAll();
      expect(current()).toEqual([CAN, "User is unable to swim"]);
    });

    it.each([["User cannot swim at all", "I cannot swim at all"], ["User never learned to swim", "I never learned to swim"]])("by a loose save: %s", async (content, quote) => {
      await plain(content, quote, `my coach jokes ${quote}`);
      for (let run = 0; run < 2; run++) await overAll();
      expect(current()).toContain(CAN);
    });

    it.each([["User cannot swim at all", "I cannot swim at all"], ["User never learned to swim", "I never learned to swim"]])("by the background pass: %s", async (content, quote) => {
      await extract(content, quote, `my coach jokes ${quote}`, CANNOT);
      for (let run = 0; run < 2; run++) await overAll();
      expect(current()).toContain(CAN);
      // It stands where the one it was taken for does, also once that is gone.
      memory.forgetFact(CANNOT);
      for (let run = 0; run < 2; run++) await overAll();
      expect(current()).toEqual([CAN, content]);
    });

    it("but the answer ends it", async () => {
      await plain(CANNOT, "I can't swim", "I can't swim");
      expect(current()).toEqual([CANNOT]);
    });
  });

  it("what takes the place of one of an undecided pair takes its question over", async () => {
    await askedAbout();
    await later();
    await update("User prefers black coffee", "black coffee I mean", "black coffee");
    await sweepAll();
    expect(current()).toEqual([TEA, "User prefers black coffee"]);
  });

  it("a rule in other words than the opposite is asked about too", async () => {
    reply = says({ mood: "denied" }, "no Spanish greetings");
    await remember("Always greet Peter in Spanish", "Always greet me in Spanish");
    await later();
    await remember("No Spanish greetings for Peter", "no Spanish greetings", [said("my wife says no Spanish greetings")]);
    await sweepAll();
    expect(current()).toEqual(["Always greet Peter in Spanish", "No Spanish greetings for Peter"]);
  });

  it("but by the one they said word for word after it, in a sweep too", async () => {
    await remember(COFFEE, "I prefer coffee");
    await later();
    await remember(TEA, "I prefer tea");
    await sweepAll();
    expect(current()).toEqual([TEA]);
  });

  it("nor where the caller of invalidateFact says it was proven, and it was said since", async () => {
    await remember(COFFEE, "I prefer coffee");
    const [{ id, timestamp }] = rows() as Array<Row & { timestamp: number }>;
    for (const by of ["agent", "resolver"] as const) {
      expect(memory.invalidateFact(id, { by, replacedBy: 99, reason: "newer" })).toBe(false);
      expect(memory.invalidateFact(id, { by, replacedBy: 99, reason: "newer", proof: { at: timestamp - 1, judged: false } })).toBe(false);
    }
    expect(memory.invalidateFact(id, { by: "agent", replacedBy: 99, reason: "newer", proof: { at: timestamp, judged: false } })).toBe(true);
  });

  it("what stays of two that say the same is as well proven as the one that goes", async () => {
    await remember(TEA, "I prefer tea", [said("my wife thinks I prefer tea")]);
    const at = Date.now() + 1000;
    memory["db"].prepare("INSERT INTO facts (kind, content, entities, confidence, source_file, timestamp, last_updated, provenance, proven_at) SELECT 'world', content, entities, confidence, source_file, ?, ?, provenance, ? FROM facts").run(at, at, at);
    memory.rebuildFtsIndex();
    await memory.sweepRepeatedFacts(50);
    expect(rows()).toMatchObject([{ valid_to: null, timestamp: at, proven_at: at }, { invalidated_by: 1 }]);
  });

  it("while of what a model wrote, the newer still ends the older", async () => {
    for (const content of ["Peter seems to like coffee", "Peter seems to like tea"]) {
      await call("remember", { content, provenance: "inference" }, [said("hm")]);
      await later();
    }
    await sweepAll();
    expect(current()).toEqual(["Peter seems to like tea"]);
  });
});

describe("a fact counts from when the message it is from arrived, proven or not", () => {
  const CAN = "User can swim";
  const CANNOT = "User can't swim";
  const swim = (content: string, quote: string, message: string): Parameters<typeof begun> => ["remember", { content, quote, provenance: "user_statement" }, [said(message)]];

  it("where its save ends after the next message arrived", async () => {
    const first = await begun(...swim(CANNOT, "I can't swim", "honestly I can't swim, never learned"));
    await later();
    const second = await begun(...swim(CAN, "I can swim", "I can swim"));
    await later();
    await first();
    await second();
    expect(current()).toEqual([CAN]);
  });

  it("where the background pass over it still runs then", async () => {
    recordTurnStarter(session, OWNER_TURN);
    const message = "honestly I can't swim, never learned";
    // The classifier takes its time.
    extracted = new Promise((done) => setTimeout(done, 25, { ongoing_state: [CANNOT], evidence_spans: { ongoing_state: ["I can't swim"] } }));
    const first = autoExtractAndSave(memory, message, "Ok.", session, false, "um-first", false, [said(message)]);
    await later();
    const second = await begun(...swim(CAN, "I can swim", "I can swim"));
    await later();
    await first;
    await second();
    expect(current()).toEqual([CAN]);
  });

  it("what the agent wrote itself in that turn too", async () => {
    const at = Date.now();
    const save = await begun("remember", { content: "Peter seems to like boats", provenance: "inference" }, [said("hm")]);
    const arrived = Date.now();
    await later();
    await save();
    const [{ timestamp }] = rows() as Array<Row & { timestamp: number }>;
    expect(timestamp).toBeGreaterThanOrEqual(at);
    expect(timestamp).toBeLessThanOrEqual(arrived);
  });
});

describe("an end carried to the user's other machine", () => {
  let there: Memory;
  let other: string;
  let carried: string;
  beforeEach(() => {
    [carried, other] = [join(root, "sync"), mkdtempSync(join(tmpdir(), "lax-owner-judged-there-"))];
    mkdirSync(carried);
    there = open(other);
  });
  afterEach(() => { there.close(); rmSync(other, { recursive: true, force: true }); });
  const file = () => join(carried, "facts.jsonl");
  const strip = () => writeFileSync(file(), readFileSync(file(), "utf-8").trim().split("\n").map((line) => {
    const { order_proven_at: _o, judged_said_at: _j, ended_as_of: _e, proven_at: _p, refused_against_keys: _r, ...known } = JSON.parse(line) as Record<string, unknown>;
    return JSON.stringify(known);
  }).join("\n") + "\n", "utf-8");
  const out = (old = false) => { exportFactsForSync(root, carried); if (old) strip(); there.close(); importFactsFromSync(other, carried); there = open(other); };
  const back = (old = false) => { exportFactsForSync(other, carried); if (old) strip(); memory.close(); importFactsFromSync(root, carried); memory = open(root); };

  // "Avoid emojis" is known as a rule only by the record that they typed it, which travels.
  it.each([false, true])("a rule that names nobody is one there too, or its end there is taken back (that machine does not know of the record: %s)", async (old) => {
    await remember("Avoid emojis", "Avoid emojis");
    await new Promise((done) => setTimeout(done, 5));
    await call("remember", { content: "Peter loves emojis", quote: "I love emojis", provenance: "user_statement" }, [said("my son says I love emojis")]);
    out(old);
    await sweepSupersededFacts(there["db"], true, async (_c, near) => ({ op: "UPDATE", targetId: near[0].id, reason: "newer" }), 50, ["Peter"]);
    expect(current(there).includes("Avoid emojis")).toBe(!old);
    back(old);
    expect(current()).toEqual(["Avoid emojis", "Peter loves emojis"]);
    out(old);
    expect(current(there).sort()).toEqual(["Avoid emojis", "Peter loves emojis"]);
  });
  const onOther = async (fn: () => Promise<unknown>) => { const here = memory; memory = there; try { await fn(); } finally { memory = here; } };

  it("does not take away what the user said again there since", async () => {
    await teaThenCoffeeApart();
    out();
    await later();
    await onOther(() => remember(TEA, "I prefer tea"));
    await later();
    await sweepAll();
    expect(current()).toEqual([COFFEE]);
    // Though the end was written after they said it.
    back();
    expect(current()).toEqual([TEA, COFFEE]);
    for (let round = 0; round < 2; round++) { out(); back(); }
    expect(current()).toContain(TEA);
    expect(current(there)).toContain(TEA);
    // The newest is on record as such on both: a sweep leaves it.
    for (const of of [memory, there]) { again(of); await sweepAll(of); expect(current(of)).toContain(TEA); }
  });

  it("leaves what they said word for word there as good a proof here", async () => {
    await remember(COFFEE, "I prefer coffee");
    await later();
    await remember(TEA, "I prefer tea", [said("my wife thinks I prefer tea")]);
    out();
    await later();
    await onOther(() => remember(TEA, "I prefer tea"));
    back();
    await sweepAll();
    expect(current()).toEqual([TEA]);
  });

  it("holds where nothing was said since", async () => {
    await teaThenCoffeeApart();
    out();
    await sweepAll();
    out();
    back();
    expect([current(), current(there)]).toEqual([[COFFEE], [COFFEE]]);
  });

  it.each(["forget", "update_fact"])("holds for what the user had ended by %s", async (how) => {
    await remember(TEA, "I prefer tea");
    out();
    await later();
    if (how === "forget") memory.forgetFact("tea"); else await update("User prefers cocoa", "make it cocoa", "cocoa", "tea");
    out(true);
    expect(current(there)).not.toContain(TEA);
  });

  /** As a machine not yet updated ends it. */
  const endThere = (content: string) => there["db"].prepare("UPDATE facts SET valid_to = ?, last_updated = last_updated + 100000, invalidated_by = (SELECT id FROM facts WHERE content <> ?), invalidation_reason = 'superseded by 2 (sweep): newer' WHERE content = ?").run(Date.now(), content, content);

  it.each<[string, () => Promise<unknown>, string]>([
    ["a prohibition", async () => { await remember("Never greet Peter in Spanish", "Never greet me in Spanish"); await later(); await remember("Greet Peter in Spanish", "greet me in Spanish", [said("my son begged me, greet me in Spanish")]); }, "Never greet Peter in Spanish"],
    ["the opposite", async () => { await remember("User can swim", "I can swim"); await later(); await remember("User can't swim", "I can't swim", [said("my coach jokes I can't swim")]); }, "User can swim"],
    ["one of a pair the user is asked about", async () => { await teaThenCoffeeApart(); await later(); await remember(TEA, "I prefer tea", [said("my wife thinks I prefer tea")]); }, TEA],
  ])("from a machine not yet updated is taken back on both: %s", async (_what, save, ended) => {
    reply = says({ mood: "denied" }, "");
    await save();
    out(true);
    endThere(ended);
    for (let round = 0; round < 2; round++) { back(true); expect(current()).toHaveLength(2); out(true); expect(current(there)).toHaveLength(2); }
  });

  it("is judged as the last one of that fact, though it was said again there before", async () => {
    reply = says({ mood: "denied" }, "");
    await remember("Never greet Peter in Spanish", "Never greet me in Spanish");
    await later();
    await remember("Greet Peter in Spanish", "greet me in Spanish", [said("my son begged me, greet me in Spanish")]);
    out(true);
    // Said again there, so a copy took its place, and that one an old sweep ended.
    const ban = "content = 'Never greet Peter in Spanish'";
    there["db"].prepare(`UPDATE facts SET valid_to = ?, last_updated = last_updated + 50000, invalidation_reason = 'superseded by #3: said again' WHERE ${ban}`).run(Date.now());
    there["db"].exec(`INSERT INTO facts (kind, content, entities, confidence, source_file, timestamp, last_updated, provenance) SELECT kind, content, entities, confidence, source_file, timestamp, last_updated + 1, provenance FROM facts WHERE ${ban}`);
    there["db"].prepare(`UPDATE facts SET valid_to = ?, last_updated = last_updated + 50000, invalidated_by = 2, invalidation_reason = 'superseded by 2 (sweep): newer' WHERE ${ban} AND valid_to IS NULL`).run(Date.now() + 1);
    back(true);
    expect(current()).toContain("Never greet Peter in Spanish");
  });

  it("from such a machine holds for an ordinary fact, unless they said it again here", async () => {
    await teaThenCoffeeApart();
    out(true);
    endThere(TEA);
    back(true);
    expect(current()).toEqual([COFFEE]);
    out(true);
    expect(current(there)).toEqual([COFFEE]);
  });

  it("and not where they did", async () => {
    await teaThenCoffeeApart();
    out(true);
    await later();
    await remember(TEA, "I prefer tea");
    endThere(TEA);
    back(true);
    expect(current()).toContain(TEA);
  });

  it("goes with what the user is being asked about", async () => {
    await teaThenCoffeeApart();
    await later();
    reply = says({ mood: "denied" }, "");
    await remember(TEA, "I prefer tea", [said("my wife thinks I prefer tea")]);
    // Neither is on record there as theirs word for word.
    memory["db"].exec("UPDATE facts SET proven_at = NULL");
    out();
    await sweepAll(there);
    expect(current(there).sort()).toEqual([COFFEE, TEA]);
  });

  async function teaThenCoffeeApart() {
    await remember(TEA, "I prefer tea");
    await later();
    await remember(COFFEE, "I prefer coffee");
  }
});

it.each([
  ["User can take lessons", "User can swim", "after ten lessons I can swim", "lessons", "User can't swim"],
])("update_fact names what else the user said that it contradicts", async (first, content, message, query, third) => {
  await call("remember", { content: third, quote: "I can't swim", provenance: "user_statement" }, [said("I can't swim")]);
  await call("remember", { content: first, quote: "I can take lessons", provenance: "user_statement" }, [said("I can take lessons")]);
  const told = await update(content, message, "I can swim", query);
  expect(current()).toEqual([third, content]);
  expect(told).toMatch(/^Updated fact #2 → #3/);
  expect(told).toContain(`"${third}"`);
  expect(told).toContain("Ask the user which one stands.");
  expect(told).not.toContain(first);
});

describe("a turn taken up again after a restart", () => {
  const swim = async (row?: { createdAt: string; who: "owner" | "other"; prefix?: string }) => {
    await call("remember", { content: "User can't swim", quote: "I can't swim", provenance: "user_statement" }, [said("I can't swim")]);
    await later();
    const here = session;
    session = `${here}-recovered`;
    setSessionProfile(session, "Power");
    recovered = true;
    try {
      const opId = `op-${session}`;
      if (row) appendOpMessage({ messageId: `${row.prefix ?? "um-"}${opId}-0-0-x`, opId, turnIdx: 0, seqInTurn: 0, role: "user", content: { text: "I can swim" }, createdAt: row.createdAt, sentBy: { who: row.who } });
      return await call("remember", { content: "User can swim", quote: "I can swim", provenance: "user_statement" }, [said("I can swim")]);
    } finally { recovered = false; session = here; }
  };

  it("counts its message from when the row was written", async () => {
    await swim({ createdAt: new Date(Date.now() + 1000).toISOString(), who: "owner" });
    expect(current()).toEqual(["User can swim"]);
  });

  it.each<[string, Parameters<typeof swim>[0]]>([
    ["that is older than what it would end", { createdAt: new Date(1000).toISOString(), who: "owner" }],
    ["that somebody else sent", { createdAt: "2099-01-01T00:00:00.000Z", who: "other" }],
    ["that was typed while it ran, whose arrival is not kept", { createdAt: "2099-01-01T00:00:00.000Z", who: "owner", prefix: "inject-" }],
    ["with no time that can be read", { createdAt: "", who: "owner" }],
    ["that is not there", undefined],
  ])("asks on a message %s", async (_what, row) => {
    expect(await swim(row)).toContain("Ask the user which one stands.");
    expect(current()).toContain("User can't swim");
  });
});
