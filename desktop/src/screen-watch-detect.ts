/**
 * The two things a screen watch looks for, decided on small grayscale grids
 * of the watched area (screen-watch.ts samples one per frame):
 *
 *  - "changes": the area no longer looks as it did when the watch armed.
 *  - "still": frame after frame barely differs, for `stillMs` on end (a
 *    side-scrolling view that stopped scrolling, a page that finished loading).
 *
 * Pure: it sees grids and times, never the screen, so tests feed it frames.
 */
import type { ScreenWatchUntil } from "./contract/ipc.js";

/** A cell counts as different when its gray level moved this much (0-255). */
export const CELL_DELTA = 24;
/** "changes" fires when this share of the area's cells differ from the first frame. */
export const CHANGED_SHARE = 0.03;
/** "still" holds while fewer than this share of cells differ frame to frame. */
export const STILL_SHARE = 0.004;
/** How long "still" waits for by default. */
export const DEFAULT_STILL_MS = 300;

/** The share of cells whose gray level differs by CELL_DELTA or more. */
export function differingShare(a: ArrayLike<number>, b: ArrayLike<number>): number {
  const n = Math.min(a.length, b.length);
  if (n === 0) return 0;
  let differing = 0;
  for (let i = 0; i < n; i++) if (Math.abs(a[i] - b[i]) >= CELL_DELTA) differing++;
  return differing / n;
}

/** One watch's state: feed it each frame's grid and time; it says when `until` happened. */
export class WatchDetector {
  private first: ArrayLike<number> | null = null;
  private previous: ArrayLike<number> | null = null;
  private stillSince: number | null = null;
  private readonly stillMs: number;

  constructor(private readonly until: ScreenWatchUntil, stillMs?: number) {
    this.stillMs = stillMs && stillMs > 0 ? stillMs : DEFAULT_STILL_MS;
  }

  /** True once the watch has its first frame. */
  get armed(): boolean { return this.first !== null; }

  /** Take one frame at `now` (ms); true when `until` has happened. */
  feed(grid: ArrayLike<number>, now: number): boolean {
    if (!this.first) {
      this.first = grid;
      this.previous = grid;
      this.stillSince = now;
      return false;
    }
    if (this.until === "changes") return differingShare(this.first, grid) >= CHANGED_SHARE;
    const moved = differingShare(this.previous!, grid) >= STILL_SHARE;
    this.previous = grid;
    if (moved || this.stillSince === null) { this.stillSince = now; return false; }
    return now - this.stillSince >= this.stillMs;
  }
}
