// The warning that a plan runs out before it resets: said when the provider's
// numbers carry it, silent when they do not, and in the viewer's own days.
import { describe, expect, it } from "vitest";
import { noUsageYet, planWarning, type PlanNumbers } from "./plan-pace.js";
import type { UsageWindow } from "./usage-windows.js";

const HOUR = 3_600_000;
const DAY = 24 * HOUR;
const CHICAGO = "America/Chicago";
const at = (time: string) => Date.parse(time);
/** Friday, 1 January 2027, 6:59 PM in Chicago. */
const NOW = at("2027-01-01T18:59:00-06:00");
/** Sunday 3 AM there. */
const SUNDAY = at("2027-01-03T03:00:00-06:00");

const weekly = (usedFraction: number, resetsAt: number | undefined = SUNDAY, more: Partial<UsageWindow> = {}): UsageWindow =>
  ({ id: "7d", label: "weekly", usedFraction, resetsAt, lengthMs: 7 * DAY, ...more });
const fiveHour = (usedFraction: number, resetsAt: number): UsageWindow => ({ id: "5h", label: "5-hour", usedFraction, resetsAt, lengthMs: 5 * HOUR });
const plan = (windows: UsageWindow[], came = NOW, name = "Claude"): PlanNumbers => ({ name, windows, at: came });
/** `zone` null: the viewer does not say. */
interface Asked { now?: number; came?: number; others?: PlanNumbers[]; model?: string; zone?: string | null }
const warn = (windows: UsageWindow[], { now = NOW, came = now, others = [], model = "claude-opus-5-6", zone = CHICAGO }: Asked = {}) =>
  planWarning(plan(windows, came), model, others, now, zone ?? undefined);
/** The share used after which the rest lasts until `out`, at the same pace. */
const usedToRunOutAt = (out: number, resetsAt: number, length: number, now = NOW) => (now - (resetsAt - length)) / (out - (resetsAt - length));

describe("a limit that runs out before it resets", () => {
  it("is warned of in the owner's words", () => {
    expect(warn([weekly(0.9)])?.text).toBe("At this pace you'll run out tomorrow morning, before Sunday's reset.");
  });

  it("is named when the plan has more than one, the one that stops the chat for longest", () => {
    expect(warn([fiveHour(0.9, NOW + 2 * HOUR), weekly(0.9)])?.text).toBe("At this pace you'll run out of your weekly limit tomorrow morning, before Sunday's reset.");
    expect(warn([fiveHour(0.9, NOW + 2 * HOUR), weekly(0.3)])?.text).toBe("At this pace you'll run out of your 5-hour limit tonight, before the limit resets.");
    expect(warn([fiveHour(1, NOW + 2 * HOUR), weekly(0.9)])?.text).toBe("You've used all of your 5-hour limit. It resets tonight.");
  });

  it("counts a limit on some models for a chat on one of them only", () => {
    const opus = weekly(0.95, SUNDAY, { label: "weekly (Opus)", ofModels: "opus" });
    expect(warn([weekly(0.3), opus])?.text).toMatch(/^At this pace you'll run out of your weekly limit \(Opus\) tonight, before Sunday's reset\.$/);
    expect(warn([weekly(0.3), opus], { model: "claude-sonnet-5-6" })).toBeUndefined();
  });

  it("is said to be used up when it is, whatever the pace was", () => {
    expect(warn([weekly(1)])?.text).toBe("You've used all of your weekly limit. It resets on Sunday.");
    expect(warn([weekly(1, NOW + 7 * DAY - 60_000)])?.text).toBe("You've used all of your weekly limit. It resets on January 8.");
    expect(warn([weekly(0.999)])?.text).toBe("At this pace you'll run out tonight, before Sunday's reset.");
  });
});

