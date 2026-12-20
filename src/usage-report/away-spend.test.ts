// "Spent while you were away" (2026-12-19): what the app spent with no message
// of the owner's behind it, by what it was, cache keep-alives included.
import { describe, it, expect, vi, beforeEach } from "vitest";

const keepAlives = vi.hoisted(() => ({ calls: 0, cacheReadTokens: 0, costUsd: 0, since: 0 }));
vi.mock("../cost-tracker.js", () => ({
  getKeepAliveUsageSince: (since: number) => { keepAlives.since = since; return keepAlives; },
}));

import { awayKindOf, awaySpend } from "./away-spend.js";
import type { RunSummary } from "./runs.js";

const run = (kind: RunSummary["kind"], reason: string, promptTokens: number, apiPriceUsd: number) =>
  ({ kind, reason, promptTokens, apiPriceUsd }) as RunSummary;

beforeEach(() => {
  Object.assign(keepAlives, { calls: 0, cacheReadTokens: 0, costUsd: 0, since: 0 });
});

describe("awayKindOf", () => {
  it("leaves out what the owner typed, by text or voice", () => {
    expect(awayKindOf(run("chat", "you typed", 0, 0))).toBeNull();
    expect(awayKindOf(run("chat", "voice: you typed", 0, 0))).toBeNull();
  });
  it("names what the app started itself", () => {
    expect(awayKindOf(run("chat", "background work ended", 0, 0))).toBe("wake-up");
    expect(awayKindOf(run("chat", "build decision", 0, 0))).toBe("wake-up");
    expect(awayKindOf(run("worker", "build chunk", 0, 0))).toBe("build worker");
    expect(awayKindOf(run("background", "verify deliverable", 0, 0))).toBe("figures check");
    expect(awayKindOf(run("background", "dream", 0, 0))).toBe("background job");
    expect(awayKindOf(run("chat", "another Agent X or app asked", 0, 0))).toBe("asked by another Agent X or app");
  });
});

describe("awaySpend", () => {
  it("sums each kind, adds the window's keep-alives, and puts the costliest first", () => {
    keepAlives.calls = 11;
    keepAlives.cacheReadTokens = 1_100_000;
    keepAlives.costUsd = 2.09;
    const away = awaySpend([
      run("chat", "you typed", 9_000_000, 53.96),
      run("worker", "build chunk", 3_000_000, 15),
      run("worker", "review", 1_000_000, 6.26),
      run("background", "verify deliverable", 800_000, 5.79),
      run("chat", "background work ended", 2_800_000, 4.08),
    ], 1234);
    expect(keepAlives.since).toBe(1234);
    expect(away.lines.map((l) => [l.kind, l.runs, l.apiPriceUsd])).toEqual([
      ["build worker", 2, 21.26],
      ["figures check", 1, 5.79],
      ["wake-up", 1, 4.08],
      ["cache keep-alive", 11, 2.09],
    ]);
    expect(away.total).toEqual({ runs: 15, promptTokens: 8_700_000, apiPriceUsd: 33.22 });
  });

  it("is empty for a window of nothing but the owner's turns", () => {
    expect(awaySpend([run("chat", "you typed", 10, 1)], 0)).toEqual({ lines: [], total: { runs: 0, promptTokens: 0, apiPriceUsd: 0 } });
  });
});
