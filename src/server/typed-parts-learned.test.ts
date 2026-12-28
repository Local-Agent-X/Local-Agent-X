/**
 * A message that holds text the page wrote beside what the owner typed: only
 * the typed pieces its frame names are the owner's words, to what memory learns
 * from the turn and to the quote a memory save gives.
 *
 * The router, the inject queue, the chat route, the chat handler, the turn lock
 * and starter, the approval phase, the memory manager and the store are the real
 * ones; the model's replies are scripted. The extraction pass finds a fact in
 * the preview error and one in the typed words wherever it is shown them, so
 * which are saved depends on what the app gave it as the user's.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { PassThrough } from "node:stream";
import type { IncomingMessage, ServerResponse } from "node:http";
import type { WebSocket } from "ws";
import type { ServerContext } from "../server-context.js";
import type { ToolCallContext } from "../tool-execution/context.js";
import type { ServerEvent, Session } from "../types.js";

const { asked, replies, told, turn } = vi.hoisted(() => ({
  asked: [] as Array<{ category: string; prompt: string }>,
  replies: {} as Record<string, unknown>,
  /** The words each fact rests on, and the fact. */
  told: [["I am allergic to peanuts", "User is allergic to peanuts"], ["I am moving to Denver", "User is moving to Denver"]],
  turn: { seq: 0, reply: "", rows: new Map<string, unknown[]>(), messages: [] as string[], during: null as null | ((opId: string, message: string) => Promise<void>) },
}));
vi.mock("../classifiers/schema-output.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../classifiers/schema-output.js")>();
  return {
    ...actual,
    classifySchema: (opts: Parameters<typeof actual.classifySchema>[0]) => actual.classifySchema({
      ...opts,
      _llm: async (_system, prompt) => {
        asked.push({ category: opts.category, prompt });
        if (opts.category !== "identity-extract") return JSON.stringify(replies[opts.category] ?? null);
        const found = told.filter(([span]) => prompt.includes(span));
        return JSON.stringify({ ongoing_state: found.map(([, fact]) => fact), evidence_spans: { ongoing_state: found.map(([span]) => span) } });
      },
    }),
  };
});
vi.mock("../providers/resolve-provider-context.js", async (importOriginal) => ({
  ...await importOriginal<typeof import("../providers/resolve-provider-context.js")>(),
  resolveProviderContext: async () => ({ provider: "openai", model: "test-model", apiKey: "sk-test" }),
}));
// What the turn is prepared with and where it is routed play no part here.
vi.mock("../routes/chat/run-chat-turn/prepare-and-route.js", () => ({
  preparePerTurnRequest: async () => ({ apiKey: "k", provider: "openai", model: "test-model", tools: [], cleanHistory: [], images: [] }),
  emitContextStatus: async () => {},
  filterToolsForSession: (t: unknown) => t,
  applyDiscussPrefix: async (m: string) => m,
}));
vi.mock("../routing/index.js", () => ({ routeMessage: async () => ({ destination: "agent" }) }));
vi.mock("../routes/chat/system-prompt-augmentations.js", () => ({ augmentSystemPrompt: async () => {} }));
vi.mock("../session/chat-title.js", async (importOriginal) => ({
  ...await importOriginal<typeof import("../session/chat-title.js")>(),
  nameChatAtFirstMessage: () => {}, nameChatAfterReply: async () => {},
}));
// The model's turn: one reply, committed as the op's rows.
vi.mock("../canonical-loop/index.js", async (importOriginal) => ({
  ...await importOriginal<typeof import("../canonical-loop/index.js")>(),
  readOpMessages: (opId: string) => turn.rows.get(opId) ?? [],
  async *runChatViaCanonical({ message }: { message: string }) {
    const opId = `op_typed_words_${turn.seq++}`;
    const row = (messageId: string, role: string, text: string) => ({ messageId, opId, turnIdx: 0, seqInTurn: 0, role, content: { text }, createdAt: new Date().toISOString() });
    turn.messages.push(message);
    turn.rows.set(opId, [row(`${opId}-u`, "user", message), row(`${opId}-a`, "assistant", turn.reply)]);
    yield { type: "chat_op_started", opId };
    await turn.during?.(opId, message);
    yield { type: "stream", delta: turn.reply };
    yield { type: "done" };
  },
}));
// Started with the chat handler, and not part of a chat turn.
vi.mock("../phone-push/index.js", async (importOriginal) => ({ ...await importOriginal<typeof import("../phone-push/index.js")>(), startPhonePush: () => {} }));
vi.mock("../calendar/connectors/store.js", async (importOriginal) => ({ ...await importOriginal<typeof import("../calendar/connectors/store.js")>(), startCalendarConnectors: () => {} }));
vi.mock("../memory/inbox-recall.js", async (importOriginal) => ({ ...await importOriginal<typeof import("../memory/inbox-recall.js")>(), startInboxRecall: () => {} }));

