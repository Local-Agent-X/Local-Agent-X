// Grok's and GPT's cached tokens sit inside their input count; the ledger
// priced every one at the full input rate (2026-11-27). They now go to the
// ledger as cache reads, beside the input, as Anthropic's do.
import { beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({ usage: {} as Record<string, unknown>, trackUsage: vi.fn(), type: "chat_turn" }));
vi.mock("./op-usage.js", () => ({ aggregateOpUsage: () => mocks.usage }));
vi.mock("../ops/op-store.js", () => ({
  readOp: () => ({ type: mocks.type, canonical: { sessionId: "s" }, contextPack: { routing: { preferredProvider: "xai", authSource: "oauth" } } }),
}));
vi.mock("../cost-tracker.js", () => ({ trackUsage: mocks.trackUsage }));

import { recordCostEvent } from "./cost-recording.js";

const finished = { type: "state_changed", opId: "op-1", body: { to: "succeeded" } } as never;
const base = { usageOutputTokens: 500, cacheReadTokens: 0, cacheCreateTokens: 0, promptCachedTokens: 0, model: "grok-4.7", sawAnyUsage: true, sawAnyCache: false };

beforeEach(() => { mocks.trackUsage.mockClear(); mocks.type = "chat_turn"; });

describe("recordCostEvent", () => {
  it("records a Grok op's cached tokens as cache reads, out of the input", () => {
    mocks.usage = { ...base, usageInputTokens: 100_000, promptCachedTokens: 60_000, sawAnyCache: true };
    recordCostEvent(finished);
    expect(mocks.trackUsage).toHaveBeenCalledWith("s", "grok-4.7", "xai", 40_000, 500, undefined, "oauth", { readTokens: 60_000, writeTokens: 0 }, undefined);
  });

  it("leaves Anthropic's cache reads beside the input as they were", () => {
    mocks.usage = { ...base, model: "claude-sonnet-4-6", usageInputTokens: 2_000, cacheReadTokens: 40_000, cacheCreateTokens: 300, sawAnyCache: true };
    recordCostEvent(finished);
    expect(mocks.trackUsage).toHaveBeenCalledWith("s", "claude-sonnet-4-6", "xai", 2_000, 500, undefined, "oauth", { readTokens: 40_000, writeTokens: 300 }, undefined);
  });

  it("passes no cache figures for a transport that reports none", () => {
    mocks.usage = { ...base, usageInputTokens: 10_000 };
    recordCostEvent(finished);
    expect(mocks.trackUsage).toHaveBeenCalledWith("s", "grok-4.7", "xai", 10_000, 500, undefined, "oauth", undefined, undefined);
  });

  // The figures check's share of a session is measured on these
  // (figure-check-share.ts): its records are recorded under the session it checks.
  it("stamps a figures check and its correction, and nothing else", () => {
    mocks.usage = { ...base, usageInputTokens: 10_000 };
    for (const [type, purpose] of [["verify_deliverable", "figures-check"], ["correct_deliverable", "figures-check"], ["chat_turn", undefined], ["agent_spawn", undefined]]) {
      mocks.trackUsage.mockClear();
      mocks.type = type!;
      recordCostEvent(finished);
      expect(mocks.trackUsage.mock.calls[0][8]).toBe(purpose);
    }
  });
});
