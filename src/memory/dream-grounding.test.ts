import { describe, expect, it } from "vitest";
import { buildDreamPrompt, buildDreamPromptForBatch } from "./dream.js";

describe("dream consolidation epistemic grounding", () => {
  it("forbids promoting assistant speculation or weakened qualifiers into facts", () => {
    const prompt = buildDreamPromptForBatch([], 0, 1);
    expect(prompt).toMatch(/Assistant statements.*are NOT evidence/s);
    expect(prompt).toMatch(/recommended.*must never become.*enforced/s);
    expect(prompt).toMatch(/Model-declared provenance is not evidence/);
    expect(prompt).toMatch(/Tool observations.*require interactive user approval/s);
    expect(prompt).toMatch(/runtime, security, policy.*ephemeral/s);
  });

  it("never lets a dream write a rule for how to treat the user into their memory", () => {
    // 2026-05-14: a dream ended the user's vial notes with "Keep medical safety
    // framing: do not prescribe dose", and recall served it as their profile.
    for (const prompt of [buildDreamPromptForBatch([], 0, 1), buildDreamPrompt()]) {
      expect(prompt).toMatch(/Never write an instruction for how\s+to treat them/);
      expect(prompt).toMatch(/Advice or warnings the assistant gave are not facts about the user/);
    }
    // The cleanup pass also removes one already written.
    expect(buildDreamPrompt()).toMatch(/is stale: remove that line and keep the facts around it/);
  });
});
