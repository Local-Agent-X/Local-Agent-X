/**
 * From every lane a memory save can come, whether the quote it gives is looked for in
 * what the user typed, and whose fact it is kept as. The lanes themselves, the turn
 * record, the loop, the dispatcher, the approval phase and the store are the real ones;
 * the model is scripted.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { WebSocket } from "ws";
import type { Adapter } from "../canonical-loop/public/build-adapters.js";
import type { ServerContext } from "../server-context.js";
import type { Session, ToolDefinition } from "../types.js";
import type { VoiceTurnRunner } from "../voice/voice-session/index.js";

const h = vi.hoisted(() => ({
  tools: [] as unknown[], save: {} as Record<string, unknown>, offered: [] as Array<{ name: string; inputSchema?: unknown }>, voice: null as unknown,
  /** The model of an op: it saves once, then answers. */
  register: async (opId: string) => {
    const { registerAdapterForOp } = await import("../canonical-loop/public/delegated-runtime.js");
    let step = 0;
    registerAdapterForOp(opId, () => ({
      name: "scripted", version: "1",
      runTurn: async (input: { tools?: Array<{ name: string }> }, report: (r: unknown) => void) => {
        const state = { providerState: { adapterName: "scripted", adapterVersion: "1", providerPayload: {} } };
        h.offered.push(...input.tools ?? []);
        if (step++ === 0) {
          report({ kind: "tool_call_requested", call: { toolCallId: `${opId}-save`, tool: "remember", args: { ...h.save } } });
          return { ...state, terminalReason: "continue" };
        }
        report({ kind: "stream_chunk", body: { delta: "Noted." } });
        report({ kind: "message_finalized", message: { messageId: `${opId}-reply-${step}`, role: "assistant", content: { text: "Noted." } } });
        return { ...state, terminalReason: "done" };
      },
      abort: async () => {},
    }) as never);
  },
}));
vi.mock("../canonical-loop/chat-runner/register-adapter.js", () => ({ registerAdapterForChat: (opId: string) => h.register(opId) }));
vi.mock("../canonical-loop/agent-runner/register-adapter.js", async (importOriginal) => ({
  ...await importOriginal<object>(),
  // No provider and no key: the scripted model needs neither.
  resolveAgentProviderRuntime: async () => ({ resolvedRuntime: { localModelCapabilityProfile: null }, credential: {} }),
  registerProviderAdapter: async (op: { id: string; runtimeDescriptor?: unknown }) => {
    op.runtimeDescriptor = {
      kind: "delegated-op", adapter: "provider-exact", provider: "openai", credentialProvider: "openai", authSource: "config", model: "test-model", runtime: "openai",
      target: { kind: "provider-registry", endpointFingerprint: "0".repeat(64) }, sessionId: "s", integrity: { scheme: "hmac-sha256-v1", mac: "0".repeat(64) },
    };
    await h.register(op.id);
  },
}));
vi.mock("../canonical-loop/agent-runner/prompt.js", async (importOriginal) => ({ ...await importOriginal<object>(), prepareCanonicalAgentPrompt: async () => {}, splitForChatThread: () => null }));
vi.mock("../classifiers/schema-output.js", async (importOriginal) => ({
  ...await importOriginal<typeof import("../classifiers/schema-output.js")>(),
  classifySchema: async () => null,
}));
vi.mock("../memory/extraction-coalescer.js", async (importOriginal) => ({
  ...await importOriginal<typeof import("../memory/extraction-coalescer.js")>(),
  requestEndOfTurnExtraction: () => {},
}));
// What the turn is prepared with and where it is routed play no part here.
vi.mock("../routes/chat/run-chat-turn/prepare-and-route.js", async () => {
  const { createPromptTelemetry } = await import("../prompt-telemetry.js");
  const model = { provider: "openai", model: "test-model" };
  return {
    preparePerTurnRequest: async () => ({
      ...model, apiKey: "k", systemPrompt: "", renderedPromptSections: [], tools: h.tools, cleanHistory: [], images: [],
      temperature: 0, maxIterations: 5, reasoningEffort: "medium", localModelCapabilityProfile: null,
      promptTelemetry: createPromptTelemetry({ ...model, profile: "full", prompt: "", tools: [], allToolCount: 0, historyMessageCount: 0, sections: [] }),
    }),
    emitContextStatus: async () => {},
    filterToolsForSession: (t: unknown) => t,
    applyDiscussPrefix: async (m: string) => m,
  };
});
vi.mock("../agent-request/index.js", async (importOriginal) => ({
  ...await importOriginal<object>(),
  prepareAgentRequest: async () => ({ provider: "openai", model: "test-model", apiKey: "k", systemPrompt: "", renderedPromptSections: [], tools: h.tools, cleanHistory: [], images: [], maxIterations: 5, promptTelemetry: {} }),
}));
vi.mock("../server/spoken-turn-options.js", () => ({ spokenTurnAbility: () => ({ tools: h.tools, maxIterations: 5 }) }));
vi.mock("../voice/audio-ws.js", () => ({ setupVoiceWebSocket: () => {}, setVoiceSessionFactory: () => {} }));
vi.mock("../voice/keep-ready.js", () => ({ startKeepVoiceReady: () => {} }));
vi.mock("../voice/voice-session/index.js", async (importOriginal) => ({
  ...await importOriginal<object>(), createVoiceSessionFactory: (runner: unknown) => { h.voice = runner; return () => ({}); },
}));
vi.mock("../session/channel-registry.js", async (importOriginal) => ({
  ...await importOriginal<object>(), getMessagingBridge: () => ({ isOwner: (from: string) => from === "owner" }),
}));
vi.mock("../routing/index.js", () => ({ routeMessage: async () => ({ destination: "agent" }) }));
vi.mock("../routes/chat/system-prompt-augmentations.js", () => ({ augmentSystemPrompt: async () => {} }));
vi.mock("../session/chat-title.js", async (importOriginal) => ({
  ...await importOriginal<typeof import("../session/chat-title.js")>(),
  nameChatAtFirstMessage: () => {}, nameChatAfterReply: async () => {},
}));
// Started with the chat handler, and not part of a chat turn.
vi.mock("../phone-push/index.js", async (importOriginal) => ({ ...await importOriginal<typeof import("../phone-push/index.js")>(), startPhonePush: () => {} }));
vi.mock("../calendar/connectors/store.js", async (importOriginal) => ({ ...await importOriginal<typeof import("../calendar/connectors/store.js")>(), startCalendarConnectors: () => {} }));
vi.mock("../memory/inbox-recall.js", async (importOriginal) => ({ ...await importOriginal<typeof import("../memory/inbox-recall.js")>(), startInboxRecall: () => {} }));

