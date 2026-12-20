// Overnight 2026-12-20 the figures check cost more than the twenty simulation
// runs it checked. Whatever way the next one finds, a session's routine checks
// stop at half of what its work cost, measured on the usage ledger.
import { afterAll, beforeEach, describe, expect, it } from "vitest";
import { mkdtempSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const prevLaxDir = process.env.LAX_DATA_DIR;
const laxDir = realpathSync(mkdtempSync(join(tmpdir(), "lax-figure-share-")));
process.env.LAX_DATA_DIR = laxDir;
afterAll(() => {
  if (prevLaxDir === undefined) delete process.env.LAX_DATA_DIR;
  else process.env.LAX_DATA_DIR = prevLaxDir;
  rmSync(laxDir, { recursive: true, force: true });
});

const { trackUsage, getSessionFiguresCheckSplit } = await import("../cost-tracker.js");
const { figuresCheckShareSpent, MAX_FIGURES_CHECK_SHARE } = await import("./figure-check-share.js");

let n = 0;
let session = "";
beforeEach(() => { session = `chat-share-${n++}`; });

const work = (tokens: number) => trackUsage(session, "gpt-6.3-astra", "openai", tokens, 0);
const check = (tokens: number, cacheRead = 0) => trackUsage(session, "gpt-6.3-astra", "openai", tokens, 0, undefined, undefined, { readTokens: cacheRead }, "figures-check");

describe("the figures check's share of a session", () => {
  it("is under its share while checks cost less than half the work", () => {
    work(1_000_000);
    check(400_000, 99_000);
    expect(figuresCheckShareSpent(session)).toBe(false);
  });

  it("is spent once checks reach half the work, cached prompt counted", () => {
    work(1_000_000);
    check(400_000, 100_000);
    expect(MAX_FIGURES_CHECK_SHARE).toBe(0.5);
    expect(figuresCheckShareSpent(session)).toBe(true);
  });

  it("counts only this session, and no keep-alive as either side", () => {
    work(100);
    trackUsage("someone-else", "gpt-6.3-astra", "openai", 0, 0, undefined, undefined, undefined, "figures-check");
    trackUsage(session, "claude-opus-5-5", "anthropic", 0, 0, undefined, undefined, { readTokens: 5_000_000 }, "cache-keep-alive");
    expect(getSessionFiguresCheckSplit(session)).toEqual({ check: 0, work: 100 });
    expect(figuresCheckShareSpent(session)).toBe(false);
  });

  it("a session with no checks yet is never spent", () => {
    expect(figuresCheckShareSpent(session)).toBe(false);
  });
});
