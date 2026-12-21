// Which local models carry their think level in the cached prompt (local-wire.ts).
import { describe, expect, it } from "vitest";
import { thinkLevelInPrompt } from "./local-wire.js";

describe("thinkLevelInPrompt", () => {
  it("holds for a model that lists think levels: Ollama renders the level into the system turn", () => {
    expect(thinkLevelInPrompt({ values: [false, "low", "medium", "xhigh"], default: "medium" })).toBe(true);
    expect(thinkLevelInPrompt({ values: ["low", "medium", "high"], default: "medium" })).toBe(true);
  });

  it("does not for a boolean think model, an off-only one, or one discovery has not described", () => {
    expect(thinkLevelInPrompt({ values: [false, true], default: true })).toBe(false);
    expect(thinkLevelInPrompt({ values: [false], default: false })).toBe(false);
    expect(thinkLevelInPrompt(null)).toBe(false);
    expect(thinkLevelInPrompt(undefined)).toBe(false);
  });
});
