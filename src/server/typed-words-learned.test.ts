/**
 * Whose words a chat turn teaches memory, from the sender to the store.
 *
 * The app sends chats messages of its own (a background task ended, another
 * chat handed work over), and a message typed while a turn ran can wait beside
 * one of them. Only what the user typed is saved as the user's words.
 *
 * The senders, the inject queue and router, the turn lock, the chat handler,
 * the turn runner, the memory manager, its write gate and the store are the
 * real ones. The model's replies are scripted: the extraction pass finds the
 * fact in the task and the one in the typed words wherever it is shown them,
 * so which are saved depends on what the app gave it as the user's.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { WebSocket } from "ws";
import type { ServerContext } from "../server-context.js";
import type { Session } from "../types.js";

const { asked, replies, told, turn } = vi.hoisted(() => ({
  asked: [] as Array<{ category: string; prompt: string }>,
  replies: {} as Record<string, unknown>,
  /** The words each fact rests on, and the fact. */
  told: [["I am allergic to peanuts", "User is allergic to peanuts"], ["I am moving to Denver", "User is moving to Denver"]],
  turn: { seq: 0, reply: "", rows: new Map<string, unknown[]>(), messages: [] as string[] },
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
const { handleInject } = await import("../chat-ws/inject-router.js");
const { attachMessageRouter } = await import("../chat-ws/message-router.js");
const { sendAppMessageWhenIdle } = await import("../chat-ws/app-message.js");
const { _resetInjectQueues } = await import("../agent-loop/inject-queue.js");
const { getTurnRegistry, hasActiveTurn, releaseTurn } = await import("../session/turn-lock.js");
const { ownerLastSpokeAt } = await import("../session/turn-starter.js");
const { deliverAssignedTask } = await import("../session/assigned-turn.js");
const { runLinkedChat } = await import("../session/linked-chat.js");
const { opReportMessage } = await import("../ops/op-report-wake.js");
const { inboxStore } = await import("../inbox/index.js");
const { replyFromInbox } = await import("../routes/inbox.js");

const TYPED = "I am allergic to peanuts, so keep that in mind";
const TYPED_FACT = told[0][1];
const TASK = "I am moving to Denver, so list the movers who can do it";
/** What the page sends for a click. The words the scripted extraction knows stand
 *  in it, so it is found wherever the app gives the message as the user's. */
const PAGE_WORDS = "I saved DENVER_KEY in the secrets vault. Go ahead. I am moving to Denver";
const PROFILE_LINE = "User needs every food suggestion to be peanut free.";

let seq = 0;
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
  turn.messages.length = 0;
  turn.reply = "Noted. I will be done with it by 5pm today.";
  replies["end-of-turn-write"] = { write: true, action: "append", section_heading: null, content: PROFILE_LINE };
  replies["plan-extract"] = { plans: [] };
  boostNudgePriority(chat, "explicit-remember");
  ctx = makeCtx();
  wireWsChat({ chatWs: ctx.chatWs as Parameters<typeof wireWsChat>[0]["chatWs"], buildCtx: () => ctx });
});

afterEach(() => {
  _resetInjectQueues();
  resetSession(chat);
  memory.close();
  rmSync(dir, { recursive: true, force: true });
});

/** Wait for the turns to be saved, and for the passes they start behind them. */
async function settled(turns = 1): Promise<void> {
  // Every saved turn's exchange is read for plans, whoever wrote the message.
  await vi.waitFor(() => expect(categories().filter((c) => c === "plan-extract")).toHaveLength(turns), { timeout: 10_000 });
  await vi.waitFor(() => expect(hasActiveTurn(chat)).toBe(false), { timeout: 10_000 });
  await drainPendingExtractions(10_000);
  expect(turn.messages).toHaveLength(turns);
}

/** Queue messages while a turn holds the chat, then end it undrained. */
function leftOver(...send: Array<() => void>): void {
  expect(getTurnRegistry().acquireTurn(chat, new AbortController(), "saving")).toBe(true);
  for (const one of send) one();
  releaseTurn(chat);
}

const typed = () => handleInject(chat, TYPED);
const assigned = () => { deliverAssignedTask({ originId: `${chat}-lead`, originName: "Lead", targetId: chat, targetName: "Worker", repoKey: "repo", task: TASK }); };

/** A frame the page sends, through the real router. */
async function frame(fields: Record<string, unknown>): Promise<void> {
  let receive!: (data: Buffer) => unknown;
  const ws = { readyState: 1, send: () => {}, on: (event: string, cb: typeof receive) => { if (event === "message") receive = cb; } };
  attachMessageRouter({ ws: ws as unknown as WebSocket, subscriptions: new Set() });
  await receive(Buffer.from(JSON.stringify({ sessionId: chat, ...fields })));
}
const clicked = (type: "chat" | "inject") => frame({ type, message: PAGE_WORDS, composedByApp: true });

const categories = () => asked.map((a) => a.category);
const promptOf = (category: string) => asked.find((a) => a.category === category)?.prompt ?? "";
const facts = () => memory.recallByKind("observation", 20).map((f) => f.content);
const dailyLog = () => (existsSync(memory.getDailyLogPath()) ? readFileSync(memory.getDailyLogPath(), "utf-8") : "");
const profile = () => readFileSync(join(dir, "memory", "USER.md"), "utf-8");

