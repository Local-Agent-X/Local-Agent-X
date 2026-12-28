/**
 * Lane-policy wiring for the loop-detection middleware. This is the layer the
 * grok `ls workspace/apps/` spin slipped through: the middleware was gated to
 * non-interactive lanes, so a user chat had no auto loop-breaker at all. These
 * lock that it now runs on interactive (nudge-only) while workers pivot.
 */

import { describe, it, expect } from "vitest";
import { loopDetectionMiddleware } from "./loop-detection.js";
import type { CanonicalLoopContext } from "./types.js";
import { makeCanonicalLoopContext } from "./ctx.test-helper.js";
import { getMiddlewareState } from "./state.js";
import { createLoopState, type LoopState } from "../../agent-guards/index.js";

let _op = 0;
const opId = () => `op-loop-test-${++_op}`;
const lsCall = { tool: "bash", args: { cmd: "ls workspace/apps/" } };

function ctxFor(
  op: string,
  lane: string,
  results: { content: string; status?: "ok" }[],
  call: { toolCallId?: string; tool: string; args: unknown } = lsCall,
  // Real turns have distinct indices; the worker-lane pivot ceiling offers at
  // most one pivot per turn, so a fixture replaying N turns must number them.
  turnIdx = 1,
  // loopGuardTier: grok-4.3 → strong; a 32B local model → medium.
  model = "grok-4.3",
): CanonicalLoopContext {
  // The ids and tool names below are filled in to satisfy the real ToolCall /
  // CanonicalToolResultView shapes, which the old blanket
  // `as unknown as CanonicalLoopContext` let this fixture skip. Neither is read
  // here — noteToolResults keys on content + status only.
  const toolCallId = call.toolCallId ?? "tc";
  return makeCanonicalLoopContext({
    op: { id: op, lane },
    model,
    toolCalls: [{ ...call, toolCallId }],
    toolResults: results.map((r, i) => ({
      toolName: call.tool,
      toolCallId: `${toolCallId}-${i}`,
      content: r.content,
      status: r.status,
    })),
    turnIdx,
    toolNames: new Set<string>(),
    onEvent: () => {},
  });
}

// Drive N turns of the same `ls` call through both hooks, as the loop does.
async function spin(op: string, lane: string, turns: number, result: (i: number) => string) {
  const kinds: string[] = [];
  for (let i = 0; i < turns; i++) {
    const ctx = ctxFor(op, lane, [{ content: result(i) }], lsCall, i + 1);
    kinds.push((await loopDetectionMiddleware.afterModelCall!(ctx)).kind);
    await loopDetectionMiddleware.afterToolExecution!(ctx);
  }
  return kinds;
}

describe("loop-detection middleware — lane policy", () => {
  // The first warnings are nudges, so a turn the user wants is not killed on
  // one repeat; a model that makes the same call through two warnings is ended.
  it("interactive: nudges a same-call/same-result spin twice, then ends the turn", async () => {
    const kinds = await spin(opId(), "interactive", 12, () => "identical");
    const end = kinds.indexOf("abort");
    expect(end).toBeGreaterThan(0);
    expect(kinds.slice(0, end).filter((k) => k === "nudge")).toHaveLength(2);
  });

  it("build (worker): arms after completed evidence and pivots before another model call", async () => {
    const op = opId();
    let completed: { kind: string; [key: string]: unknown } = { kind: "continue" };
    for (let i = 0; i < 3; i++) {
      const ctx = ctxFor(op, "build", [{ content: "identical", status: "ok" }], lsCall, i + 1);
      expect((await loopDetectionMiddleware.afterModelCall!(ctx)).kind).toBe("continue");
      completed = await loopDetectionMiddleware.afterToolExecution!(ctx);
    }
    expect(completed.kind).toBe("nudge");
    expect(completed.reason).toBe("strategy-pivot");
    expect((completed as { metadata?: { strategyPivot?: { strategyId: string } } }).metadata?.strategyPivot?.strategyId)
      .toBe("theory-falsification");
    expect((await loopDetectionMiddleware.beforeTurn!(ctxFor(op, "build", []))).kind).toBe("continue");
  });

  it("interactive: leaves a changing-result repeat alone", async () => {
    const kinds = await spin(opId(), "interactive", 6, i => "output-" + i);
    expect(kinds.every(k => k === "continue")).toBe(true);
  });

  it("worker blocks a repeated committing key before dispatch despite a changing acknowledgement", async () => {
    const op = opId();
    const firstCall = {
      toolCallId: "calendar-1",
      tool: "calendar_create_event",
      args: { title: "Review", when: "tomorrow" },
    };
    const first = ctxFor(op, "build", [{ content: "created-id-1", status: "ok" }], firstCall);
    expect((await loopDetectionMiddleware.afterModelCall!(first)).kind).toBe("continue");
    expect((await loopDetectionMiddleware.afterToolExecution!(first)).kind).toBe("continue");

    const repeated = ctxFor(op, "build", [{ content: "created-id-2", status: "ok" }], {
      ...firstCall,
      toolCallId: "calendar-2",
    }, 2);
    const verdict = await loopDetectionMiddleware.afterModelCall!(repeated);
    expect(verdict.kind).toBe("nudge");
    expect((verdict as { skipToolDispatch?: boolean }).skipToolDispatch).toBe(true);
    expect(repeated.toolCalls).toHaveLength(0);
  });
});