describe("a run out that was due while the numbers were fresh", () => {
  // The review's case: five hours, halfway, 99% used: due in a minute and a half.
  const nearly = [fiveHour(0.99, NOW + 2.5 * HOUR)];
  const after = (minutes: number, windows = nearly) => warn(windows, { now: NOW + minutes * 60_000, came: NOW });

  it("is said until the reset, in words that are true by then", () => {
    expect(after(0)?.text).toBe("At this pace you'll run out tonight, before the limit resets.");
    for (const minutes of [2, 31, 149]) expect(after(minutes)?.text).toBe("You're about to run out of your 5-hour limit. It resets tonight.");
    expect(after(150)).toBeUndefined();
    expect(after(2)?.until).toBe(NOW + 2.5 * HOUR);
  });

  it("is not called near with more than a tenth left", () => {
    const due = [fiveHour(usedToRunOutAt(NOW + 20 * 60_000, NOW + 3 * HOUR, 5 * HOUR), NOW + 3 * HOUR)];
    expect(after(19, due)?.text).toMatch(/^At this pace/);
    expect(warn(due, { now: NOW + 21 * 60_000, came: NOW, zone: "Asia/Tokyo" })?.text).toBe("You were using your 5-hour limit fast enough to run out before today's reset.");
    expect(after(21, due)?.text).toBe("You were using your 5-hour limit fast enough to run out before tonight's reset.");
  });

  it("is over with a newer reading that carries none", () => {
    expect(warn([fiveHour(0.1, NOW + 5 * HOUR)], { now: NOW + 60_000 })).toBeUndefined();
  });
});

