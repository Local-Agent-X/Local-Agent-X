// The watch feed's bounded list and its cursors: a known one reads what came
// after it, and every other (none, made up, another log's, fallen off) reads
// nothing and gets a fresh one, never a list with a gap in it.
import { describe, expect, it } from "vitest";
import { WATCH_LOG_MAX, WatchLog } from "./watch-log.js";

describe("the watch log", () => {
  it("answers no cursor with nothing and a cursor, and that cursor with what came after it", () => {
    const log = new WatchLog<number>();
    log.add(1);
    const first = log.after(undefined);
    expect(first.entries).toEqual([]);
    log.add(2);
    log.add(3);
    const then = log.after(first.cursor);
    expect(then.entries).toEqual([2, 3]);
    expect(log.after(first.cursor).entries).toEqual([2, 3]);
    expect(log.after(then.cursor)).toEqual({ cursor: then.cursor, entries: [] });
  });

  it("a cursor it never gave reads nothing: made up, another log's, or ahead of it", () => {
    const log = new WatchLog<number>();
    const { cursor } = log.after(undefined);
    log.add(1);
    const fresh = log.after(undefined).cursor;
    const other = new WatchLog<number>().after(undefined).cursor;
    const name = cursor.slice(0, cursor.lastIndexOf("."));
    for (const c of ["", "0", "x.0", other, `${name}.`, `${name}.-1`, `${name}.1e0`, `${name}.99`, `${cursor} `]) {
      expect(log.after(c), JSON.stringify(c)).toEqual({ cursor: fresh, entries: [] });
    }
  });

  it("holds the last few hundred: a cursor that fell off starts again, the oldest still held does not", () => {
    const log = new WatchLog<number>();
    const start = log.after(undefined).cursor;
    log.add(0);
    const one = log.after(undefined).cursor;
    for (let i = 1; i <= WATCH_LOG_MAX; i++) log.add(i);
    expect(log.after(start).entries).toEqual([]);
    expect(log.after(one).entries).toHaveLength(WATCH_LOG_MAX);
    expect(log.after(one).entries[0]).toBe(1);
  });
});
