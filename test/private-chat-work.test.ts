// What a private chat's work sends, started the way each door starts it: with
// no scope open around it (a voice call, a button in the UI, a restart). The
// default model here is a cloud one with a key, so anything not run as the
// chat's work is sent; the plain chat in each case shows that it would be.
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import type { ServerContext } from "../src/server-context.js";
import type { Session, ToolDefinition } from "../src/types.js";

// Before the imports below: the model pins read the data folder once.
const dir = vi.hoisted(() => {
  const before = process.env.LAX_DATA_DIR;
  return { before, path: "" };
});
vi.mock("../src/auth/resolve.js", () => ({
  resolveCredential: async () => ({ credential: "sk-test", source: "test" }),
}));
vi.mock("../src/auth/service-key.js", () => ({ resolveServiceKey: () => "sk-test" }));

import { mockJsonRequest, mockResponse } from "./helpers/http-mocks.js";
import { prepareAgentRequest } from "../src/agent-request/index.js";
import type { AgentRequestInput } from "../src/agent-request/types.js";
import { _resetAgentRunDriverForTest, dispatchAgentRun, registerAgentRunDriver } from "../src/agents/runtime.js";
import { setAriRequired } from "../src/ari-kernel/state.js";
import { resetClassifierBreakers } from "../src/classifiers/classify-with-llm.js";
import { createLogger } from "../src/logger.js";
import { MemoryIndex } from "../src/memory/index.js";
import { MemoryManager } from "../src/memory/manager.js";
import { runExtraction } from "../src/memory/extract.js";
import { handleCompactRoute } from "../src/routes/chat/compact-route.js";
import { handleContinueInNewChatRoute } from "../src/routes/chat/continue-in-new-chat-route.js";
import { handleSessionFork } from "../src/routes/sessions-fork.js";
import { commitVoiceTurn } from "../src/server/voice-turn-guard.js";
import { SecurityLayer } from "../src/security/index.js";
import { dispatchOne } from "../src/tool-execution/dispatch-one.test-helper.js";
import { getVoiceSessionFactory, setVoiceSessionFactory, type VoiceSessionContext } from "../src/voice/audio-ws.js";
import { cameraWatchFor } from "../src/voice/voice-session/camera-watch.js";
import { createVoiceTurnMachine } from "../src/voice/voice-session/turn-runner.js";
import { registerVoiceSpeaker, speakToActiveVoice, unregisterVoiceSpeaker } from "../src/voice/proactive-registry.js";
import { nameChatAfterReply, titleFromFirstMessage } from "../src/session/chat-title.js";
import { sessionModelPins } from "../src/session/model-pin.js";
import { isPrivateSession, markSessionPrivate, PrivateSessionRefusal, privateSessionInScope } from "../src/session/private-session.js";
import { acquireTurn, releaseTurn } from "../src/session/turn-lock.js";

const PRIVATE = "chat-private";
const PLAIN = "chat-plain";
const WORDS = "My name is Orla Quimby and my dentist appointment is Friday January 8 at 3pm in Leeds";
const REPLY = "Noted, Orla: dentist on Friday January 8 at 3pm.";

let sent: string[];
let index: MemoryIndex;

beforeAll(() => {
  dir.path = mkdtempSync(join(tmpdir(), "lax-private-work-"));
  process.env.LAX_DATA_DIR = dir.path;
  mkdirSync(join(dir.path, "memory", "bank", "entities"), { recursive: true });
  writeFileSync(join(dir.path, "settings.json"), JSON.stringify({ provider: "openai", model: "gpt-5.4" }));
  markSessionPrivate(PRIVATE);
  index = new MemoryIndex(dir.path);
});

afterAll(() => {
  try { index.close(); } catch { /* already closed */ }
  if (dir.before === undefined) delete process.env.LAX_DATA_DIR; else process.env.LAX_DATA_DIR = dir.before;
  rmSync(dir.path, { recursive: true, force: true });
});

beforeEach(() => {
  sent = [];
  resetClassifierBreakers();
  vi.stubGlobal("fetch", vi.fn(async (_url: unknown, init?: RequestInit) => {
    sent.push(String(init?.body ?? ""));
    return Response.json({ choices: [{ message: { role: "assistant", content: "null" }, finish_reason: "stop" }] });
  }));
});
afterEach(() => { vi.unstubAllGlobals(); });

/** Model requests carrying what was said in the chat. */
const wordsSent = () => sent.filter((body) => body.includes("Orla"));
/** Long enough for the background passes a turn starts and does not wait for. */
const settle = () => new Promise((r) => setTimeout(r, 400));

