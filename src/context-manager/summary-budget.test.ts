// The compaction summarizer reads in proportion to its own model's window, and
// keeps the 30k-character bound only where that window is not known.
// A model on this machine: summary-budget.local-window.test.ts.
import { beforeEach, describe, expect, it, vi } from "vitest";

const state = vi.hoisted(() => ({
  ctx: null as { provider: string; apiKey: string; model: string } | null,
}));
vi.mock("../providers/resolve-provider-context.js", () => ({ resolveProviderContext: async () => state.ctx }));

import { currentSummaryBudget, LOCAL_SUMMARY_BUDGET, summaryBudgetFor, summaryReplyChars } from "./summary-budget.js";
import { buildSummaryTranscript } from "./compaction.js";

describe("summaryBudgetFor", () => {
  it("keeps the least budget for a custom endpoint, and when the window is unknown", () => {
    expect(summaryBudgetFor("local", undefined)).toEqual(LOCAL_SUMMARY_BUDGET);
    expect(summaryBudgetFor("custom", 1_000_000)).toEqual(LOCAL_SUMMARY_BUDGET);
    expect(summaryBudgetFor("anthropic", undefined)).toEqual(LOCAL_SUMMARY_BUDGET);
    expect(summaryBudgetFor(undefined, 1_000_000)).toEqual(LOCAL_SUMMARY_BUDGET);
  });

  it("a 1M-token hosted window reads up to the cap, with clips, reply and timeout capped too", () => {
    const b = summaryBudgetFor("anthropic", 1_000_000);
    expect(b.transcriptChars).toBe(360_000);
    expect(b.rowChars).toEqual({ user: 16_000, assistant: 6_400, tool: 3_200 });
    expect(b.replyChars).toBe(24_000);
    expect(b.timeoutMs).toBe(120_000);
  });

  it("scales with a mid-size window", () => {
    const b = summaryBudgetFor("xai", 200_000);
    expect(b.transcriptChars).toBe(150_000);
    expect(b.rowChars.tool).toBe(2_000);
    expect(b.timeoutMs).toBe(75_000);
  });

  it("never reads less than the local bound", () => {
    expect(summaryBudgetFor("openai", 32_000).transcriptChars).toBe(LOCAL_SUMMARY_BUDGET.transcriptChars);
  });
});

describe("a model on this machine", () => {
  it("reads more on a larger window, and never faster than the least budget asks of it", () => {
    for (const window of [16_384, 65_536, 131_072, 1_000_000]) {
      const b = summaryBudgetFor("local", window);
      expect(b.transcriptChars / b.timeoutMs).toBeLessThanOrEqual(1.001);
      expect(b.timeoutMs).toBeLessThanOrEqual(120_000);
    }
    expect(summaryBudgetFor("local", 65_536).transcriptChars).toBe(49_152);
    expect(summaryBudgetFor("local", 1_000_000).transcriptChars).toBe(120_000);
  });
});

describe("currentSummaryBudget", () => {
  const summarizer = (provider: string, model: string) => { state.ctx = { provider, apiKey: "k", model }; };
  beforeEach(() => { state.ctx = null; });

  it("follows the summarizer's own window with no word from the caller", async () => {
    summarizer("codex", "gpt-6.2-sol");
    expect((await currentSummaryBudget(undefined)).transcriptChars).toBe(360_000);
  });

  it("reads by its own window and writes by the chat's: the chat may run on another model", async () => {
    summarizer("codex", "gpt-6.2-sol");
    const small = await currentSummaryBudget(32_768);
    expect(small.transcriptChars).toBe(360_000);
    expect(small.replyChars).toBe(LOCAL_SUMMARY_BUDGET.replyChars);

    summarizer("openai", "gpt-4o");
    expect((await currentSummaryBudget(1_000_000)).transcriptChars).toBe(96_000);
  });

  it("falls back for a custom endpoint and with no provider", async () => {
    summarizer("custom", "somebody-s-model");
    expect(await currentSummaryBudget(1_000_000)).toEqual(LOCAL_SUMMARY_BUDGET);
    state.ctx = null;
    expect(await currentSummaryBudget(1_000_000)).toEqual(LOCAL_SUMMARY_BUDGET);
  });

  it("the room a checkpoint keeps for its summary is what the summary may take", async () => {
    summarizer("codex", "gpt-6.2-sol");
    for (const window of [8_192, 65_536, 200_000, 949_000]) {
      expect((await currentSummaryBudget(window)).replyChars).toBe(summaryReplyChars(window));
    }
  });
});

describe("buildSummaryTranscript with a budget", () => {
  const long = "x".repeat(3_000);
  it("a hosted budget keeps far more of a tool result than the local one", () => {
    const rows = [{ role: "tool" as const, tool_call_id: "c", content: long }];
    const local = buildSummaryTranscript(rows);
    const hosted = buildSummaryTranscript(rows, summaryBudgetFor("anthropic", 1_000_000));
    expect(local).toContain("chars clipped");
    expect(hosted).not.toContain("chars clipped");
  });
});
