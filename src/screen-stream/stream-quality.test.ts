import { describe, it, expect } from "vitest";
import { BITRATE_TIERS_KBPS } from "./bitrate-ladder.js";
import { StreamQuality } from "./stream-quality.js";

function setup() {
  let t = 0;
  const restarts: number[] = [];
  const quality = new StreamQuality((kbps) => restarts.push(kbps), () => t);
  return { quality, restarts, advance: (ms: number) => (t += ms) };
}

describe("StreamQuality", () => {
  it("restarts capture at the lower tier when the phone reports heavy loss", () => {
    const { quality, restarts, advance } = setup();
    advance(5000);
    quality.report({ fractionLost: 0.25, rttMs: 120 });
    advance(500);
    quality.report({ fractionLost: 0.25, rttMs: 120 });
    expect(restarts).toEqual([BITRATE_TIERS_KBPS[1]]);
    expect(quality.bitrateKbps).toBe(BITRATE_TIERS_KBPS[1]);
  });

  it("does nothing on a clean report", () => {
    const { quality, restarts, advance } = setup();
    advance(5000);
    quality.report({ fractionLost: 0, rttMs: 40 });
    expect(restarts).toEqual([]);
  });

  it("answers a keyframe request with a restart at the current bitrate, at most every 3 s", () => {
    const { quality, restarts, advance } = setup();
    quality.keyframeRequested();
    quality.keyframeRequested();
    advance(1000);
    quality.keyframeRequested();
    advance(2500);
    quality.keyframeRequested();
    expect(restarts).toEqual([BITRATE_TIERS_KBPS[0], BITRATE_TIERS_KBPS[0]]);
  });

  it("a bitrate step counts as the keyframe (no second restart right after)", () => {
    const { quality, restarts, advance } = setup();
    advance(5000);
    quality.report({ fractionLost: 0.5 });
    advance(500);
    quality.report({ fractionLost: 0.5 });
    quality.keyframeRequested();
    expect(restarts).toEqual([BITRATE_TIERS_KBPS[1]]);
  });
});

describe("StreamQuality with a live view's stats", () => {
  it("passes reports, keyframe requests and restarts to the open view's stats", () => {
    let t = 0;
    const restarts: number[] = [];
    const quality = new StreamQuality((kbps) => restarts.push(kbps), () => t, 2);
    const seen: string[] = [];
    const stats = {
      report: () => seen.push("report"),
      tick: (kbps: number) => seen.push(`tick ${kbps}`),
      keyframeRequested: () => seen.push("keyframe"),
      restarted: () => seen.push("restarted"),
    };
    quality.watch(stats as never);
    t = 5000;
    quality.report({ fractionLost: 0 });
    quality.keyframeRequested();
    expect(seen).toEqual(["report", `tick ${BITRATE_TIERS_KBPS[2]}`, "keyframe", "restarted"]);
    expect(restarts).toEqual([BITRATE_TIERS_KBPS[2]]);
    quality.watch(null);
    quality.report({ fractionLost: 0 });
    expect(seen.length).toBe(4);
  });

  it("ignores the loss report right after a keyframe restart", () => {
    let t = 5000;
    const restarts: number[] = [];
    const quality = new StreamQuality((kbps) => restarts.push(kbps), () => t);
    quality.keyframeRequested();
    t += 1000;
    quality.report({ fractionLost: 0.7 });
    expect(restarts).toEqual([BITRATE_TIERS_KBPS[0]]);
  });
});