const chat = (id: string, count = 2): Session => ({
  id, title: titleFromFirstMessage(WORDS), createdAt: 1, updatedAt: 1,
  messages: Array.from({ length: count }, (_, i) => (i % 2 ? { role: "assistant", content: REPLY } : { role: "user", content: WORDS })),
} as unknown as Session);

function serverContext(...sessions: Session[]): ServerContext {
  const byId = new Map(sessions.map((s) => [s.id, s]));
  return {
    flushSession: async () => {},
    getOrCreateSession: (id: string) => byId.get(id)!,
    saveSession: (s: Session) => { byId.set(s.id, s); },
    sessionStore: { save: () => {} },
  } as unknown as ServerContext;
}

async function spokenTurn(sessionId: string): Promise<void> {
  const turn = new AbortController();
  acquireTurn(sessionId, turn);
  try {
    await commitVoiceTurn({
      session: chat(sessionId, 0), sessionId, turnSignal: turn.signal, rows: [], turnMessages: null,
      userText: WORDS, replyText: REPLY, memoryManager: new MemoryManager(index), saveSession: () => {},
    });
    await settle();
  } finally {
    releaseTurn(sessionId);
  }
}

const compact = (sessionId: string) =>
  handleCompactRoute("POST", new URL("http://x/api/compact"), mockJsonRequest({ sessionId }), mockResponse().res, serverContext(chat(sessionId, 40)));

async function continueInNew(sessionId: string, newSessionId: string) {
  const out = mockResponse();
  await handleContinueInNewChatRoute("POST", new URL("http://x/api/compact/continue"), mockJsonRequest({ sessionId, newSessionId }), out.res,
    serverContext(chat(sessionId, 40), chat(newSessionId, 0)));
  return JSON.parse(out.body) as { ok: boolean; reason?: string };
}

describe("a private chat's words go to no cloud model, whichever way its work starts", () => {
  const WORK: Array<{ what: string; run: (sessionId: string) => Promise<unknown> }> = [
    { what: "the memory, identity and calendar passes after a spoken turn", run: spokenTurn },
    { what: "Compact", run: compact },
    { what: "continue in a new chat", run: (id) => continueInNew(id, `${id}-next`) },
    { what: "naming the chat", run: (id) => nameChatAfterReply({ session: chat(id), reply: REPLY, save: () => {} }) },
  ];

  it.each(WORK)("$what", async ({ run }) => {
    await run(PLAIN);
    expect(wordsSent().length, "a chat that is not private does send").toBeGreaterThan(0);
    sent = [];
    resetClassifierBreakers();
    await run(PRIVATE);
    expect(wordsSent()).toEqual([]);
  });

  it("consolidating its transcript into facts", async () => {
    const chunk = (sessionId: string) => ({
      path: "", source: "", startLine: 1, endLine: 1, text: `User: ${WORDS} (${sessionId})`, hash: `h-${sessionId}`,
      metadata: { session_id: sessionId, source_type: "agent-x-session" },
    });
    for (const id of [PLAIN, PRIVATE]) await index.indexChunks([chunk(id)] as never, `session-live/${id}`, "session");
    await runExtraction(index);
    expect(wordsSent().some((b) => b.includes(PLAIN))).toBe(true);
    expect(wordsSent().filter((b) => b.includes(PRIVATE))).toEqual([]);
  });

  it("the daily log, which other chats and cloud models read, keeps none of its words", async () => {
    const lines = vi.spyOn(index, "appendDailyLog");
    await spokenTurn(PRIVATE);
    expect(lines.mock.calls.flat().join("\n")).not.toContain("Orla");
    await spokenTurn(PLAIN);
    expect(lines.mock.calls.flat().join("\n")).toContain("Orla");
    lines.mockRestore();
  });

  it("preparing its request refuses a cloud model with the reason", async () => {
    const input = {
      channel: "voice", message: WORDS, sessionMessages: [], sessionId: PRIVATE, config: {}, dataDir: dir.path,
      secretsStore: { get: () => "sk-test", list: () => [] }, allAgentTools: [], bridgeTools: [],
    } as unknown as AgentRequestInput;
    await expect(prepareAgentRequest(input)).rejects.toThrow(PrivateSessionRefusal);
    expect(sent).toEqual([]);
  });
});

