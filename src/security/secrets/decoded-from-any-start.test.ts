// Base64 and hex are decoded wherever a group of their letters can begin, over line
// breaks, so what stands before them, or a run cut in two, hides nothing.
import { describe, expect, it } from "vitest";
import { decodedFromAnyStart } from "./index.js";

const WORDS = "the harbour office opens at nine on every day but one, and on sunday at ten";
const finds = (text: string): boolean => decodedFromAnyStart(text).some((bytes) => bytes.includes("office opens at nine on every day but one, and"));

describe("decodedFromAnyStart", () => {
  it.each(["base64", "base64url", "hex"] as const)("reads %s after letters of its own, and cut anywhere", (how) => {
    const letters = Buffer.from(WORDS).toString(how);
    for (const before of ["", "a", "ab", "abc", "abcd"]) expect(finds(before + letters), before).toBe(true);
    for (let cut = 0; cut < 8; cut++) expect(finds(letters.slice(cut)), String(cut)).toBe(true);
    expect(finds(`"${letters}"`)).toBe(true);
  });

  it.each(["\n", "\r\n", "\n   ", " \n", "\\n", "\\r\\n"])("reads over the line break %j, and over no other gap", (end) => {
    for (const how of ["base64", "hex"] as const) for (const columns of [10, 63, 64, 76]) {
      const letters = Buffer.from(WORDS).toString(how).replace(new RegExp(`.{${columns}}`, "g"), `$&${end}`);
      expect(finds(letters), `${how} ${columns}`).toBe(true);
    }
    expect(finds(Buffer.from(WORDS).toString("base64").replace(/.{20}/g, "$&, "))).toBe(false);
  });

  it("leaves short words alone", () => { expect(decodedFromAnyStart("the harbour office, at nine.")).toEqual([]); });
});
