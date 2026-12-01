import { describe, it, expect } from "vitest";
import { closingAnswerOf } from "./wrap-up.js";

const wrapEnd = (wrapUp: unknown) => ({ type: "tool_end", toolName: "wrap_up", metadata: { wrapUp } });

// What a messaging bridge, voice or an app page sends for a turn that closed
// with wrap_up: those surfaces cannot draw the recap box.
describe("closingAnswerOf", () => {
  it("is the recap of a successful wrap_up", () => {
    expect(closingAnswerOf(wrapEnd({ recap: "  Fixed the date bug.  " }))).toBe("Fixed the date bug.");
  });

  it("puts the question after the recap, with its buttons spelled out", () => {
    expect(closingAnswerOf(wrapEnd({ recap: "Found two duplicates.", ask: "Merge them?", actions: ["Merge", "Keep both"] })))
      .toBe("Found two duplicates.\n\nMerge them? (Merge / Keep both)");
    expect(closingAnswerOf(wrapEnd({ recap: "Drafted it.", ask: "Send it?" }))).toBe("Drafted it.\n\nSend it?");
  });

  it("is null for any other event, a refused wrap_up, or an empty recap", () => {
    expect(closingAnswerOf({ type: "tool_end", toolName: "bash", metadata: { wrapUp: { recap: "x" } } })).toBeNull();
    expect(closingAnswerOf({ type: "tool_start", toolName: "wrap_up" })).toBeNull();
    // A refused wrap_up (recap too long, steps still open) returns no metadata.
    expect(closingAnswerOf({ type: "tool_end", toolName: "wrap_up" })).toBeNull();
    expect(closingAnswerOf(wrapEnd({ recap: "   " }))).toBeNull();
  });
});
