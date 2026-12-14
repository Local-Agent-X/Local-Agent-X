import { describe, expect, it } from "vitest";
import { filesChangedList } from "./files-changed-list.js";

describe("an op's changed files, as its result names them", () => {
  it("names every one up to 40, then how many more", () => {
    const files = Array.from({ length: 45 }, (_, i) => `src/f${i}.ts`);
    expect(filesChangedList(files.slice(0, 7))).toBe(files.slice(0, 7).join(", "));
    expect(filesChangedList(files)).toBe(`${files.slice(0, 40).join(", ")} (+5 more)`);
  });
});
