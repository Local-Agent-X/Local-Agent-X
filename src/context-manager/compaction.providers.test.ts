// What a chat's summary is written from and asked for, on every provider.
//
// A model went in circles for hours because its summaries said what it had
// concluded and not what it had ruled out, or were written from the harness's
// own rows (2026-12-30). Every provider is listed with a model and the least it
// must be shown, so a new one fails here until it is added (AGENTS.md: a
// model-path change lands for every provider).
import { beforeEach, describe, expect, it, vi } from "vitest";
import type { ChatCompletionMessageParam } from "openai/resources/chat/completions.js";
import type { LLMProvider } from "../llm-dispatch.js";
import { PROVIDER_IDS, type ProviderId } from "../providers/provider-ids.js";
import { markHarnessRow, type HarnessRowKind } from "../harness-rows.js";

const wire = vi.hoisted(() => ({ ctx: { provider: "", apiKey: "k", model: "" }, prompts: [] as string[] }));
const SUMMARY = "RULED_OUT:\n- the rain material: a build without it still froze.";

vi.mock("../providers/resolve-provider-context.js", () => ({ resolveProviderContext: async () => wire.ctx }));
vi.mock("../local-runtimes/index.js", () => ({
  getRuntimeForModel: (model: string) => (model === "a-local-model" ? { id: "r", kind: "ollama", endpoint: { baseUrl: "http://127.0.0.1:1" }, chatBaseUrl: "http://127.0.0.1:1/v1" } : null),
}));
// The window its one-shot call runs at (summary-budget.local-window.test.ts).
vi.mock("../local-runtimes/residency.js", async (original) => ({
  ...(await original<typeof import("../local-runtimes/residency.js")>()), dispatchNumCtx: async () => 131_072,
}));
// The three ways a side call leaves (classifiers/classify-with-llm-dispatch.ts).
async function* streamed(args: { systemPrompt: string; messages: Array<{ content: string }> }) {
  wire.prompts.push(`${args.systemPrompt}\n${args.messages[0].content}`);
  yield { type: "text", delta: SUMMARY };
  yield { type: "done", stopReason: "end_turn" };
}
vi.mock("../anthropic-client/index.js", () => ({ streamAnthropicResponse: streamed }));
vi.mock("../anthropic-client/oauth-direct.js", () => ({ resolveWrappedDirectToken: async () => null }));
vi.mock("../codex-client/index.js", () => ({ streamCodexResponse: streamed }));
vi.mock("../llm-dispatch.js", () => ({
  dispatch: async ({ prompt }: { prompt: string; provider: LLMProvider }) => { wire.prompts.push(prompt); return SUMMARY; },
}));

const { checkpointByHand, checkpointedHistory } = await import("./checkpoint-history.js");
const { summarizeOldMessages } = await import("./compaction.js");
const { LOCAL_SUMMARY_BUDGET } = await import("./summary-budget.js");

/** A model on each provider, and how much of a long history it is shown. */
const SUMMARIZERS: Record<ProviderId, { model: string; reads: number }> = {
  anthropic: { model: "claude-opus-5-6", reads: 360_000 },
  "anthropic-api": { model: "claude-opus-5-6", reads: 360_000 },
  codex: { model: "gpt-6.2-sol", reads: 360_000 },
  openai: { model: "gpt-6.2-sol", reads: 360_000 },
  xai: { model: "grok-4.7", reads: 360_000 },
  gemini: { model: "gemini-4-carbon", reads: 360_000 },
  "ollama-cloud": { model: "gpt-oss-120b", reads: 96_000 },
  local: { model: "a-local-model", reads: 98_304 },
  // Any endpoint the user typed in: its window is not known.
  custom: { model: "custom-model", reads: LOCAL_SUMMARY_BUDGET.transcriptChars },
};

const user = (content: string): ChatCompletionMessageParam => ({ role: "user", content });
const harness = (kind: HarnessRowKind, i: number) => markHarnessRow(user(`${kind} ${i} ${"n".repeat(900)}`), kind);

/** One request worked on for hundreds of steps, the harness speaking all along. */
function longTurn(steps: number): ChatCompletionMessageParam[] {
  return [
    user("the editor freezes when it rains; never delete the map"),
    ...Array.from({ length: steps }, (_, i): ChatCompletionMessageParam[] => [
      { role: "assistant", content: "", tool_calls: [{ id: `c${i}`, type: "function", function: { name: "bash", arguments: `{"command":"build --without part-${i}"}` } }] },
      { role: "tool", tool_call_id: `c${i}`, content: `result ${i}: still frozen ${"o".repeat(1_500)}` },
      harness("digest", i),
      harness("nudge", i),
    ]).flat(),
  ];
}

beforeEach(() => { wire.prompts = []; });

describe("a chat's summary, on every provider", () => {
  it("lists every provider", () => {
    expect(Object.keys(SUMMARIZERS).sort()).toEqual([...PROVIDER_IDS].sort());
  });

  for (const id of PROVIDER_IDS) {
    const { model, reads } = SUMMARIZERS[id];
    const chat = longTurn(1_200);

    it(`${id}: a checkpoint asks for what was ruled out, and is shown the work up to its window`, async () => {
      wire.ctx = { provider: id, apiKey: "k", model };
      const { newCheckpoint } = await checkpointedHistory(chat, {}, 200_000);
      expect(newCheckpoint?.summary).toBe(SUMMARY);
      const [prompt] = wire.prompts;
      expect(prompt).toMatch(/^RULED_OUT: .*evidence/m);
      expect(prompt).toMatch(/^FINDINGS: .*evidence.*user saw.*own words.*newer/m);
      expect(prompt).toMatch(/^CURRENT_TASK_STATE: .*hypothesis or next step/m);
      expect(prompt.length).toBeGreaterThan(reads * 0.95);
      expect(prompt.length).toBeLessThan(reads + 6_000);
      expect(prompt).toContain("never delete the map");
      expect(prompt).toContain("[called bash(");
      expect(prompt).toMatch(/\[tool\]: result \d+: still frozen/);
      expect(prompt).not.toContain("digest 0 ");
    });

    it(`${id}: a compact by hand is shown as much`, async () => {
      wire.ctx = { provider: id, apiKey: "k", model };
      expect((await checkpointByHand(chat, undefined, "by-hand"))?.summary).toBe(SUMMARY);
      expect(wire.prompts[0].length).toBeGreaterThan(reads * 0.95);
      expect(wire.prompts[0]).toContain("RULED_OUT:");
      expect(wire.prompts[0]).toContain("FINDINGS:");
    });

    it(`${id}: so does a summary inside a turn`, async () => {
      wire.ctx = { provider: id, apiKey: "k", model };
      expect(await summarizeOldMessages(chat, { sessionId: null, windowTokens: 200_000 })).toBe(SUMMARY);
      expect(wire.prompts[0]).toContain("RULED_OUT:");
    });
  }
});
