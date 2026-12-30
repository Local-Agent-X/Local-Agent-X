// What a client is sent of a chat turn leaves in the order it happened.
//
// Seen on the owner's phone (2026-12-28): a waiting message cut a reply short,
// and the last piece of that reply was drawn into the next answer, "aBANANA".
// The words of a reply and the marks between them (a message read, a tool, the
// end) reach the chat by different ways, and only the words were held back. This
// drives the whole way: the real adapters, turn loop, event pump and chat
// channel, then the page's own store on the frames the socket was sent. Every
// provider is listed with its adapter, so a new one fails until it is covered.
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { readFileSync } from "node:fs";
import type { WebSocket } from "ws";

const model = vi.hoisted(() => ({ steps: [] as Array<() => Iterable<unknown>>, make: null as null | ((sessionId: string) => unknown) }));
const transport = { async *stream() { yield* model.steps.shift()?.() ?? [{ type: "done", stopReason: "end_turn" }]; } };
vi.mock("../src/canonical-loop/adapters/openai-compat/chat-transport.js", async (original) => ({ ...await original<object>(), chatTransportFor: async () => transport }));
vi.mock("../src/providers/tool-capability-probe.js", () => ({ maybeVerifyToolSupport: vi.fn(), noteLiveToolCallEvidence: vi.fn() }));
vi.mock("../src/canonical-loop/chat-runner/register-adapter.js", () => ({
  registerAdapterForChat: async (opId: string, _prepared: unknown, sessionId: string) => {
    const { registerAdapterForOp } = await import("../src/canonical-loop/runtime.js");
    const adapter = model.make!(sessionId);
    registerAdapterForOp(opId, () => adapter as never);
  },
}));
// The spoken turn's lane: its adapter and the op's durable identity are given.
vi.mock("../src/canonical-loop/agent-runner/register-adapter.js", () => ({
  resolveAgentProviderRuntime: async () => ({ resolvedRuntime: { localModelCapabilityProfile: null }, credential: { provider: "anthropic", credential: "k", source: "oauth" } }),
  registerProviderAdapter: async (op: { id: string; runtimeDescriptor?: unknown }, _options: unknown, sessionId: string) => {
    const { registerAdapterForOp } = await import("../src/canonical-loop/runtime.js");
    const adapter = model.make!(sessionId);
    registerAdapterForOp(op.id, () => adapter as never);
    op.runtimeDescriptor = { kind: "delegated-op", adapter: "provider-exact", integrity: {} };
  },
}));
vi.mock("../src/canonical-loop/runtime-integrity.js", async (original) => ({ ...await original<object>(), sealDelegatedRuntime: (_op: string, descriptor: object) => ({ ...descriptor, integrity: {} }) }));
vi.mock("../src/canonical-loop/agent-runner/prompt.js", () => ({ prepareCanonicalAgentPrompt: async () => {}, splitForChatThread: () => null }));
vi.mock("../src/canonical-loop/agent-runner/runtime-surface.js", async (original) => ({ ...await original<object>(), buildAgentRuntimeSurface: () => ({ kind: "agent-runner" }) }));

import { _resetInjectQueues, pushInject } from "../src/agent-loop/inject-queue.js";
import { setAriRequired } from "../src/ari-kernel/state.js";
import type { Adapter } from "../src/canonical-loop/adapter-contract.js";
import { runAgentViaCanonical } from "../src/canonical-loop/agent-runner/run.js";
import { AnthropicAdapter } from "../src/canonical-loop/adapters/anthropic.js";
import { CodexAdapter } from "../src/canonical-loop/adapters/codex.js";
import { GeminiNativeAdapter } from "../src/canonical-loop/adapters/gemini-native.js";
import { createOpenAICompatAdapter } from "../src/canonical-loop/adapters/openai-compat.js";
import { runChatViaCanonical, type CanonicalChatContext } from "../src/canonical-loop/chat-runner.js";
import { awaitIdle, resetBus, resetCanonicalRuntime, resetScheduler } from "../src/canonical-loop/index.js";
import { buildManager } from "../src/chat-ws/manager.js";
import { replayBufferedEvents } from "../src/chat-ws/replay.js";
import { activeChats, clients } from "../src/chat-ws/state.js";
import { PROVIDER_IDS, type ProviderId } from "../src/providers/provider-ids.js";
import { createPromptTelemetry, measurePromptSection } from "../src/prompt-telemetry.js";
import { stampedDefaultPolicy, ToolPolicy } from "../src/tool-policy/index.js";
import type { ServerEvent, ToolDefinition } from "../src/types.js";

