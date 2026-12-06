import { describe, expect, it, vi } from "vitest";
import { PROVIDER_IDS, type ProviderId } from "../../providers/provider-ids.js";
import type { ScoreStep } from "./types.js";

const fake = vi.hoisted(() => ({
  drive: vi.fn(),
  judge: vi.fn(),
}));
vi.mock("./driver.js", () => ({ driveScenario: fake.drive }));
vi.mock("./judge.js", () => ({ judgeScenario: fake.judge }));

import { scoreScenario } from "./scorer.js";

// Provider response boundary: the scorer sees a normalized driver trace,
// regardless of which model produced the browser actions.
const modelCases = {
  codex: "unknown locator engine",
  xai: "malformed selector",
  openai: "locator timed out",
  anthropic: "step planner returned unparseable response",
  "anthropic-api": "step planner timeout",
  local: "planner exceeded the action limit",
  "ollama-cloud": "missing click selector",
  gemini: "missing navigation URL",
  cerebras: "target not actionable",
  custom: "browser page closed",
} satisfies Record<ProviderId, string>;

const opts = {
  scenario: { path: "01-example.md", title: "Example", persona: "", steps: ["Check the result"], passCriteria: "Result visible", raw: "" },
  projectDir: "unused",
  launch: { start: "", readyUrl: "http://127.0.0.1:4173", readyTimeoutMs: 1000 },
};
const step: ScoreStep = {
  index: 1, text: "Check the result", status: "fail", action: "assert-text", outcome: "expected text missing",
  consoleErrors: [], networkFailures: [],
};
const trace = (steps: ScoreStep[]) => ({ steps, finalUrl: opts.launch.readyUrl, stepScreenshots: [], finalScreenshotBase64: "" });

describe("scenario scoring at the provider-independent driver boundary", () => {
  it.each(PROVIDER_IDS)("%s: a driver error is unverified, but an observed failed assertion cannot pass", async provider => {
    fake.judge.mockClear();
    const broken = { ...step, driverError: modelCases[provider] };
    fake.drive.mockResolvedValueOnce(trace([broken]));
    const incomplete = await scoreScenario(opts);
    expect(incomplete).toMatchObject({ passed: false, abortReason: expect.stringContaining(modelCases[provider]), steps: [broken] });
    expect(fake.judge).not.toHaveBeenCalled();

    fake.drive.mockResolvedValueOnce(trace([step]));
    fake.judge.mockResolvedValueOnce({ score: 10, reasoning: "looks good", metCriteria: [], failedCriteria: [] });
    const failed = await scoreScenario(opts);
    expect(failed.passed).toBe(false);
    expect(failed.abortReason).toBeUndefined();
    expect(fake.judge).toHaveBeenCalledOnce();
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
