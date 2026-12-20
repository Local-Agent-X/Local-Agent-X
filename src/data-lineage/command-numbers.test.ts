// The numbers a session's own commands printed: what the figures check leaves
// out of a routine check, because a simulation's result has no source to look
// up (three verifiers per experiment write-up ran out the clock, 2026-12-19).
import { beforeEach, describe, expect, it } from "vitest";
import { _resetCommandNumbersForTests, commandPrinted, MAX_NUMBERS_PER_SESSION, propagateCommandNumbers, recordCommandNumbers } from "./command-numbers.js";

const S = "sess-numbers";

beforeEach(() => _resetCommandNumbersForTests());

describe("a figure a command printed", () => {
  it("matches by value, however the figure is dressed", () => {
    recordCommandNumbers(S, "route yr raw_down_s\nnormal 70 -1.070701 0.239939\ntotal 1,204.50 kWh 0.4200");
    expect(commandPrinted(S, "1.070701")).toBe(true);
    expect(commandPrinted(S, "$1,204.5")).toBe(true);
    expect(commandPrinted(S, "0.420")).toBe(true);
    expect(commandPrinted(S, "0.239939 s")).toBe(true);
    expect(commandPrinted(S, "0.239938")).toBe(false);
  });

  it("matches a figure written to fewer decimals than the command printed", () => {
    recordCommandNumbers(S, "GEO gain us/day 46.5501");
    expect(commandPrinted(S, "46.55")).toBe(true);
    expect(commandPrinted(S, "46.56")).toBe(false);
    // More decimals than were printed is not what was printed.
    recordCommandNumbers(S, "flight 0.12");
    expect(commandPrinted(S, "0.1194")).toBe(false);
  });

  it("never accounts for a figure with too few digits to tell", () => {
    recordCommandNumbers(S, "  12  list.md\n  5 files");
    expect(commandPrinted(S, "12%")).toBe(false);
    expect(commandPrinted(S, "5")).toBe(false);
  });

  it("is per session, and follows a run's answer to the session it reports to", () => {
    recordCommandNumbers("run", "result 15644 photons");
    expect(commandPrinted("chat", "15,644")).toBe(false);
    propagateCommandNumbers("run", "chat");
    expect(commandPrinted("chat", "15,644")).toBe(true);
  });

  it("keeps a bounded number of values", () => {
    recordCommandNumbers(S, Array.from({ length: MAX_NUMBERS_PER_SESSION + 10 }, (_, i) => `${100000 + i}`).join(" "));
    expect(commandPrinted(S, `${100000 + MAX_NUMBERS_PER_SESSION - 1}`)).toBe(true);
    expect(commandPrinted(S, `${100000 + MAX_NUMBERS_PER_SESSION + 5}`)).toBe(false);
  });
});
