import { describe, expect, it } from "vitest";
import { CELL_DELTA, CHANGED_SHARE, DEFAULT_STILL_MS, differingShare, WatchDetector } from "./screen-watch-detect";

const N = 64 * 36;
const flat = (v: number) => new Array(N).fill(v);
/** A grid with `share` of its cells raised by `by`. */
const touched = (share: number, by = CELL_DELTA) => flat(100).map((v, i) => (i < Math.round(N * share) ? v + by : v));

describe("differingShare", () => {
  it("counts cells that moved by the delta or more", () => {
    expect(differingShare(flat(100), flat(100))).toBe(0);
    expect(differingShare(flat(100), touched(0.5))).toBeCloseTo(0.5, 2);
    expect(differingShare(flat(100), touched(0.5, CELL_DELTA - 1))).toBe(0);
  });
});

describe("until changes", () => {
  it("arms on the first frame and fires once enough of the area differs from it", () => {
    const d = new WatchDetector("changes");
    expect(d.armed).toBe(false);
    expect(d.feed(flat(100), 0)).toBe(false);
    expect(d.armed).toBe(true);
    expect(d.feed(touched(CHANGED_SHARE / 2), 33)).toBe(false);
    expect(d.feed(touched(CHANGED_SHARE * 2), 66)).toBe(true);
  });

  it("ignores noise below the delta, like video grain", () => {
    const d = new WatchDetector("changes");
    d.feed(flat(100), 0);
    expect(d.feed(touched(1, CELL_DELTA - 5), 33)).toBe(false);
  });
});

describe("until still", () => {
  it("fires after the screen holds still for the asked time, not before", () => {
    const d = new WatchDetector("still", 200);
    d.feed(flat(100), 0);
    expect(d.feed(touched(0.5), 33)).toBe(false); // moving
    expect(d.feed(touched(0.5), 66)).toBe(false); // still from here
    expect(d.feed(touched(0.5), 200)).toBe(false);
    expect(d.feed(touched(0.5), 266)).toBe(true);
  });

  it("starts the wait over whenever the screen moves again", () => {
    const d = new WatchDetector("still", 100);
    d.feed(flat(100), 0);
    d.feed(flat(100), 80);
    expect(d.feed(touched(0.5), 90)).toBe(false); // scrolled again
    expect(d.feed(touched(0.5), 150)).toBe(false);
    expect(d.feed(touched(0.5), 190)).toBe(true);
  });

  it("waits the default time when none is asked", () => {
    const d = new WatchDetector("still");
    d.feed(flat(100), 0);
    expect(d.feed(flat(100), DEFAULT_STILL_MS - 1)).toBe(false);
    expect(d.feed(flat(100), DEFAULT_STILL_MS)).toBe(true);
  });
});
