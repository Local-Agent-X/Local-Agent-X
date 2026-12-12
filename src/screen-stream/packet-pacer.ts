// Spreads the live screen's RTP packets out in time instead of sending each frame as
// one burst.
//
// WHY: ffmpeg writes a whole encoded frame to the loopback socket at once, and werift
// (with its default estimator) sends every packet the moment it arrives. A keyframe at
// 2 Mbps is ~40 packets leaving back to back; a cellular network drops much of a burst
// like that even when its bandwidth is ample. Field test 2026-12-12 on 5G: 50-83%
// loss at a 35 ms round trip, so it was not a full queue. A real WebRTC sender paces at
// a multiple of its target bitrate; this does the same.
//
// A token bucket refilled at PACE_FACTOR x the encoder's bitrate, with a small burst
// allowance. Packets wait in order; a queue older than MAX_QUEUE_MS is dropped so a
// stalled link can't build up seconds of delay (the next keyframe repairs the picture).
// Pure over an injected clock and timer, so the policy tests without sockets.

/** How much faster than the encoder's average the pacer may send. libwebrtc uses 2.5. */
export const PACE_FACTOR = 2.5;
/** Bytes the bucket may hold: a few packets may still leave together. */
const BURST_BYTES = 4 * 1200;
/** Packets waiting longer than this are stale: dropped, the encoder's next keyframe repairs. */
const MAX_QUEUE_MS = 500;

export interface PacerClock {
  now(): number;
  /** Schedule `fn` after `ms`; returns a cancel function. */
  later(ms: number, fn: () => void): () => void;
}

const realClock: PacerClock = {
  now: () => performance.now(),
  later: (ms, fn) => {
    const t = setTimeout(fn, ms);
    return () => clearTimeout(t);
  },
};

export interface PacerCounts {
  sent: number;
  sentBytes: number;
  /** Packets dropped because they waited longer than MAX_QUEUE_MS. */
  dropped: number;
}

export class PacketPacer {
  private readonly queue: Array<{ packet: Buffer; at: number }> = [];
  private budget = BURST_BYTES;
  private last: number;
  private cancelTimer: (() => void) | null = null;
  private stopped = false;
  private readonly counts: PacerCounts = { sent: 0, sentBytes: 0, dropped: 0 };

  constructor(
    private bitrateKbps: number,
    private readonly send: (packet: Buffer) => void,
    private readonly clock: PacerClock = realClock,
  ) {
    this.last = clock.now();
  }

  /** The encoder was restarted at a new bitrate. */
  setBitrate(kbps: number): void {
    this.bitrateKbps = kbps;
  }

  /** Counts since the last call (the stream stats read and reset them). */
  takeCounts(): PacerCounts {
    const out = { ...this.counts };
    this.counts.sent = 0;
    this.counts.sentBytes = 0;
    this.counts.dropped = 0;
    return out;
  }

  push(packet: Buffer): void {
    if (this.stopped) return;
    this.queue.push({ packet, at: this.clock.now() });
    this.drain();
  }

  /** The encoder is being replaced: what the old one left waiting must not reach the
   *  track after the new stream starts (ScreenPeer.startNewStream). Counted as dropped. */
  discardQueued(): void {
    this.counts.dropped += this.queue.length;
    this.queue.length = 0;
  }

  /** Drop everything waiting and send nothing more. */
  stop(): void {
    this.stopped = true;
    this.queue.length = 0;
    this.cancelTimer?.();
    this.cancelTimer = null;
  }

  private bytesPerMs(): number {
    return (this.bitrateKbps * PACE_FACTOR) / 8;
  }

  private drain(): void {
    if (this.stopped) return;
    const now = this.clock.now();
    this.budget = Math.min(BURST_BYTES, this.budget + (now - this.last) * this.bytesPerMs());
    this.last = now;
    while (this.queue.length > 0 && now - this.queue[0]!.at > MAX_QUEUE_MS) {
      this.queue.shift();
      this.counts.dropped += 1;
    }
    while (this.queue.length > 0 && this.budget >= this.queue[0]!.packet.length) {
      const { packet } = this.queue.shift()!;
      this.budget -= packet.length;
      this.counts.sent += 1;
      this.counts.sentBytes += packet.length;
      this.send(packet);
    }
    if (this.queue.length === 0 || this.cancelTimer) return;
    const wait = Math.max(1, Math.ceil((this.queue[0]!.packet.length - this.budget) / this.bytesPerMs()));
    this.cancelTimer = this.clock.later(wait, () => {
      this.cancelTimer = null;
      this.drain();
    });
  }
}
