// Old tool output leaves the model's view of a long chat on every provider.
//
// The view of the past (checkpoint-history.ts applyCheckpoint) is built once in
// prepare-request, before any provider is chosen to send it, and sized to the
// window of the model the turn runs on. It stubbed finished turns' tool output
// only past 45% of that window, and every cloud window is now 500k-1M, so a
// chat re-sent its old logs and file reads on every step until ~425k tokens
// (op_chat_turn_1216a539bfeb405b: ~174k tokens a step, 13 steps, on a one-line
// question). Every provider is listed with the windows its models have, so a
// new provider fails here until it is added (AGENTS.md: a model-path change
// lands for every provider).
import { describe, expect, it } from "vitest";
import type { ChatCompletionMessageParam } from "openai/resources/chat/completions.js";
import { PROVIDER_IDS, type ProviderId } from "../providers/provider-ids.js";
import { applyCheckpoint } from "./checkpoint-history.js";
import { effectiveContextWindow } from "./effective-window.js";
import { FINISHED_TURN_PRUNE_AT_TOKENS } from "./compaction-policy.js";
import { totalTokens } from "./token-estimation.js";

/** The windows a chat on each provider is sized against: the cloud ones from
 *  the window table for the provider's flagship models, the local ones the
 *  sizes a runtime reports (they are probed, never in the table). */
const WINDOWS: Record<ProviderId, number[]> = {
  anthropic: [effectiveContextWindow("claude-opus-5-5", "cli"), effectiveContextWindow("claude-opus-4-5", "cli")],
  "anthropic-api": [effectiveContextWindow("claude-opus-5-5", "api")],
  codex: [effectiveContextWindow("gpt-6.2-sol"), effectiveContextWindow("gpt-5.4-mini")],
  openai: [effectiveContextWindow("gpt-6.2-sol"), effectiveContextWindow("gpt-4o")],
  xai: [effectiveContextWindow("grok-4.7")],
  gemini: [effectiveContextWindow("gemini-4-carbon")],
  cerebras: [effectiveContextWindow("gpt-oss-120b")],
  "ollama-cloud": [effectiveContextWindow("gpt-oss-120b")],
  local: [262_144, 131_072, 32_768],
  custom: [effectiveContextWindow("custom-model")],
};

const DUMP = "y".repeat(10_000); // a test log, ~2.9k estimated tokens

/** `turns` finished turns, each reading something and answering. */
function chat(turns: number): ChatCompletionMessageParam[] {
  return Array.from({ length: turns }, (_, t) => [
    { role: "user", content: `question ${t}` },
    { role: "assistant", content: "", tool_calls: [{ id: `c${t}`, type: "function", function: { name: "bash", arguments: "{}" } }] },
    { role: "tool", tool_call_id: `c${t}`, content: `${t} ${DUMP}` },
    { role: "assistant", content: `answer ${t}` },
  ]).flat() as ChatCompletionMessageParam[];
}

const toolRows = (view: ChatCompletionMessageParam[]) => view.filter((m) => m.role === "tool").map((m) => String(m.content));

describe("finished turns' tool output, on every provider", () => {
  it("lists every provider", () => {
    expect(Object.keys(WINDOWS).sort()).toEqual([...PROVIDER_IDS].sort());
  });

  const long = chat(14);
  it("the long chat is past the fixed line", () => {
    expect(totalTokens(long)).toBeGreaterThan(FINISHED_TURN_PRUNE_AT_TOKENS);
  });

  for (const id of PROVIDER_IDS) {
    for (const window of WINDOWS[id]) {
      describe(`${id}, ${window.toLocaleString("en-US")}-token window`, () => {
        it("a long chat sends old output as stubs and the newest finished turn whole", () => {
          const tools = toolRows(applyCheckpoint(long, undefined, window));
          expect(tools.slice(0, -1).every((c) => c.startsWith("[earlier tool result elided — bash"))).toBe(true);
          expect(tools.at(-1)).toBe(`13 ${DUMP}`);
        });

        it("a short chat keeps every result", () => {
          const short = chat(3);
          expect(toolRows(applyCheckpoint(short, undefined, window))).toEqual(toolRows(short));
        });

        it("the next message re-sends the same bytes for everything before the previous turn", () => {
          const before = applyCheckpoint(long, undefined, window);
          const after = applyCheckpoint([...long, ...chat(15).slice(-4)], undefined, window);
          const previousTurn = long.length - 4;
          expect(JSON.stringify(after.slice(0, previousTurn))).toBe(JSON.stringify(before.slice(0, previousTurn)));
        });
      });
    }
  }
});
