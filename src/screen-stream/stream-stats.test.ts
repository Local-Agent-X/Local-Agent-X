import { describe, it, expect, vi } from "vitest";

const lines: string[] = [];
vi.mock("../logger.js", () => ({
  createLogger: () => ({ info: (m: string) => lines.push(m), warn: (m: string) => lines.push(m) }),
}));

const { StreamStats, STATS_INTERVAL_MS } = await import("./stream-stats.js");

describe("StreamStats", () => {
  it("logs one line per interval with the route, what was sent and what the phone reported", () => {
    lines.length = 0;
    let t = 0;
    const counts = { sent: 900, sentBytes: 1_000_000, dropped: 2 };
    const stats = new StreamStats("desktop host ↔ phone srflx", () => counts, () => t);
    stats.report({ fractionLost: 0.1, rttMs: 30 });
    stats.report({ fractionLost: 0.3, rttMs: 50 });
    stats.keyframeRequested();
    stats.restarted();
    t = STATS_INTERVAL_MS - 1;
    stats.tick(700);
    expect(lines).toEqual([]);
    t = STATS_INTERVAL_MS;
    stats.tick(700);
    expect(lines).toEqual([
      "[screen-stream] 10 s over desktop host ↔ phone srflx: target 700 kbps, sent 800 kbps (900 pkts, 2 stale), loss 20% avg / 30% max over 2 reports, rtt 40 ms, 1 keyframe req, 1 restarts",
    ]);
  });

  it("logs the whole view when it ends, and says so when the phone never reported", () => {
    lines.length = 0;
    let t = 0;
    const stats = new StreamStats("unknown route", () => ({ sent: 0, sentBytes: 0, dropped: 0 }), () => t);
    t = 4000;
    stats.end(400);
    expect(lines[0]).toContain("no reports from the phone");
    expect(lines[1]).toBe(
      "[screen-stream] live view ended after 4 s over unknown route: target 400 kbps, sent 0 kbps (0 pkts, 0 stale), no reports from the phone, 0 keyframe req, 0 restarts",
    );
  });
});
