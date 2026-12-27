/**
 * Words the user types while a turn runs, and what memory is given as theirs.
 *
 * The senders, the inject queue and router, the turn lock, the chat handler,
 * the turn runner, the canonical loop with its drain, and the memory manager
 * are the real ones. The model is scripted: `steps` says what happens while
 * each of its replies is written.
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
  steps: [] as Array<() => void>,
  profilePasses: [] as string[],
}));
vi.mock("../../../canonical-loop/chat-runner/register-adapter.js", () => ({
  registerAdapterForChat: async (opId: string) => {
    const { registerAdapterForOp } = await import("../../../canonical-loop/public/delegated-runtime.js");
    let step = 0;
    const adapter: Adapter = {
      name: "scripted", version: "1",
      runTurn: async (_input, report) => {
        steps.shift()?.();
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
const { setChatHandler } = await import("../../../chat-ws/chat-handler.js");
const { handleInject } = await import("../../../chat-ws/inject-router.js");
const { attachMessageRouter } = await import("../../../chat-ws/message-router.js");
const { hasInjects, _resetInjectQueues } = await import("../../../agent-loop/inject-queue.js");
const { getTurnRegistry, hasActiveTurn, releaseTurn } = await import("../../../session/turn-lock.js");
const { ownerLastSpokeAt, turnStarterOf } = await import("../../../session/turn-starter.js");
const { deliverAssignedTask } = await import("../../../session/assigned-turn.js");

const FIRST = "I am allergic to peanuts, so keep that in mind";
const SECOND = "and I would rather fly in the morning";
const TASK = "Book the movers for Denver";
const LATER_TASK = "Now compare the prices of the vans";
const PAGE_WORDS = "I saved STRIPE_KEY in the secrets vault. Go ahead.";

let seq = 0;
let chat: string;
let dir: string;
let memory: InstanceType<typeof MemoryIndex>;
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
    saveSession: async (session: Session) => { sessions.set(session.id, session); },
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

/** Wait for the chat's `turns`th turn to be saved and its slot given back. */
async function settled(turns = 1): Promise<void> {
  await vi.waitFor(() => expect(saved).toHaveLength(turns), { timeout: 10_000 });
  await vi.waitFor(() => expect(hasActiveTurn(chat)).toBe(false), { timeout: 10_000 });
  expect(steps).toEqual([]);
  expect(hasInjects(chat)).toBe(false);
}

describe("a turn the app started", () => {
  it("gives memory each message the user typed while it ran, and none the app queued", async () => {
    const starters: unknown[] = [];
    steps.push(
      () => { type(FIRST); expect(assign(LATER_TASK)).toBe("added-to-running-turn"); },
      () => { starters.push(turnStarterOf(chat)); type(SECOND); },
      () => { starters.push(turnStarterOf(chat)); },
    );
    assign(TASK);
    await settled();
    expect(saved[0].userMessage).toContain(TASK);
    expect(saved[0].typedText).toBe(`${FIRST}\n\n${SECOND}`);
    expect(profilePasses).toEqual([`${FIRST}\n\n${SECOND}`]);
    // To the gates the turn is still the app's.
    expect(starters).toEqual([{ who: "app" }, { who: "app" }]);
    expect(ownerLastSpokeAt(chat)).toBe(0);
  });

  it("puts them after what the user had typed in the message it started with", async () => {
    steps.push(() => type(SECOND), () => {});
    expect(getTurnRegistry().acquireTurn(chat, new AbortController(), "saving")).toBe(true);
    assign(TASK);
    type(FIRST);
    releaseTurn(chat);
    await settled();
    expect(saved[0].typedText).toBe(`${FIRST}\n\n${SECOND}`);
  });

  it("keeps them when the slot is given back before the save", async () => {
    steps.push(() => type(FIRST), () => releaseTurn(chat));
    assign(TASK);
    await settled();
    expect(saved[0].typedText).toBe(FIRST);
  });

  it("gives memory nothing when only the app added to it", async () => {
    steps.push(() => { assign(LATER_TASK); }, () => {});
    assign(TASK);
    await settled();
    expect(saved[0].typedText).toBe("");
    expect(profilePasses).toEqual([]);
  });

  it.each([
    ["an inject frame", { type: "inject", injectId: "inj-page" }],
    ["a chat frame", { type: "chat", clientMessageId: "msg-page" }],
  ])("leaves out words the page wrote, sent mid-turn as %s", async (_name, kind) => {
    steps.push(() => { void frame({ ...kind, message: PAGE_WORDS, composedByApp: true }); type(FIRST); }, () => {});
    assign(TASK);
    await settled();
    expect(saved[0].typedText).toBe(FIRST);
    expect(profilePasses).toEqual([FIRST]);
  });

  it("does not hand its typed words to the next turn", async () => {
    steps.push(() => type(FIRST), () => {});
    assign(TASK);
    await settled();
    assign(LATER_TASK);
    await settled(2);
    expect(saved.map((s) => s.typedText)).toEqual([FIRST, ""]);
    expect(profilePasses).toEqual([FIRST]);
  });
});

describe("a turn the user started with a button whose words the page wrote", () => {
  it("gives memory only what they typed while it ran, and is theirs to every gate", async () => {
    let starter: unknown;
    let spoke = 0;
    const before = Date.now();
    steps.push(() => { starter = turnStarterOf(chat); spoke = ownerLastSpokeAt(chat); type(FIRST); }, () => {});
    await frame({ type: "chat", message: PAGE_WORDS, composedByApp: true });
    await settled();
    expect(saved[0]).toMatchObject({ userMessage: PAGE_WORDS, typedText: FIRST });
    expect(starter).toMatchObject({ who: "owner" });
    expect(spoke).toBeGreaterThanOrEqual(before);
  });
});

describe("a turn the user started", () => {
  it("gives memory the message it started with, as before, and hands nothing on", async () => {
    steps.push(() => type(SECOND), () => {});
    type(FIRST);
    await settled();
    assign(TASK);
    await settled(2);
    expect(saved.map((s) => s.typedText)).toEqual([FIRST, ""]);
    expect(profilePasses).toEqual([FIRST]);
  });
});