describe("nothing is said", () => {
  it.each<[string, UsageWindow]>([
    ["at a pace that lasts", weekly(0.5)],
    ["of no length", weekly(0.9, SUNDAY, { lengthMs: undefined })], ["used up, of no length", weekly(1, SUNDAY, { lengthMs: undefined })],
    ["of no reset", { ...weekly(0.9), resetsAt: undefined }],
    ["already reset", weekly(0.9, NOW)], ["used up and reset", weekly(1, NOW - 1)],
    ["just reset, a lot used", weekly(0.5, NOW + 7 * DAY - 60_000)], ["a tenth of its length not gone", weekly(0.5, NOW + 6.31 * DAY)],
    ["hardly used", fiveHour(0.09, NOW + 4.5 * HOUR)], ["with 88% left after one heavy day", weekly(0.12, NOW + 6.3 * DAY)], ["with more than half left", weekly(0.49, NOW + 6 * DAY)], ["unused", weekly(0)],
    ["nearly reset, as full as it should be", weekly(0.99, NOW + 0.1 * DAY)],
    ["a provider's clock ahead of ours by more than the limit's length", weekly(0.9, NOW + 8 * DAY)],
  ])("of a limit %s", (_what, window) => {
    expect(warn([window])).toBeUndefined();
  });

  it("just inside those bounds it is", () => {
    expect(warn([weekly(0.5, NOW + 6.29 * DAY)])).toBeDefined();
    expect(warn([fiveHour(0.5, NOW + 4.4 * HOUR)])).toBeDefined();
    const gap = (share: number) => weekly(usedToRunOutAt(SUNDAY - share * 7 * DAY, SUNDAY, 7 * DAY));
    expect([warn([gap(0.049)]), warn([gap(0.051)])]).toEqual([undefined, expect.anything()]);
  });

  it("of a forecast from old numbers: an hour for a week's, half an hour for five hours'", () => {
    const now = (age: number) => ({ now: NOW + age, came: NOW });
    expect(warn([weekly(0.9)], now(HOUR - 1))).toBeDefined();
    expect(warn([weekly(0.9)], now(HOUR))).toBeUndefined();
    // What is used up stays so, and a plan with nothing left gets no newer numbers.
    for (const age of [HOUR, DAY]) expect(warn([weekly(1)], now(age))?.text).toMatch(/^You've used all of your weekly limit/);
    expect(warn([weekly(1)], now(SUNDAY - NOW))).toBeUndefined();
    const five = fiveHour(0.6, NOW + 3 * HOUR);
    expect(warn([five], now(HOUR / 2 - 1))).toBeDefined();
    expect(warn([five], now(HOUR / 2))).toBeUndefined();
  });

  it("when this computer's clock was set back", () => {
    expect(warn([weekly(0.9)], { now: NOW - 30_000, came: NOW })).toBeDefined();
    expect(warn([weekly(0.9)], { now: NOW - 2 * HOUR, came: NOW })).toBeUndefined();
  });
});

describe("the day it names", () => {
  /** What is said at `now` of a limit of forty days that runs out at `out`. */
  const said = (now: string, out: string, zone: string | null = CHICAGO, reset = at(now) + 30 * DAY) =>
    warn([weekly(usedToRunOutAt(at(out), reset, 40 * DAY, at(now)), reset, { lengthMs: 40 * DAY })], { now: at(now), zone })?.text.replace(/^At this pace you'll run out |, before.*$/g, "");

  it.each([
    ["2027-01-01T09:00:00-06:00", "2027-01-01T17:59:00-06:00", "today"], ["2027-01-01T09:00:00-06:00", "2027-01-01T18:01:00-06:00", "tonight"],
    ["2027-01-01T09:00:00-06:00", "2027-01-02T04:59:00-06:00", "tonight"], ["2027-01-01T09:00:00-06:00", "2027-01-02T05:01:00-06:00", "tomorrow morning"],
    ["2027-01-01T09:00:00-06:00", "2027-01-02T12:01:00-06:00", "tomorrow afternoon"], ["2027-01-01T09:00:00-06:00", "2027-01-02T23:00:00-06:00", "tomorrow night"],
    ["2027-01-01T09:00:00-06:00", "2027-01-03T02:00:00-06:00", "on Sunday"], ["2027-01-01T09:00:00-06:00", "2027-01-07T23:00:00-06:00", "on Thursday"],
    ["2027-01-01T09:00:00-06:00", "2027-01-08T00:30:00-06:00", "on January 8"], ["2027-01-01T01:00:00-06:00", "2027-01-01T04:00:00-06:00", "tonight"],
    ["2026-12-31T09:00:00-06:00", "2027-01-01T09:00:00-06:00", "tomorrow morning"],
  ])("at %s, for %s, is %s", (now, out, words) => {
    expect(said(now, out)).toBe(words);
  });

  it("is the viewer's, not this computer's; a zone that is none is this computer's", () => {
    const [now, out] = ["2027-01-01T12:00:00Z", "2027-01-01T21:30:00Z"];
    expect([said(now, out, "UTC"), said(now, out, CHICAGO), said(now, out, "Asia/Tokyo"), said(now, out, "Pacific/Kiritimati")]).toEqual(["tonight", "today", "tomorrow morning", "today"]);
    const here = said(now, out, Intl.DateTimeFormat().resolvedOptions().timeZone);
    expect([said(now, out, null), said(now, out, "Mars/Olympus"), said(now, out, "")]).toEqual([here, here, here]);
  });

  // Chicago, 2027: 14 March has 23 hours, 7 November 25.
  it.each([
    ["spring, 23.5 hours on", "2027-03-13T23:30:00-06:00", "2027-03-15T00:00:00-05:00", "on Monday"], ["spring", "2027-03-13T12:00:00-06:00", "2027-03-14T11:59:00-05:00", "tomorrow morning"],
    ["autumn, 24.5 hours on, still the next day", "2027-11-06T23:45:00-05:00", "2027-11-07T23:30:00-06:00", "tomorrow night"], ["autumn", "2027-11-06T12:00:00-05:00", "2027-11-07T11:59:00-06:00", "tomorrow morning"],
  ])("is right where the clock changes: %s", (_what, now, out, words) => {
    expect(said(now, out)).toBe(words);
  });

  it("is not named twice: a reset on the same day is the limit's", () => {
    expect(warn([weekly(0.92, at("2027-01-02T20:00:00-06:00"))])?.text).toBe("At this pace you'll run out tomorrow morning, before the limit resets.");
    expect(warn([weekly(0.7, NOW + 3 * DAY)])?.text).toMatch(/before Monday's reset\.$/);
    expect(warn([{ ...weekly(0.9, at("2027-01-20T12:00:00-06:00")), label: "monthly", lengthMs: 31 * DAY }])?.text).toMatch(/before the January 20 reset\.$/);
  });
});

describe("until when it may be shown", () => {
  it("is until the numbers are old, it is due or reset, or the viewer's day is over", () => {
    expect(warn([weekly(0.9)])?.until).toBe(NOW + HOUR);
    const late = at("2027-01-01T23:40:00-06:00");
    expect(warn([weekly(0.9)], { now: late })?.until).toBe(at("2027-01-02T00:00:00-06:00"));
    expect(warn([weekly(0.9)], { now: late, zone: "Asia/Kathmandu" })?.until).toBe(late + HOUR);
    const out = NOW + 10 * 60_000;
    expect(warn([fiveHour(usedToRunOutAt(out, NOW + 2 * HOUR, 5 * HOUR), NOW + 2 * HOUR)])!.until).toBeCloseTo(out, -1);
    expect(warn([fiveHour(1, NOW + 60_000)])?.until).toBe(NOW + 60_000);
  });
});

describe("another plan with more left", () => {
  const grok = (used: number, came = NOW, more: Partial<UsageWindow> = {}) => plan([weekly(used, NOW + 3 * DAY, more)], came, "Grok");
  const suggestion = (others: PlanNumbers[], windows = [weekly(0.9)]) => warn(windows, { others })?.suggestion;

  it("is named, the one with the most, by what holds it back first, always with the time of its numbers", () => {
    expect(suggestion([grok(0.01)])).toBe("Grok had 99% left at 6:59 PM.");
    expect(suggestion([grok(0.3), plan([weekly(0.1)], NOW, "ChatGPT")])).toBe("ChatGPT had 90% left at 6:59 PM.");
    expect(suggestion([plan([fiveHour(0.4, NOW + 2 * HOUR), weekly(0.1)], NOW, "ChatGPT")])).toBe("ChatGPT had 60% left of its 5-hour limit at 6:59 PM.");
    expect(suggestion([grok(0.01, NOW, { label: "monthly", lengthMs: 31 * DAY })])).toBe("Grok had 99% left at 6:59 PM.");
    expect(suggestion([grok(0.01, NOW, { label: "usage", lengthMs: undefined })])).toBe("Grok had 99% left at 6:59 PM.");
  });

  it.each<[string, PlanNumbers[]]>([
    ["no other", []], ["not clearly more", [grok(0.55)]], ["numbers more than a day old", [grok(0.01, NOW - DAY - 1)]],
    ["old numbers of no reset", [plan([weekly(0.01, undefined, { resetsAt: undefined })], NOW - 2 * HOUR, "Grok")]],
    ["old numbers of a week that is over", [plan([weekly(0.01, NOW - 1)], NOW - 2 * HOUR, "Grok")]], ["numbers from after now", [grok(0.01, NOW + HOUR)]],
    ["a limit that has reset since", [plan([weekly(0.01, NOW - 1)], NOW, "Grok")]],
    ["one that runs out too", [plan([fiveHour(0.45, NOW + 4 * HOUR), weekly(0.01, NOW + 3 * DAY)], NOW, "Grok")]], ["no limits", [plan([], NOW, "Grok")]],
  ])("is not with %s", (_what, others) => {
    expect(suggestion(others)).toBeUndefined();
  });

  it("is named by older numbers of the same period too, with their time", () => {
    const friday = NOW - 4 * HOUR - 49 * 60_000; // 2:10 PM
    expect(suggestion([grok(0.01, friday)])).toBe("Grok had 99% left at 2:10 PM.");
    expect(suggestion([grok(0.01, NOW - 23 * HOUR)])).toBe("Grok had 99% left at 7:59 PM yesterday.");
    // Its five hours have reset since: the week is what counts.
    expect(suggestion([plan([fiveHour(0.9, NOW - HOUR), weekly(0.1, NOW + 3 * DAY)], friday, "ChatGPT")])).toBe("ChatGPT had 90% left at 2:10 PM.");
    expect(suggestion([plan([fiveHour(0.4, NOW + 10 * 60_000)], friday, "ChatGPT")])).toBe("ChatGPT had 60% left of its 5-hour limit at 2:10 PM.");
  });

  it("is only ever said with a warning, and clearly more than this one has", () => {
    expect(warn([weekly(0.5)], { others: [grok(0)] })).toBeUndefined();
    const half = [weekly(0.5, NOW + 5 * DAY)];
    expect([suggestion([grok(0.21)], half), suggestion([grok(0.19)], half)]).toEqual([undefined, "Grok had 81% left at 6:59 PM."]);
  });
});

it("says that no use is reported yet, and when the period ends, in the viewer's zone", () => {
  expect(noUsageYet({ label: "weekly", resetsAt: SUNDAY }, NOW, CHICAGO)).toBe("No usage reported yet this week. Resets Sunday, January 3 at 3:00 AM.");
  expect(noUsageYet({ label: "monthly", resetsAt: SUNDAY }, NOW, "UTC")).toBe("No usage reported yet this month. Resets Sunday, January 3 at 9:00 AM.");
  expect(noUsageYet({ label: "usage", resetsAt: at("2027-01-03T00:05:00-06:00") }, NOW, CHICAGO)).toBe("No usage reported yet. Resets Sunday, January 3 at 12:05 AM.");
});
