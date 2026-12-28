/**
 * Who wrote each message of a chat turn, on its saved row and to the gates while
 * the turn runs: the message that opened it, and those that join it, typed, sent
 * with a button or handed over by another chat.
 *
 * The router, the inject queue, the chat handler, the turn runner, the canonical
 * loop, the turn lock and the session store are the real ones. The model is scripted.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { WebSocket } from "ws";
import type { Adapter } from "../../../canonical-loop/public/build-adapters.js";
import type { ServerContext } from "../../../server-context.js";
import type { Session } from "../../../types.js";

const { steps, profilePasses } = vi.hoisted(() => ({
  steps: [] as Array<(opId: string) => void>,
  profilePasses: [] as string[],
}));
vi.mock("../../../canonical-loop/chat-runner/register-adapter.js", () => ({
  registerAdapterForChat: async (opId: string) => {
    const { registerAdapterForOp } = await import("../../../canonical-loop/public/delegated-runtime.js");
    let step = 0;
    const adapter: Adapter = {
      name: "scripted", version: "1",
      runTurn: async (_input, report) => {
        steps.shift()?.(opId);
        report({ kind: "stream_chunk", body: { delta: "Noted, that is done." } });
        report({ kind: "message_finalized", message: { messageId: `${opId}-reply-${step++}`, role: "assistant", content: { text: "Noted, that is done." } } });
        return { providerState: { adapterName: "scripted", adapterVersion: "1", providerPayload: {} }, terminalReason: "done" };
      },
      abort: async () => {},
    };
    registerAdapterForOp(opId, () => adapter);
  },
}));
vi.mock("../../../classifiers/schema-output.js", async (importOriginal) => ({
  ...await importOriginal<typeof import("../../../classifiers/schema-output.js")>(),
  classifySchema: async () => null,
}));
vi.mock("../../../memory/extraction-coalescer.js", async (importOriginal) => ({
  ...await importOriginal<typeof import("../../../memory/extraction-coalescer.js")>(),
  requestEndOfTurnExtraction: ({ userMessage }: { userMessage: string }) => { profilePasses.push(userMessage); },
}));
// What the turn is prepared with and where it is routed play no part here.
vi.mock("./prepare-and-route.js", async () => {
  const { createPromptTelemetry } = await import("../../../prompt-telemetry.js");
  const model = { provider: "openai", model: "test-model" };
  return {
    preparePerTurnRequest: async () => ({
      ...model, apiKey: "k", systemPrompt: "", renderedPromptSections: [], tools: [], cleanHistory: [], images: [],
      temperature: 0, maxIterations: 5, reasoningEffort: "medium", localModelCapabilityProfile: null,
      promptTelemetry: createPromptTelemetry({ ...model, profile: "full", prompt: "", tools: [], allToolCount: 0, historyMessageCount: 0, sections: [] }),
    }),
    emitContextStatus: async () => {},
    filterToolsForSession: (t: unknown) => t,
    applyDiscussPrefix: async (m: string) => m,
  };
});
vi.mock("../../../routing/index.js", () => ({ routeMessage: async () => ({ destination: "agent" }) }));
vi.mock("../system-prompt-augmentations.js", () => ({ augmentSystemPrompt: async () => {} }));
vi.mock("../../../session/chat-title.js", async (importOriginal) => ({
  ...await importOriginal<typeof import("../../../session/chat-title.js")>(),
  nameChatAtFirstMessage: () => {}, nameChatAfterReply: async () => {},
}));
// Started with the chat handler, and not part of a chat turn.
vi.mock("../../../phone-push/index.js", async (importOriginal) => ({ ...await importOriginal<typeof import("../../../phone-push/index.js")>(), startPhonePush: () => {} }));
vi.mock("../../../calendar/connectors/store.js", async (importOriginal) => ({ ...await importOriginal<typeof import("../../../calendar/connectors/store.js")>(), startCalendarConnectors: () => {} }));
vi.mock("../../../memory/inbox-recall.js", async (importOriginal) => ({ ...await importOriginal<typeof import("../../../memory/inbox-recall.js")>(), startInboxRecall: () => {} }));

const { MemoryIndex } = await import("../../../memory/index.js");
const { MemoryManager } = await import("../../../memory/manager.js");
const { wireWsChat } = await import("../../../server/lifecycle.js");
const { getChatHandler, setChatHandler } = await import("../../../chat-ws/chat-handler.js");
const { handleInject } = await import("../../../chat-ws/inject-router.js");
const { attachMessageRouter } = await import("../../../chat-ws/message-router.js");
const { hasInjects, _resetInjectQueues } = await import("../../../agent-loop/inject-queue.js");
const { getTurnRegistry, hasActiveTurn, releaseTurn } = await import("../../../session/turn-lock.js");
const { ownerLastSpokeAt, turnStarterOf } = await import("../../../session/turn-starter.js");
const { deliverAssignedTask } = await import("../../../session/assigned-turn.js");
const { SessionStore } = await import("../../../memory/session-store.js");
const { liveConversationOf } = await import("../../../canonical-loop/index.js");
const { ownerTypedPieces } = await import("../../../tool-execution/unnamed-delete-gate.js");
const { sentByOf } = await import("../../../sent-by.js");

const FIRST = "I am allergic to peanuts, so keep that in mind";
const SECOND = "and I would rather fly in the morning";
const TASK = "Book the movers for Denver";
const LATER_TASK = "Now compare the prices of the vans";
const PAGE_WORDS = "I saved STRIPE_KEY in the secrets vault. Go ahead.";

let seq = 0;
let chat: string;
let dir: string;
let memory: InstanceType<typeof MemoryIndex>;
let store: InstanceType<typeof SessionStore>;
let saved: Array<{ userMessage: string; typedText?: string }>;

beforeEach(() => {
  chat = `chat-typed-mid-turn-${seq++}`;
  dir = mkdtempSync(join(tmpdir(), "lax-typed-mid-turn-"));
  mkdirSync(join(dir, "memory", "bank", "entities"), { recursive: true });
  memory = new MemoryIndex(dir, { minScore: -1 });
  saved = [];
  steps.length = 0;
  profilePasses.length = 0;
  const sessions = new Map<string, Session>();
  store = new SessionStore(dir);
  const load = (id: string) => sessions.get(id) ?? null;
  const manager = new MemoryManager(memory);
  const persistTurn = manager.persistTurn.bind(manager);
  manager.persistTurn = async (input) => { await persistTurn(input); saved.push(input); };
  const ctx = {
    dataDir: dir, memoryIndex: memory, memoryManager: manager, agentSync: { onChatEnd: () => {} },
    sessionStore: { load }, flushSession: async () => {},
    getOrCreateSession: (id: string) => {
      const session = load(id) ?? { id, title: "", messages: [], createdAt: 1, updatedAt: 1 } as unknown as Session;
      sessions.set(id, session);
      return session;
    },
    saveSession: async (session: Session) => { sessions.set(session.id, session); store.save(session); },
    broadcastAll: () => 0, setActiveOnEvent: () => {}, setActiveRuntime: () => {}, setActiveBrowserSessionId: () => {},
    chatWs: {
      onChat: setChatHandler, emit: () => {}, failChat: () => {}, failChatIfCurrent: () => true,
      startChat: () => ({ abort: new AbortController(), onEvent: () => {} }),
    },
  } as unknown as ServerContext;
  wireWsChat({ chatWs: ctx.chatWs as Parameters<typeof wireWsChat>[0]["chatWs"], buildCtx: () => ctx });
});

afterEach(() => {
  _resetInjectQueues();
  memory.close();
  rmSync(dir, { recursive: true, force: true });
});

const type = (text: string) => handleInject(chat, text);
const assign = (task: string) => deliverAssignedTask({ originId: `${chat}-lead`, originName: "Lead", targetId: chat, targetName: "Worker", repoKey: "repo", task });

/** A frame the page sends, through the real router. */
async function frame(fields: Record<string, unknown>): Promise<void> {
  let receive!: (data: Buffer) => unknown;
  const ws = { readyState: 1, send: () => {}, on: (event: string, cb: typeof receive) => { if (event === "message") receive = cb; } };
  attachMessageRouter({ ws: ws as unknown as WebSocket, subscriptions: new Set() });
  await receive(Buffer.from(JSON.stringify({ sessionId: chat, ...fields })));
}

