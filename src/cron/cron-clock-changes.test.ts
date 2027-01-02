// The next run is the next minute the schedule names, whatever the clocks do in
// between. Checked against a plain walk over every minute around both clock
// changes of 2027, in zones that change them in different ways.
import { describe, expect, it } from "vitest";
import { cronFieldMatches, getCronFields, msUntilNextCron } from "./cron-parser.js";

const MIN = 60_000;
const DAY = 24 * 60;

describe("clock changes", () => {
  it("a weekly Monday 00:30 runs the day after the clocks go forward, not a week later", () => {
    const saturday = new Date("2027-03-13T18:00:00Z");
    const next = new Date(saturday.getTime() + msUntilNextCron("30 0 * * 1", "America/Chicago", saturday)!);
    expect(next.toISOString()).toBe("2027-03-15T05:30:00.000Z");
  });

  it.each([
    ["America/Chicago", "2027-03-14", "2027-11-07"],
    ["Europe/London", "2027-03-28", "2027-10-31"],
    ["Pacific/Auckland", "2027-04-04", "2027-09-26"],
    ["Australia/Lord_Howe", "2027-04-04", "2027-10-03"], // by half an hour
    ["America/Santiago", "2027-04-04", "2027-09-05"], // at midnight, which one day does not have
    ["Asia/Beirut", "2027-03-28", "2027-10-31"], // the same
    ["Asia/Kolkata", "2027-03-28", "2027-10-31"], // none
  ])("%s", (tz, ...changes) => {
    for (const change of changes) {
      const from = Date.parse(`${change}T00:00:00Z`) - 3 * DAY * MIN;
      const minutes = Array.from({ length: 13 * DAY }, (_, i) => getCronFields(new Date(from + i * MIN), tz));
      for (const day of ["* * *", "* * 1", "* * 0", "* * 2,6"]) {
        for (const time of ["0 0", "30 0", "59 0", "15 1", "45 1", "0 2", "30 2", "0 3", "0 9", "59 23", "20 */6"]) {
          const [min, hour, , , dow] = `${time} ${day}`.split(" ");
          const due = minutes.flatMap((f, i) => (cronFieldMatches(min, f.minute, 59) && cronFieldMatches(hour, f.hour, 23) && cronFieldMatches(dow, f.dow, 6) ? [i] : []));
          for (let start = 7; start < 5 * DAY; start += 397) {
            const next = msUntilNextCron(`${time} ${day}`, tz, new Date(from + start * MIN))! / MIN + start;
            const expected = due.find((i) => i > start);
            // A week on from the last start is within the walk, but for a time the clocks skipped.
            if (expected !== undefined) expect(next, `${time} ${day} from ${new Date(from + start * MIN).toISOString()}`).toBe(expected);
            else expect(next).toBeGreaterThanOrEqual(minutes.length);
          }
        }
      }
    }
  }, 60_000);
});
