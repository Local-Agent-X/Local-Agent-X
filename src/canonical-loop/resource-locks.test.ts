// A resource has one seat unless it says how many: the local GPU seats its
// build jobs (local-runtimes/gpu-slots.ts).
import { afterEach, describe, expect, it } from "vitest";
import { anyHeld, reserveOpResources, resetResourceLocks, setResourceSeats } from "./resource-locks.js";

afterEach(() => { resetResourceLocks(); setResourceSeats("test:seats", () => 1); });

describe("resource seats", () => {
  it("one seat by default: a second holder waits", () => {
    const release = reserveOpResources({}, ["test:one"], () => {});
    expect(anyHeld(["test:one"])).toBe(true);
    release();
    expect(anyHeld(["test:one"])).toBe(false);
  });

  it("a key with two seats takes two holders, then none until one gives its seat back", () => {
    let seats = 2;
    setResourceSeats("test:seats", () => seats);
    const first = reserveOpResources({}, ["test:seats"], () => {});
    expect(anyHeld(["test:seats"])).toBe(false);
    const second = reserveOpResources({}, ["test:seats"], () => {});
    expect(anyHeld(["test:seats"])).toBe(true);
    first();
    first();
    expect(anyHeld(["test:seats"])).toBe(false);
    // The count is read live: fewer seats than holders admits no one new.
    seats = 1;
    expect(anyHeld(["test:seats"])).toBe(true);
    second();
    expect(anyHeld(["test:seats"])).toBe(false);
  });
});