// Shop Helper, 2026-11-28: one repeat in a fourteen-call batch dropped all
// fourteen, the worker was told they "may or may not have run", and it sent
// the batch again, four times.
describe("loop-detection middleware — a stale repeat in a batch", () => {
  const write = (id: string, path: string, content: string) => ({ toolCallId: id, tool: "write", args: { path, content } });
  const batch = (op: string, turnIdx: number, calls: Array<{ toolCallId: string; tool: string; args: unknown }>) =>
    makeCanonicalLoopContext({
      op: { id: op, lane: "build" },
      model: "grok-4.3",
      toolCalls: calls,
      toolResults: calls.map((c) => ({ toolName: c.tool, toolCallId: c.toolCallId, content: `wrote ${c.toolCallId}`, status: "ok" as const })),
      turnIdx,
      toolNames: new Set<string>(),
      onEvent: () => {},
    });

  it("holds back only the repeat, runs the rest, and says which call was held", async () => {
    const op = opId();
    const t1 = batch(op, 1, [write("w1", "firebase.json", "ports A")]);
    expect((await loopDetectionMiddleware.afterModelCall!(t1)).kind).toBe("continue");
    await loopDetectionMiddleware.afterToolExecution!(t1);

    const t2 = batch(op, 2, [write("w2", "firebase.json", "ports A"), write("w3", "tsconfig.json", "{}"), write("w4", "vite.config.ts", "export default {}")]);
    const verdict = await loopDetectionMiddleware.afterModelCall!(t2);
    expect(verdict).toMatchObject({ kind: "nudge", reason: "repeat-withheld" });
    expect((verdict as { skipToolDispatch?: boolean }).skipToolDispatch).toBeUndefined();
    expect((verdict as { message: string }).message).toContain("1 of your calls was not run (write)");
    expect(t2.toolCalls.map((c) => c.toolCallId)).toEqual(["w3", "w4"]);
  });

  it("runs a call that puts a file back to an earlier version, and a re-run after another change", async () => {
    const op = opId();
    const turns = [
      [write("a", "firebase.json", "ports A"), { toolCallId: "i1", tool: "process_start", args: { command: "npm install" } }],
      [write("b", "firebase.json", "ports B")],
      [write("c", "firebase.json", "ports A"), { toolCallId: "i2", tool: "process_start", args: { command: "npm install" } }, write("d", "tsconfig.json", "{}")],
    ];
    for (const [i, calls] of turns.entries()) {
      const ctx = batch(op, i + 1, calls);
      expect((await loopDetectionMiddleware.afterModelCall!(ctx)).kind, `turn ${i + 1}`).toBe("continue");
      expect(ctx.toolCalls).toHaveLength(calls.length);
      await loopDetectionMiddleware.afterToolExecution!(ctx);
    }
  });
});

// ice-spill on qwen4 (scoreboard 2026-12-11): read_console at steps 7, 11 and
// 29 with other calls between, so exact-repeat never saw two in a row.
describe("loop-detection middleware — a read-only call that returns a known result", () => {
  it("tells the model after the call comes back unchanged, on every lane", async () => {
    for (const lane of ["interactive", "build"]) {
      const op = opId();
      const consoleCall = { tool: "browser", args: { action: "read_console" } };
      const refusal = [{ content: "Console capture is not supported on the external-Chrome backend.", status: "ok" as const }];
      const turns: Array<[typeof consoleCall, typeof refusal]> = [
        [consoleCall, refusal],
        [{ tool: "browser", args: { action: "screenshot" } }, [{ content: "image A", status: "ok" }]],
        [consoleCall, refusal],
      ];
      const after: Array<{ kind: string; reason?: string; message?: string }> = [];
      for (const [i, [call, results]] of turns.entries()) {
        const ctx = ctxFor(op, lane, results, call, i + 1);
        await loopDetectionMiddleware.afterModelCall!(ctx);
        after.push(await loopDetectionMiddleware.afterToolExecution!(ctx) as { kind: string; reason?: string; message?: string });
      }
      expect(after.slice(0, 2).map((r) => r.kind), lane).toEqual(["continue", "continue"]);
      expect(after[2], lane).toMatchObject({ kind: "nudge", reason: "known-result-repeat" });
      expect(after[2].message).toContain('browser {"action":"read_console"} (same result as step 2)');
    }
  });
});

