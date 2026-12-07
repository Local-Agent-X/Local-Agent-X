// The line every caller of a rate-limited model joins (rate-limit-line.ts).
import { beforeEach, describe, expect, it } from "vitest";
import {
  clearRateLimitLines, noteRateLimited, RATE_LIMIT_DEFAULT_COOLDOWN_MS, RATE_LIMIT_SPACING_MS, takePlaceInLine, waitForPlaceInLine,
} from "./rate-limit-line.js";

const T0 = 1_800_000_000_000;

beforeEach(() => clearRateLimitLines());

describe("the rate-limit line", () => {
  it("is empty until a 429: nobody waits", () => {
    expect(takePlaceInLine("opus", T0)).toBe(0);
    expect(takePlaceInLine(undefined, T0)).toBe(0);
  });

  it("gives each caller the next place: the end of the cool-down, then a spacing apart", () => {
    noteRateLimited("opus", 90_000, T0);
    expect([0, 1, 2].map(() => takePlaceInLine("opus", T0))).toEqual([90_000, 90_000 + RATE_LIMIT_SPACING_MS, 90_000 + 2 * RATE_LIMIT_SPACING_MS]);
    expect(takePlaceInLine("sonnet", T0)).toBe(0);
  });

  it("opens a minute's cool-down when the provider named no wait, or a shorter one", () => {
    noteRateLimited("opus", undefined, T0);
    expect(takePlaceInLine("opus", T0)).toBe(RATE_LIMIT_DEFAULT_COOLDOWN_MS);
    clearRateLimitLines();
    noteRateLimited("opus", 5_000, T0);
    expect(takePlaceInLine("opus", T0)).toBe(RATE_LIMIT_DEFAULT_COOLDOWN_MS);
  });

  it("moves the whole line back when another 429 lengthens the cool-down", () => {
    noteRateLimited("opus", 60_000, T0);
    expect(takePlaceInLine("opus", T0)).toBe(60_000);
    noteRateLimited("opus", 120_000, T0);
    // The first place moved from 60 s to 120 s; the next is a spacing after it.
    expect(takePlaceInLine("opus", T0)).toBe(120_000 + RATE_LIMIT_SPACING_MS);
  });

  it("ends once the cool-down is over and every place given out has come", () => {
    noteRateLimited("opus", 60_000, T0);
    takePlaceInLine("opus", T0);
    takePlaceInLine("opus", T0);
    // Still in line: the second place comes at 75 s.
    expect(takePlaceInLine("opus", T0 + 61_000)).toBe(30_000 - 1_000);
    expect(takePlaceInLine("opus", T0 + 200_000)).toBe(0);
  });

  it("a stop ends the wait at once", async () => {
    noteRateLimited("opus", 60 * 60_000);
    const stop = new AbortController();
    const waiting = waitForPlaceInLine("opus", stop.signal);
    stop.abort();
    await expect(waiting).resolves.toBeGreaterThan(0);
    expect(await waitForPlaceInLine("sonnet")).toBe(0);
  });
});
