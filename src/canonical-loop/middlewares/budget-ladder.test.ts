import { describe, it, expect, beforeEach } from "vitest";
import { budgetLadderMiddleware } from "./budget-ladder.js";
import type { Op } from "../../ops/types.js";
import { makeCanonicalLoopContext } from "./ctx.test-helper.js";
import { getMiddlewareState, clearMiddlewareStateForOp } from "./state.js";
import { createLoopState, noteToolResults, type LoopState } from "../../agent-guards/index.js";
import { NOVELTY_MEMORY } from "../../agent-guards/loop-progress.js";
import { evaluateDryStop } from "../checkpoint-stop.js";
import { stepWaited } from "../worker-wall-clock.js";

const MAX = 160;

/** Turns committed so far, per op. */
const committed = new Map<string, number>();

/** Commit the turns before `turnIdx` the way the worker does: one dry check
 *  each, after the turn. True when the dry stop would have ended the op. */
function commitTurnsBefore(turnIdx: number, opId: string, waited = false): boolean {
  let stopped = false;
  for (let t = committed.get(opId) ?? 0; t < turnIdx; t++) {
    stopped = evaluateDryStop({ id: opId } as Op, waited).stop || stopped;
    committed.set(opId, t + 1);
  }
  return stopped;
}

function ctxAt(turnIdx: number, opId: string) {
  commitTurnsBefore(turnIdx, opId);
  return makeCanonicalLoopContext({
    turnIdx,
    op: {
      id: opId,
      contextPack: {
        task: { description: "", successCriteria: [], constraints: [], notWhatToRedo: [] },
        context: { recentTurns: [], referencedFiles: [], memoryHits: [], agentsRules: "" },
        capabilities: {},
        budget: { maxIterations: MAX, maxTokens: 0, maxWallTimeMs: 0, maxSelfEditCalls: 0 },
        routing: { lane: "agent" },
        secrets: { allowed: [] },
      },
    },
  });
}

function loopOf(opId: string): LoopState {
  return getMiddlewareState<LoopState>(opId, "loop-detection", createLoopState);
}

/** Feed the op `n` DISTINCT tool results through the real noteToolResults, so
 *  the evidence the ladder reads moves the way production moves it. Mirrors
 *  checkpoint-stop.test.ts — the two predicates must read the same signal. */
let resultSeq = 0;
const lastLearned = new Map<string, string>();
function learn(opId: string, n: number): void {
  const state = loopOf(opId);
  for (let i = 0; i < n; i++) {
    const call = [{ name: "search", arguments: `{"q":"${resultSeq}"}` }];
    const content = `finding-${opId}-${resultSeq++}`;
    lastLearned.set(opId, content);
    noteToolResults(call, state, [{ content, status: "ok" }]);
  }
}

/** Feed the op a result it has ALREADY seen (its most recent one) — learns
 *  nothing. A fresh literal would itself be novel the first time. */
function repeat(opId: string, n: number): void {
  const state = loopOf(opId);
  const content = lastLearned.get(opId);
  if (content === undefined) throw new Error(`repeat() before learn() for ${opId}`);
  for (let i = 0; i < n; i++) {
    noteToolResults([{ name: "search", arguments: "{}" }], state, [{ content, status: "ok" }]);
  }
}

/** Bring the op's evidence to exactly `n` distinct results (only ever upward —
 *  novelty is monotonic in production too). */
function setEvidence(opId: string, n: number): void {
  const have = loopOf(opId).progressTotal;
  if (n < have) throw new Error(`setEvidence(${n}) below current ${have}`);
  learn(opId, n - have);
}

let opId = "";
let seq = 0;
beforeEach(() => {
  opId = `op-ladder-${seq++}`;
  clearMiddlewareStateForOp(opId);
});

