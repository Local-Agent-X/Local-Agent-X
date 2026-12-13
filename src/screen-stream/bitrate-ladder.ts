// How hard the live screen pushes the network: a few bitrate tiers, stepped by what the
// phone reports back about the stream (RTCP receiver reports: packet loss, round-trip
// time).
//
// WHY: ffmpeg encodes at whatever bitrate it was started with and never hears from the
// network. On cellular a fixed 2 Mbps overfills the carrier's buffers, so delay grows
// instead of the picture getting softer, and losses smear the picture until the next
// keyframe. Loss and a rising round-trip time are the two signals that the path is
// over-full; stepping down fast and up slowly is the standard response.
//
// Pure: the caller feeds reports and a clock and restarts capture on a step.

/** Video bitrates the encoder can be started at, best first (kbps). */
export const BITRATE_TIERS_KBPS = [2000, 1200, 700, 400] as const;

/** One receiver report: loss is a fraction (0..1) of packets since the last report. */
export interface StreamReport {
  fractionLost: number;
  rttMs?: number;
}

// Loss bands of WebRTC's own loss-based controller: above 10% step down, 2-10% hold,
// under 2% the path has room. A 4% step-down line restarted the encoder every ~13 s on
// a cellular path averaging 1-2% loss in clumps (field test 2026-12-12).
const LOSS = 0.1;
const SLOW_RTT_MS = 400;
const CLEAN_LOSS = 0.02;
const CLEAN_RTT_MS = 250;
/** No second step this soon after one: the new encoder needs a moment to show its effect. */
const HOLD_MS = 4000;
/** Stay clean this long before trying the next tier up. */
const UP_AFTER_MS = 10_000;
/** A step down this soon after a step up means the probe failed: the wait before the
 *  next try doubles, up to the cap, so a path that can't hold a tier isn't asked every
 *  ten seconds (each try is two encoder restarts). */
const PROBE_FAILED_WITHIN_MS = 15_000;
const UP_AFTER_MAX_MS = 80_000;
/** A report this soon after the encoder restarted covers the switch itself (a gap and a
 *  keyframe burst), not the path: it is not counted. The phone reports about once a second. */
const AFTER_RESTART_MS = 1500;
/** Steps are decided on the reports of this last stretch, averaged. The phone reports
 *  many times a second, each over a few dozen packets, so one report can say 50% lost
 *  while the stretch around it lost nothing: on cellular a ladder that stepped on single
 *  reports restarted the encoder 30 times in 375 s at 0% average loss (2026-12-12). */
const WINDOW_MS = 2000;
/** Fewer reports than this in the window is too little to step on. */
const MIN_REPORTS = 2;

interface Sample { t: number; lost: number; rttMs?: number }

/** The tier a stream starts at: the top on the home network, the middle off it. A
 *  cellular path started at the top lost half its packets before the first step
 *  (field test 2026-12-12), and every step restarts the encoder. */
export function startTier(onLan: boolean): number {
  return onLan ? 0 : 2;
}

export class BitrateLadder {
  private tier: number;
  private lastStepAt: number;
  private lastRestartAt = Number.NEGATIVE_INFINITY;
  private cleanSince: number | null;
  private upAfterMs = UP_AFTER_MS;
  private lastUpAt = Number.NEGATIVE_INFINITY;
  private window: Sample[] = [];
  /** The averages the last step was decided on, for its log line. */
  stepReason: { loss: number; rttMs?: number } = { loss: 0 };

  constructor(private readonly now: () => number = Date.now, tier = 0) {
    this.tier = Math.min(Math.max(0, tier), BITRATE_TIERS_KBPS.length - 1);
    this.lastStepAt = now();
    this.cleanSince = this.lastStepAt;
  }

  get kbps(): number {
    return BITRATE_TIERS_KBPS[this.tier]!;
  }

  /** The encoder restarted for any reason (a step, a keyframe request, a reopen). */
  restarted(): void {
    this.lastRestartAt = this.now();
    this.window = [];
  }

  /** Average loss (0..1) over the reports of the last stretch; 0 with none. */
  get recentLoss(): number {
    return this.window.length ? this.window.reduce((n, s) => n + s.lost, 0) / this.window.length : 0;
  }

  private recentRttMs(): number | undefined {
    const rtts = this.window.flatMap((s) => (s.rttMs === undefined ? [] : [s.rttMs]));
    return rtts.length ? rtts.reduce((n, r) => n + r, 0) / rtts.length : undefined;
  }

  /** Fold one report. Returns the new bitrate when the tier changed, else null. */
  report(r: StreamReport): number | null {
    const t = this.now();
    if (t - this.lastRestartAt < AFTER_RESTART_MS) return null;
    this.window.push({ t, lost: r.fractionLost, rttMs: r.rttMs });
    while (this.window.length && t - this.window[0]!.t > WINDOW_MS) this.window.shift();
    if (this.window.length < MIN_REPORTS) return null;
    const loss = this.recentLoss;
    const rtt = this.recentRttMs();
    const clean = loss < CLEAN_LOSS && (rtt === undefined || rtt < CLEAN_RTT_MS);
    if (!clean) this.cleanSince = null;
    else if (this.cleanSince === null) this.cleanSince = t;

    if (t - this.lastStepAt < HOLD_MS) return null;
    const down = loss >= LOSS || (rtt !== undefined && rtt >= SLOW_RTT_MS);
    this.stepReason = { loss, rttMs: rtt };
    if (down && this.tier < BITRATE_TIERS_KBPS.length - 1) {
      if (t - this.lastUpAt < PROBE_FAILED_WITHIN_MS) this.upAfterMs = Math.min(this.upAfterMs * 2, UP_AFTER_MAX_MS);
      return this.step(this.tier + 1, t);
    }
    if (this.cleanSince !== null && t - this.cleanSince >= this.upAfterMs && this.tier > 0) {
      this.lastUpAt = t;
      return this.step(this.tier - 1, t);
    }
    return null;
  }

  private step(tier: number, t: number): number {
    this.tier = tier;
    this.lastStepAt = t;
    this.lastRestartAt = t;
    this.window = [];
    this.cleanSince = null;
    return this.kbps;
  }
}