// Reviewer probes: waiting on a process or a booting server returns the same
// answer by design, and must not be told "the call cannot work here".
describe("loop-detection middleware — polling is not a known-result repeat", () => {
  it("stays quiet on process_status and on a localhost health check, on every lane", async () => {
    for (const lane of ["interactive", "build"]) {
      const op = opId();
      const poll = { tool: "process_status", args: { session_id: "s1" } };
      const health = { tool: "bash", args: { command: "curl -s localhost:3000/health" } };
      const turns: Array<[{ tool: string; args: unknown }, string]> = [
        [poll, "[running=true, exit_code=null, total_bytes=0]"],
        [health, "curl: (7) Failed to connect to localhost port 3000: Connection refused"],
        [poll, "[running=true, exit_code=null, total_bytes=0]"],
        [health, "curl: (7) Failed to connect to localhost port 3000: Connection refused"],
        [poll, "[running=true, exit_code=null, total_bytes=0]"],
      ];
      for (const [i, [call, content]] of turns.entries()) {
        const ctx = ctxFor(op, lane, [{ content, status: "ok" }], call, i + 1);
        await loopDetectionMiddleware.afterModelCall!(ctx);
        const r = await loopDetectionMiddleware.afterToolExecution!(ctx) as { kind: string; reason?: string };
        expect(r.reason, `${lane} turn ${i + 1}`).not.toBe("known-result-repeat");
      }
    }
  });
});

// One pivot per turn, whichever detector armed it. The ceiling guard in
// afterToolExecution compares `lastPivotTurn` to the turn; a NON-cycle pivot
// must stamp it too, or a pivot offered at beforeTurn is followed by a second
// one from the post-dispatch re-arm in the same turn (the reviewer's surviving
// mutant: "non-cycle pivots stop stamping lastPivotTurn").
describe("loop-detection middleware — at most one pivot per turn, non-cycle pivots included", () => {
  it("a non-cycle pivot offered at beforeTurn is not followed by a second offer from afterToolExecution", async () => {
    const op = opId();
    const poll = { toolCallId: "poll", tool: "http_request", args: { url: "https://x/jobs/1" } };
    const pending = '{"status":"pending"}';
    // Turn 1: first sighting of the result — novel, nothing arms.
    const t1 = ctxFor(op, "build", [{ content: pending, status: "ok" }], poll, 1, "qwen3:32b");
    expect((await loopDetectionMiddleware.afterModelCall!(t1)).kind).toBe("continue");
    expect((await loopDetectionMiddleware.afterToolExecution!(t1)).kind).toBe("continue");

    // A non-cycle pivot left pending for the next turn (the shape a re-arm on
    // an already-pivoted turn leaves behind).
    const state = getMiddlewareState<LoopState>(op, "loop-detection", createLoopState);
    state.pendingStrategyPivot = "exact-repeat";
    state.pendingPivotFromCycle = false;

    // Turn 2: beforeTurn offers it; the identical poll result then re-arms
    // exact-repeat (medium tier) in afterToolExecution — same turn, no offer.
    const t2 = ctxFor(op, "build", [{ content: pending, status: "ok" }], poll, 2, "qwen3:32b");
    const offers: string[] = [];
    for (const phase of ["beforeTurn", "afterModelCall", "afterToolExecution"] as const) {
      const verdict = await loopDetectionMiddleware[phase]!(t2);
      expect(verdict.kind).not.toBe("abort");
      if (verdict.kind === "nudge" && verdict.reason === "strategy-pivot") offers.push(phase);
    }
    expect(offers).toEqual(["beforeTurn"]);
    // The re-armed pivot waits for the next turn rather than piling on.
    expect(state.pendingStrategyPivot).not.toBeNull();
    expect((await loopDetectionMiddleware.beforeTurn!(ctxFor(op, "build", [], poll, 3, "qwen3:32b"))).kind).toBe("nudge");
  });
});

describe("a memory save made again with another quote", () => {
  const turn = async (op: string, lane: string, turnIdx: number, args: Record<string, unknown>) => {
    const ctx = ctxFor(op, lane, [{ content: "Already saved as #1", status: "ok" }], { tool: "remember", args }, turnIdx);
    const before = await loopDetectionMiddleware.afterModelCall!(ctx);
    const ran = ctx.toolCalls.length;
    await loopDetectionMiddleware.afterToolExecution!(ctx);
    return { kind: before.kind, ran };
  };

  it("is the same call to the chat's guard, which ends the spin; other saves are not", async () => {
    const spinOf = async (args: (i: number) => Record<string, unknown>) => {
      const op = opId();
      const kinds: string[] = [];
      for (let i = 0; i < 12; i++) kinds.push((await turn(op, "interactive", i + 1, args(i))).kind);
      return kinds;
    };
    const plain = await spinOf(() => ({ content: "A" }));
    expect(plain).toContain("abort");
    expect(await spinOf((i) => ({ content: "A", quote: `words ${i}` }))).toEqual(plain);
    expect(await spinOf((i) => ({ content: `A ${i}`, quote: "words" }))).not.toContain("abort");
  });

  it("is the same call to a worker's guard", async () => {
    const turnsOf = async (args: (i: number) => Record<string, unknown>) => {
      const op = opId();
      const seen: unknown[] = [];
      for (let i = 0; i < 5; i++) seen.push(await turn(op, "build", i + 1, args(i)));
      return seen;
    };
    const plain = await turnsOf(() => ({ content: "A" }));
    expect(plain.some((t) => (t as { kind: string }).kind !== "continue")).toBe(true);
    expect(await turnsOf((i) => ({ content: "A", quote: `words ${i}` }))).toEqual(plain);
  });
});