type Site = "anthropic" | "codex" | "gemini" | "openai-compat";
const PROVIDER_SITES: Record<ProviderId, Site> = {
  anthropic: "anthropic", "anthropic-api": "anthropic", codex: "codex", gemini: "gemini",
  xai: "openai-compat", openai: "openai-compat", local: "openai-compat", "ollama-cloud": "openai-compat", custom: "openai-compat",
};
const common = { transport: transport as never, systemPrompt: "s" };
const ADAPTERS: Record<Site, (sessionId: string) => Adapter> = {
  anthropic: (sessionId) => new AnthropicAdapter({ ...common, sessionId, model: "claude-opus-5-5" }),
  codex: (sessionId) => new CodexAdapter({ ...common, sessionId, model: "gpt-5.5" }),
  gemini: (sessionId) => new GeminiNativeAdapter({ ...common, sessionId, model: "gemini-3-pro", apiKey: "k" }),
  "openai-compat": (sessionId) => createOpenAICompatAdapter({ model: "grok-5", baseURL: "https://api.x.ai/v1", apiKey: "k", systemPrompt: "s", sessionId }),
};
const SITES = Object.keys(ADAPTERS) as Site[];

const text = (s: string) => [...s].map((delta) => ({ type: "text", delta }));
const ended = { type: "done", stopReason: "end_turn" };
const read: ToolDefinition = { name: "read", description: "read", parameters: { type: "object", properties: {} }, execute: async () => ({ content: "ok" }) };

/** The page's store, fed the way chat-ws-handler.js feeds it. */
function page() {
  const js = (f: string) => readFileSync(new URL("../public/js/" + f, import.meta.url), "utf8");
  const files = ["agentxos-timeline.js", "chat-stream-blocks.js", "chat-stream-reducer.js", "chat-stream-admit.js", "chat-stream-store.js"];
  const store = new Function("window", `${files.map(js).join("\n;\n")}; return window.ChatStreamStore;`)({}) as {
    applyEvent(id: string, e: unknown): void; consumeInject(id: string, inject: string, text?: string): boolean;
    get(id: string): { blocks: Array<{ type: string; text: string }> } | undefined;
  };
  return {
    get: (sessionId: string, e: ServerEvent) => {
      if (e.type === "inject_consumed") store.consumeInject(sessionId, e.injectId, e.message);
      else store.applyEvent(sessionId, e);
    },
    blocks: (sessionId: string) => (store.get(sessionId)?.blocks ?? []).map((b) => `${b.type}:${b.text}`),
  };
}

function socket(sessionId: string, subscribed = true) {
  const events: ServerEvent[] = [];
  const ws = { readyState: 1, bufferedAmount: 0, send: (p: string) => { const f = JSON.parse(p); if (f.type === "event") events.push(f.event); } } as unknown as WebSocket;
  if (subscribed) clients.set(ws, new Set([sessionId]));
  return { ws, events };
}

/** The frames as one line each: runs of words joined, and only the marks named. */
function told(events: ServerEvent[]): string[] {
  const out: string[] = [];
  for (const e of events) {
    if (e.type === "stream" && "delta" in e) {
      if (out.at(-1)?.startsWith("says ")) out[out.length - 1] += e.delta; else out.push(`says ${e.delta}`);
    } else if (["inject_consumed", "tool_start", "tool_end", "stopped", "error", "done"].includes(e.type)) out.push(e.type);
  }
  return out;
}

