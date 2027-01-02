/**
 * The jobs owed a run they missed, in the order they get it: those due at a time
 * of day, one-time jobs among them, before those on a fixed interval, and of each
 * the longest overdue first. job-starts.ts takes them one at a time, when there is
 * room; a job waits here however long that is.
 */
export interface MissedRun {
  id: string;
  /** When it should have run. */
  dueAt: number;
  isInterval: boolean;
}

export class CatchUpQueue {
  private missed: MissedRun[] = [];

  get size(): number { return this.missed.length; }

  add(run: MissedRun): void {
    if (this.get(run.id)) return;
    this.missed.push(run);
    this.missed.sort((a, b) => Number(a.isInterval) - Number(b.isInterval) || a.dueAt - b.dueAt);
  }

  get(id: string): MissedRun | undefined { return this.missed.find((run) => run.id === id); }
  /** How many go before it. */
  ahead(id: string): number { return this.missed.findIndex((run) => run.id === id); }
  drop(id: string): void { this.missed = this.missed.filter((run) => run.id !== id); }
  inOrder(): readonly MissedRun[] { return [...this.missed]; }
}
