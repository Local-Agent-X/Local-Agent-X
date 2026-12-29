/**
 * The test a reviewer would write: try to make a completion gate that hands
 * the working model a model's guess as a fact, without a cast.
 *
 * Part one is checked by the compiler (`tsc --noEmit` and the build both
 * type-check this file): every line under `// @ts-expect-error` is such a gate,
 * and the file stops compiling the day one of them is accepted. Part two is
 * what the types let through, each stopped when it runs.
 */
import { afterEach, describe, expect, it, vi } from "vitest";
// The table first: the gate modules sit in an import cycle that resolves only
// from this entry (finishing-checks.test.ts has the same note).
import "./decide-outcome-gates.js";
import { CONTINUE, type CompletionGateContext } from "./decide-outcome-gate-contract.js";
import { CompletionGate, gateTable, inferredGate, observedGate } from "./decide-outcome-gate-evidence.js";
import { appendNudgeAsUserMessage } from "./nudges.js";
import { insideWatch, noteModelAsk, watchModelAsks } from "../../llm-dispatch/ask-watch.js";
import { classifyWithLLM } from "../../classifiers/classify-with-llm.js";
import { dispatch } from "../../llm-dispatch.js";

const GUESS = "STOP - your code has a bug";
const ctx: CompletionGateContext = { op: { id: "op-gate-evidence" } as never, turnIdx: 0, toolCalls: [], assistantText: "" };

/** Never called: the compiler is the test. */
export function mustNotCompile(real: CompletionGate): void {
  const model = async (): Promise<string> => GUESS;

  // The reviewer's round-one probe: a hand-written gate that calls itself observed.
  // @ts-expect-error a gate is made by observedGate or inferredGate, never written by hand
  const byHand: CompletionGate = { name: "x", evidence: "observed", rests: "command-exit", async evaluate() { await model(); return { reopen: true }; } };
  // @ts-expect-error nor written by hand as inferred
  const byHandInferred: CompletionGate = { name: "x", evidence: "inferred", rests: "request-auditor", evaluate: async () => ({ reopen: true }) };
  // @ts-expect-error the constructor is private
  const constructed = new CompletionGate(Symbol("mint"), "x", "observed", "command-exit", () => CONTINUE);
  // @ts-expect-error so the class cannot be extended either
  class Mine extends CompletionGate {}
  // @ts-expect-error a spread of a real gate is not a gate
  const spread: CompletionGate = { ...real, evaluate: async () => ({ reopen: true }) };
  // @ts-expect-error a gate's evaluate cannot be reassigned
  real.evaluate = async () => ({ reopen: true });
  // @ts-expect-error nor its evidence relabelled
  real.evidence = "observed";

  // @ts-expect-error a reading's gate hands back what the reader raised, not its own words
  const ownWords = inferredGate("x", "request-auditor", async () => GUESS);
  // @ts-expect-error nor round one's free-text basis and finding
  const basisAndFinding = inferredGate("x", "request-auditor", async () => ({ basis: "The harness ran your code and it FAILED.", finding: "STOP." }));
  // @ts-expect-error nor a verdict for the chain: a reading re-opens the turn only through its note
  const bareReopen = inferredGate("x", "request-auditor", async () => ({ reopen: true }));
  // @ts-expect-error the reader is one of READERS, not a name the gate makes up
  const madeUpReader = inferredGate("x", "the harness", async () => null);
  // @ts-expect-error what the harness read is one of OBSERVED
  const madeUpObservation = observedGate("x", "a model's opinion", () => CONTINUE);
  // @ts-expect-error an observed gate hands back a verdict or { note }, not bare text
  const bareText = observedGate("x", "command-exit", () => GUESS);

  // @ts-expect-error the table takes made gates
  const table = gateTable([{ name: "x", evidence: "observed", rests: "command-exit", evaluate: () => CONTINUE }]);
  // @ts-expect-error and cannot be added to
  gateTable([real]).push(real);
  void [byHand, byHandInferred, constructed, Mine, spread, ownWords, basisAndFinding, bareReopen, madeUpReader, madeUpObservation, bareText, table];
}

