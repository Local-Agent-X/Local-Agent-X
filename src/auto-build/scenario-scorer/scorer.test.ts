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
