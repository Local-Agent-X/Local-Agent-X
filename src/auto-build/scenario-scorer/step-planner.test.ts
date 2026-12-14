// The planner reads the scenario so far: a step that saw only its own text
// reloaded the page and wiped what the step before had typed.
import { describe, expect, it } from "vitest";
import { buildStepPlannerPrompt } from "./step-planner.js";

describe("the step planner's prompt", () => {
  const base = { stepText: "Enter 3 as the number of people.", snapshot: "url: http://127.0.0.1:4173/", scenarioContext: "Scenario 02", stepNumber: 4 };

  it("names the earlier steps, as taken on the page as it is now", () => {
    const prompt = buildStepPlannerPrompt({ ...base, earlierSteps: ["Step 2: Enter 10 as the bill total. → fill → label=/Bill total/i"] });
    expect(prompt).toContain("Earlier steps of this scenario, already taken on the page as it is now:\n  Step 2: Enter 10 as the bill total.");
    expect(prompt.indexOf("Earlier steps")).toBeLessThan(prompt.indexOf("Step 4:"));
  });

  it("says a navigate reloads the page and loses what earlier steps did", () => {
    expect(buildStepPlannerPrompt(base)).toMatch(/navigate reloads the page, and what the earlier steps typed or chose there is lost/);
  });
});
