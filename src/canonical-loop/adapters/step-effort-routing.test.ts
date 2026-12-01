// Per-step reasoning-effort routing at the adapter choke points. On a LOCAL
// endpoint a `stepEffortHint: "mechanical"` on TurnInput lowers the effort
// placed on the outgoing request to min(sessionEffort, "low"); an absent hint
// leaves the session effort untouched; a session already below the ceiling is
// never up-shifted. On a CLOUD endpoint (Grok, OpenAI, Codex, …) the hint is
// ignored and every step sends the session effort, because a change between
// requests costs the prompt cache (variesEffortPerStep, ../step-effort.ts).
// The classifier that produces the hint is tested in ../step-effort.test.ts —
// these pin the wire seam only.
import { describe, it, expect, vi, beforeEach } from "vitest";

vi.mock("./openai-compat/stream-once.js", () => ({
  streamOnce: vi.fn(),
  applyToolCallTextFallback: vi.fn(),
}));
vi.mock("../../context-manager/model-windows.js", () => ({
  resolveContextWindow: vi.fn(),
}));
vi.mock("../../providers/types.js", () => ({
  markNoToolSupport: vi.fn(),
}));
vi.mock("../../providers/tool-capability-probe.js", () => ({
  maybeVerifyToolSupport: vi.fn(),
  noteLiveToolCallEvidence: vi.fn(),
}));
vi.mock("../../local-runtimes/cache.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../local-runtimes/cache.js")>()),
  getLocalModel: vi.fn(),
}));

import { createOpenAICompatAdapter } from "./openai-compat.js";
import { CodexAdapter } from "./codex.js";
import type { CodexTransport } from "./codex-transport.js";
import { streamOnce } from "./openai-compat/stream-once.js";
import { resolveContextWindow } from "../../context-manager/model-windows.js";
import { getLocalModel } from "../../local-runtimes/cache.js";
import type { LocalModel, ThinkingSpec } from "../../local-runtimes/types.js";
import type { TurnInput } from "../adapter-contract.js";
import type { ReasoningEffort } from "../../providers/reasoning-effort.js";
import type { StreamOnceResult } from "./openai-compat/types.js";

const mockStream = vi.mocked(streamOnce);
const mockWindow = vi.mocked(resolveContextWindow);
const mockLocalModel = vi.mocked(getLocalModel);

function cleanResult(): StreamOnceResult {
  return {
    assembledText: "done",
    assembledThinking: "",
    pendingToolCalls: [],
    firstError: null,
    providerStop: "stop",
    usagePromptTokens: 10,
    usageCompletionTokens: 5,
    interruptedByInject: false,
  };
}

function makeInput(stepEffortHint?: "mechanical"): TurnInput {
  return {
    opId: "op-se",
    turnIdx: 2, // past turn 0 so no forced-tool interplay
    messages: [{ messageId: "m1", role: "user", content: { text: "continue" } }],
    tools: [],
    ...(stepEffortHint ? { stepEffortHint } : {}),
  };
}

describe("a cloud endpoint keeps the session effort on every step", () => {
  // An effort that changes between two requests costs a cloud prompt cache
  // (variesEffortPerStep, step-effort.ts): Grok 4.7 agents re-read a median
  // 15k uncached tokens on such a step (2026-12-01). So a mechanical hint is
  // ignored on every cloud endpoint, whichever adapter carries it.
  beforeEach(() => {
    vi.clearAllMocks();
    mockStream.mockResolvedValue(cleanResult());
    mockWindow.mockReturnValue({ tokens: 128_000, provenance: "probed" as const });
  });

  // Every OpenAI-compatible cloud endpoint LAX sends to: xAI (Grok), OpenAI,
  // OpenRouter-style gateways, Ollama Cloud.
  const cloudEndpoints: Array<[string, string, string]> = [
    ["Grok", "https://api.x.ai/v1", "grok-4.7"],
    ["OpenAI", "https://api.openai.com/v1", "gpt-5"],
    ["Ollama Cloud", "https://ollama.com/v1", "qwen3.6:480b-cloud"],
  ];

  it.each(cloudEndpoints)("%s: a mechanical step sends the same effort as a standard one", async (_name, baseURL, model) => {
    for (const effort of ["high", "medium", "minimal"] as const) {
      vi.clearAllMocks();
      mockStream.mockResolvedValue(cleanResult());
      const adapter = () => createOpenAICompatAdapter({ model, baseURL, apiKey: "k", reasoningEffort: effort });
      await adapter().runTurn(makeInput(), () => {});
      await adapter().runTurn(makeInput("mechanical"), () => {});
      expect(mockStream.mock.calls[1][0].reasoningEffort).toBe(mockStream.mock.calls[0][0].reasoningEffort);
      expect(mockStream.mock.calls[1][0].reasoningEffort).toBe(effort);
    }
  });

  it("an unset session effort stays unset on a mechanical step too", async () => {
    await createOpenAICompatAdapter({ model: "grok-4.7", baseURL: "https://api.x.ai/v1", apiKey: "k" }).runTurn(makeInput("mechanical"), () => {});
    expect(mockStream.mock.calls[0][0].reasoningEffort).toBeUndefined();
  });

  function capturingTransport(captured: Array<{ reasoningEffort?: ReasoningEffort }>): CodexTransport {
    return {
      async *stream(req: { reasoningEffort?: ReasoningEffort }) {
        captured.push(req);
        yield { type: "text", delta: "done" };
        yield { type: "done" };
      },
    } as unknown as CodexTransport;
  }

  it("Codex: a mechanical step sends the session effort, at every level", async () => {
    for (const effort of ["xhigh", "high", "medium", "low"] as const) {
      const captured: Array<{ reasoningEffort?: ReasoningEffort }> = [];
      const adapter = new CodexAdapter({ transport: capturingTransport(captured), model: "gpt-6.2-sol", reasoningEffort: effort });
      await adapter.runTurn(makeInput("mechanical"), () => {});
      expect(captured[0].reasoningEffort, effort).toBe(effort);
    }
  });
});