describe("what the types let through is stopped when it runs", () => {
  afterEach(() => vi.unstubAllGlobals());
  const replaced = async (): Promise<{ reopen: boolean }> => ({ reopen: true });

  it("Object.assign over a gate throws", () => {
    const real = observedGate("real", "command-exit", () => CONTINUE);
    expect(() => Object.assign(real, { evaluate: replaced })).toThrow(TypeError);
    expect(() => Object.assign(real, { evidence: "observed", extra: 1 })).toThrow(TypeError);
    expect(CompletionGate.intact(real)).toBe(true);
  });

  it("the table refuses an `any` that is not a gate, a gate built through a cast, and a gate whose evaluate was redefined", () => {
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const forged: any = { name: "forged", evidence: "observed", rests: "command-exit", evaluate: replaced };
    expect(() => gateTable([forged])).toThrow(/"forged" was not made by observedGate or inferredGate/);
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    expect(() => new (CompletionGate as any)(Symbol("mint"), "x", "observed", "command-exit", replaced)).toThrow(TypeError);
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const anyName: any = "the harness";
    expect(() => inferredGate("x", anyName, async () => null)).toThrow(/is not one of READERS/);
    expect(() => observedGate("x", anyName, () => CONTINUE)).toThrow(/is not in OBSERVED/);
    const redefined = inferredGate("redefined", "request-auditor", async () => null);
    Object.defineProperty(redefined, "evaluate", { value: replaced });
    expect(CompletionGate.intact(redefined)).toBe(false);
    expect(() => gateTable([redefined])).toThrow(/"redefined"/);
  });

  it("a gate's body cannot write its own note, whichever kind it is", async () => {
    const wrote: boolean[] = [];
    const own = (c: CompletionGateContext): void => {
      wrote.push(appendNudgeAsUserMessage(c.op.id, c.turnIdx + 1, GUESS, { name: "x", reason: "x", outcome: "nudge", next: "carry-on" }));
    };
    const reads = inferredGate("reads", "request-auditor", async (c) => { await Promise.resolve(); own(c); return null; });
    const observes = observedGate("observes", "command-exit", (c) => { own(c); return CONTINUE; });
    const later = observedGate("later", "command-exit", async (c) => { await new Promise((r) => setTimeout(r, 1)); own(c); return CONTINUE; });
    expect(await reads.evaluate(ctx)).toEqual({ reopen: false });
    expect(await observes.evaluate(ctx)).toEqual({ reopen: false });
    expect(await later.evaluate(ctx)).toEqual({ reopen: false });
    expect(wrote).toEqual([false, false, false]);
  });

  it("nor by putting the write off until after it has returned", async () => {
    let wrote: boolean | undefined;
    const deferred = observedGate("deferred", "command-exit", (c) => {
      setTimeout(() => { wrote = appendNudgeAsUserMessage(c.op.id, c.turnIdx + 1, GUESS, { name: "x", reason: "x", outcome: "nudge", next: "carry-on" }); }, 1);
      return { reopen: true };
    });
    expect(await deferred.evaluate(ctx)).toEqual({ reopen: true });
    await vi.waitFor(() => expect(wrote).toBe(false));
  });

  it("an observed gate that asks a classifier delivers nothing", async () => {
    process.env.LAX_GATE_EVIDENCE_TEST = "0"; // the classifier answers null without a provider
    const asked = observedGate("asked", "command-exit", async () => {
      await classifyWithLLM({ category: "gate-evidence-test", role: "review", systemPrompt: "s", userPrompt: "u", parse: (raw) => raw, envDisableVar: "LAX_GATE_EVIDENCE_TEST" });
      return { next: "carry-on", note: GUESS };
    });
    expect(await asked.evaluate(ctx)).toEqual({ reopen: false });
    delete process.env.LAX_GATE_EVIDENCE_TEST;
  });

  it("an observed gate that calls dispatch delivers nothing, whether or not the model answered", async () => {
    vi.stubGlobal("fetch", vi.fn(async () => { throw new Error("no network in a test"); }));
    const asked = observedGate("asked", "page-errors", async () => {
      await dispatch({ prompt: "is this page broken?", provider: "ollama", ollamaModel: "none", timeoutMs: 200 }).catch(() => null);
      return { next: "carry-on", note: GUESS };
    });
    expect(await asked.evaluate(ctx)).toEqual({ reopen: false });
  });
});

describe("the watch on the model seams", () => {
  it("counts asks made under it through awaits, in every watch around it", async () => {
    const outer = watchModelAsks("outer", async () => {
      const inner = watchModelAsks("inner", async () => {
        await Promise.resolve();
        noteModelAsk();
        return insideWatch("outer") && insideWatch("inner");
      });
      expect(await inner.result).toBe(true);
      noteModelAsk();
      return inner.asks();
    });
    expect(await outer.result).toBe(1);
    expect(outer.asks()).toBe(2);
    expect(insideWatch("outer")).toBe(false);
  });

  it("follows what the body left running: a timer it started is still the body", async () => {
    const late = new Promise<boolean>((resolve) => {
      watchModelAsks("body", () => { setTimeout(() => resolve(insideWatch("body")), 1); });
    });
    expect(await late).toBe(true);
    expect(insideWatch("body")).toBe(false);
  });
});
