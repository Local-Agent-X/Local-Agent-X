// Keeps the live screen inside what the phone's link can carry: steps the encoder's
// bitrate by the phone's receiver reports (bitrate-ladder.ts) and answers its keyframe
// requests. Both work by restarting capture, the one lever the ffmpeg pipeline has: a
// restarted encoder runs at its new bitrate and opens with a keyframe.
//
// Pure over an injected restart and clock, so the policy tests without ffmpeg.

import { BitrateLadder, type StreamReport } from "./bitrate-ladder.js";
import type { StreamStats } from "./stream-stats.js";
import { createLogger } from "../logger.js";

const logger = createLogger("screen-stream.quality");

/** A restart freezes the picture for about half a second, so a decoder asking for
 *  keyframes over and over (a very lossy path) gets one at most this often; the
 *  encoder's own keyframe every two seconds covers the rest. */
const KEYFRAME_RESTART_MIN_MS = 3000;

export class StreamQuality {
  private readonly ladder: BitrateLadder;
  private lastRestartAt = Number.NEGATIVE_INFINITY;
  /** The open live view's stats, if one is open (stream-stats.ts). */
  private stats: StreamStats | null = null;

  constructor(
    private readonly restart: (bitrateKbps: number) => void,
    private readonly now: () => number = Date.now,
    startTier = 0,
  ) {
    this.ladder = new BitrateLadder(now, startTier);
  }

  /** The bitrate a capture should start at now. */
  get bitrateKbps(): number {
    return this.ladder.kbps;
  }

  /** A live view opened (stats) or closed (null). An opening starts a fresh encoder. */
  watch(stats: StreamStats | null): void {
    this.stats = stats;
    if (stats) this.ladder.restarted();
  }

  /** One receiver report from the phone about the running stream. */
  report(r: StreamReport): void {
    this.stats?.report(r);
    this.stats?.tick(this.ladder.kbps);
    const next = this.ladder.report(r);
    if (next === null) return;
    const why = this.ladder.stepReason;
    const rtt = why.rttMs === undefined ? "" : `, rtt ${Math.round(why.rttMs)}ms`;
    logger.info(`[screen-stream] bitrate → ${next} kbps (loss ${(why.loss * 100).toFixed(1)}%${rtt} over 2 s)`);
    this.restartAt(next);
  }

  /** The phone's decoder lost its reference picture. */
  keyframeRequested(): void {
    this.stats?.keyframeRequested();
    if (this.now() - this.lastRestartAt < KEYFRAME_RESTART_MIN_MS) return;
    logger.info("[screen-stream] keyframe requested by the phone — restarting capture");
    this.ladder.restarted();
    this.restartAt(this.ladder.kbps);
  }

  private restartAt(bitrateKbps: number): void {
    this.lastRestartAt = this.now();
    this.stats?.restarted();
    this.restart(bitrateKbps);
  }
}