describe("budget-ladder — rungs", () => {
  it("stays silent before the first rung", async () => {
    setEvidence(opId, 5);
    const r = await budgetLadderMiddleware.beforeTurn!(ctxAt(39, opId));
    expect(r.kind).toBe("continue");
  });

  it("says nothing at the first rung: there is no earlier count to compare with", async () => {
    setEvidence(opId, 5);
    expect((await budgetLadderMiddleware.beforeTurn!(ctxAt(40, opId))).kind).toBe("continue");
  });

  it("says nothing at a rung the op reached with new results", async () => {
    setEvidence(opId, 5);
    await budgetLadderMiddleware.beforeTurn!(ctxAt(40, opId));
    setEvidence(opId, 20);
    expect((await budgetLadderMiddleware.beforeTurn!(ctxAt(80, opId))).kind).toBe("continue");
    setEvidence(opId, 45);
    expect((await budgetLadderMiddleware.beforeTurn!(ctxAt(120, opId))).kind).toBe("continue");
  });

  it("asks for a self-assessment at a rung with nothing new, without naming a percentage or a budget", async () => {
    setEvidence(opId, 5);
    await budgetLadderMiddleware.beforeTurn!(ctxAt(40, opId));
    const r = await budgetLadderMiddleware.beforeTurn!(ctxAt(80, opId));
    expect(r.kind).toBe("nudge");
    expect((r as { reason?: string }).reason).toBe("budget-ladder");
    const message = (r as { message: string }).message;
    expect(message).toContain("produced nothing new");
    expect(message).toContain("What is the goal");
    expect(message).not.toMatch(/\d+%|budget/i);
  });

  it("checks each rung at most once", async () => {
    setEvidence(opId, 5);
    await budgetLadderMiddleware.beforeTurn!(ctxAt(40, opId));
    expect((await budgetLadderMiddleware.beforeTurn!(ctxAt(80, opId))).kind).toBe("nudge");
    expect((await budgetLadderMiddleware.beforeTurn!(ctxAt(81, opId))).kind).toBe("continue");
    expect((await budgetLadderMiddleware.beforeTurn!(ctxAt(90, opId))).kind).toBe("continue");
  });

  it("fires again in every checkpoint stretch, at 200, 240 and 280 for a budget of 160, and at no other step", async () => {
    setEvidence(opId, 5);
    const fired: Array<[number, string | undefined]> = [];
    for (let turn = 0; turn < 480; turn++) {
      const r = await budgetLadderMiddleware.beforeTurn!(ctxAt(turn, opId));
      if (r.kind === "nudge") fired.push([turn, r.reason]);
    }
    expect(fired).toEqual([
      [80, "budget-ladder"], [120, "budget-ladder-dry"],
      [200, "budget-ladder"], [240, "budget-ladder-dry"], [280, "budget-ladder"],
      [360, "budget-ladder-dry"], [400, "budget-ladder"], [440, "budget-ladder-dry"],
    ]);
  });

  it("stays silent in a later stretch while the op keeps learning", async () => {
    for (let turn = 0; turn < 320; turn++) {
      if (turn % 20 === 0) learn(opId, 1);
      expect((await budgetLadderMiddleware.beforeTurn!(ctxAt(turn, opId))).kind).toBe("continue");
    }
  });

  it("an op resumed past several rungs is checked once, not once per rung on the next turns", async () => {
    setEvidence(opId, 5);
    for (const turn of [285, 286, 287]) {
      expect((await budgetLadderMiddleware.beforeTurn!(ctxAt(turn, opId))).kind).toBe("continue");
    }
  });

  it("skips the ladder entirely on a small budget", async () => {
    const ctx = makeCanonicalLoopContext({
      turnIdx: 30,
      op: {
        id: opId,
        contextPack: {
          task: { description: "", successCriteria: [], constraints: [], notWhatToRedo: [] },
          context: { recentTurns: [], referencedFiles: [], memoryHits: [], agentsRules: "" },
          capabilities: {},
          budget: { maxIterations: 12, maxTokens: 0, maxWallTimeMs: 0, maxSelfEditCalls: 0 },
          routing: { lane: "agent" },
          secrets: { allowed: [] },
        },
      },
    });
    expect((await budgetLadderMiddleware.beforeTurn!(ctx)).kind).toBe("continue");
  });
});

