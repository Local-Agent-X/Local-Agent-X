// A worker whose model account refused the request stops the build once, with
// what to fix (model-account.ts; Shop Helper's Grok credits, 2026-11-27).
import { afterEach, describe, expect, it, vi } from "vitest";
import { _setBusyModelWaitsForTests, modelAccountProblem, modelAccountStop, modelBusy, runThroughBusyModel } from "./model-account.js";
import { chunkProcessFailureOutcome } from "./run-chunk-once.js";

const OUT_OF_CREDITS = '[Agent did not finish: the run failed: transport_error: 402 "You have run out of credits or need a Grok subscription. Add credits at https://grok.com/"]';

describe("a model account that cannot run a worker", () => {
  it("is told apart from a worker that crashed or timed out", () => {
    expect(modelAccountProblem(OUT_OF_CREDITS)).toContain("is out of credits or has no active plan");
    expect(modelAccountProblem("401 Unauthorized: invalid api key")).toContain("is not signed in");
    expect(modelAccountProblem("agent threw: cannot read properties of undefined")).toBeNull();
    expect(modelAccountProblem("timed out after 900s")).toBeNull();
    expect(modelAccountProblem(undefined)).toBeNull();
  });

  it("halts the chunk with what to fix, where a crash would be retried", () => {
    const blocked = chunkProcessFailureOutcome(2, { exitCode: 1, durationMs: 900, error: OUT_OF_CREDITS }, false)!;
    expect(blocked.action).toBe("halt");
    expect(blocked.findings[0]).toMatchObject({ gate: "model-account", action: "halt" });
    expect(modelAccountStop(blocked)).toContain("Fix the account, then Resume");
    expect(modelAccountStop(blocked)).toContain("You have run out of credits");
    const crashed = chunkProcessFailureOutcome(2, { exitCode: 1, durationMs: 900, error: "agent threw" }, false)!;
    expect(crashed.action).toBe("push_back");
    expect(modelAccountStop(crashed)).toBeNull();
  });

  it("an owner's stop is a stop, whatever the worker's last error said", () => {
    expect(chunkProcessFailureOutcome(2, { exitCode: 130, durationMs: 900, error: OUT_OF_CREDITS }, true)!.findings[0].gate).toBe("worker-run");
  });
});

// A provider that turns a worker away is waited out by the harness: the round
// is not spent, and only a provider busy after every wait stops the build.
describe("a worker the model provider turns away", () => {
  const busy = { exitCode: 1, error: "429 Too Many Requests: rate limit reached for requests" };
  const done = { exitCode: 0, chunkReport: { status: "done" } };
  afterEach(() => _setBusyModelWaitsForTests(null));

  it("reads a rate limit or an overload as busy, and a code failure or an account problem as not", () => {
    expect(modelBusy(busy.error)).toBe(true);
    expect(modelBusy("529 overloaded_error: Overloaded")).toBe(true);
    expect(modelBusy("TypeError: cannot read properties of undefined")).toBe(false);
    expect(modelBusy("402 billing: credit balance is too low")).toBe(false);
  });

  it("runs the worker again after a wait, going on from the run that was turned away", async () => {
    _setBusyModelWaitsForTests([1, 1]);
    const again = vi.fn(async () => done as typeof busy & typeof done);
    const waits: number[] = [];
    const { run, stillBusy } = await runThroughBusyModel(async () => busy as never, again, undefined, (ms) => waits.push(ms));
    expect(run).toBe(done);
    expect(stillBusy).toBeNull();
    expect(again).toHaveBeenCalledWith(busy, 1);
    expect(waits).toEqual([1]);
  });

  it("stops the build with the provider's words when it is still busy after every wait", async () => {
    _setBusyModelWaitsForTests([1, 1]);
    const again = vi.fn(async () => busy);
    const { stillBusy } = await runThroughBusyModel(async () => busy, again);
    expect(again).toHaveBeenCalledTimes(2);
    expect(stillBusy).toContain("no fix round was spent on it");
    expect(stillBusy).toContain("429 Too Many Requests");
  });

  it("does not wait on a run that reported, failed for its own reasons, or was stopped", async () => {
    _setBusyModelWaitsForTests([1]);
    const again = vi.fn(async () => done as never);
    await runThroughBusyModel(async () => ({ ...busy, chunkReport: {} }), again);
    await runThroughBusyModel(async () => ({ exitCode: 1, error: "worker crashed" }), again);
    const stopped = new AbortController();
    stopped.abort();
    await runThroughBusyModel(async () => busy, again, stopped.signal);
    expect(again).not.toHaveBeenCalled();
  });
});
