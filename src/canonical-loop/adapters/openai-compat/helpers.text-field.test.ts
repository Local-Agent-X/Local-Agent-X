import { describe, it, expect } from "vitest";
import { extractTextField } from "./helpers.js";
import { extractText } from "../../turn-loop/content-extract.js";

describe("extractTextField", () => {
  it("leaves a row's result unread, where the turn loop's extractText returns it", () => {
    expect(extractTextField({ result: "tool output" })).toBe("");
    expect(extractText({ result: "tool output" })).toBe("tool output");
  });
});