async function turn(sessionId: string, site: Site, steps: Array<() => Iterable<unknown>>) {
  model.steps = steps;
  model.make = ADAPTERS[site];
  const { onEvent } = buildManager().startChat(sessionId);
  const security = { evaluate: () => ({ allowed: true, reason: "ok" }) };
  const sections = [{ id: "s", label: "S", type: "static", policy: "required", text: "s", measurement: measurePromptSection("s", "static", "s") }];
  const ctx = {
    message: "go", sessionId, tools: [read], security, toolPolicy: new ToolPolicy(stampedDefaultPolicy()), callerRole: "operator",
    onToolEvent: onEvent,
    prepared: {
      provider: "anthropic", apiKey: "k", model: "m", systemPrompt: "s", tools: [read], cleanHistory: [], images: [], temperature: 0,
      maxIterations: 4, reasoningEffort: "medium", renderedPromptSections: sections, localModelCapabilityProfile: null,
      promptTelemetry: createPromptTelemetry({ profile: "full", provider: "anthropic", model: "m", prompt: "s", tools: [read], allToolCount: 1, historyMessageCount: 0, sections: sections.map((x) => x.measurement) }),
    },
  } as unknown as CanonicalChatContext;
  for await (const e of runChatViaCanonical(ctx)) onEvent(e);
}

beforeEach(() => { setAriRequired(false); activeChats.clear(); clients.clear(); _resetInjectQueues(); });
afterEach(async () => {
  await awaitIdle(3_000).catch(() => undefined);
  resetScheduler(); resetCanonicalRuntime(); resetBus(); setAriRequired(true);
});

describe("what a chat turn sends leaves in the order it happened", () => {
  it("has an adapter listed for every provider", () => {
    expect(Object.keys(PROVIDER_SITES).sort()).toEqual([...PROVIDER_IDS].sort());
  });

  describe.each(SITES)("on %s", (site) => {
    it("the end of a reply a waiting message cut goes out before that message is read", async () => {
      const s = `order-cut-${site}`;
      const { events } = socket(s);
      await turn(s, site, [
        function* () { yield* text("Alpha"); pushInject(s, "say BANANA", "i1"); yield* text("never read"); },
        function* () { yield* text("BANANA"); yield ended; },
      ]);
      expect(told(events)).toEqual(["says Alpha", "inject_consumed", "says BANANA", "done"]);
      const live = page();
      for (const e of events) live.get(s, e);
      expect(live.blocks(s)).toEqual(["text:Alpha", "inject:say BANANA", "text:BANANA"]);

      const late = socket(s, false);
      replayBufferedEvents(late.ws, s);
      expect(told(late.events)).toEqual(["says Alpha", "inject_consumed", "says BANANA", "done"]);
    });

    it("the words before a call go out before the call, and those after it after", async () => {
      const s = `order-tool-${site}`;
      const { events } = socket(s);
      await turn(s, site, [
        function* () { yield* text("Reading"); yield { type: "tool_call", id: "t1", name: "read", arguments: "{}" }; yield { type: "done", stopReason: "tool_use" }; },
        function* () { yield* text("Read"); yield ended; },
      ]);
      expect(told(events)).toEqual(["says Reading", "tool_start", "tool_end", "says Read", "done"]);
    });

    it("a spoken turn hears its words and its calls in that order too", async () => {
      model.steps = [
        function* () { yield* text("Reading"); yield { type: "tool_call", id: "t1", name: "read", arguments: "{}" }; yield { type: "done", stopReason: "tool_use" }; },
        function* () { yield* text("Read"); yield ended; },
      ];
      model.make = ADAPTERS[site];
      const heard: ServerEvent[] = [];
      await runAgentViaCanonical("go", [], {
        apiKey: "k", model: "m", provider: "anthropic", systemPrompt: "s", tools: [read], sessionId: `order-voice-${site}`, opType: "voice_turn", lane: "interactive",
        security: { evaluate: () => ({ allowed: true, reason: "ok" }) }, toolPolicy: new ToolPolicy(stampedDefaultPolicy()), callerRole: "operator",
        onEvent: (e: ServerEvent) => heard.push(e),
      } as never);
      expect(told(heard)).toEqual(["says Reading", "tool_start", "tool_end", expect.stringMatching(/^says Read/)]);
    });
  });
});
