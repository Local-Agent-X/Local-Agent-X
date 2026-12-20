/**
 * A worker has no fixed call allowance; it is stopped by the repeat brake
 * (one call, one result, REPEAT_BRAKE_TURNS turns in a row) or the turn
 * backstop, each as PARTIAL with its work kept. A poll whose result moves, an
 * update_plan advance, and a worker that keeps changing what it does are
 * never stopped by the brake; the chat lane is never stopped by either.
 */
import { afterEach, describe, expect, it } from "vitest";
import type { Op } from "../ops/types.js";
import { REPEAT_BRAKE_TURNS, WORKER_TURN_BACKSTOP, evaluateRepeatBrake, evaluateTurnBackstop, noteTurnForRepeatBrake } from "./worker-budget.js";
import { evaluatePerTurnStop } from "./work-check-in.js";
import { checkpointStopFromEvents, describeCheckpointStop } from "./checkpoint-stop.js";
import { _resetMiddlewareStates } from "./middlewares/state.js";
import { loopDetectionMiddleware } from "./middlewares/loop-detection.js";
import type { CanonicalEvent } from "./types.js";

let seq = 0;
function op(lane: Op["lane"] = "agent"): Op {
  const id = `op-budget-${++seq}`;
  return { id, lane, contextPack: { routing: { lane } } } as unknown as Op;
}

const call = (name: string, args: unknown) => ({ name, arguments: JSON.stringify(args) });

afterEach(() => _resetMiddlewareStates());

describe("the repeat brake", () => {
  it(`stops a worker that made one call with one result ${REPEAT_BRAKE_TURNS} turns in a row`, () => {
    const o = op();
    for (let i = 1; i <= REPEAT_BRAKE_TURNS; i++) {
      expect(evaluateRepeatBrake(o).stop).toBe(false);
      noteTurnForRepeatBrake(o.id, [call("read", { path: "a.ts" })], [{ content: "same bytes", status: "ok" }]);
    }
    const d = evaluateRepeatBrake(o);
    expect(d).toMatchObject({ stop: true, reason: "repeated-call" });
    expect(d.detail).toContain("read");
  });

  it("never stops a poll whose result moves, or an update_plan advance", () => {
    const o = op();
    for (let i = 0; i < 20; i++) {
      noteTurnForRepeatBrake(o.id, [call("process_status", { id: "p1" })], [{ content: `elapsed ${i}s`, status: "ok" }]);
      noteTurnForRepeatBrake(o.id, [call("update_plan", { advance: true })], [{ content: `step ${i + 2} in progress`, status: "ok" }]);
    }
    expect(evaluateRepeatBrake(o).stop).toBe(false);
  });

  it("a different call in between starts the count again", () => {
    const o = op();
    for (let i = 0; i < REPEAT_BRAKE_TURNS - 1; i++) noteTurnForRepeatBrake(o.id, [call("bash", { command: "npm test" })], [{ content: "1 failed" }]);
    noteTurnForRepeatBrake(o.id, [call("edit", { path: "a.ts" })], [{ content: "ok" }]);
    for (let i = 0; i < REPEAT_BRAKE_TURNS - 1; i++) noteTurnForRepeatBrake(o.id, [call("bash", { command: "npm test" })], [{ content: "1 failed" }]);
    expect(evaluateRepeatBrake(o).stop).toBe(false);
  });

  it("never stops the chat lane", () => {
    const o = op("interactive");
    for (let i = 0; i < 10; i++) noteTurnForRepeatBrake(o.id, [call("read", { path: "a" })], [{ content: "x" }]);
    expect(evaluateRepeatBrake(o).stop).toBe(false);
  });

  it("is fed by the loop-detection middleware on worker lanes, after each dispatch", async () => {
    const o = op("agent");
    const ctx = () => ({
      op: o, model: "claude-opus-5-5", turnIdx: 0,
      toolCalls: [{ tool: "read", args: { path: "a.ts" } }],
      toolResults: [{ content: "same bytes", status: "ok" }],
    }) as never;
    for (let i = 0; i < REPEAT_BRAKE_TURNS; i++) await loopDetectionMiddleware.afterToolExecution!(ctx());
    expect((await evaluatePerTurnStop(o, REPEAT_BRAKE_TURNS)).reason).toBe("repeated-call");
  });
});

describe("the turn backstop", () => {
  it(`stops a worker at ${WORKER_TURN_BACKSTOP} model calls and not before`, async () => {
    const o = op();
    expect(evaluateTurnBackstop(o, WORKER_TURN_BACKSTOP - 1).stop).toBe(false);
    expect(evaluateTurnBackstop(o, WORKER_TURN_BACKSTOP)).toMatchObject({ stop: true, reason: "turn-backstop" });
    expect((await evaluatePerTurnStop(o, WORKER_TURN_BACKSTOP)).reason).toBe("turn-backstop");
    expect(evaluateTurnBackstop(op("interactive"), 10_000).stop).toBe(false);
  });
});

describe("a budget stop reads back as PARTIAL, work kept", () => {
  it("both reasons survive the event round-trip and name the follow-up", () => {
    for (const reason of ["repeated-call", "turn-backstop"] as const) {
      const events = [{ type: "iteration_checkpoint", body: { continuing: false, completedTurns: 300, stopReason: reason, stopDetail: "d" } }] as unknown as CanonicalEvent[];
      const facts = checkpointStopFromEvents(events);
      expect(facts?.reason).toBe(reason);
      const line = describeCheckpointStop("op_x", facts!);
      expect(line).toMatch(/^PARTIAL/);
      expect(line).toContain("its work is saved");
    }
  });
});
