import { describe, expect, it } from "vitest";
import { createCallScope } from "./call-scope.js";

describe("a value that holds for one call", () => {
  it("is its own session's only, and two calls at once keep their own", async () => {
    const scope = createCallScope<string>();
    const seen: Array<string | undefined> = [];
    const one = (value: string, ms: number) => scope.run("s", value, async () => {
      expect(scope.of("other")).toBeUndefined();
      await new Promise((r) => setTimeout(r, ms));
      seen.push(scope.of("s")?.value);
    });
    await Promise.all([one("a", 1), one("b", 15)]);
    expect(seen).toEqual(["a", "b"]);
    expect(scope.of("s")).toBeUndefined();
  });

  it("ends with the call, also for what the call left running, and when it throws", async () => {
    const scope = createCallScope<string>();
    let later: Promise<unknown> = Promise.resolve();
    await expect(scope.run("s", "a", async () => {
      later = new Promise((r) => setTimeout(r, 5)).then(() => scope.of("s"));
      throw new Error("no");
    })).rejects.toThrow("no");
    expect(await later).toBeUndefined();
  });
});
