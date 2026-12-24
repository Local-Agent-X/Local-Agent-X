// How an npm step's ending reads to the caller that named it. The cage is
// modelled by its outcome; that the step really goes through it is pinned in
// static-build-run.test.ts and framework-scaffold-run.test.ts.
import { describe, it, expect, beforeEach, vi } from "vitest";

const runCaged = vi.hoisted(() => vi.fn());
vi.mock("./caged-spawn.js", () => ({ runCaged }));

import { runNpmStep, type NpmStepOptions } from "./npm-step.js";
import type { CagedRunOptions, CagedRunOutcome } from "./caged-spawn.js";

const STEPS: NpmStepOptions[] = [
  { label: "scaffold step", progressLabel: "scaffold", timeoutMs: 300_000, toolName: "build_app" },
  { label: "static build", progressLabel: "build", timeoutMs: 240_000, toolName: "app_rebuild" },
];
const ended = (outcome: CagedRunOutcome): void => { runCaged.mockResolvedValue(outcome); };
const failure = (step: NpmStepOptions): Promise<Error & { timedOut?: boolean }> =>
  runNpmStep("npm install", "/app", step).then(() => { throw new Error("the step passed"); }, (e) => e);

beforeEach(() => { runCaged.mockReset(); });

describe.each(STEPS)("runNpmStep as a $label", (step) => {
  it("runs under its own time limit and shows the newest line on its own tool's card", async () => {
    const events: unknown[] = [];
    runCaged.mockImplementation(async (_spec: unknown, opts: CagedRunOptions) => {
      opts.onOutput?.({ stdout: "one\ntwo\n", stderr: "" });
      opts.onOutput?.({ stdout: "one\ntwo\n\n", stderr: "" });
      opts.onOutput?.({ stdout: "one\ntwo\n\nthree\n", stderr: "" });
      return { kind: "exit", code: 0, signal: null, stdout: "", stderr: "", durationMs: 1, sandboxMode: "host" };
    });
    await runNpmStep("npm install", "/app", { ...step, onEvent: (e) => events.push(e) });
    expect(runCaged.mock.calls[0][1]).toMatchObject({ cwd: "/app", timeoutMs: step.timeoutMs, env: { NO_COLOR: "1" } });
    expect(events).toEqual(["two", "three"].map((line) => (
      { type: "tool_progress", toolName: step.toolName, message: `${step.progressLabel}: ${line}` })));
  });

  it("a timeout is marked and carries the last 800 characters of stderr", async () => {
    ended({ kind: "timeout", stdout: "", stderr: `dropped${"x".repeat(800)}\n`, durationMs: step.timeoutMs });
    const e = await failure(step);
    expect(e.message).toBe(`${step.label} timed out after ${step.timeoutMs / 1000}s: npm install\n${"x".repeat(800)}`);
    expect(e.timedOut).toBe(true);
  });

  it("a silent timeout, a stop, an exit code and a failed start each say so, unmarked unless timed out", async () => {
    ended({ kind: "timeout", stdout: "", stderr: "", durationMs: 1 });
    expect((await failure(step)).message).toBe(`${step.label} timed out after ${step.timeoutMs / 1000}s: npm install`);

    ended({ kind: "abort", durationMs: 1 });
    expect((await failure(step)).message).toBe(`${step.label} was stopped: npm install`);

    ended({ kind: "exit", code: 2, signal: null, stdout: "", stderr: "bad\n", durationMs: 1, sandboxMode: "host" });
    const exited = await failure(step);
    expect(exited.message).toBe(`${step.label} exited 2: npm install\nbad`);
    expect(exited.timedOut).toBeUndefined();

    runCaged.mockRejectedValue(new Error("no npm"));
    expect((await failure(step)).message).toBe(`${step.label} failed to start (npm install): no npm`);
  });
});
