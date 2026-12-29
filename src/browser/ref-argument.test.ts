import { describe, expect, it } from "vitest";
import { refArgument } from "./ref-argument.js";

describe("the element number a browser call names", () => {
  it.each([[3, 3], ["12", 12], [1, 1]])("%j is element %i", (ref, id) => expect(refArgument({ ref })).toBe(id));
  it.each([undefined, null, "", 0, "0", -1])("%j names no element", (ref) => expect(refArgument({ ref })).toBeUndefined());
  it("something that is not a number is not passed off as absent", () => expect(refArgument({ ref: "Save" })).toBeNaN());
});
