import { describe, expect, it } from "vitest";
import { briefFieldsFrom, composeBrief } from "./worker-brief.js";

// A worker cannot see the chat that started it: what done looks like, what is
// ruled out and what to report reach it in labelled sections, when given.
describe("a worker's brief, from fields", () => {
  it("is the task alone when no field is given", () => {
    expect(composeBrief(briefFieldsFrom({}, "Fix the slot overlap"))).toBe("Fix the slot overlap");
  });

  it("adds each field given, labelled, in the same order every time", () => {
    const brief = composeBrief(briefFieldsFrom({
      report: "the files changed and the test output",
      ruled_out: ["changing the database schema", "", "the retry loop (already tried, it hid the bug)"],
      done_when: "npm test passes and a double booking is refused",
    }, "Fix the slot overlap"));
    expect(brief).toBe(
      "Fix the slot overlap\n\n" +
      "## Done when\nnpm test passes and a double booking is refused\n\n" +
      "## Ruled out\n- changing the database schema\n- the retry loop (already tried, it hid the bug)\n\n" +
      "## Your report\nEnd with a final message that holds: the files changed and the test output",
    );
  });

  it("ignores fields of the wrong shape", () => {
    expect(briefFieldsFrom({ done_when: 3, ruled_out: "x", report: "  " }, "t")).toEqual({ task: "t" });
  });
});
