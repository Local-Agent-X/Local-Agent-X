import { describe, it, expect } from "vitest";
import { BITRATE_TIERS_KBPS, BitrateLadder } from "./bitrate-ladder.js";

function clock() {
  let t = 0;
  return { now: () => t, advance: (ms: number) => (t += ms) };
}

describe("BitrateLadder", () => {
  it("starts at the top tier and holds on a clean path", () => {
    const c = clock();
    const ladder = new BitrateLadder(c.now);
    expect(ladder.kbps).toBe(BITRATE_TIERS_KBPS[0]);
    for (let i = 0; i < 5; i += 1) {
      c.advance(1000);
      expect(ladder.report({ fractionLost: 0, rttMs: 60 })).toBeNull();
    }
  });

  it("steps down on loss across the window, but not again within the hold", () => {
    const c = clock();
    const ladder = new BitrateLadder(c.now);
    c.advance(5000);
    expect(ladder.report({ fractionLost: 0.2 })).toBeNull(); // one report is not a window
    c.advance(500);
    expect(ladder.report({ fractionLost: 0.2 })).toBe(BITRATE_TIERS_KBPS[1]);
    expect(ladder.stepReason.loss).toBeCloseTo(0.2);
    c.advance(2000);
    ladder.report({ fractionLost: 0.3 });
    c.advance(500);
    expect(ladder.report({ fractionLost: 0.3 })).toBeNull(); // the new encoder hasn't had a chance yet
    c.advance(2000);
    expect(ladder.report({ fractionLost: 0.3 })).toBe(BITRATE_TIERS_KBPS[2]);
  });

  it("steps down on a slow round trip across the window", () => {
    const c = clock();
    const ladder = new BitrateLadder(c.now);
    c.advance(5000);
    expect(ladder.report({ fractionLost: 0, rttMs: 450 })).toBeNull();
    c.advance(500);
    expect(ladder.report({ fractionLost: 0, rttMs: 500 })).toBe(BITRATE_TIERS_KBPS[1]);
  });

  it("holds through one lossy report among many clean ones (the cellular field case)", () => {
    const c = clock();
    const ladder = new BitrateLadder(c.now, 2);
    c.advance(5000);
    // The phone reports many times a second; on 2026-12-12 single reports said 50-94%
    // lost while each 10 s around them averaged 0%, and every one stepped the bitrate down.
    for (let i = 0; i < 30; i += 1) {
      c.advance(66);
      expect(ladder.report({ fractionLost: i === 15 ? 0.5 : 0, rttMs: 35 })).toBeNull();
    }
    expect(ladder.kbps).toBe(BITRATE_TIERS_KBPS[2]);
  });

  it("climbs one tier after a clean stretch, and never above the top", () => {
    const c = clock();
    const ladder = new BitrateLadder(c.now);
    c.advance(5000);
    ladder.report({ fractionLost: 0.5 });
    c.advance(500);
    expect(ladder.report({ fractionLost: 0.5 })).toBe(BITRATE_TIERS_KBPS[1]);
    // The report straddling the step (t+1s) is not counted and one report is not a
    // window, so clean is timed from t+3s, and ten seconds of it end at t+13s.
    for (let i = 0; i < 12; i += 1) {
      c.advance(1000);
      expect(ladder.report({ fractionLost: 0, rttMs: 80 })).toBeNull();
    }
    c.advance(1000);
    expect(ladder.report({ fractionLost: 0, rttMs: 80 })).toBe(BITRATE_TIERS_KBPS[0]);
    c.advance(20_000);
    expect(ladder.report({ fractionLost: 0, rttMs: 80 })).toBeNull();
  });

  it("stops at the bottom tier", () => {
    const c = clock();
    const ladder = new BitrateLadder(c.now);
    for (let i = 0; i < 10; i += 1) {
      c.advance(5000);
      ladder.report({ fractionLost: 0.5 });
      c.advance(500);
      ladder.report({ fractionLost: 0.5 });
    }
    expect(ladder.kbps).toBe(BITRATE_TIERS_KBPS[BITRATE_TIERS_KBPS.length - 1]);
  });
});

describe("BitrateLadder start and restarts", () => {
  it("starts at the top tier on the home network and lower off it", async () => {
    const { startTier } = await import("./bitrate-ladder.js");
    expect(new BitrateLadder(() => 0, startTier(true)).kbps).toBe(BITRATE_TIERS_KBPS[0]);
    expect(new BitrateLadder(() => 0, startTier(false)).kbps).toBe(BITRATE_TIERS_KBPS[2]);
  });

  it("does not count a report that straddles an encoder restart", () => {
    const c = clock();
    const ladder = new BitrateLadder(c.now, 1);
    c.advance(5000);
    ladder.restarted(); // e.g. a keyframe request
    c.advance(1000);
    expect(ladder.report({ fractionLost: 0.8 })).toBeNull(); // straddles: not counted
    c.advance(1000);
    expect(ladder.report({ fractionLost: 0.8 })).toBeNull(); // first of the window
    c.advance(500);
    expect(ladder.report({ fractionLost: 0.8 })).toBe(BITRATE_TIERS_KBPS[2]);
  });
});

describe("BitrateLadder loss bands and probes", () => {
  it("holds its tier at 2-10% loss across the window, and steps down above it", () => {
    const c = clock();
    const ladder = new BitrateLadder(c.now, 1);
    c.advance(5000);
    for (let i = 0; i < 20; i += 1) {
      c.advance(250);
      expect(ladder.report({ fractionLost: 0.06, rttMs: 40 })).toBeNull();
    }
    c.advance(250);
    ladder.report({ fractionLost: 0.3, rttMs: 40 });
    c.advance(250);
    expect(ladder.report({ fractionLost: 0.3, rttMs: 40 })).toBe(BITRATE_TIERS_KBPS[2]);
  });

  it("waits twice as long before retrying after a probe up fails", () => {
    const c = clock();
    const ladder = new BitrateLadder(c.now, 2);
    const clean = () => ladder.report({ fractionLost: 0, rttMs: 30 });
    const until = (kbps: number, limitMs: number): number => {
      let waited = 0;
      while (waited < limitMs) {
        c.advance(500);
        waited += 500;
        if (clean() === kbps) return waited;
      }
      return -1;
    };
    const first = until(BITRATE_TIERS_KBPS[1], 30_000);
    expect(first).toBeGreaterThan(0);
    // The probe fails: heavy loss once the hold after the step up is over.
    c.advance(4000);
    ladder.report({ fractionLost: 0.4 });
    c.advance(500);
    expect(ladder.report({ fractionLost: 0.4 })).toBe(BITRATE_TIERS_KBPS[2]);
    const second = until(BITRATE_TIERS_KBPS[1], 60_000);
    expect(second).toBeGreaterThan(first + 9000);
  });
});
