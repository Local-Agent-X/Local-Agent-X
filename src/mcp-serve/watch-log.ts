// What happened lately, for the watch feed: a bounded list in memory, never on
// disk, read by cursor. A cursor names this log and a place in it. One this
// log never gave (LAX restarted, the feed closed and opened again, made up),
// or whose place has since fallen off the end, reads nothing and gets a fresh
// one, so a reader starts again from the running list rather than from a gap.
import { randomBytes } from "node:crypto";

/** The most entries kept; past it the oldest goes. */
export const WATCH_LOG_MAX = 300;

export class WatchLog<T> {
  private readonly name = randomBytes(9).toString("base64url");
  private entries: T[] = [];
  /** How many entries were ever added: the place a cursor names. */
  private added = 0;

  add(entry: T): void {
    this.entries.push(entry);
    this.added++;
    if (this.entries.length > WATCH_LOG_MAX) this.entries.shift();
  }

  /** What was added after `cursor`, oldest first, and the cursor for next time. */
  after(cursor: string | undefined): { cursor: string; entries: T[] } {
    const next = `${this.name}.${this.added}`;
    const place = cursor?.startsWith(`${this.name}.`) ? cursor.slice(this.name.length + 1) : "";
    if (!/^\d{1,15}$/.test(place)) return { cursor: next, entries: [] };
    const missed = this.added - Number(place);
    if (missed <= 0 || missed > this.entries.length) return { cursor: next, entries: [] };
    return { cursor: next, entries: this.entries.slice(-missed) };
  }
}
