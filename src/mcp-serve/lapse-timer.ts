// Wakes an in-memory holder of short-lived things (a pairing window and its
// attempt, an app's request) at its next deadline, so what lapses by time is
// dropped, and whoever listens told, when it lapses rather than at the next
// read. Unref'd: it never keeps the process alive.

export class LapseTimer {
  private timer: ReturnType<typeof setTimeout> | null = null;

  /** `sweep` drops what is due, tells whoever listens, and returns the next deadline, or null when nothing is left. */
  constructor(private readonly now: () => number, private readonly sweep: () => number | null) {}

  /** Wakes at `deadline` (on the holder's clock), or never for null, in place of any wake set before. */
  set(deadline: number | null): void {
    if (this.timer) clearTimeout(this.timer);
    this.timer = null;
    if (deadline === null) return;
    this.timer = setTimeout(() => { this.timer = null; this.set(this.sweep()); }, Math.max(0, deadline - this.now()));
    this.timer.unref?.();
  }
}