const { MemoryIndex } = await import("../memory/index.js");
const { MemoryManager } = await import("../memory/manager.js");
const { boostNudgePriority, hasCurateSignal, resetSession } = await import("../memory/curate-nudge.js");
const { drainPendingExtractions } = await import("../memory/extraction-coalescer.js");
const { wireWsChat } = await import("./lifecycle.js");
const { setChatHandler } = await import("../chat-ws/chat-handler.js");
const { attachMessageRouter } = await import("../chat-ws/message-router.js");
const { _resetInjectQueues } = await import("../agent-loop/inject-queue.js");
const { getTurnRegistry, hasActiveTurn, releaseTurn } = await import("../session/turn-lock.js");
const { handleChatRoutes } = await import("../routes/chat.js");
const { getApprovalManager } = await import("../approval-manager.js");
const { setAriRequired } = await import("../ari-kernel/state.js");
const { describeMemoryPromotionRequest, promotionContextFromToolArgs } = await import("../memory/promotion-gate.js");
const { requireApprovalPhase } = await import("../tool-execution/require-approval.js");

const TYPED = "I am allergic to peanuts, so keep that in mind";
const TYPED_FACT = told[0][1];
const ERROR = "I am moving to Denver is not defined";
/** What the App IDE sends: its instructions and the preview's errors, then the typed text. */
const MESSAGE = `IMPORTANT: You are in IDE mode editing an app. [Runtime errors observed in the preview since your last turn:]\n- [Error] ${ERROR} at app.js:3\n\n[User message:] ${TYPED}`;
const PROFILE_LINE = "User needs every food suggestion to be peanut free.";

let seq = 0;
/** What the gate recorded of each quote, asked while the turn ran. */
let found: Record<string, string>;
/** The quotes to ask about, when not the usual ones. */
let quotes: string[] | null;
let chat: string;
let dir: string;
let memory: InstanceType<typeof MemoryIndex>;
let sessions: Map<string, Session>;
let ctx: ServerContext;

function makeCtx(): ServerContext {
  const load = (id: string) => sessions.get(id) ?? null;
  return {
    dataDir: dir, memoryIndex: memory, memoryManager: new MemoryManager(memory), agentSync: { onChatEnd: () => {} },
    sessionStore: { load }, flushSession: async () => {},
    getOrCreateSession: (id: string) => {
      const session = load(id) ?? { id, title: "", messages: [], createdAt: 1, updatedAt: 1 } as unknown as Session;
      sessions.set(id, session);
      return session;
    },
    saveSession: async (session: Session) => { sessions.set(session.id, session); },
    broadcastAll: () => 0, setActiveOnEvent: () => {}, setActiveRuntime: () => {}, setActiveBrowserSessionId: () => {},
    chatWs: {
      onChat: setChatHandler, emit: () => {}, failChat: () => {}, failChatIfCurrent: () => true,
      startChat: () => ({ abort: new AbortController(), onEvent: () => {} }),
    },
  } as unknown as ServerContext;
}

beforeEach(() => {
  chat = `chat-typed-words-${seq++}`;
  dir = mkdtempSync(join(tmpdir(), "lax-typed-words-"));
  mkdirSync(join(dir, "memory", "bank", "entities"), { recursive: true });
  writeFileSync(join(dir, "memory", "USER.md"), "- Name: Sam\n", "utf-8");
  memory = new MemoryIndex(dir, { minScore: -1 });
  sessions = new Map();
  asked.length = 0;
  found = {};
  quotes = null;
  setAriRequired(false);
  turn.during = quoteInTurn;
  turn.messages.length = 0;
  turn.reply = "Noted. I will be done with it by 5pm today.";
  replies["end-of-turn-write"] = { write: true, action: "append", section_heading: null, content: PROFILE_LINE };
  replies["plan-extract"] = { plans: [] };
  boostNudgePriority(chat, "explicit-remember");
  ctx = makeCtx();
  wireWsChat({ chatWs: ctx.chatWs as Parameters<typeof wireWsChat>[0]["chatWs"], buildCtx: () => ctx });
});