describe("a local endpoint still steps down on a mechanical step", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mockStream.mockResolvedValue(cleanResult());
    mockWindow.mockReturnValue({ tokens: 128_000, provenance: "probed" as const });
    mockLocalModel.mockReturnValue(null);
  });

  function localAdapter(reasoningEffort?: ReasoningEffort) {
    return createOpenAICompatAdapter({ model: "qwen3.6:27b", baseURL: "http://127.0.0.1:11434/v1", apiKey: "ollama", reasoningEffort });
  }

  it("a mechanical hint lowers the effort on the outgoing request to low", async () => {
    await localAdapter("high").runTurn(makeInput("mechanical"), () => {});
    expect(mockStream.mock.calls[0][0].reasoningEffort).toBe("low");
  });

  it("a standard step (no hint) leaves the session effort untouched", async () => {
    await localAdapter("high").runTurn(makeInput(), () => {});
    expect(mockStream.mock.calls[0][0].reasoningEffort).toBe("high");
  });

  it("never up-shifts: a minimal session stays minimal on a mechanical step", async () => {
    await localAdapter("minimal").runTurn(makeInput("mechanical"), () => {});
    expect(mockStream.mock.calls[0][0].reasoningEffort).toBe("minimal");
  });
});

/**
 * Every adapter, and whether it can vary effort per step. Claude and Gemini
 * never read the hint: their effort is set once for the run. A new adapter
 * fails this test until it is listed with how it meets the cache rule.
 */
describe("every provider adapter is accounted for", () => {
  const ADAPTERS: Record<string, string> = {
    "anthropic.ts": "never reads stepEffortHint: effort is fixed for the run (a top-level change would also cost Claude's messages cache)",
    "app-build-adapter.ts": "never reads stepEffortHint: a CLI build subprocess, or an inner adapter listed here",
    "app-build-verify-adapter.ts": "never reads stepEffortHint: wraps the build adapter and passes its input through",
    "codex.ts": "cloud: holds the session effort (tested above)",
    "gemini-native.ts": "never reads stepEffortHint: thinking is set once for the run",
    "openai-compat.ts": "cloud holds; local steps down unless the level is in the prompt (tested above)",
  };

  it("lists each adapter that builds requests, and only those read the hint as described", async () => {
    const { readdirSync, readFileSync } = await import("node:fs");
    const { dirname, join } = await import("node:path");
    const { fileURLToPath } = await import("node:url");
    const dir = dirname(fileURLToPath(import.meta.url));
    const adapters = readdirSync(dir).filter((f) => /^[a-z-]+\.ts$/.test(f) && !f.endsWith(".test.ts")
      && /implements Adapter\b/.test(readFileSync(join(dir, f), "utf8")));
    expect(adapters.sort()).toEqual(Object.keys(ADAPTERS).sort());
    for (const f of adapters) {
      const readsHint = /stepEffortHint/.test(readFileSync(join(dir, f), "utf8"));
      expect(readsHint, f).toBe(!ADAPTERS[f].startsWith("never reads"));
    }
  });
});

describe("openai-compat per-step effort on the local wire", () => {
  // Ollama renders a level model's think level as the first line of the
  // system turn (local-wire.ts thinkLevelInPrompt), so a per-step level change
  // makes the runtime re-read the whole prompt: on Terminal-Bench 2.0
  // (2026-10-31) 154 such re-reads cost 71 minutes across 45 tasks.
  beforeEach(() => {
    vi.clearAllMocks();
    mockStream.mockResolvedValue(cleanResult());
    mockWindow.mockReturnValue({ tokens: 172_032, provenance: "probed" as const });
  });

  function localAdapter(model: string, thinking: ThinkingSpec | null) {
    mockLocalModel.mockReturnValue(thinking ? ({ id: model, contextWindow: null, thinking } as unknown as LocalModel) : null);
    return createOpenAICompatAdapter({ model, baseURL: "http://127.0.0.1:11434/v1", apiKey: "ollama", reasoningEffort: "medium" });
  }

  it("a level model keeps the session effort on a mechanical step: its level is the cached prompt's first line", async () => {
    await localAdapter("qwen3.8:27b", { values: [false, "low", "medium", "xhigh"], default: "medium" }).runTurn(makeInput("mechanical"), () => {});
    expect(mockStream.mock.calls[0][0].reasoningEffort).toBe("medium");
  });

  it("a boolean think model still takes the down-shift: its on/off lands in the assistant prefix, which the cache keeps", async () => {
    await localAdapter("qwen3.6:27b", { values: [false, true], default: true }).runTurn(makeInput("mechanical"), () => {});
    expect(mockStream.mock.calls[0][0].reasoningEffort).toBe("low");
  });

  it("a model discovery has not described takes the down-shift as before", async () => {
    await localAdapter("mystery:7b", null).runTurn(makeInput("mechanical"), () => {});
    expect(mockStream.mock.calls[0][0].reasoningEffort).toBe("low");
  });
});