describe("what is started from outside a chat turn runs as the chat's work", () => {
  it("a tool call, whichever door it came through", async () => {
    const seen: Array<string | null> = [];
    const tool = { name: "memory_search", description: "", parameters: {}, execute: async () => { seen.push(privateSessionInScope()); return { content: "ok" }; } } as unknown as ToolDefinition;
    const ctx = { toolMap: new Map([[tool.name, tool]]), security: new SecurityLayer(dir.path, "common") };
    setAriRequired(false);
    try {
      for (const sessionId of [PRIVATE, PLAIN]) await dispatchOne({ id: `c-${sessionId}`, name: tool.name }, { ...ctx, sessionId });
    } finally {
      setAriRequired(true);
    }
    expect(seen).toEqual([PRIVATE, null]);
  });

  it("an agent run, under its parent chat or a session of its own", async () => {
    const seen: Array<string | null> = [];
    registerAgentRunDriver(async () => { seen.push(privateSessionInScope()); return { result: "", success: true }; });
    try {
      const run = (over: object) => dispatchAgentRun({ agentId: "a", name: "a", role: "r", task: "t", systemPrompt: "", tools: [], ...over }, new AbortController().signal);
      await run({ parentSessionId: PRIVATE });
      await run({ sessionId: PRIVATE });
      await run({ parentSessionId: PLAIN });
    } finally {
      _resetAgentRunDriverForTest();
    }
    expect(seen).toEqual([PRIVATE, PRIVATE, null]);
  });

  it("a camera watch's checks, on a chat made private after the watch began", async () => {
    const seen: Array<string | null> = [];
    const speaker = { feed: () => {}, flush: () => {}, reset: () => {}, useVoice: () => {}, stop: () => {} };
    const machine = createVoiceTurnMachine({
      ctx: { sessionId: "chat-watch", sendEvent: () => {} }, runTurn: async () => ({ assistantText: "", updatedHistory: [] }),
      speaker, cancelTts: () => {}, isClosed: () => false, logger: createLogger("test"),
      watchCheck: async () => { seen.push(privateSessionInScope()); return { seen: true, line: "It boils." }; },
    } as unknown as Parameters<typeof createVoiceTurnMachine>[0]);
    machine.setCameraFrame("data:image/jpeg;base64,/9j/AAAA");
    cameraWatchFor("chat-watch")?.start("the water is boiling");
    await settle();
    markSessionPrivate("chat-watch");
    machine.setCameraFrame("data:image/jpeg;base64,/9j/BBBB"); // a sighting is confirmed on the next frame
    await vi.waitFor(() => expect(seen).toEqual([null, "chat-watch"]));
    machine.close();
  });

  it("a voice call, on every method and from the moment its chat is made private", () => {
    const before = getVoiceSessionFactory();
    const seen: Array<string | null> = [];
    const note = () => { seen.push(privateSessionInScope()); };
    try {
      setVoiceSessionFactory(() => { note(); return { onMicFrame: note, onEndOfSpeech: note, close: note }; });
      const call = getVoiceSessionFactory()({ sessionId: "chat-call" } as VoiceSessionContext);
      call.onMicFrame(new Int16Array(1));
      markSessionPrivate("chat-call");
      call.onMicFrame(new Int16Array(1));
      call.onEndOfSpeech?.();
      call.close();
      expect(call.onTranscript).toBeUndefined();
      expect(seen).toEqual([null, null, "chat-call", "chat-call", "chat-call"]);
    } finally {
      setVoiceSessionFactory(before);
    }
  });

  it("a line spoken into a call when background work finishes", () => {
    const seen: Array<string | null> = [];
    registerVoiceSpeaker(PRIVATE, () => { seen.push(privateSessionInScope()); });
    expect(speakToActiveVoice(PRIVATE, "The build is done.")).toBe(true);
    unregisterVoiceSpeaker(PRIVATE);
    expect(seen).toEqual([PRIVATE]);
  });
});

describe("a chat started from a private one", () => {
  const local = { provider: "local" as const, model: "qwen3.8:27b" };

  it("a fork is private and keeps the chat's model", async () => {
    sessionModelPins().set(PRIVATE, local);
    const out = mockResponse();
    await handleSessionFork(mockJsonRequest({ sessionId: PRIVATE, atIndex: 1 }), out.res, serverContext(chat(PRIVATE)));
    const { forkId } = JSON.parse(out.body) as { forkId: string };
    expect(isPrivateSession(forkId)).toBe(true);
    expect(sessionModelPins().get(forkId)).toMatchObject(local);
    sessionModelPins().clear(PRIVATE);

    const plain = mockResponse();
    await handleSessionFork(mockJsonRequest({ sessionId: PLAIN, atIndex: 1 }), plain.res, serverContext(chat(PLAIN)));
    expect(isPrivateSession((JSON.parse(plain.body) as { forkId: string }).forkId)).toBe(false);
  });

  it("with no model on this machine to summarize it, continuing says why", async () => {
    const { ok, reason } = await continueInNew(PRIVATE, "chat-next");
    expect(ok).toBe(false);
    expect(reason).toMatch(/private.*model on this machine/i);
  });
});
