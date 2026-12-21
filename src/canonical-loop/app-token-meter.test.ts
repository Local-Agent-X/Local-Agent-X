// The app-wide token count a theme reads as s.tokensTotal: every round of
// every op counts once, whichever provider ran it.
import { readFileSync, readdirSync } from "node:fs";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { appTokenCount, recordAppTokenEvent, setAppTokensBroadcaster, _resetAppTokenMeterForTests } from "./app-token-meter.js";
import { roundTokensOf } from "./op-usage.js";
import type { CanonicalEvent } from "./types.js";

const committed = (opId: string, turnIdx: number, roundTokens: unknown): CanonicalEvent =>
  ({ opId, seq: turnIdx, type: "turn_committed", ts: 0, body: { turnIdx, usage: { totalTokens: 0, roundTokens } } }) as unknown as CanonicalEvent;

describe("app token meter", () => {
  beforeEach(() => { _resetAppTokenMeterForTests(); vi.useFakeTimers(); });
  afterEach(() => { vi.useRealTimers(); _resetAppTokenMeterForTests(); });

  it("adds each round of every op, a chat and a worker alike, once", () => {
    recordAppTokenEvent(committed("op_chat_1", 0, 2_000));
    recordAppTokenEvent(committed("op_worker_2", 0, 500));
    recordAppTokenEvent(committed("op_chat_1", 1, 2_400));
    recordAppTokenEvent(committed("op_chat_1", 1, 2_400)); // projected again (a relay redelivery)
    expect(appTokenCount().total).toBe(4_900);
  });

  it("ignores other events and rounds with no usable count", () => {
    recordAppTokenEvent({ ...committed("op_a", 0, 900), type: "turn_started" } as CanonicalEvent);
    recordAppTokenEvent(committed("op_a", 1, undefined)); // an event written before roundTokens existed
    recordAppTokenEvent(committed("op_a", 2, 0));
    recordAppTokenEvent(committed("op_a", 3, "12"));
    expect(appTokenCount().total).toBe(0);
  });

  it("a burst of rounds goes out as one frame with the latest total", () => {
    const sent: Array<{ total: number; since: number }> = [];
    setAppTokensBroadcaster((c) => sent.push(c));
    recordAppTokenEvent(committed("op_a", 0, 100));
    recordAppTokenEvent(committed("op_b", 0, 200));
    expect(sent).toEqual([]);
    vi.advanceTimersByTime(300);
    expect(sent).toEqual([{ total: 300, since: appTokenCount().since }]);
    recordAppTokenEvent(committed("op_a", 1, 50));
    vi.advanceTimersByTime(300);
    expect(sent.map((c) => c.total)).toEqual([300, 350]);
  });

  it("a send that throws never reaches the loop", () => {
    setAppTokensBroadcaster(() => { throw new Error("socket gone"); });
    recordAppTokenEvent(committed("op_a", 0, 100));
    expect(() => vi.advanceTimersByTime(300)).not.toThrow();
  });
});

// Each adapter's per-round usage, as it lands in providerPayload. Anthropic
// counts cache reads and writes beside its input; Codex and the
// OpenAI-compatible endpoints (GPT, Grok, Ollama, local) put cached tokens
// inside input as promptCachedTokens; Gemini's input already includes them.
const ROUND_BY_ADAPTER: Record<string, { file: string; payload: Record<string, unknown>; tokens: number }> = {
  anthropic: { file: "anthropic.ts", payload: { usageInputTokens: 40, cacheReadTokens: 60_000, cacheCreateTokens: 1_200, usageOutputTokens: 300 }, tokens: 61_540 },
  codex: { file: "codex.ts", payload: { usageInputTokens: 52_000, promptCachedTokens: 50_000, usageOutputTokens: 400 }, tokens: 52_400 },
  "openai-compat": { file: "openai-compat.ts", payload: { usageInputTokens: 9_000, promptCachedTokens: 8_000, usageOutputTokens: 120 }, tokens: 9_120 },
  "gemini-native": { file: "gemini-native.ts", payload: { usageInputTokens: 30_000, usageOutputTokens: 700 }, tokens: 30_700 },
};

describe("roundTokensOf", () => {
  it("counts a round's prompt, cached parts included, and its output for every provider", () => {
    for (const [adapter, row] of Object.entries(ROUND_BY_ADAPTER)) expect(roundTokensOf(row.payload), adapter).toBe(row.tokens);
    expect(roundTokensOf(null)).toBe(0);
    expect(roundTokensOf({ model: "x" })).toBe(0);
  });

  it("every adapter that records round usage is in the table above", () => {
    const dir = join(process.cwd(), "src", "canonical-loop", "adapters");
    const writers = readdirSync(dir).filter((f) => f.endsWith(".ts") && !f.includes(".test."))
      .filter((f) => /usageInputTokens\s*[}:]/.test(readFileSync(join(dir, f), "utf-8")));
    expect(writers.sort(), "a new adapter writes usage: add how its cache is counted").toEqual(Object.values(ROUND_BY_ADAPTER).map((r) => r.file).sort());
  });
});
