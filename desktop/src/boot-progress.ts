// What the server reports about a long boot step (contract/boot-status.ts),
// read before HTTP is up, and the one judgement the desktop makes from it:
// is that step still moving? The splash watchdog (boot-progress-watch.ts) and
// a second launch's takeover (single-instance.ts, via window.ts) both ask,
// and neither may cut short a step that is: a Repair click or a takeover
// during an update undo killed it mid-restore, and the next boot started over.
//
// Moving means the count changed within STALL_MS, from a writer that is still
// running. A step with no count (installing dependencies) is moving while its
// writer runs, up to UNCOUNTED_STALL_MS.

import { readFileSync } from "fs";
import { bootStatusPath, parseBootStatus, type BootStatus } from "./contract/boot-status.js";
import { isPidAlive } from "./contract/pid-probe.js";

export const STALL_MS = 2 * 60_000;
export const UNCOUNTED_STALL_MS = 15 * 60_000;
const RATE_WINDOW_MS = 30_000;

/** The status the server wrote during this launch, else null. A file older
 *  than `since` is a previous launch's leftover and says nothing now. */
export function readBootStatus(since: number, dataDir?: string): BootStatus | null {
  try {
    const status = parseBootStatus(JSON.parse(readFileSync(bootStatusPath(dataDir), "utf-8")));
    return status && status.updatedAt >= since ? status : null;
  } catch {
    return null;
  }
}

interface Sample { at: number; done: number }

export class BootProgressTracker {
  private status: BootStatus | null = null;
  private lastMoveAt = 0;
  private samples: Sample[] = [];

  constructor(private readonly alive: (pid: number) => boolean = isPidAlive) {}

  /** Takes a fresh reading (null: none this launch). */
  observe(status: BootStatus | null, now: number): void {
    const prev = this.status;
    this.status = status;
    if (!status) { this.samples = []; return; }
    const moved = !prev || prev.task !== status.task || prev.phase !== status.phase || prev.done !== status.done;
    if (moved) this.lastMoveAt = now;
    if (!prev || prev.phase !== status.phase || prev.task !== status.task) this.samples = [];
    this.samples.push({ at: now, done: status.done });
    this.samples = this.samples.filter((s) => now - s.at <= RATE_WINDOW_MS);
  }

  current(): BootStatus | null { return this.status; }

  /** A step is under way and still moving. */
  advancing(now: number): boolean {
    const s = this.status;
    if (!s || !this.alive(s.pid)) return false;
    return now - this.lastMoveAt < (s.total > 0 ? STALL_MS : UNCOUNTED_STALL_MS);
  }

  /** A step was reported this launch and has stopped moving. */
  stalled(now: number): boolean { return this.status !== null && !this.advancing(now); }

  /** Rough ms left in the current phase, from the recent rate; null until
   *  there is a rate to go on. */
  remainingMs(): number | null {
    const s = this.status;
    if (!s || s.total === 0 || this.samples.length < 2) return null;
    const first = this.samples[0], last = this.samples[this.samples.length - 1];
    const rate = (last.done - first.done) / (last.at - first.at);
    if (!(rate > 0)) return null;
    return (s.total - s.done) / rate;
  }
}

/** The one tracker of this launch. */
export const bootProgress = new BootProgressTracker();
