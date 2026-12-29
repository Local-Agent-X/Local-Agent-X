// What is known of a press, and how it is told apart from one that was not made.
// Whole calls through the browser tool are in
// src/tools/browser-tools/single-press-dispatch.test.ts.
import { readFileSync } from "node:fs";
import { createRequire } from "node:module";
import { dirname, join } from "node:path";
import type { Page } from "playwright";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { COVERED, HUNG } from "./press-page.test-helper.js";
import { clickNeverReached, inTurns, pressByClick, runAsPressingCall, timeToPress } from "./single-press.js";

const log = (...lines: string[]) => new Error(`Timeout\nCall log:\n${lines.map((l) => `  - ${l}`).join("\n")}`);

describe("what the engine says about a failed click", () => {
  it("tells one that was made from one that was not", () => {
    expect(clickNeverReached(COVERED)).toBe(true);
    expect(clickNeverReached(HUNG)).toBe(false);
    expect(clickNeverReached(log("performing click action", "<div></div> intercepts pointer events", "retrying click action"))).toBe(true);
    expect(clickNeverReached(log("2 × performing click action", "  <div></div> intercepts pointer events", "performing click action"))).toBe(false);
    expect(clickNeverReached(new Error("Target page, context or browser has been closed"))).toBe(false);
  });

  it("is still worded so by the installed Playwright", () => {
    const root = dirname(createRequire(import.meta.url).resolve("playwright-core/package.json"));
    const clicking = readFileSync(join(root, "lib/server/dom.js"), "utf8");
    expect(clicking).toContain("performing ${actionName} action");
    expect(clicking).toContain("intercepts pointer events");
    expect(clicking).toMatch(/_retryPointerAction\(progress, "click"/);
    expect(readFileSync(join(root, "lib/client/connection.js"), "utf8")).toContain("Call log:");
  });
});

describe("whether a call may still press", () => {
  it("ends with its time and with its signal", async () => {
    const stop = new AbortController();
    await runAsPressingCall(60_000, stop.signal, async () => {
      expect(timeToPress(8_000)).toBe(8_000);
      stop.abort();
      expect(() => timeToPress(8_000)).toThrow("the call had ended");
    });
    await runAsPressingCall(1, undefined, async () => {
      await new Promise((r) => setTimeout(r, 20));
      expect(() => timeToPress(8_000)).toThrow("Nothing was pressed");
    });
    expect(timeToPress(8_000)).toBe(8_000);
  });
});

// A tab with another in front of it is drawn about once a second, and the engine
// needs two frames in one go to call a control still.
describe("a control in a tab that is not the one in front", () => {
  beforeEach(() => { vi.useFakeTimers(); });
  afterEach(() => { vi.useRealTimers(); });
  const page = {} as Page;
  /** Ready after `needs` ms of one wait; a wait cut short says so and keeps nothing. */
  const still = (needs: number, tries: number[]) => (timeout: number) => new Promise<void>((resolve, reject) => {
    tries.push(timeout);
    setTimeout(() => (needs < timeout ? resolve() : reject(log("waiting for element to be visible and stable"))), Math.min(needs, timeout));
  });

  it.each([2_100, 3_100, 4_000])("is got ready when it takes %i ms to hold still", async (needs) => {
    const tries: number[] = [];
    const ready = inTurns(page, 10_000, still(needs, tries));
    await vi.advanceTimersByTimeAsync(needs);
    await expect(ready).resolves.toBeUndefined();
    expect(tries).toHaveLength(1);
  });

  it("is clicked too where no press is judged, and once", async () => {
    const tries: number[] = [];
    const reach = pressByClick(page, 10_000, still(3_100, tries));
    await vi.advanceTimersByTimeAsync(3_100);
    await expect(reach).resolves.toBe("landed");
    expect(tries).toHaveLength(1);
  });

  // Ten seconds, and the short pause between two turns.
  it("is given up in its time when it never holds still", async () => {
    const tries: number[] = [], started = Date.now();
    const ready = inTurns(page, 10_000, still(Infinity, tries)).catch((e: Error) => ({ e, after: Date.now() - started }));
    await vi.advanceTimersByTimeAsync(12_000);
    expect(await ready).toMatchObject({ e: { message: expect.stringContaining("visible and stable") } });
    expect((await ready as { after: number }).after).toBeLessThanOrEqual(10_100);
    expect(tries.length).toBeGreaterThan(1);
  });
});