afterEach(() => {
  setAriRequired(true);
  getApprovalManager().clearSession(chat);
  _resetInjectQueues();
  resetSession(chat);
  memory.close();
  rmSync(dir, { recursive: true, force: true });
});

/** Wait for the one turn to be saved, and for the passes it starts behind it. */
async function settled(): Promise<void> {
  // Every saved turn's exchange is read for plans, whoever wrote the message.
  await vi.waitFor(() => expect(categories()).toContain("plan-extract"), { timeout: 10_000 });
  await vi.waitFor(() => expect(hasActiveTurn(chat)).toBe(false), { timeout: 10_000 });
  await drainPendingExtractions(10_000);
  expect(turn.messages).toHaveLength(1);
}

/** The agent saves a fact resting on each quote, through the real approval phase. */
async function quoteInTurn(opId: string, message: string): Promise<void> {
  for (const quote of quotes ?? [ERROR, TYPED, `[User message:] ${TYPED}`]) {
    const args = { content: "User said something", quote };
    const ctx = {
      tc: { id: "tc-1", name: "remember", arguments: JSON.stringify(args) }, sessionId: chat, operationId: opId, callContext: "local",
      args: { ...args }, priorMessages: [{ role: "user", content: message }],
      onEvent: (e: ServerEvent) => { if (e.type === "approval_requested") getApprovalManager().resolveApproval(e.approvalId, true); },
      approvalContext: "", riskLevel: "low", allowed: true, msgs: [],
    } as unknown as ToolCallContext;
    expect((await requireApprovalPhase(ctx)).kind).toBe("continue");
    found[quote] = promotionContextFromToolArgs(ctx.args, describeMemoryPromotionRequest("remember", args, chat)!).quotes![0].found;
  }
}

/** Queue messages while a turn holds the chat, then end it undrained. */
function leftOver(send: () => void): void {
  expect(getTurnRegistry().acquireTurn(chat, new AbortController(), "saving")).toBe(true);
  send();
  releaseTurn(chat);
}

/** A frame the page sends, through the real router. */
async function frame(fields: Record<string, unknown>): Promise<void> {
  let receive!: (data: Buffer) => unknown;
  const ws = { readyState: 1, send: () => {}, on: (event: string, cb: typeof receive) => { if (event === "message") receive = cb; } };
  attachMessageRouter({ ws: ws as unknown as WebSocket, subscriptions: new Set() });
  await receive(Buffer.from(JSON.stringify({ sessionId: chat, ...fields })));
}
const categories = () => asked.map((a) => a.category);
const promptOf = (category: string) => asked.find((a) => a.category === category)?.prompt ?? "";
const facts = () => memory.recallByKind("observation", 20).map((f) => f.content);
const dailyLog = () => (existsSync(memory.getDailyLogPath()) ? readFileSync(memory.getDailyLogPath(), "utf-8") : "");
const profile = () => readFileSync(join(dir, "memory", "USER.md"), "utf-8");

function expectTypedLearned(): void {
  expect(facts()).toEqual([TYPED_FACT]);
  expect(dailyLog()).toContain(`User: ${TYPED}`);
  expect(profile()).toContain(PROFILE_LINE);
  expect([...categories()].sort()).toEqual(["end-of-turn-write", "identity-extract", "plan-extract"]);
}

function expectNothingLearned(): void {
  expect(facts()).toEqual([]);
  expect(dailyLog()).not.toContain("User:");
  expect(profile()).toBe("- Name: Sam\n");
  expect(categories()).toEqual(["plan-extract"]);
  // The profile pass did not run, so what asked for it still waits for a turn of the user's.
  expect(hasCurateSignal(chat)).toBe(true);
}

/** The same message over HTTP, through the real route. */
async function post(fields: Record<string, unknown>): Promise<void> {
  const req = Object.assign(new PassThrough(), { method: "POST", headers: {}, socket: {} });
  req.end(JSON.stringify({ sessionId: chat, ...fields }));
  const res = Object.assign(new PassThrough(), { writeHead: () => res, setHeader: () => res, flushHeaders: () => {}, headersSent: false }) as unknown as ServerResponse;
  (res as unknown as PassThrough).resume();
  await handleChatRoutes("POST", new URL("http://127.0.0.1/api/chat"), req as unknown as IncomingMessage, res, ctx, "operator");
}

