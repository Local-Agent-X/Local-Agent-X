// What is known of a press, and how it is told apart from one that was not made.
// Whole calls through the browser tool are in
// src/tools/browser-tools/single-press-dispatch.test.ts.
import { readFileSync } from "node:fs";
import { createRequire } from "node:module";
import { dirname, join } from "node:path";
import { describe, expect, it } from "vitest";
import { COVERED, HUNG } from "./press-page.test-helper.js";
import { clickNeverReached, runAsPressingCall, timeToPress } from "./single-press.js";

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