function expectTypedLearned(turns = 1): void {
  expect(facts()).toEqual([TYPED_FACT]);
  expect(dailyLog()).toContain(`User: ${TYPED}`);
  expect(profile()).toContain(PROFILE_LINE);
  expect([...categories()].sort()).toEqual(["end-of-turn-write", "identity-extract", ...Array<string>(turns).fill("plan-extract")]);
}

function expectNothingLearned(): void {
  expect(facts()).toEqual([]);
  expect(dailyLog()).not.toContain("User:");
  expect(profile()).toBe("- Name: Sam\n");
  expect(categories()).toEqual(["plan-extract"]);
  // The profile pass did not run, so what asked for it still waits for a turn of the user's.
  expect(hasCurateSignal(chat)).toBe(true);
}

describe("a message the app sent, alone", () => {
  it.each<[string, () => void]>([
    ["a background task's report", () => { sendAppMessageWhenIdle(chat, () => opReportMessage([{ opId: "op_1", task: TASK, status: "failed" }])); }],
    ["a task another chat handed over", assigned],
    ["the first message of a chat started from another", () => { void runLinkedChat(ctx, { originId: `${chat}-from`, originTitle: "Movers", sessionId: chat, title: "Movers", brief: TASK }); }],
  ])("teaches nothing as the user's words: %s", async (_name, send) => {
    send();
    await settled();
    expect(turn.messages[0]).toContain("I am moving to Denver");
    expectNothingLearned();
  });
});

describe("a message the user typed", () => {
  it.each<[string, () => void]>([
    ["alone", typed],
    ["left over when a turn ended", () => leftOver(typed)],
  ])("is learned from: %s", async (_name, send) => {
    send();
    await settled();
    expect(turn.messages).toEqual([TYPED]);
    expectTypedLearned();
  });

  it("is learned from when it answers an inbox item", async () => {
    const { item } = inboxStore().post({ kind: "job", title: "Dinner ideas are ready", body: "ok", needsYou: false });
    const reply = await replyFromInbox(ctx, item.id, TYPED);
    if (!reply.ok) throw new Error(reply.refused);
    resetSession(chat);
    chat = reply.sessionId;
    boostNudgePriority(chat, "explicit-remember");
    await settled();
    expect(turn.messages).toEqual([TYPED]);
    expectTypedLearned();
    // To the gates the turn is the app's, as it was.
    expect(ownerLastSpokeAt(chat)).toBe(0);
  });

  it("quoting the app's own opening line is still the user's", async () => {
    const quoted = `(You wrote "not typed by the user", why?) ${TYPED}`;
    handleInject(chat, quoted);
    await settled();
    expect(facts()).toEqual([TYPED_FACT]);
    expect(dailyLog()).toContain(`User: ${quoted}`);
  });
});

describe("a message the page wrote, sent by the user's click", () => {
  it.each<[string, () => void]>([
    ["a chat frame", () => { void clicked("chat"); }],
    ["an inject frame with nothing running", () => { void clicked("inject"); }],
    ["an inject left over when a turn ended", () => leftOver(() => { void clicked("inject"); })],
    ["a chat frame left over when a turn ended", () => leftOver(() => { void clicked("chat"); })],
  ])("teaches nothing as the user's words: %s", async (_name, send) => {
    send();
    await settled();
    expect(turn.messages).toEqual([PAGE_WORDS]);
    expectNothingLearned();
  });

  it("is still the user speaking to the gates", async () => {
    const before = Date.now();
    await clicked("chat");
    await settled();
    expect(ownerLastSpokeAt(chat)).toBeGreaterThanOrEqual(before);
  });

  it("left over beside a typed one, is a turn of its own and only the typed one teaches", async () => {
    leftOver(() => { void clicked("inject"); }, typed);
    await settled(2);
    expect(turn.messages).toEqual([PAGE_WORDS, TYPED]);
    expectTypedLearned(2);
    expect(dailyLog()).not.toContain("Denver");
  });

  it("a frame that does not say so is learned from, as one the user typed", async () => {
    await frame({ type: "chat", message: TYPED });
    await settled();
    expect(turn.messages).toEqual([TYPED]);
    expectTypedLearned();
    expect(ownerLastSpokeAt(chat)).toBeGreaterThan(0);
  });
});

describe("a typed message left over beside a task another chat handed over", () => {
  it.each<[string, Array<() => void>]>([
    ["the task first", [assigned, typed]],
    ["the typed message first", [typed, assigned]],
  ])("alone teaches: %s", async (_name, sends) => {
    leftOver(...sends);
    await settled(2);
    const [task, own] = sends[0] === typed ? [...turn.messages].reverse() : turn.messages;
    expect(task).toContain(TASK);
    expect(task).not.toContain(TYPED);
    expect(own).toBe(TYPED);
    expectTypedLearned(2);
    expect(dailyLog()).not.toContain("Denver");
    for (const pass of ["identity-extract", "end-of-turn-write"]) {
      expect(promptOf(pass)).toContain(TYPED);
      expect(promptOf(pass)).not.toContain("Denver");
    }
    // The typed one is a turn of the owner's, to the gates too.
    expect(ownerLastSpokeAt(chat)).toBeGreaterThan(0);
    // Plans are read from every exchange.
    expect(asked.filter((a) => a.category === "plan-extract" && a.prompt.includes("Denver"))).not.toHaveLength(0);
  });
});
