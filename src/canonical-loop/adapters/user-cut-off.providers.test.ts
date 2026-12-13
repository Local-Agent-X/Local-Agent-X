// A reply stopped by the user's mid-turn message keeps its reasoning, on every
// provider. The adapters stop the stream the moment a message is queued so it
// is read at once (stream-consume.ts); no provider can resume a half-written
// reasoning block, so each adapter returns what was reasoned as
// `cutOffByUser`, and the next turn's drain hands it back (inject-drain.ts).
// Every provider is listed with the adapter that serves it, so a new provider
// fails here until its adapter is covered.
import { afterEach, describe, expect, it, vi } from "vitest";

vi.mock("./openai-compat/stream-once.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("./openai-compat/stream-once.js")>();
  return { ...actual, streamOnce: vi.fn() };
});
vi.mock("../../providers/tool-capability-probe.js", () => ({ maybeVerifyToolSupport: vi.fn(), noteLiveToolCallEvidence: vi.fn() }));

import { PROVIDER_IDS, type ProviderId } from "../../providers/provider-ids.js";
import { drainInjects, pushInject } from "../../agent-loop/inject-queue.js";
import { AnthropicAdapter } from "./anthropic.js";
import { CodexAdapter } from "./codex.js";
import { GeminiNativeAdapter } from "./gemini-native.js";
import { createOpenAICompatAdapter } from "./openai-compat.js";
import { streamOnce } from "./openai-compat/stream-once.js";
import { userCutOff } from "./model-stop.js";
import type { Adapter, TurnInput, TurnResult } from "../adapter-contract.js";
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

const SESSION = "sess-cut-off";
const input: TurnInput = {
  opId: "op-cut-off", turnIdx: 0,
  messages: [{ messageId: "u1", role: "user", content: { text: "build the game" } }],
  tools: [{ name: "process_restart", description: "restart", inputSchema: { type: "object" } }],
};

/** A stream that reasons, then the user sends a message, then would have
 *  called a tool: the call must never be reached. */
function interruptedTransport<T>(): T {
  return {
    async *stream() {
      yield { type: "thinking", delta: "The old sample is gone, so " };
      yield { type: "thinking", delta: "I'll restore server.js and restart it on 3210." };
      pushInject(SESSION, "start the server then keep going");
      yield { type: "tool_call", id: "t1", name: "process_restart", arguments: "{}" };
      yield { type: "done", stopReason: "tool_use" };
    },
  } as unknown as T;
}

function openAiReply(over: Partial<StreamOnceResult>): StreamOnceResult {
  return {
    assembledText: "", assembledThinking: "", pendingToolCalls: [], firstError: null,
    providerStop: undefined, usagePromptTokens: undefined, usageCompletionTokens: undefined, interruptedByInject: false, ...over,
  };
}

const ADAPTERS: Record<Site, () => Adapter> = {
  anthropic: () => new AnthropicAdapter({ transport: interruptedTransport(), model: "claude-opus-5-5", systemPrompt: "s", sessionId: SESSION }),
  codex: () => new CodexAdapter({ transport: interruptedTransport(), model: "gpt-5.5", systemPrompt: "s", sessionId: SESSION }),
  gemini: () => new GeminiNativeAdapter({ transport: interruptedTransport(), model: "gemini-3-pro", apiKey: "k", systemPrompt: "s", sessionId: SESSION }),
  // streamOnce is where this adapter stops for an inject; its result is what
  // the adapter turns into the TurnResult.
  "openai-compat": () => {
    vi.mocked(streamOnce).mockResolvedValueOnce(openAiReply({
      assembledThinking: "The old sample is gone, so I'll restore server.js and restart it on 3210.",
      interruptedByInject: true,
    }));
    return createOpenAICompatAdapter({ model: "grok-5", baseURL: "https://api.x.ai/v1", apiKey: "k", systemPrompt: "s", sessionId: SESSION });
  },
};

afterEach(() => { drainInjects(SESSION); });

describe("a reply the user's mid-turn message stopped", () => {
  it("has an adapter listed for every provider", () => {
    expect(Object.keys(PROVIDER_SITES).sort()).toEqual([...PROVIDER_IDS].sort());
  });

  describe.each(Object.keys(ADAPTERS) as Site[])("on %s", (site) => {
    it("returns the reasoning it had streamed and ends the turn cleanly", async () => {
      const result: TurnResult = await ADAPTERS[site]().runTurn(input, () => {});
      expect(result.cutOffByUser?.thinking).toBe("The old sample is gone, so I'll restore server.js and restart it on 3210.");
      expect(result.terminalReason).toBe("done");
    });
  });
});

describe("userCutOff", () => {
  it("is absent when the stream was not stopped by the user, or had reasoned nothing", () => {
    expect(userCutOff(false, "a plan")).toBeUndefined();
    expect(userCutOff(true, "  \n")).toBeUndefined();
    expect(userCutOff(true, " a plan \n")).toEqual({ thinking: "a plan" });
  });
});
