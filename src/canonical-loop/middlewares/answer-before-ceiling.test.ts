// Overnight 2026-12-20, 62 figures passes ended at the token ceiling mid-fetch
// with no table written; nothing reached the ledger and the chat paid for the
// same figures again. An answer-only op is told to answer while the budget
// still pays for the turn that writes it.
import { describe, it, expect, afterEach, vi } from "vitest";

const meter = vi.hoisted(() => ({ total: 0 }));
vi.mock("../op-usage.js", () => ({
  aggregateOpUsage: () => ({ usageInputTokens: meter.total, usageOutputTokens: 0 }),
}));

import { answerBeforeCeilingMiddleware, TURNS_OF_ROOM } from "./answer-before-ceiling.js";
import { makeCanonicalLoopContext } from "./ctx.test-helper.js";
import { clearMiddlewareStateForOp } from "./state.js";
import type { CanonicalMiddlewareResult } from "./types.js";
import { OP_TYPE } from "../../ops/op-types.js";

const CEILING = 300_000;
const budget = { maxIterations: 12, maxTokens: CEILING, maxWallTimeMs: 0, maxSelfEditCalls: 0 };
const ctxOf = (opId: string, type: string = OP_TYPE.verifyDeliverable, maxTokens = CEILING) =>
  makeCanonicalLoopContext({
    op: {
      id: opId,
      type,
      lane: "background",
      contextPack: {
        task: { description: "", successCriteria: [], constraints: [], notWhatToRedo: [] },
        context: { recentTurns: [], referencedFiles: [], memoryHits: [], agentsRules: "" },
        capabilities: {},
        budget: { ...budget, maxTokens },
        routing: { lane: "background" },
        secrets: { allowed: [] },
      },
    },
  });

/** Run beforeTurn after the meter reached each total in turn. */
function turnsAt(opId: string, totals: number[], type?: string, maxTokens?: number): CanonicalMiddlewareResult[] {
  return totals.map((t) => { meter.total = t; return answerBeforeCeilingMiddleware.beforeTurn!(ctxOf(opId, type, maxTokens)) as CanonicalMiddlewareResult; });
}

afterEach(() => { for (const id of ["op-a", "op-b", "op-c", "op-d"]) clearMiddlewareStateForOp(id); meter.total = 0; });

describe("answer-before-ceiling", () => {
  it("tells a figures pass to answer once fewer than two turns of room are left, once", () => {
    // Turns cost 40k, 50k, 60k, 70k: after 220k, 80k left < 2 x 70k.
    const r = turnsAt("op-a", [0, 40_000, 90_000, 150_000, 220_000, 260_000]);
    expect(r.slice(0, 4).every((x) => x.kind === "continue")).toBe(true);
    expect(r[4]).toMatchObject({ kind: "nudge", reason: "answer-before-ceiling" });
    expect((r[4] as { message: string }).message).toContain("Write your final answer now");
    expect((r[4] as { message: string }).message).toContain("unverified");
    expect(r[5]).toEqual({ kind: "continue" });
    expect(TURNS_OF_ROOM).toBe(2);
  });

  it("leaves a pass whose turns are small alone, however far into its budget", () => {
    // 10k a turn up to 280k: 20k left is still two turns of room.
    const r = turnsAt("op-b", Array.from({ length: 29 }, (_, i) => i * 10_000));
    expect(r.every((x) => x.kind === "continue")).toBe(true);
  });

  it("applies to answer-only ops, not to a worker that makes something", () => {
    const pass = makeCanonicalLoopContext({ op: { id: "op-c", type: OP_TYPE.reviewPublish } });
    const correction = makeCanonicalLoopContext({ op: { id: "op-c", type: OP_TYPE.correctDeliverable } });
    expect(answerBeforeCeilingMiddleware.when!(pass)).toBe(true);
    expect(answerBeforeCeilingMiddleware.when!(correction)).toBe(false);
  });

  it("says nothing for an op with no token ceiling", () => {
    const r = turnsAt("op-d", [0, 100_000, 290_000], OP_TYPE.verifyDeliverable, 0);
    expect(r.every((x) => x.kind === "continue")).toBe(true);
  });
});