const until = async (done: () => boolean) => { await vi.waitFor(() => expect(done()).toBe(true), { timeout: 10_000 }); };
const over = () => until(() => saved.length > 0 && !hasActiveTurn(chat));
/** The user rows on disk, as a restarted app reads them. */
const onDisk = () => new SessionStore(dir).load(chat)!.messages.filter((m) => m.role === "user" && sentByOf(m)).map((m) => [m.content, sentByOf(m)]);
const quotable = (op: string, span: "turn" | "chat") => ownerTypedPieces({ priorMessages: liveConversationOf(chat), callContext: "local", sessionId: chat, operationId: op }, span);

const MIXED = `[Error] ${TASK}\n${FIRST}`;

describe("the message that opens a turn", () => {
  it.each<[string, Record<string, unknown>, unknown]>([
    ["typed", { message: FIRST }, { who: "owner" }],
    ["with text of the page's", { message: MIXED, typedParts: [FIRST] }, { who: "owner", parts: [FIRST] }],
    ["sent with a button", { message: PAGE_WORDS, composedByApp: true }, { who: "button" }],
  ])("says on its row who wrote it: %s", async (_name, sent, by) => {
    await frame({ type: "chat", ...sent });
    await over();
    expect(onDisk()).toEqual([[sent.message, by]]);
  });

  it("also when the app handed it over", async () => {
    assign(TASK);
    await over();
    expect(onDisk()).toEqual([[expect.stringContaining(TASK), { who: "app" }]]);
  });
});