type Send = (fields: Record<string, unknown>) => void;
const doors: Array<[string, Send]> = [
  ["a chat frame", (f) => { void frame({ type: "chat", ...f }); }],
  ["an inject frame with nothing running", (f) => { void frame({ type: "inject", ...f }); }],
  ["an inject left over when a turn ended", (f) => leftOver(() => { void frame({ type: "inject", ...f }); })],
  ["a chat frame left over when a turn ended", (f) => leftOver(() => { void frame({ type: "chat", ...f }); })],
  ["the chat route", (f) => { void post(f); }],
];

describe.each(doors)("a message the page wrote around what was typed: %s", (_name, send) => {
  it("only the typed piece is the user's words, to memory and to a quote", async () => {
    send({ message: MESSAGE, typedParts: [TYPED] });
    await settled();
    expect(turn.messages).toEqual([MESSAGE]);
    expect(found).toEqual({ [ERROR]: "no", [TYPED]: "turn", [`[User message:] ${TYPED}`]: "no" });
    expectTypedLearned();
    expect(dailyLog()).not.toContain("Denver");
  });

  it.each<[string, unknown]>([
    ["nothing typed", []],
    ["a piece that is not in the message", ["I am allergic to peanuts and to cats"]],
    ["one real piece and one that is not there", [TYPED, "and cats"]],
    ["not a list", TYPED],
  ])("teaches nothing and backs no quote: %s", async (_what, typedParts) => {
    send({ message: MESSAGE, typedParts });
    await settled();
    expect(turn.messages).toEqual([MESSAGE]);
    expect(Object.values(found)).toEqual(["no", "no", "no"]);
    expectNothingLearned();
  });

  it("without the field the whole message is typed, as before", async () => {
    send({ message: MESSAGE });
    await settled();
    expect(Object.values(found)).toEqual(["turn", "turn", "turn"]);
    expect(facts().sort()).toEqual(told.map(([, fact]) => fact).sort());
    expect(dailyLog()).toContain("User: IMPORTANT: You are in IDE mode");
  });

  it.each<[string, string, string]>([
    ["outside content", `see <<<EXTERNAL_UNTRUSTED_CONTENT id="a">>>${TYPED}<<<END_EXTERNAL_UNTRUSTED_CONTENT id="a">>>`, "no"],
    ["a system reminder", `hello <system-reminder>\n${TYPED}\n</system-reminder>`, "turn"],
    ["a sanitized mark", `[MARKER_SANITIZED] ${TYPED} [MARKER_SANITIZED]`, "turn"],
  ])("a piece inside %s teaches nothing, as the whole message does", async (_what, message, quoted) => {
    send({ message, typedParts: [TYPED] });
    await settled();
    // The gates have a rule of their own, the same with a claim and without.
    expect(found[TYPED]).toBe(quoted);
    expectNothingLearned();
  });

  it("a typed sentence that quotes a harness mark is learned, as it is when sent alone", async () => {
    const said = `what is [tool result] here? ${TYPED}`;
    send({ message: `Attached files:\n- a.txt (3 bytes)\n\n${said}`, typedParts: [said] });
    await settled();
    expect(found[TYPED]).toBe("no");
    expect(facts()).toEqual([TYPED_FACT]);
    expect(dailyLog()).not.toContain("Attached files");
  });

  it("a file named like a paste tag does not hide what was typed", async () => {
    send({ message: `Attached files:\n- <pasted_content>.txt (3 bytes)\n\n${TYPED}`, typedParts: [TYPED] });
    await settled();
    expect(found[TYPED]).toBe("turn");
    expectTypedLearned();
  });

  it("no quote spans the page's text between two pieces", async () => {
    quotes = ["I am allergic to peanuts", "I am allergic", "to peanuts"];
    send({ message: "I am allergic\n- [Error] x\nto peanuts", typedParts: ["I am allergic", "to peanuts"] });
    await settled();
    expect(found).toEqual({ "I am allergic to peanuts": "no", "I am allergic": "turn", "to peanuts": "turn" });
    expect(dailyLog()).toContain("I am allergic");
  });
});
