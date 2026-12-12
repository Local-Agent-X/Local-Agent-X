// Property tests for the turn loop's exact-repeat guard
// (src/agent-guards/loop-detection.ts). One "turn" is checkToolLoops before
// dispatch followed by noteToolResults after it, the order the loop uses.
import { describe, it, expect } from "vitest";
import fc from "fast-check";
import {
  checkToolLoops,
  createLoopState,
  noteToolResults,
  SPIRALABLE_TOOLS,
  type LoopState,
} from "../../src/agent-guards/loop-detection.js";

// Fixed seed so CI runs are reproducible; FC_SEED / FC_NUM_RUNS widen a local sweep.
const FC_PARAMS = {
  seed: Number(process.env.FC_SEED ?? 20261211),
  numRuns: Number(process.env.FC_NUM_RUNS ?? 100),
};

type Call = { name: string; arguments: string };
type Tier = "weak" | "medium" | "strong";

// Read-only tool names outside the discovery-spiral and search detectors, so
// the only guard a repeat can trip is the one under test.
const toolName = fc
  .stringMatching(/^[a-z][a-z_]{2,12}$/)
  .filter((n) => !SPIRALABLE_TOOLS.has(n) && !/search|grep|glob|find|fetch|browser/.test(n))
  .map((n) => `probe_${n}`);
const argsJson = fc
  .dictionary(fc.stringMatching(/^[a-z]{1,6}$/), fc.oneof(fc.string({ maxLength: 12 }), fc.integer()), { maxKeys: 3 })
  .map((o) => JSON.stringify(o));
const call: fc.Arbitrary<Call> = fc.record({ name: toolName, arguments: argsJson });
const tier = fc.constantFrom<Tier>("weak", "medium", "strong");

function turn(state: LoopState, calls: Call[], result: string, opts: { modelTier: Tier; nudgeOnly?: boolean }) {
  const verdict = checkToolLoops(calls, state, opts);
  noteToolResults(calls, state, calls.map(() => ({ content: result, status: "ok" })), { modelTier: opts.modelTier });
  return verdict;
}

function repeatLimit(t: Tier): number {
  return t === "strong" ? 3 : 2;
}

describe("loop guard: exact repeat (property)", () => {
  it("identical calls with an unchanged result always end the turn by repeatLimit + 1", () => {
    fc.assert(
      fc.property(fc.array(call, { minLength: 1, maxLength: 3 }), fc.string({ maxLength: 40 }), tier, (calls, result, t) => {
        const state = createLoopState();
        let abortedAt = -1;
        for (let i = 1; i <= repeatLimit(t) + 1 && abortedAt < 0; i++) {
          if (turn(state, calls, result, { modelTier: t }).abort) abortedAt = i;
        }
        expect(abortedAt).toBeGreaterThan(0);
      }),
      FC_PARAMS,
    );
  });

  it("interactive lane: identical repeats always warn, then end the turn after the warnings run out", () => {
    fc.assert(
      fc.property(call, fc.string({ maxLength: 40 }), tier, (c, result, t) => {
        const state = createLoopState();
        let nudges = 0;
        let aborted = false;
        for (let i = 0; i < 20 && !aborted; i++) {
          const v = turn(state, [c], result, { modelTier: t, nudgeOnly: true });
          if (v.nudge) nudges++;
          aborted = v.abort;
        }
        expect(nudges).toBeGreaterThan(0);
        expect(aborted).toBe(true);
      }),
      FC_PARAMS,
    );
  });

  it("distinct calls that each return something new never trip a guard", () => {
    fc.assert(
      fc.property(
        fc.uniqueArray(call, { minLength: 2, maxLength: 20, selector: (c) => `${c.name}:${c.arguments}` }),
        tier,
        fc.boolean(),
        (calls, t, nudgeOnly) => {
          const state = createLoopState();
          calls.forEach((c, i) => {
            const v = turn(state, [c], `result #${i} for ${c.name} ${c.arguments}`, { modelTier: t, nudgeOnly });
            expect(v.abort).toBe(false);
            expect(v.nudge).toBeNull();
          });
        },
      ),
      FC_PARAMS,
    );
  });

  it("the same call whose result changes every turn (a poll) is never ended as a repeat", () => {
    fc.assert(
      fc.property(call, fc.integer({ min: 2, max: 15 }), tier, (c, n, t) => {
        const state = createLoopState();
        for (let i = 0; i < n; i++) {
          const v = turn(state, [c], `status at tick ${i}`, { modelTier: t });
          expect(v.abort).toBe(false);
        }
      }),
      FC_PARAMS,
    );
  });
});