const { MemoryIndex } = await import("../memory/index.js");
const { MemoryManager } = await import("../memory/manager.js");
const { createFactsTools } = await import("../memory/tools/facts.js");
const { isUserReported } = await import("../memory/fact-provenance-label.js");
const { wireWsChat } = await import("../server/lifecycle.js");
const { setupVoiceWs } = await import("../server/voice-ws.js");
const { createInboundChannelRunner } = await import("../server/inbound-channel-runner.js");
const { handleMcpRoutes } = await import("../routes/mcp.js");
const { runAgentViaCanonical } = await import("../canonical-loop/index.js");
const { setChatHandler } = await import("../chat-ws/chat-handler.js");
const { attachMessageRouter } = await import("../chat-ws/message-router.js");
const { _resetInjectQueues } = await import("../agent-loop/inject-queue.js");
const { SecurityLayer } = await import("../security/index.js");
const { hasActiveTurn } = await import("../session/turn-lock.js");
const { clearSessionProfile, setSessionProfile } = await import("../autonomy/profile-store.js");

const SAID = "I live in Delhi and work nights";
const FACT = "User lives in Delhi";

let seq = 0;
let chat: string;
let dir: string;
let memory: InstanceType<typeof MemoryIndex>;
let ctx: ServerContext;

beforeEach(() => {
  chat = `chat-save-lanes-${seq++}`;
  dir = mkdtempSync(join(tmpdir(), "lax-save-lanes-"));
  mkdirSync(join(dir, "memory", "bank", "entities"), { recursive: true });
  memory = new MemoryIndex(dir, { minScore: -1 });
  h.tools = createFactsTools(memory);
  h.offered.length = 0;
  setSessionProfile(chat, "Power");
  const sessions = new Map<string, Session>();
  const load = (id: string) => sessions.get(id) ?? null;
  const manager = new MemoryManager(memory);
  manager.persistTurn = async () => {};
  ctx = {
    dataDir: dir, security: new SecurityLayer(dir), allAgentTools: h.tools as ToolDefinition[], bridgeTools: [], config: {}, secretsStore: { get: () => undefined },
    activeOnEventBySession: new Map(), getActiveOnEvent: () => undefined, memoryIndex: memory, memoryManager: manager, agentSync: { onChatEnd: () => {} },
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
  clearSessionProfile(chat);
  _resetInjectQueues();
  memory.close();
  rmSync(dir, { recursive: true, force: true });
});

/** A frame the page sends, through the real router. */
async function frame(fields: Record<string, unknown>): Promise<void> {
  let receive!: (data: Buffer) => unknown;
  const ws = { readyState: 1, send: () => {}, on: (event: string, cb: typeof receive) => { if (event === "message") receive = cb; } };
  attachMessageRouter({ ws: ws as unknown as WebSocket, subscriptions: new Set() });
  await receive(Buffer.from(JSON.stringify({ sessionId: chat, ...fields })));
}

const until = async (done: () => boolean) => { await vi.waitFor(() => expect(done()).toBe(true), { timeout: 10_000 }); };

const abort = () => new AbortController().signal;
const background = (callContext: "cron" | "delegated", runId?: string) => runAgentViaCanonical(SAID, [], {
  apiKey: "k", model: "test-model", provider: "openai", systemPrompt: "", renderedPromptSections: [], tools: h.tools, security: ctx.security, sessionId: chat, callContext, maxIterations: 5, signal: abort(), ...(runId ? { runId } : {}),
} as unknown as Parameters<typeof runAgentViaCanonical>[2]);
const bridge = (from: string) => createInboundChannelRunner({ getContext: async () => ctx })("telegram", { from, name: "Sam", text: SAID, typedParts: "all", sessionId: chat });

/** Every way a save reaches the gate, and whether the user's typed text does too. */
const LANES: Array<[string, boolean, () => Promise<unknown>]> = [
  ["a typed chat", true, () => frame({ type: "chat", message: SAID })],
  ["a call", true, async () => {
    await setupVoiceWs(ctx as unknown as Parameters<typeof setupVoiceWs>[0]);
    await (h.voice as VoiceTurnRunner)({ text: SAID, attachments: [], sessionId: chat, signal: abort(), onDelta: () => {} } as unknown as Parameters<VoiceTurnRunner>[0]);
  }],
  ["the owner's own messaging account", true, () => bridge("owner")],
  ["another person on a bridge", false, () => bridge("sam")],
  ["a scheduled job", false, () => background("cron")],
  ["a worker", false, () => background("delegated", "agent-1")],
  // The route takes the chat's id from the request, so it can vouch for nobody's words
  // (tool-execution/who-asked.ts). Only the Claude CLI transport comes this way, which
  // is off unless an environment variable turns it on (anthropic-client/cli-transport.ts).
  ["the CLI over MCP", false, async () => {
    const { Readable } = await import("node:stream");
    const req = Object.assign(Readable.from([Buffer.from(JSON.stringify({ name: "remember", arguments: h.save, sessionId: chat }))]), { headers: {}, method: "POST" });
    const res = { setHeader() {}, writeHead() { return res; }, end() { return res; } };
    await handleMcpRoutes("POST", new URL("http://127.0.0.1/api/mcp/call"), req as never, res as never, ctx, "operator");
  }],
];

describe.each(LANES)("a save made from %s", (_lane, typed, run) => {
  const save = async (args: Record<string, unknown>) => {
    h.save = { provenance: "user_statement", ...args };
    await run();
    await until(() => memory.recallByKind("observation").length > 0 && !hasActiveTurn(chat));
    return memory.recallByKind("observation")[0];
  };

  it(typed ? "finds the quote in what the user typed" : "finds no quote, and is saved under the model's label", async () => {
    const fact = await save({ content: FACT, quote: "I live in Delhi" });
    expect(fact).toMatchObject({ content: FACT, provenance: "assistant", userQuote: typed ? "I live in Delhi" : null });
    expect(isUserReported(fact)).toBe(typed);
  });

  it("is the user's own statement only word for word, where they typed it", async () => {
    expect((await save({ content: "I live in Delhi", quote: "i live in  delhi" })).provenance).toBe(typed ? "user_statement" : "assistant");
  });
});

it("the model is offered the quote in a typed turn", async () => {
  h.save = { content: FACT };
  await frame({ type: "chat", message: SAID });
  await until(() => h.offered.length > 0 && !hasActiveTurn(chat));
  expect(JSON.stringify(h.offered.find((t) => t.name === "remember"))).toContain("The user's exact words this rests on");
});