describe("budget-ladder — dry-rung stop", () => {
  it("tells the agent to stop and ask after two rungs with no new evidence", async () => {
    setEvidence(opId, 40);
    // 25% — first rung, no prior count to compare against: silent.
    const first = await budgetLadderMiddleware.beforeTurn!(ctxAt(40, opId));
    expect(first.kind).toBe("continue");
    // 50% — evidence unchanged: one dry rung, the self-assessment.
    const second = await budgetLadderMiddleware.beforeTurn!(ctxAt(80, opId));
    expect((second as { reason?: string }).reason).toBe("budget-ladder");
    // 75% — a second consecutive dry rung: stop and ask.
    const third = await budgetLadderMiddleware.beforeTurn!(ctxAt(120, opId));
    expect(third.kind).toBe("nudge");
    expect((third as { reason?: string }).reason).toBe("budget-ladder-dry");
    expect((third as { message: string }).message).toContain("no new information");
  });

  it("does not fire the dry stop while the op keeps learning", async () => {
    setEvidence(opId, 10);
    await budgetLadderMiddleware.beforeTurn!(ctxAt(40, opId));
    setEvidence(opId, 25); // learned something between rungs
    await budgetLadderMiddleware.beforeTurn!(ctxAt(80, opId));
    setEvidence(opId, 60); // and again
    const third = await budgetLadderMiddleware.beforeTurn!(ctxAt(120, opId));
    expect(third.kind).toBe("continue");
  });

  it("a flat rung followed by progress starts over: the next flat rung asks, it does not stop", async () => {
    setEvidence(opId, 10);
    await budgetLadderMiddleware.beforeTurn!(ctxAt(40, opId));
    const flat = await budgetLadderMiddleware.beforeTurn!(ctxAt(80, opId));
    expect((flat as { reason?: string }).reason).toBe("budget-ladder");
    setEvidence(opId, 30); // the op moved again after being asked
    expect((await budgetLadderMiddleware.beforeTurn!(ctxAt(120, opId))).kind).toBe("continue");
  });

  it("cannot fire anything on the first rung alone", async () => {
    setEvidence(opId, 0); // no evidence at all yet
    const first = await budgetLadderMiddleware.beforeTurn!(ctxAt(40, opId));
    expect(first.kind).toBe("continue");
  });

  it("keeps a productive op alive past the memory's cap of distinct results, where the Set size would have called it dry", async () => {
    const loop = loopOf(opId);
    const kindAt = async (turn: number) => (await budgetLadderMiddleware.beforeTurn!(ctxAt(turn, opId))).kind;

    // 25% rung: already past the cap — the Set is saturated from here on.
    learn(opId, NOVELTY_MEMORY + 14);
    expect(loop.seenResultSigs.size).toBe(NOVELTY_MEMORY);
    expect(await kindAt(40)).toBe("continue");

    // 50% rung: 40 more distinct results. The Set's size has not moved; the
    // counter has. Reading .size here would count this as the first dry rung.
    learn(opId, 40);
    expect(loop.seenResultSigs.size).toBe(NOVELTY_MEMORY);
    expect(loop.progressTotal).toBe(NOVELTY_MEMORY + 54);
    expect(await kindAt(80)).toBe("continue");

    // 75% rung: still learning every turn. Under .size this would be the
    // second consecutive dry rung and the op would be told to stop.
    learn(opId, 40);
    expect(loop.seenResultSigs.size).toBe(NOVELTY_MEMORY);
    expect(loop.progressTotal).toBe(NOVELTY_MEMORY + 94);
    expect(await kindAt(120)).toBe("continue");
  });

  // Same regression as checkpoint-stop.test.ts "write-only work is progress":
  // the ladder reads the same counter, so write-only scaffolding must never
  // read as two dry rungs here either.
  it("does not call an op dry when every turn between rungs wrote a NEW file", async () => {
    const loop = loopOf(opId);
    const kindAt = async (turn: number) => (await budgetLadderMiddleware.beforeTurn!(ctxAt(turn, opId))).kind;
    let n = 0;
    const scaffold = (files: number) => {
      for (let i = 0; i < files; i++) {
        noteToolResults(
          [{ name: "write", arguments: JSON.stringify({ path: `/w/f-${n++}.ts`, content: `v${n}` }) }],
          loop,
          [{ content: "ok", status: "ok" }],
        );
      }
    };
    scaffold(4);
    expect(await kindAt(40)).toBe("continue");
    scaffold(4);
    expect(await kindAt(80)).toBe("continue");
    scaffold(4);
    expect(await kindAt(120)).toBe("continue"); // neither asked nor stopped
    expect(loop.seenResultSigs.size).toBe(0); // the SET still excludes the write's "ok"
    expect(loop.progressTotal).toBe(12);
  });

  it("still stops honestly past 256 distinct results once the op actually goes dry", async () => {
    const reasonAt = async (turn: number) =>
      (await budgetLadderMiddleware.beforeTurn!(ctxAt(turn, opId)) as { reason?: string }).reason;

    learn(opId, 300);
    expect(await reasonAt(40)).toBeUndefined(); // first rung: silent
    repeat(opId, 20); // nothing new between the rungs
    expect(await reasonAt(80)).toBe("budget-ladder"); // one dry rung
    repeat(opId, 20);
    expect(await reasonAt(120)).toBe("budget-ladder-dry"); // two: stop and ask
  });
});

