// What an adapter sends a model is well-formed text on every provider. Text
// cut mid-emoji leaves a lone surrogate, which JSON writes as a bare `\ud83d`
// and Anthropic refuses ("unexpected end of hex escape"); the turn's input is
// repaired in turn-loop/model-call.ts, and the system prompt, which an adapter
// is built with, by each adapter through adapterSystemPrompt. Every provider
// is listed with the adapter that serves it, so a new provider fails here
// until its adapter is covered.
import { describe, expect, it, vi } from "vitest";

vi.mock("./openai-compat/stream-once.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("./openai-compat/stream-once.js")>();
  return { ...actual, streamOnce: vi.fn() };
});
vi.mock("../../providers/tool-capability-probe.js", () => ({ maybeVerifyToolSupport: vi.fn(), noteLiveToolCallEvidence: vi.fn() }));

import { PROVIDER_IDS, type ProviderId } from "../../providers/provider-ids.js";
import { AnthropicAdapter } from "./anthropic.js";
import { CodexAdapter } from "./codex.js";
import { GeminiNativeAdapter } from "./gemini-native.js";
import { createOpenAICompatAdapter } from "./openai-compat.js";
import { streamOnce } from "./openai-compat/stream-once.js";
import type { Adapter, TurnInput } from "../adapter-contract.js";
import type { StreamOnceResult } from "./openai-compat/types.js";

type Site = "anthropic" | "codex" | "gemini" | "openai-compat";
const PROVIDER_SITES: Record<ProviderId, Site> = {
  anthropic: "anthropic",
  "anthropic-api": "anthropic",
  codex: "codex",
  gemini: "gemini",
  xai: "openai-compat",
  openai: "openai-compat",
  local: "openai-compat",
  "ollama-cloud": "openai-compat",
  cerebras: "openai-compat",
  custom: "openai-compat",
};

const CUT_PROMPT = "Recalled: the streak reads 1 day \ud83d";
const input: TurnInput = { opId: "op-wf", turnIdx: 0, messages: [{ messageId: "u1", role: "user", content: { text: "hi" } }], tools: [] };

/** Captures the request the adapter hands its transport. */
function capturingTransport<T>(sent: unknown[]): T {
  return {
    async *stream(req: unknown) {
      sent.push(req);
      yield { type: "text", delta: "ok" };
      yield { type: "done", stopReason: "end_turn" };
    },
  } as unknown as T;
}

function openAiReply(): StreamOnceResult {
  return {
    assembledText: "ok", assembledThinking: "", pendingToolCalls: [], firstError: null,
    providerStop: undefined, usagePromptTokens: undefined, usageCompletionTokens: undefined, interruptedByInject: false,
  };
}

const ADAPTERS: Record<Site, (sent: unknown[]) => Adapter> = {
  anthropic: (sent) => new AnthropicAdapter({ transport: capturingTransport(sent), model: "claude-opus-5-5", systemPrompt: CUT_PROMPT, sessionId: "s" }),
  codex: (sent) => new CodexAdapter({ transport: capturingTransport(sent), model: "gpt-5.5", systemPrompt: CUT_PROMPT, sessionId: "s" }),
  gemini: (sent) => new GeminiNativeAdapter({ transport: capturingTransport(sent), model: "gemini-3-pro", apiKey: "k", systemPrompt: CUT_PROMPT, sessionId: "s" }),
  "openai-compat": (sent) => {
    vi.mocked(streamOnce).mockImplementationOnce(async (...args: unknown[]) => { sent.push(...args); return openAiReply(); });
    return createOpenAICompatAdapter({ model: "grok-5", baseURL: "https://api.x.ai/v1", apiKey: "k", systemPrompt: CUT_PROMPT, sessionId: "s" });
  },
};

describe("a request with half an emoji in its system prompt", () => {
  it("has an adapter listed for every provider", () => {
    expect(Object.keys(PROVIDER_SITES).sort()).toEqual([...PROVIDER_IDS].sort());
  });

  describe.each(Object.keys(ADAPTERS) as Site[])("on %s", (site) => {
    it("goes out with the half character replaced", async () => {
      const sent: unknown[] = [];
      await ADAPTERS[site](sent).runTurn(input, () => {});
      const wire = JSON.stringify(sent);
      expect(wire).toContain("Recalled: the streak reads 1 day �");
      expect(wire).not.toMatch(/\\ud[89ab][0-9a-f]{2}/i);
    });
  });
});