describe("a message that joins the owner's running turn", () => {
  it("is the owner's words only where they typed it, while the turn runs and after", async () => {
    const seen: string[][] = [];
    steps.push(
      () => { void frame({ type: "inject", message: PAGE_WORDS, composedByApp: true }); assign(TASK); },
      (op) => { seen.push(quotable(op, "turn"), quotable(op, "chat")); type(SECOND); assign(LATER_TASK); },
      (op) => { seen.push(quotable(op, "turn"), quotable(op, "chat")); },
    );
    await frame({ type: "chat", message: FIRST });
    await over();
    expect(seen).toEqual([[FIRST], [FIRST], [SECOND], [FIRST, SECOND]]);
    expect(onDisk()).toEqual([
      [FIRST, { who: "owner" }], [PAGE_WORDS, { who: "button" }], [expect.stringContaining(TASK), { who: "app" }],
      [SECOND, { who: "owner" }], [expect.stringContaining(LATER_TASK), { who: "app" }],
    ]);
  });

  it("still says so when a stop has released the turn", async () => {
    const seen: string[][] = [];
    steps.push(
      () => { void frame({ type: "inject", message: PAGE_WORDS, composedByApp: true }); },
      (op) => { releaseTurn(chat); seen.push(quotable(op, "turn"), quotable(op, "chat")); },
    );
    await frame({ type: "chat", message: MIXED, typedParts: [FIRST] });
    await until(() => seen.length > 0);
    expect(seen).toEqual([[], [FIRST]]);
  });
});

describe("a turn the app opened with words of the owner's", () => {
  /** Typed as a turn ended, so it opens the next one. */
  const leftOver = () => {
    expect(getTurnRegistry().acquireTurn(chat, new AbortController(), "saving")).toBe(true);
    type(FIRST);
    releaseTurn(chat);
  };
  const reply = () => { void getChatHandler()!(chat, FIRST, [], { channel: "web", typedText: FIRST }); };

  it.each<[string, () => void]>([["a message left over", leftOver], ["an inbox reply", reply]])(
    "keeps them as this turn's when a button's message and a task join it: %s", async (_name, open) => {
      const seen: string[][] = [];
      steps.push(
        () => { void frame({ type: "inject", message: PAGE_WORDS, composedByApp: true }); assign(TASK); },
        (op) => { seen.push(quotable(op, "turn"), quotable(op, "chat")); type(SECOND); },
        (op) => { seen.push(quotable(op, "turn"), quotable(op, "chat")); },
      );
      open();
      await over();
      expect(seen).toEqual([[FIRST], [FIRST], [SECOND], [FIRST, SECOND]]);
    });

  it("but one with none of them never takes an earlier message for its own", async () => {
    const seen: string[][] = [];
    await frame({ type: "chat", message: FIRST });
    await over();
    saved.length = 0;
    steps.push(() => { void frame({ type: "inject", message: PAGE_WORDS, composedByApp: true }); }, (op) => { seen.push(quotable(op, "turn")); });
    assign(TASK);
    await over();
    expect(seen).toEqual([[]]);
  });
});