describe("budget-ladder — waiting is not dryness", () => {
  const POLL = stepWaited([{ tool: "process_status", args: { id: "p1" } }]);

  /** Commit turns up to `turn` as waits or as work, then ask the ladder there. */
  async function reasonAfter(turn: number, waited: boolean): Promise<string | undefined> {
    commitTurnsBefore(turn, opId, waited);
    return (await budgetLadderMiddleware.beforeTurn!(ctxAt(turn, opId)) as { reason?: string }).reason;
  }

  it("a run that only polls across four stretches hears nothing at any step", async () => {
    learn(opId, 1);
    for (let turn = 1; turn <= 4 * MAX; turn++) expect(await reasonAfter(turn, POLL)).toBeUndefined();
  });

  it("dry work gets the assessment at the rung, in the first stretch and after step 160, before the dry stop", async () => {
    learn(opId, 1);
    expect(await reasonAfter(40, false)).toBeUndefined();
    expect(await reasonAfter(80, false)).toBe("budget-ladder");
    learn(opId, 1); // turn 80 learns something: the next 40 dry steps are 81 to 120
    expect(await reasonAfter(120, false)).toBeUndefined();
    commitTurnsBefore(150, opId, true);
    learn(opId, 1); // turn 150
    expect(commitTurnsBefore(200, opId)).toBe(false);
    expect(await reasonAfter(200, false)).toBe("budget-ladder");
  });

  it("sees the turns before the rung's own: 40 dry turns up to turn 79 count at 80, 39 do not", async () => {
    const other = `${opId}-later`;
    for (const [id, learnedAt, reason] of [[opId, 39, "budget-ladder"], [other, 40, undefined]] as const) {
      learn(id, 1);
      await budgetLadderMiddleware.beforeTurn!(ctxAt(learnedAt === 39 ? 39 : 40, id));
      learn(id, 1); // the result of turn `learnedAt`, committed with it
      if (learnedAt === 39) await budgetLadderMiddleware.beforeTurn!(ctxAt(40, id));
      expect((await budgetLadderMiddleware.beforeTurn!(ctxAt(80, id)) as { reason?: string }).reason).toBe(reason);
    }
  });

  it("a span part waiting and part work is judged on the work, which carries over to a later rung", async () => {
    learn(opId, 1);
    commitTurnsBefore(26, opId); // turn 0 learned, turns 1 to 25 are dry: 25
    expect(await reasonAfter(40, true)).toBeUndefined();
    commitTurnsBefore(54, opId); // 14 more: 39
    expect(await reasonAfter(80, true)).toBeUndefined();
    commitTurnsBefore(81, opId); // the 40th
    expect(await reasonAfter(120, true)).toBe("budget-ladder");
  });

  it("once asked, an op that goes on waiting is not told to stop", async () => {
    learn(opId, 1);
    await reasonAfter(40, false);
    expect(await reasonAfter(80, false)).toBe("budget-ladder");
    for (const turn of [120, 200, 240, 280, 360]) expect(await reasonAfter(turn, true)).toBeUndefined();
  });
});
