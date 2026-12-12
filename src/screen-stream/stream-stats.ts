// What the live screen did, in the desktop log: one line every STATS_INTERVAL_MS while
// it runs and one for the whole view when it closes.
//
// WHY: Live failed on the owner's phone off Wi-Fi for weeks and worked the one time it
// was watched (2026-12-12). The log then held only the quality steps, not what led to
// them. These lines carry what a later failure needs to be read from the log alone:
// the route, the target bitrate, what the pacer actually sent and dropped, the loss and
// round trip the phone reported, its keyframe requests and the encoder restarts.
// Numbers and route kinds only, never an address.

import type { StreamReport } from "./bitrate-ladder.js";
import type { PacerCounts } from "./packet-pacer.js";
import { createLogger } from "../logger.js";

const logger = createLogger("screen-stream.stats");

export const STATS_INTERVAL_MS = 10_000;

export interface StatsWindow {
  reports: number;
  lossSum: number;
  lossMax: number;
  rttSum: number;
  rttCount: number;
  keyframeRequests: number;
  restarts: number;
  sent: number;
  sentBytes: number;
  dropped: number;
}

const empty = (): StatsWindow => ({
  reports: 0, lossSum: 0, lossMax: 0, rttSum: 0, rttCount: 0,
  keyframeRequests: 0, restarts: 0, sent: 0, sentBytes: 0, dropped: 0,
});

function add(into: StatsWindow, w: StatsWindow): void {
  into.reports += w.reports;
  into.lossSum += w.lossSum;
  into.lossMax = Math.max(into.lossMax, w.lossMax);
  into.rttSum += w.rttSum;
  into.rttCount += w.rttCount;
  into.keyframeRequests += w.keyframeRequests;
  into.restarts += w.restarts;
  into.sent += w.sent;
  into.sentBytes += w.sentBytes;
  into.dropped += w.dropped;
}

/** One summary line's numbers, e.g. "target 700 kbps, sent 812 kbps (950 pkts, 0 stale),
 *  loss 3% avg / 12% max over 10 reports, rtt 38 ms, 1 keyframe req, 0 restarts". */
export function describeWindow(w: StatsWindow, targetKbps: number, seconds: number): string {
  const kbps = seconds > 0 ? Math.round((w.sentBytes * 8) / 1000 / seconds) : 0;
  const loss = w.reports > 0
    ? `loss ${Math.round((w.lossSum / w.reports) * 100)}% avg / ${Math.round(w.lossMax * 100)}% max over ${w.reports} reports`
    : "no reports from the phone";
  const rtt = w.rttCount > 0 ? `, rtt ${Math.round(w.rttSum / w.rttCount)} ms` : "";
  return `target ${targetKbps} kbps, sent ${kbps} kbps (${w.sent} pkts, ${w.dropped} stale), ${loss}${rtt}, ${w.keyframeRequests} keyframe req, ${w.restarts} restarts`;
}

export class StreamStats {
  private window = empty();
  private readonly total = empty();
  private windowStart: number;
  private readonly started: number;

  constructor(
    private readonly route: string,
    private readonly takeCounts: () => PacerCounts,
    private readonly now: () => number = Date.now,
  ) {
    this.started = now();
    this.windowStart = this.started;
  }

  report(r: StreamReport): void {
    this.window.reports += 1;
    this.window.lossSum += r.fractionLost;
    this.window.lossMax = Math.max(this.window.lossMax, r.fractionLost);
    if (r.rttMs !== undefined) {
      this.window.rttSum += r.rttMs;
      this.window.rttCount += 1;
    }
  }

  keyframeRequested(): void {
    this.window.keyframeRequests += 1;
  }

  restarted(): void {
    this.window.restarts += 1;
  }

  /** Log the window if it is due. Called on every report, so it needs no timer of its own. */
  tick(targetKbps: number): void {
    if (this.now() - this.windowStart >= STATS_INTERVAL_MS) this.flush(targetKbps);
  }

  /** The view closed: log the last window and the whole view. */
  end(targetKbps: number): void {
    this.flush(targetKbps);
    const seconds = (this.now() - this.started) / 1000;
    logger.info(`[screen-stream] live view ended after ${Math.round(seconds)} s over ${this.route}: ${describeWindow(this.total, targetKbps, seconds)}`);
  }

  private flush(targetKbps: number): void {
    const counts = this.takeCounts();
    this.window.sent += counts.sent;
    this.window.sentBytes += counts.sentBytes;
    this.window.dropped += counts.dropped;
    const seconds = (this.now() - this.windowStart) / 1000;
    logger.info(`[screen-stream] ${Math.round(seconds)} s over ${this.route}: ${describeWindow(this.window, targetKbps, seconds)}`);
    add(this.total, this.window);
    this.window = empty();
    this.windowStart = this.now();
  }
}
