import { describe, expect, it } from "vitest";
import { wakeTaskOf } from "./handler-completion.js";

// The wake said "Code worker finished", which named no job (worker parity, gap 31).
describe("a finished worker in its chat's wake", () => {
  it("is named by its task's first line, cut when long", () => {
    expect(wakeTaskOf({ name: "Code worker", currentTask: "\nFix the slot overlap in api.ts\n\n## Done when\nnpm test" })).toBe("Code worker: Fix the slot overlap in api.ts");
    expect(wakeTaskOf({ name: "Code worker", currentTask: "x".repeat(300) })).toHaveLength("Code worker: ".length + 200);
  });

  it("is named by its name when it has no task", () => {
    expect(wakeTaskOf({ name: "Researcher", currentTask: undefined })).toBe("Researcher");
  });
});
