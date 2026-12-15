// The driver took screenshots and nothing sent them to the judge: a
// look-and-feel scenario of an app that matched its design scored 6/10 on
// criteria a text-only judge cannot see (Shop Helper, 2026-11-29).
import { afterEach, describe, expect, it, vi } from "vitest";
import { _setVisionDispatchForTests, judgeScenario } from "./judge.js";
import { screenshotsForJudge } from "./scorer.js";
import type { ScoreStep } from "./types.js";

const step = (index: number): ScoreStep => ({ index, text: `step ${index}`, action: "click", outcome: "ok", consoleErrors: [], networkFailures: [], status: "ok" });

afterEach(() => { _setVisionDispatchForTests(null); });

describe("screenshotsForJudge", () => {
  it("sends a few step screenshots spread over the run, then the final page", () => {
    const steps = [1, 2, 3, 4, 5, 6, 7].map(step);
    const shots = screenshotsForJudge({ steps, stepScreenshots: steps.map((s) => `shot${s.index}`), finalScreenshotBase64: "final" });
    expect(shots).toEqual([
      { after: "1", base64: "shot1" }, { after: "4", base64: "shot4" }, { after: "6", base64: "shot6" },
      { after: "final", base64: "final" },
    ]);
  });

  it("sends every step's when there are few, and skips steps with no screenshot", () => {
    const steps = [1, 2, 3].map(step);
    expect(screenshotsForJudge({ steps, stepScreenshots: ["a", "", "c"], finalScreenshotBase64: "f" }))
      .toEqual([{ after: "1", base64: "a" }, { after: "final", base64: "f" }]);
  });
});

describe("judgeScenario with screenshots", () => {
  const scenario = { path: "/s.md", title: "It looks like a friendly small-shop product", persona: "Owner", context: "", steps: ["Open the dashboard"], passCriteria: "Rounded cards in the shop's green", raw: "" };

  it("sends the screenshots with a prompt that names each one, and reads the verdict", async () => {
    const dispatch = vi.fn(async () => JSON.stringify({ score: 8, met_criteria: ["rounded green cards"], failed_criteria: [], reasoning: "matches" }));
    _setVisionDispatchForTests(dispatch);
    const result = await judgeScenario({ scenario, steps: [step(1)], finalUrl: "http://x/", screenshots: [{ after: "1", base64: "AAA" }, { after: "final", base64: "BBB" }] });
    expect(result.score).toBe(8);
    const sent = (dispatch.mock.calls[0] as unknown as [{ images: string[]; prompt: string }])[0];
    expect(sent.images).toEqual(["AAA", "BBB"]);
    expect(sent.prompt).toContain("2 screenshot(s) are attached, in this order: after step 1, the final page.");
  });

  it("throws on an unparseable verdict, as the text judge does", async () => {
    _setVisionDispatchForTests(async () => "looks nice");
    await expect(judgeScenario({ scenario, steps: [step(1)], finalUrl: "http://x/", screenshots: [{ after: "final", base64: "B" }] }))
      .rejects.toThrow("judge returned unparseable response");
  });
});
