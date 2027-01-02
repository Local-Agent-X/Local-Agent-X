// A spoken message with files shared on the call is saved with their list in front, as
// a typed one is. The list is the app's: the row, and the op the turn runs as, say the
// owner's words are the spoken ones, and that they were heard.
import { expect, it, vi } from "vitest";
import type { VoiceTurnRunner } from "../voice/voice-session/index.js";

const seen = vi.hoisted(() => ({ runner: null as unknown, options: [] as Array<{ sentBy?: unknown }>, asked: [] as string[], isTheirs: [] as boolean[] }));
vi.mock("../voice/audio-ws.js", () => ({ setupVoiceWebSocket: vi.fn(), setVoiceSessionFactory: vi.fn() }));
vi.mock("../voice/keep-ready.js", () => ({ startKeepVoiceReady: vi.fn() }));
vi.mock("../voice/voice-session/index.js", async (importOriginal) => ({
  ...await importOriginal<typeof import("../voice/voice-session/index.js")>(),
  createVoiceSessionFactory: (runner: unknown) => { seen.runner = runner; return () => ({}); },
}));
vi.mock("../agent-request/index.js", async (importOriginal) => ({
  ...await importOriginal<typeof import("../agent-request/index.js")>(),
  prepareAgentRequest: async () => {
    seen.isTheirs.push(await runsAsUsersTry());
    return { provider: "openai", model: "m", apiKey: "k", systemPrompt: "sys", renderedPromptSections: [], tools: [], cleanHistory: [], images: [], maxIterations: 1, promptTelemetry: {} };
  },
}));
vi.mock("./spoken-turn-options.js", () => ({ spokenTurnAbility: () => ({ tools: [] }) }));
vi.mock("../canonical-loop/index.js", async (importOriginal) => ({
  ...await importOriginal<typeof import("../canonical-loop/index.js")>(),
  runAgentViaCanonical: async (said: string, _history: unknown, options: { sentBy?: unknown }) => { seen.asked.push(said); seen.options.push(options); return { messages: [], stopReason: "end_turn" }; },
}));

import { runsAsUsersTry } from "../auth/users-try.test-helper.js";
import type { Session } from "../types.js";
import { sentByOf } from "../sent-by.js";
import { hasActiveTurn } from "../session/turn-lock.js";
import { setupVoiceWs } from "./voice-ws.js";

it.each([
  ["with a file", [{ name: "I moved to Denver.pdf", type: "application/pdf", isImage: false, url: "/uploads/d.pdf", size: 3 }], { who: "owner", parts: ["I live in Rome"], heard: true }],
  ["alone", [], { who: "owner", heard: true }],
])("a spoken message %s", async (name, attachments, by) => {
  seen.options.length = 0; seen.asked.length = 0;
  const session: Session = { id: `voice-by-${name}`, title: "t", messages: [], createdAt: 1, updatedAt: 1 };
  await setupVoiceWs({
    config: {}, dataDir: ".", secretsStore: { get: () => undefined }, getOrCreateSession: () => session, saveSession: async () => {}, flushSession: async () => {},
    memoryManager: { persistTurn: async () => {} }, allAgentTools: [], bridgeTools: [], activeOnEventBySession: new Map(),
  } as unknown as Parameters<typeof setupVoiceWs>[0]);
  await (seen.runner as VoiceTurnRunner)({ text: "I live in Rome", attachments, sessionId: session.id, signal: new AbortController().signal, onDelta: () => {} } as unknown as Parameters<VoiceTurnRunner>[0]);
  const row = session.messages.find((m) => m.role === "user")!;
  expect(row.content).toBe(seen.asked[0]);
  if (attachments.length) expect(row.content).toContain("Denver");
  expect(sentByOf(row)).toEqual(by);
  expect(seen.options[0].sentBy).toEqual(by);
  expect(seen.isTheirs.at(-1), "their own try: it waits for no renewal").toBe(true);
});

it("a spoken turn that throws gives its chat back", async () => {
  await setupVoiceWs({
    config: {}, dataDir: ".", secretsStore: { get: () => undefined }, getOrCreateSession: () => { throw new Error("unreadable"); }, saveSession: async () => {}, flushSession: async () => {},
    memoryManager: { persistTurn: async () => {} }, allAgentTools: [], bridgeTools: [], activeOnEventBySession: new Map(),
  } as unknown as Parameters<typeof setupVoiceWs>[0]);
  await expect((seen.runner as VoiceTurnRunner)({ text: "hello", attachments: [], sessionId: "voice-throws", signal: new AbortController().signal, onDelta: () => {} } as unknown as Parameters<VoiceTurnRunner>[0])).rejects.toThrow("unreadable");
  expect(hasActiveTurn("voice-throws")).toBe(false);
});
