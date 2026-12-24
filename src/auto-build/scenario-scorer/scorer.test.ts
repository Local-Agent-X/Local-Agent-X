// What a scenario's report says given the driver's trace. The scorer runs no
// model of its own here (the driver and judge are stand-ins), so no provider
// is involved: the step planner's per-provider behaviour is the driver's.
import { errors } from "playwright";
import { describe, expect, it, vi } from "vitest";
import type { ScoreStep } from "./types.js";

const fake = vi.hoisted(() => ({
  drive: vi.fn(),
  judge: vi.fn(),
}));
vi.mock("./driver.js", () => ({ driveScenario: fake.drive }));
vi.mock("./judge.js", () => ({ judgeScenario: fake.judge }));
// For the suite run below: no dev server is started and no scenario file read.
vi.mock("./app-launcher.js", () => ({
  LaunchRefused: class extends Error {},
  launchApp: async () => ({ proc: { exitCode: null }, stop: async () => {}, stdout: [], stderr: [], url: "http://127.0.0.1:4173" }),
}));
vi.mock("./parser.js", () => ({ parseScenarioFile: (path: string) => ({ ...opts.scenario, path, title: path }) }));

import { scoreScenarioFiles } from "./phase-gate-runner.js";
import { scoreScenario } from "./scorer.js";
import { appAnswered } from "./step-actions.js";

const opts = {
  scenario: { path: "01-example.md", title: "Example", persona: "", context: "", steps: ["Check the result"], passCriteria: "Result visible", raw: "" },
  projectDir: "unused",
  launch: { start: "", readyUrl: "http://127.0.0.1:4173", readyTimeoutMs: 1000 },
};
const step: ScoreStep = {
  index: 1, text: "Click Save", status: "fail", action: "click → text=Save",
  outcome: "click failed: locator.click: Timeout 30000ms exceeded", consoleErrors: [], networkFailures: [],
};
const trace = (steps: ScoreStep[]) => ({ steps, finalUrl: opts.launch.readyUrl, stepScreenshots: [], finalScreenshotBase64: "" });

describe("scenario report", () => {
  it("a failed step fails the scenario and names it by number, whatever the judge scored", async () => {
    fake.drive.mockResolvedValueOnce(trace([step]));
    fake.judge.mockResolvedValueOnce({ score: 10, reasoning: "looks good", metCriteria: [], failedCriteria: [] });
    const report = await scoreScenario(opts);
    expect(report.passed).toBe(false);
    expect(report.abortReason).toBeUndefined();
    // The criteria go to the builder, who never sees the scenario: no outcome,
    // which quotes it (the selector, the phrase checked).
    expect(report.failedCriteria).toEqual(["step 1 failed in the browser"]);
    expect(report.reasoning).toBe("looks good");
  });

  it("a step the browser could not run leaves the scenario unverified, unjudged", async () => {
    fake.judge.mockClear();
    const broken = { ...step, driverError: "click could not execute: Target page, context or browser has been closed" };
    fake.drive.mockResolvedValueOnce(trace([broken]));
    const report = await scoreScenario(opts);
    expect(report).toMatchObject({ passed: false, abortReason: expect.stringContaining("browser has been closed"), steps: [broken] });
    expect(fake.judge).not.toHaveBeenCalled();
  });

  it("a starting state the judge could not set up leaves the scenario unjudged, never failed", async () => {
    fake.judge.mockClear();
    const setup: ScoreStep = { index: 0, text: "Setup: the app's data is on the phone", status: "skipped", action: "set-storage",
      outcome: "an Android app's saved data cannot be written by the judge", consoleErrors: [], networkFailures: [] };
    fake.drive.mockResolvedValueOnce(trace([setup]));
    const report = await scoreScenario(opts);
    expect(report).toMatchObject({ passed: false, abortReason: expect.stringContaining("could not set up the scenario's starting state") });
    expect(fake.judge).not.toHaveBeenCalled();
  });

  it("never accepts a partial trace after the deadline", async () => {
    fake.judge.mockClear();
    fake.drive.mockImplementationOnce(({ signal }: { signal: AbortSignal }) => new Promise(resolve => {
      signal.addEventListener("abort", () => resolve(trace([])), { once: true });
    }));
    const result = await scoreScenario({ ...opts, timeoutMs: 5 });
    expect(result).toMatchObject({ passed: false, abortReason: expect.stringContaining("deadline") });
    expect(fake.judge).not.toHaveBeenCalled();
  });
});

// The product's rule: a scenario passes at 7 out of 10 when the caller names no
// mark ("Default 7 (per spec)", ScoreOptions.threshold in types.ts).
describe("the pass mark", () => {
  const cleanStep: ScoreStep = { ...step, status: "ok", outcome: "clicked" };
  const judged = (score: number) => {
    fake.drive.mockResolvedValueOnce(trace([cleanStep]));
    fake.judge.mockResolvedValueOnce({ score, reasoning: `judged ${score}`, metCriteria: [], failedCriteria: [] });
  };

  it.each([
    { score: 7, passed: true },
    { score: 6, passed: false },
    { score: 5, passed: false },
  ])("with no mark given, a scenario judged $score/10 has passed: $passed", async ({ score, passed }) => {
    judged(score);
    const report = await scoreScenario(opts);
    expect(report).toMatchObject({ score, passed });
    // A verdict on the app, not a run the harness could not judge.
    expect(report.abortReason).toBeUndefined();
  });

  it.each([
    { score: 6, threshold: 6, passed: true },
    { score: 7, threshold: 8, passed: false },
  ])("a caller's own mark of $threshold replaces it: $score/10 has passed: $passed", async ({ score, threshold, passed }) => {
    judged(score);
    const report = await scoreScenario({ ...opts, threshold });
    expect(report).toMatchObject({ score, passed });
    expect(report.abortReason).toBeUndefined();
  });

  const suite = (scores: number[]) => {
    scores.forEach(judged);
    return scoreScenarioFiles({ projectDir: "unused", launch: opts.launch, scenarioPaths: scores.map((_, i) => `0${i + 1}-example.md`) });
  };

  it("one scenario at 6 fails a suite whose others scored 10: each is held to the mark, never the average", async () => {
    const out = await suite([10, 6, 10]);
    expect(out).toMatchObject({ kind: "failures", failedReports: [{ scenarioPath: "02-example.md", score: 6 }], unjudgedReports: [] });
    expect(out.kind === "failures" && out.reports.map((r) => r.passed)).toEqual([true, false, true]);
  });

  it("a suite whose lowest scenario is at 7 passes", async () => {
    expect(await suite([10, 7, 10])).toMatchObject({ kind: "proceed" });
  });
});

describe("appAnswered: the app's failure, or the harness's", () => {
  it("a wait that ran out, or a page the app would not serve, is the app's", () => {
    expect(appAnswered(new errors.TimeoutError("locator.fill: Timeout 30000ms exceeded."))).toBe(true);
    expect(appAnswered(new Error("page.goto: net::ERR_CONNECTION_REFUSED at http://127.0.0.1:4173/settings"))).toBe(true);
  });
  it("the browser breaking, or a selector the planner wrote wrong, is the harness's", () => {
    expect(appAnswered(new Error("Target page, context or browser has been closed"))).toBe(false);
    expect(appAnswered(new Error('Unexpected token "=" while parsing selector "text=="'))).toBe(false);
  });
});
