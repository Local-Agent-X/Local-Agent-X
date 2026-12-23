import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { browserHeldByUser, handBackBrowser, holdBrowser, OWNER_IDLE_MS, onHandedBack, waitForAgentTurn } from "./user-hold.js";

const nothing = async () => {};
beforeEach(() => { vi.useFakeTimers(); });
afterEach(async () => { await handBackBrowser("c1", { quiet: true }); vi.useRealTimers(); });

describe("the owner's hold on a chat's browser", () => {
  it("is that chat's only", () => {
    holdBrowser("c1", nothing);
    expect(browserHeldByUser("c1")).toBe(true);
    expect(browserHeldByUser("c2")).toBe(false);
  });
  it("ends when they stop using it, counted from their last action", async () => {
    holdBrowser("c1", nothing);
    await vi.advanceTimersByTimeAsync(OWNER_IDLE_MS - 1000);
    holdBrowser("c1", nothing);
    await vi.advanceTimersByTimeAsync(OWNER_IDLE_MS - 1000);
    expect(browserHeldByUser("c1")).toBe(true);
    await vi.advanceTimersByTimeAsync(1000);
    expect(browserHeldByUser("c1")).toBe(false);
  });
  it("saves before the agent gets it, and a failed save still gives it back", async () => {
    let saved: () => void = () => {};
    holdBrowser("c1", () => new Promise((r) => { saved = r; }));
    const back = handBackBrowser("c1");
    expect(browserHeldByUser("c1")).toBe(true);
    saved();
    await back;
    expect(browserHeldByUser("c1")).toBe(false);
    holdBrowser("c1", async () => { throw new Error("disk full"); });
    await handBackBrowser("c1");
    expect(browserHeldByUser("c1")).toBe(false);
  });
  it("tells a refused chat once, and not when the owner's message ended it", async () => {
    const tell = vi.fn();
    holdBrowser("c1", nothing);
    onHandedBack("c1", "c1", tell); onHandedBack("c1", "c1", tell);
    await handBackBrowser("c1");
    expect(tell).toHaveBeenCalledTimes(1);
    holdBrowser("c1", nothing);
    onHandedBack("c1", "c1", tell);
    await handBackBrowser("c1", { quiet: true });
    expect(tell).toHaveBeenCalledTimes(1);
  });
  it("an agent call waits for a short one and gives up on a long one", async () => {
    holdBrowser("c1", nothing);
    const long = waitForAgentTurn("c1", 1000);
    await vi.advanceTimersByTimeAsync(1100);
    expect(await long).toBe(false);
    const short = waitForAgentTurn("c1", 5000);
    await vi.advanceTimersByTimeAsync(500);
    await handBackBrowser("c1");
    await vi.advanceTimersByTimeAsync(200);
    expect(await short).toBe(true);
  });
});
