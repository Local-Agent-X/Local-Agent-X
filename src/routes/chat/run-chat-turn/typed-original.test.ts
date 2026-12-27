/**
 * What a chat turn gives memory as the owner's words, when the message the
 * model answers is not what the owner typed: a slash command the app expanded,
 * or a message someone else sent.
 *
 * The turn runner, the slash expansion, the turn lock, the canonical loop and
 * the memory manager are the real ones. The model is scripted.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { Adapter } from "../../../canonical-loop/public/build-adapters.js";
import type { ServerContext } from "../../../server-context.js";
import type { TurnStarter } from "../../../session/turn-starter.js";
import type { Session } from "../../../types.js";

const { profilePasses } = vi.hoisted(() => ({ profilePasses: [] as string[] }));
vi.mock("../../../canonical-loop/chat-runner/register-adapter.js", () => ({
  registerAdapterForChat: async (opId: string) => {
    const { registerAdapterForOp } = await import("../../../canonical-loop/public/delegated-runtime.js");
    let step = 0;
    const adapter: Adapter = {
      name: "scripted", version: "1",
      runTurn: async (_input, report) => {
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
vi.mock("./prepare-and-route.js", async (original) => {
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
    applyDiscussPrefix: (await original<typeof import("./prepare-and-route.js")>()).applyDiscussPrefix,
  };
});
vi.mock("../../../routing/index.js", async (original) => ({
  ...await original<typeof import("../../../routing/index.js")>(), routeMessage: async () => ({ destination: "agent" }),
}));
vi.mock("../system-prompt-augmentations.js", () => ({ augmentSystemPrompt: async () => {} }));
vi.mock("../../../session/chat-title.js", async (importOriginal) => ({
  ...await importOriginal<typeof import("../../../session/chat-title.js")>(),
  nameChatAtFirstMessage: () => {}, nameChatAfterReply: async () => {},
}));

const { MemoryIndex } = await import("../../../memory/index.js");
const { MemoryManager } = await import("../../../memory/manager.js");
const { runChatTurn } = await import("../run-chat-turn.js");
const { isSlashCommandExpansion } = await import("../../../slash-commands.js");
const { OWNER_TURN, OWNER_TURN_APP_WORDS } = await import("../../../session/turn-starter.js");

const PLAIN = "I am allergic to peanuts, so keep that in mind";
const SLASH = "/senior-engineer look at the auth module, I prefer small changes";
const SAM: TurnStarter = { who: "other", by: "a WhatsApp message from Sam (15555550123)" };

let seq = 0;
let chat: string;
let dir: string;
let memory: InstanceType<typeof MemoryIndex>;
let session: Session;
let saved: Array<{ userMessage: string; typedText?: string }>;
let ctx: ServerContext;

beforeEach(() => {
  chat = `chat-typed-original-${seq++}`;
  dir = mkdtempSync(join(tmpdir(), "lax-typed-original-"));
  mkdirSync(join(dir, "memory", "bank", "entities"), { recursive: true });
  memory = new MemoryIndex(dir, { minScore: -1 });
  saved = [];
  profilePasses.length = 0;
  session = { id: chat, title: "", messages: [], createdAt: 1, updatedAt: 1 } as unknown as Session;
  const manager = new MemoryManager(memory);
  const persistTurn = manager.persistTurn.bind(manager);
  manager.persistTurn = async (input) => { await persistTurn(input); saved.push(input); };
  ctx = {
    dataDir: dir, memoryIndex: memory, memoryManager: manager, agentSync: { onChatEnd: () => {} },
    sessionStore: { load: () => session }, flushSession: async () => {},
    getOrCreateSession: () => session, saveSession: async () => {},
    broadcastAll: () => 0, setActiveOnEvent: () => {}, setActiveRuntime: () => {}, setActiveBrowserSessionId: () => {},
    chatWs: {
      emit: () => {}, failChat: () => {}, failChatIfCurrent: () => true,
      startChat: () => ({ abort: new AbortController(), onEvent: () => {} }),
    },
  } as unknown as ServerContext;
});

afterEach(() => {
  memory.close();
  rmSync(dir, { recursive: true, force: true });
});

async function turn(message: string, startedBy: TurnStarter): Promise<{ userMessage: string; typedText?: string }> {
  await runChatTurn({ sessionId: chat, message, attachments: [], projectId: undefined, ctx, requestRole: "operator", sseSink: null, startedBy });
  expect(saved).toHaveLength(1);
  return saved[0];
}

const dailyLog = () => (existsSync(memory.getDailyLogPath()) ? readFileSync(memory.getDailyLogPath(), "utf-8") : "");

describe("a slash command the owner typed", () => {
  it("gives memory the command as typed, not the app's framing or the protocol's text", async () => {
    const { userMessage, typedText } = await turn(SLASH, OWNER_TURN);
    expect(isSlashCommandExpansion(userMessage)).toBe(true);
    expect(typedText).toBe(SLASH);
    expect(profilePasses).toEqual([SLASH]);
    expect(dailyLog()).toContain(`User: ${SLASH}`);
    expect(dailyLog()).not.toContain("SLASH COMMAND");
  });

  it("gives memory nothing when the page wrote it, or someone else did", async () => {
    expect((await turn(SLASH, OWNER_TURN_APP_WORDS)).typedText).toBe("");
    saved.length = 0;
    expect((await turn(SLASH, SAM)).typedText).toBe("");
    expect(profilePasses).toEqual([]);
  });
});

describe("a message with no command to expand", () => {
  it.each([
    ["a plain message", PLAIN, PLAIN],
    ["an unknown command", "/no-such-command-here and more", "/no-such-command-here and more"],
    ["one opened with /discuss, without that word", `/discuss ${PLAIN}`, PLAIN],
  ])("is the owner's words as the model reads it: %s", async (_name, message, read) => {
    expect(await turn(message, OWNER_TURN)).toMatchObject({ userMessage: read, typedText: read });
    expect(profilePasses).toEqual([read]);
  });
});

describe("a message another person sent", () => {
  it("is kept in the chat and teaches nothing as the owner's words", async () => {
    expect(await turn(PLAIN, SAM)).toMatchObject({ userMessage: PLAIN, typedText: "" });
    expect(session.messages[0]).toMatchObject({ role: "user", content: PLAIN });
    expect(session.messages.at(-1)).toMatchObject({ role: "assistant", content: "Noted, that is done." });
    expect(profilePasses).toEqual([]);
    expect(dailyLog()).not.toContain("peanuts");
  });
});
