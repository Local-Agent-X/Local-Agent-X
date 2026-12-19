import { describe, expect, it } from "vitest";

import { casesAtOnce } from "./cases-at-once.js";

describe("casesAtOnce", () => {
  it("runs one case at a time on a small CI runner", () => {
    expect(casesAtOnce(8, 2)).toBe(1);
    expect(casesAtOnce(8, 4)).toBe(1);
  });

  it("gives each case its cores on a large machine", () => {
    expect(casesAtOnce(8, 24)).toBe(3);
    expect(casesAtOnce(6, 24)).toBe(4);
  });

  it("never runs more than vitest's default of five at once", () => {
    expect(casesAtOnce(4, 128)).toBe(5);
  });
});
