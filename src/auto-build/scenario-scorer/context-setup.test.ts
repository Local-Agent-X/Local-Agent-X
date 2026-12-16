// A scenario's Context says what the app holds when it starts, and every
// scenario opens the app with nothing saved. The parser dropped the field, so
// step 1 of "The app has one habit, "Read 20 minutes"" looked for a card that
// did not exist and four scenarios failed an app that worked (habit tracker,
// 2026-12-15). Pinned: the Context is read, set up through the app before
// step 1 on every surface, recorded as the setup, and named so where the
// judge and the builder read it. The planner is a stand-in, so no provider is
// involved: which model plans an action is the step planner's concern.
import { describe, expect, it, vi } from "vitest";
import type { StepActionPlan } from "./step-planner.js";

const planned = vi.hoisted(() => ({ plans: [] as StepActionPlan[], asked: [] as Array<{ stepText: string; stepNumber: number }> }));
vi.mock("./step-planner.js", async (actual) => ({
  ...(await actual<typeof import("./step-planner.js")>()),
  chooseStepAction: vi.fn(async (input: { stepText: string; stepNumber: number }) => {
    planned.asked.push({ stepText: input.stepText, stepNumber: input.stepNumber });
    return planned.plans.shift() ?? { action: "done" as const };
  }),
}));

import { parseScenarioText } from "./parser.js";
import { contextSetupText, SETUP_STEP_INDEX, stepName } from "./context-setup.js";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { driveScenario, runContextSetup, runStep, type StepSurface } from "./driver.js";
import { buildStepPlannerPrompt } from "./step-planner.js";
import { buildJudgePrompt } from "./judge.js";
import type { StepExecution } from "./types.js";

const HABIT_SCENARIO = [
  "# Scenario: The last 7 days, and ticking today",
  "",
  "**Persona:** Peter, checking off today's reading",
  '**Context:** The app has one habit, "Read 20 minutes", with no days ticked. Note today\'s date on the device.',
  "**Steps:**",
  '1. Look at the "Read 20 minutes" card.',
  "2. Tap the box for today.",
  "",
  "**Satisfaction criteria:**",
  "- The card shows exactly 7 day boxes.",
].join("\n");

function surface(results: StepExecution[] = []) {
  const executed: StepActionPlan[] = [];
  const s: StepSurface = {
    snapshot: async () => "visible-text: No habits yet. Add one above.",
    visibleText: async () => "No habits yet.",
    execute: async (plan) => { executed.push(plan); return results.shift() ?? { outcome: "done", status: "ok" }; },
  };
  return { s, executed };
}

function planner(plans: StepActionPlan[]) {
  return vi.fn(async (_input: { stepText: string; stepNumber: number }): Promise<StepActionPlan> => plans.shift() ?? { action: "done" });
}

describe("a scenario's Context", () => {
  it("is read from the scenario", () => {
    const s = parseScenarioText(HABIT_SCENARIO, "03.md");
    expect(s.context).toBe('The app has one habit, "Read 20 minutes", with no days ticked. Note today\'s date on the device.');
    expect(s.steps).toHaveLength(2);
    expect(parseScenarioText(HABIT_SCENARIO.replace(/\*\*Context:\*\*.*\n/, ""), "x.md").context).toBe("");
  });

  it("is set up through the app before step 1, and recorded as the setup", async () => {
    const { s, executed } = surface();
    const plan = planner([{ action: "fill", selector: "label=Habit name", value: "Read 20 minutes" }, { action: "click", selector: "role=button[name=/Add/]" }]);
    const setup = await runContextSetup(s, parseScenarioText(HABIT_SCENARIO, "03.md"), plan);
    expect(setup).toMatchObject({ index: SETUP_STEP_INDEX, status: "ok", text: expect.stringContaining("Read 20 minutes") });
    expect(executed.map((p) => p.action)).toEqual(["fill", "click"]);
    expect(plan.mock.calls[0][0]).toMatchObject({ stepNumber: SETUP_STEP_INDEX, stepText: expect.stringContaining("nothing saved") });
  });

  it("that names nothing in the app is done with no action, not a planner failure", async () => {
    const { s, executed } = surface();
    const setup = await runContextSetup(s, { title: "t", context: "Note today's date on the device." }, planner([]));
    expect(setup).toMatchObject({ status: "ok", outcome: expect.stringContaining("nothing to set up") });
    expect(setup?.driverError).toBeUndefined();
    expect(executed).toEqual([]);
  });

  it("that the app cannot reach fails the setup, as a step would", async () => {
    const { s } = surface([{ outcome: "click failed: no Add button", status: "fail" }]);
    const setup = await runContextSetup(s, { title: "t", context: "The app has one habit." }, planner([{ action: "click", selector: "text=Add" }]));
    expect(setup?.status).toBe("fail");
  });

  it("that the judge cannot put in place comes back skipped", async () => {
    const { s } = surface([{ outcome: "an Android app's saved data cannot be written by the judge", status: "skipped" }]);
    const setup = await runContextSetup(s, { title: "t", context: "The app's saved data is corrupt." }, planner([{ action: "set-storage", selector: "k", value: "v" }]));
    expect(setup?.status).toBe("skipped");
  });

  it("may write browser storage, and a step may not", async () => {
    const { s, executed } = surface();
    const ran = await runStep(s, "Load the app.", "t", 1, planner([{ action: "set-storage", selector: "k", value: "v" }, { action: "navigate", value: "/" }]));
    expect(executed.map((p) => p.action)).toEqual(["navigate"]);
    expect(ran.outcome).toContain("set-storage is for the setup before step 1");
    const prompt = (stepNumber: number) => buildStepPlannerPrompt({ stepText: "x", snapshot: "", scenarioContext: "t", stepNumber });
    expect(prompt(SETUP_STEP_INDEX)).toContain("set-storage →");
    expect(prompt(1)).not.toContain("set-storage");
    expect(prompt(1)).toContain(`selector "storage"`);
    expect(contextSetupText("x")).toContain("skip, saying what could not be set up");
  });

  it("left unstated asks the planner nothing", async () => {
    const plan = planner([]);
    expect(await runContextSetup(surface().s, { title: "t", context: "  " }, plan)).toBeNull();
    expect(contextSetupText("")).toBeNull();
    expect(plan).not.toHaveBeenCalled();
  });

  it("is named as the setup, never as a step 0, where the builder reads it", () => {
    expect(stepName(SETUP_STEP_INDEX)).toBe("the setup before step 1");
    expect(stepName(2)).toBe("step 2");
  });

  it("is shown to the judge, with the setup step marked as the driver's", () => {
    const scenario = parseScenarioText(HABIT_SCENARIO, "03.md");
    const step = { text: "x", action: "done", outcome: "ok", status: "ok" as const, consoleErrors: [], networkFailures: [] };
    const prompt = buildJudgePrompt({ scenario, steps: [{ ...step, index: SETUP_STEP_INDEX }, { ...step, index: 1 }], finalUrl: "u" });
    expect(prompt).toContain(`Starting state: ${scenario.context}`);
    expect(prompt).toContain("Step [0] is the driver's setup");
    const noSetup = buildJudgePrompt({ scenario: { ...scenario, context: "" }, steps: [{ ...step, index: 1 }], finalUrl: "u" });
    expect(noSetup).not.toContain("Starting state");
    expect(noSetup).not.toContain("Step [0]");
  });
});

