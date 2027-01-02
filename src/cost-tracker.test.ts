import { describe, it, expect, afterAll, beforeEach } from "vitest";
import { mkdtempSync, rmSync, existsSync, unlinkSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

// cost-tracker binds USAGE_FILE = join(getLaxDir(), …) at import, so isolate the
// data dir BEFORE the dynamic import below (top-level await runs at file eval).
const prevLaxDir = process.env.LAX_DATA_DIR;
const tmp = mkdtempSync(join(tmpdir(), "lax-cost-tracker-"));
process.env.LAX_DATA_DIR = tmp;
afterAll(() => {
  if (prevLaxDir === undefined) delete process.env.LAX_DATA_DIR;
  else process.env.LAX_DATA_DIR = prevLaxDir;
  rmSync(tmp, { recursive: true, force: true });
});

const { getPricing, hasExactPricing, trackUsage, getBillableCostSince, getModelBreakdown, getBillableCostForModelSince } = await import("./cost-tracker.js");

// Each test that reads the usage log starts from a clean slate so time-filtered
// queries don't pick up records written by earlier tests in this file.
beforeEach(() => {
  const f = join(tmp, "usage-log.json");
  if (existsSync(f)) unlinkSync(f);
});

describe("getPricing — real rates", () => {
  it("prices grok-4.3 at its real $1.25/$2.50, not the grok-4 fuzzy default", () => {
    expect(getPricing("grok-4.3")).toEqual({ input: 1.25, output: 2.5, cacheRead: 0.16 });
  });

  it("keeps the verified flagship rates", () => {
    expect(getPricing("claude-opus-4-8")).toEqual({ input: 5, output: 25 });
    expect(getPricing("gpt-5.4")).toEqual({ input: 2.50, output: 15 });
    expect(getPricing("gemini-3.1-pro-preview")).toEqual({ input: 2, output: 12 });
    // The Flash intro rate ended 2026-12-31; 3.7 routes to 3.8.
    for (const id of ["gemini-3.8-flash", "gemini-3.7-flash", "gemini-3.6-flash"]) expect(getPricing(id)).toEqual({ input: 1.5, output: 7.5 });
  });

  it("prices the gpt-5.6 tiers at their per-tier rates, not a family default", () => {
    expect(getPricing("gpt-5.6-sol")).toEqual({ input: 5, output: 30 });
    expect(getPricing("gpt-5.6-terra")).toEqual({ input: 2, output: 12 });
    expect(getPricing("gpt-5.6-luna")).toEqual({ input: 0.2, output: 1.2 });
    expect(getPricing("gpt-5.6")).toEqual({ input: 5, output: 30 });
  });

  it("still prefix-matches alias suffixes to their base model", () => {
    expect(getPricing("claude-opus-4-8[1m]")).toEqual({ input: 5, output: 25 });
  });

  it("falls back to the mid-road default for a truly unknown model", () => {
    expect(getPricing("totally-unknown-model-xyz")).toEqual({ input: 3, output: 15 });
  });
});

describe("hasExactPricing — what the coverage gate checks", () => {
  it("is true only for an exact table entry, not a prefix or fallback", () => {
    expect(hasExactPricing("grok-4.3")).toBe(true);
    expect(hasExactPricing("claude-opus-4-8")).toBe(true);
    expect(hasExactPricing("claude-opus-4-8[1m]")).toBe(false); // prefix, not exact
    expect(hasExactPricing("totally-unknown-model-xyz")).toBe(false);
  });
});

describe("trackUsage — loud fallback + correct cost", () => {
  it("computes grok-4.3 cost at the real rate (the 'hi' was ~5¢, not 13¢)", () => {
    const r = trackUsage("s1", "grok-4.3", "xai", 42388, 6, undefined, "oauth");
    expect(r.costUsd).toBeCloseTo(0.053, 3);
    expect(r.pricingEstimated).toBeUndefined();
  });

  it("flags a record as estimated when the model has no price entry", () => {
    const r = trackUsage("s1", "some-new-unpriced-model", "xai", 1000, 1000);
    expect(r.pricingEstimated).toBe(true);
  });
});

describe("getBillableCostSince — dashboard split", () => {
  it("separates real API-key spend from subscription shadow cost", () => {
    const sessionId = "billable-split";
    // grok-4.3 @ $1.25/$2.50 → 1M input = $1.25 each.
    trackUsage(sessionId, "grok-4.3", "xai", 1_000_000, 0, undefined, "env");    // billable
    trackUsage(sessionId, "grok-4.3", "xai", 1_000_000, 0, undefined, "oauth");  // shadow
    const split = getBillableCostSince(Date.now() - 60_000);
    expect(split.costUsd).toBeCloseTo(1.25, 2);   // only the api-key record bills
    expect(split.shadowUsd).toBeCloseTo(1.25, 2); // subscription record is shadow
  });
});

describe("getModelBreakdown — per-model, with provider + billable flag", () => {
  it("tags an API-key model billable and a local model not, and counts local tokens", () => {
    trackUsage("s", "grok-4.3", "xai", 1000, 50, undefined, "env");       // api-key
    trackUsage("s", "qwen2:7b", "local", 2000, 800, undefined, "sentinel"); // local, free
    const bm = getModelBreakdown(Date.now() - 60_000);
    expect(bm["grok-4.3"].billable).toBe(true);
    expect(bm["grok-4.3"].provider).toBe("xai");
    expect(bm["qwen2:7b"].billable).toBe(false);  // local → never cappable
    expect(bm["qwen2:7b"].provider).toBe("local");
    expect(bm["qwen2:7b"].input).toBe(2000);      // local token counts ARE tracked
    expect(bm["qwen2:7b"].output).toBe(800);
    expect(bm["qwen2:7b"].cost).toBe(0);          // local pricing is free
  });
});

describe("getBillableCostForModelSince — per-model cap input", () => {
  it("sums only the named model's real (API-key) spend", () => {
    trackUsage("s", "grok-4.3", "xai", 1_000_000, 0, undefined, "env");   // $1.25 billable
    trackUsage("s", "grok-4.3", "xai", 1_000_000, 0, undefined, "oauth"); // shadow — excluded
    trackUsage("s", "claude-opus-4-8", "anthropic", 1_000_000, 0, undefined, "env"); // other model
    expect(getBillableCostForModelSince("grok-4.3", Date.now() - 60_000)).toBeCloseTo(1.25, 2);
  });
});

describe("trackUsage — cached tokens are billed, not dropped", () => {
  it("prices a cache read at 0.1x input and a cache write at 1.25x", () => {
    // claude-opus-5: $5/1M input. 1M read = $0.50, 1M write = $6.25.
    const rec = trackUsage("s", "claude-opus-5", "anthropic", 0, 0, undefined, "env", {
      readTokens: 1_000_000,
      writeTokens: 1_000_000,
    });
    expect(rec.costUsd).toBeCloseTo(6.75, 4);
    expect(rec.cacheReadTokens).toBe(1_000_000);
    expect(rec.cacheWriteTokens).toBe(1_000_000);
  });

  it("adds cache cost on top of input+output rather than replacing it", () => {
    const plain = trackUsage("s", "claude-opus-5", "anthropic", 1_000_000, 0, undefined, "env");
    const cached = trackUsage("s", "claude-opus-5", "anthropic", 1_000_000, 0, undefined, "env", {
      readTokens: 1_000_000,
    });
    expect(plain.costUsd).toBeCloseTo(5, 4);
    expect(cached.costUsd).toBeCloseTo(5.5, 4);
  });

  it("omits the fields entirely when no cache tokens were reported", () => {
    // Absent must not read back as zero: a transport that reports no cache
    // fields is not the same as one that cached nothing.
    const rec = trackUsage("s", "claude-opus-5", "anthropic", 100, 10, undefined, "env");
    expect(rec.cacheReadTokens).toBeUndefined();
    expect(rec.cacheWriteTokens).toBeUndefined();
  });

  it("reproduces the under-reported real op: 29% low before cache billing", () => {
    // op_chat_turn_4808572060514f75 — 160 turns on claude-opus-5.
    const rec = trackUsage("s", "claude-opus-5", "anthropic", 3_521_884, 62_062, undefined, "env", {
      readTokens: 13_854_780,
      writeTokens: 145_630,
    });
    const withoutCache = (3_521_884 * 5 + 62_062 * 25) / 1_000_000;
    expect(withoutCache).toBeCloseTo(19.16, 2);   // what the ledger used to record
    expect(rec.costUsd).toBeCloseTo(27.00, 2);    // what the op actually cost
  });
});

// Opus 5.5 is the first Claude model whose cache READ rate is not 0.1x input
// (5%, and 2.5% on the Fable/Mythos 5.1 tier). It is also the first whose id
// prefix-matches an existing PRICING key, so without an exact row resolvePricing
// hands it Opus 5's $5/$25 and marks the result "prefix" — priced wrong WITHOUT
// setting pricingEstimated. That is the grok-4.3 bug class exactly.
describe("Claude Opus 5.5 pricing", () => {
  it("has an exact rate, not a prefix match onto Opus 5", () => {
    expect(hasExactPricing("claude-opus-5-5")).toBe(true);
    expect(getPricing("claude-opus-5-5")).toMatchObject({ input: 4, output: 20 });
    expect(getPricing("claude-opus-5")).toMatchObject({ input: 5, output: 25 });
  });

  it("bills cache reads at 5% of input, not the default 10%", () => {
    // 1M cached reads @ $4 x 0.05 = $0.20; 1M cache writes @ $4 x 1.25 = $5.00.
    const rec = trackUsage("s", "claude-opus-5-5", "anthropic", 0, 0, undefined, "env", {
      readTokens: 1_000_000,
      writeTokens: 1_000_000,
    });
    expect(rec.costUsd).toBeCloseTo(5.2, 4);
    expect(rec.pricingEstimated).toBeUndefined();
  });

  it("keeps the 0.1x default for models that did not reprice", () => {
    // 1M cached reads @ $5 x 0.1 = $0.50.
    const rec = trackUsage("s", "claude-opus-5", "anthropic", 0, 0, undefined, "env", {
      readTokens: 1_000_000,
    });
    expect(rec.costUsd).toBeCloseTo(0.5, 4);
  });

  // The table carried $3/$15 on the theory that $2/$10 was an intro rate expiring
  // 2026-08-31 and reverting. It didn't — $2/$10 is the standing rate, so every
  // Sonnet 5 record billed 50% high and inflated the USD spend cap with it.
  it("bills Sonnet 5 at the standing $2/$10, not the assumed $3/$15 revert", () => {
    expect(getPricing("claude-sonnet-5")).toMatchObject({ input: 2, output: 10 });
  });

  it("prices the Fable/Mythos 5.1 tier at 2.5% cache reads", () => {
    // 1M cached reads @ $10 x 0.025 = $0.25.
    const rec = trackUsage("s", "claude-fable-5-1", "anthropic", 0, 0, undefined, "env", {
      readTokens: 1_000_000,
    });
    expect(rec.costUsd).toBeCloseTo(0.25, 4);
  });
});
