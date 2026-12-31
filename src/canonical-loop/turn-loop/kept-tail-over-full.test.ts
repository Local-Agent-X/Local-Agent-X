// A view over the line keeps the recent steps that fit under it, whatever made
// it over-full: most of all a chat moved to a model with a smaller window, whose
// first request came out as a summary and no recent step (2026-12-31).
import { beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("../../context-manager/compaction.js", () => ({ summarizeOldMessages: vi.fn(async () => "THE SUMMARY") }));

import { FITTED_SHARE, TURN_KEEP_TIERS, turnTailBudgetTokens, type TurnTailSizing } from "../../context-manager/compaction-policy.js";
import { effectiveContextWindow } from "../../context-manager/effective-window.js";
import { getContextStatus } from "../../context-manager/status.js";
import { PROVIDER_IDS, type ProviderId } from "../../providers/provider-ids.js";
import type { CanonicalMessage } from "../contract-types.js";
import { compactHistory, forceCompactNext, toChatParams } from "./compact-history.js";
import { clearSummaryCache } from "./compact-summary-cache.js";
import { _resetPrunedBoundaries } from "./prune-tool-rounds.js";

const MODELS: Record<ProviderId, string> = {
  anthropic: "claude-sonnet-4-6",
  "anthropic-api": "claude-sonnet-4-6",
  codex: "gpt-6.2-sol",
  openai: "gpt-6.2-sol",
  xai: "grok-4.7",
  gemini: "gemini-4-carbon",
  "ollama-cloud": "gpt-oss-120b",
  local: "gpt-oss-120b",
  custom: "custom-model",
};

/** The window compactHistory sizes for: its billing lane is the subscription's unless told. */
const windowOf = (model: string) => effectiveContextWindow(model, "cli");

/** A long tool loop whose rows are text the prune cannot stub, `share` of the window in all. */
function op(model: string, share: number, steps = 200): CanonicalMessage[] {
  const chars = Math.floor((windowOf(model) * share * 3.5) / steps);
  const rows: CanonicalMessage[] = [{ messageId: "u0", role: "user", content: { text: "make it work" } }];
  for (let i = 0; i < steps; i++) {
    rows.push({ messageId: `a${i}`, role: "assistant", content: { text: `step ${i} ${"n".repeat(chars)}`, toolCalls: [{ id: `c${i}`, name: "bash", arguments: "{}" }] } });
    rows.push({ messageId: `t${i}`, role: "tool_result", content: { toolCallId: `c${i}`, result: "[ok]", status: "ok" } });
  }
  return rows;
}

let n = 0;
beforeEach(() => { clearSummaryCache(); _resetPrunedBoundaries(); n++; });

it("lists every provider", () => {
  expect(Object.keys(MODELS).sort()).toEqual([...PROVIDER_IDS].sort());
});

describe.each(PROVIDER_IDS.map((id) => [id, MODELS[id]] as const))("on %s", (_id, model) => {
  const used = (rows: CanonicalMessage[]) => getContextStatus(toChatParams(rows), model).percentage;

  it.each([0.97, 1.05, 2])("a view %s times the window keeps its recent steps, under the line", async (share) => {
    const rows = op(model, share);
    const out = await compactHistory(rows, model, null, `over-${n}`);
    expect(out.compacted).toBe(true);
    expect(out.messages.length).toBeGreaterThan(20);
    expect(out.messages.at(-1)).toEqual(rows.at(-1));
    expect(used(out.messages)).toBeLessThan(FITTED_SHARE * 100);
  });

  it("a refused request keeps some; refused again, only the last rows", async () => {
    const rows = op(model, 0.8);
    const opId = `refused-${n}`;
    forceCompactNext(opId, { promptTokens: Math.floor(windowOf(model) * 1.3) });
    const once = await compactHistory(rows, model, null, opId);
    expect(once.messages.length).toBeGreaterThan(20);
    forceCompactNext(opId, { again: true });
    const again = await compactHistory(rows, model, null, opId);
    expect(again.messages.length).toBeLessThanOrEqual(TURN_KEEP_TIERS.aggressive + 2);
  });
});

describe("turnTailBudgetTokens", () => {
  const sizing: TurnTailSizing = { percentage: 100, windowTokens: 100_000, conversationTokens: 90_000, baselineTokens: 10_000, summaryTokens: 5_000, undercount: 1 };

  it("is held to the room beside the rest of the request", () => {
    expect(turnTailBudgetTokens(sizing)).toBe(20_000);
    expect(turnTailBudgetTokens({ ...sizing, baselineTokens: 55_000 })).toBe(10_000);
    expect(turnTailBudgetTokens({ ...sizing, baselineTokens: 90_000 })).toBe(0);
  });

  it("counts an estimate known to read low as the tokens it stands for", () => {
    expect(turnTailBudgetTokens({ ...sizing, undercount: 2 })).toBe(10_000);
    expect(turnTailBudgetTokens({ ...sizing, undercount: 2, forced: "once" })).toBe(10_000);
  });

  it("is nothing for a second refusal or a pass asked for a fresh view", () => {
    expect(turnTailBudgetTokens({ ...sizing, forced: "again" })).toBe(0);
    expect(turnTailBudgetTokens({ ...sizing, percentage: 50, forced: "refresh" })).toBe(0);
  });
});