describe("the browser driver", () => {
  it("sets the Context up before step 1, so step 1 finds what it names", async ({ skip }) => {
    const { chromium } = await import("playwright");
    const probe = await chromium.launch().catch(() => null);
    if (!probe) return skip("Chromium unavailable");
    await probe.close();
    const app = `<label>Habit name<input></label><button onclick="const c=document.createElement('article');c.textContent=document.querySelector('input').value;document.body.append(c)">Add</button>`;
    planned.asked.length = 0;
    planned.plans = [
      { action: "fill", selector: "label=Habit name", value: "Read 20 minutes" },
      { action: "click", selector: "role=button[name=/Add/]" },
      { action: "done" },
      { action: "assert-text", value: "Read 20 minutes" },
      { action: "done" },
    ];
    const trace = await driveScenario({ scenario: { ...parseScenarioText(HABIT_SCENARIO, "03.md"), steps: ['Look at the "Read 20 minutes" card.'] }, baseUrl: `data:text/html,${encodeURIComponent(app)}` });
    expect(trace.steps.map((s) => [s.index, s.status])).toEqual([[0, "ok"], [1, "ok"]]);
    expect(trace.steps[1].pageAfter).toContain("Read 20 minutes");
    expect(trace.stepScreenshots).toHaveLength(2);
    expect(planned.asked.map((a) => a.stepNumber)).toEqual([0, 0, 0, 1, 1]);
  });

  // The habit tracker's scenario 08: saved data no screen makes, written
  // before the app loads, and a step that looks at localStorage.
  it("writes saved data before the app loads, and reads storage for a step and the judge", async ({ skip }) => {
    const { chromium } = await import("playwright");
    const probe = await chromium.launch().catch(() => null);
    if (!probe) return skip("Chromium unavailable");
    await probe.close();
    const app = `<p id=n></p><script>const raw=localStorage.getItem("habit-tracker:v1");` +
      `if(raw!==null){try{JSON.parse(raw)}catch{localStorage.setItem("habit-tracker:v1:corrupt-1",raw);` +
      `document.getElementById("n").textContent="Saved data could not be read"}}</script>`;
    const server = createServer((_req, res) => { res.setHeader("content-type", "text/html"); res.end(app); });
    await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
    try {
      planned.asked.length = 0;
      planned.plans = [
        { action: "set-storage", selector: "habit-tracker:v1", value: "{not valid json" },
        { action: "done" },
        { action: "assert-text", value: "Saved data could not be read" },
        { action: "done" },
        { action: "assert-text", selector: "storage", value: "{not valid json" },
        { action: "done" },
      ];
      const scenario = { ...parseScenarioText(HABIT_SCENARIO, "08.md"), context: 'localStorage "habit-tracker:v1" holds "{not valid json".', steps: ["Load the app.", "Look at localStorage."] };
      const trace = await driveScenario({ scenario, baseUrl: `http://127.0.0.1:${(server.address() as AddressInfo).port}/` });
      expect(trace.steps.map((s) => [s.index, s.status])).toEqual([[0, "ok"], [1, "ok"], [2, "ok"]]);
      expect(trace.steps[1].pageAfter).toContain("Saved data could not be read");
      expect(trace.steps[2].storageAfter).toContain("habit-tracker:v1:corrupt-1 = {not valid json");
    } finally {
      await new Promise((r) => server.close(r));
    }
  });
});
