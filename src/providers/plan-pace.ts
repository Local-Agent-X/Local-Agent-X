/**
 * The warning above a plan's limits: one will be used up before it resets if
 * the use goes on as it did, or already is; and which other connected plan has
 * clearly more left. Worked out from what the provider said only (the share
 * used, the limit's length, its reset) and said here in full, so the desktop
 * and the phone say the same. Advice: nothing acts on it.
 *
 * Silent whenever the numbers do not carry it: a limit of unknown length or
 * reset, one that has just begun or has more than half left, a forecast from old
 * numbers, a run out so near the reset that rounding alone could make it, a
 * limit for models the chat is not on.
 *
 * What is used up stays so until the reset, however old the numbers: a plan
 * with nothing left gets no new ones. So does a run out that was due while the
 * numbers were fresh.
 *
 * Pure: everything it goes by is given.
 */
import type { UsageWindow } from "./usage-windows.js";

const HOUR_MS = 3_600_000;
const DAY_MS = 24 * HOUR_MS;

export interface PlanWarning {
  text: string;
  /** One line on another plan with more left. */
  suggestion?: string;
  /** Epoch ms. Not to be shown from then on: its "tonight" is another day's, or
   *  the numbers it is from are old. */
  until: number;
}

/** A plan's numbers as they came. */
export interface PlanNumbers {
  /** "Grok", for the suggestion. */
  name: string;
  windows: readonly UsageWindow[];
  /** When they came, epoch ms. */
  at: number;
}

/** Of a limit's length: how much must have gone by to speak of a pace. */
const MIN_SAMPLE = 0.1;
/** Of its length: how long before the reset it must run out to be worth saying. */
const MIN_GAP = 0.05;
/** A heavy first day is no alarm: nothing is forecast while more than this is left. */
const MAX_LEFT = 0.5;
/** With no more than this left and its time come, it is about to run out. */
const NEARLY_OUT = 0.1;
/** Numbers say how it goes now for this long, and no longer than a tenth of the limit's length. */
const MAX_AGE_MS = HOUR_MS;
/** A clock set back a little since the numbers came. */
const CLOCK_SLIP_MS = 60_000;
/** What another plan must have left to be named, in percent, and how much more than this one. */
const PLENTY_LEFT = 50;
const CLEARLY_MORE = 30;
/** How old the numbers of another plan may be: one not in use gets no new ones. */
const IDLE_MAX_AGE_MS = DAY_MS;

interface Trouble {
  window: UsageWindow;
  resetsAt: number;
  /** Absent: it is used up. */
  runsOutAt?: number;
  /** From when on it is not to be said: its reset, or the numbers are too old. */
  endsAt: number;
}

/** What to warn of on a chat on `model`, whose plan said `plan`; `others`: the other connected plans. */
export function planWarning(plan: PlanNumbers, model: string, others: readonly PlanNumbers[], now: number, timeZone: string | undefined): PlanWarning | undefined {
  const mine = plan.windows.filter((w) => !w.ofModels || model.toLowerCase().includes(w.ofModels));
  // The one that stops the chat for longest: used up before about to be, then the latest reset.
  const worst = mine.flatMap((w) => troubleOf(w, plan.at, now))
    .sort((a, b) => Number(a.runsOutAt !== undefined) - Number(b.runsOutAt !== undefined) || b.resetsAt - a.resetsAt)[0];
  if (!worst) return undefined;
  const days = new LocalDays(now, timeZone);
  const suggestion = suggested(others, (1 - worst.window.usedFraction) * 100, now, days);
  return {
    text: words(worst, plan.windows.length > 1, now, days),
    ...(suggestion ? { suggestion } : {}),
    // Once its time has come it is said in other words.
    until: days.endOfToday(worst.runsOutAt !== undefined && worst.runsOutAt > now ? Math.min(worst.endsAt, worst.runsOutAt) : worst.endsAt),
  };
}

function troubleOf(window: UsageWindow, at: number, now: number): Trouble[] {
  const { usedFraction: used, lengthMs, resetsAt } = window;
  if (!lengthMs || resetsAt === undefined || resetsAt <= now) return [];
  if (used >= 1) return [{ window, resetsAt, endsAt: resetsAt }];
  const runsOutAt = runOut(window, at);
  if (runsOutAt === null || 1 - used > MAX_LEFT || now < at - CLOCK_SLIP_MS) return [];
  const oldAt = at + freshFor(window);
  const endsAt = runsOutAt < oldAt ? resetsAt : Math.min(oldAt, resetsAt);
  return now < endsAt ? [{ window, resetsAt, runsOutAt, endsAt }] : [];
}

/** When it is used up at the pace it had at `at`; null when that is not before its reset, or cannot be told. */
function runOut({ usedFraction: used, lengthMs: length, resetsAt }: UsageWindow, at: number): number | null {
  if (!length || resetsAt === undefined) return null;
  // Below 0 the provider's clock and this one disagree.
  const gone = (at - (resetsAt - length)) / length;
  if (gone < MIN_SAMPLE) return null;
  const runsOutAt = at + (gone * length * (1 - used)) / used;
  return resetsAt - runsOutAt >= MIN_GAP * length ? runsOutAt : null;
}

/** For how long its numbers say how it goes now. */
function freshFor(window: UsageWindow): number {
  return Math.min(MAX_AGE_MS, MIN_SAMPLE * (window.lengthMs ?? Infinity));
}

function words({ window, runsOutAt, resetsAt }: Trouble, isOneOfMany: boolean, now: number, days: LocalDays): string {
  const name = `${window.label} limit`.replace(/( \(.*\)) limit$/, " limit$1");
  const reset = days.when(resetsAt);
  if (runsOutAt === undefined) return `You've used all of your ${name}. It resets ${reset.phrase}.`;
  if (runsOutAt <= now) {
    return 1 - window.usedFraction <= NEARLY_OUT
      ? `You're about to run out of your ${name}. It resets ${reset.phrase}.`
      : `At the last pace we saw, you'd have run out of your ${name} by now. It resets ${reset.phrase}.`;
  }
  const out = days.when(runsOutAt);
  return `At this pace you'll run out${isOneOfMany ? ` of your ${name}` : ""} ${out.phrase}, before ${out.day === reset.day ? "the limit resets" : `${reset.whose} reset`}.`;
}

function suggested(others: readonly PlanNumbers[], left: number, now: number, days: LocalDays): string | undefined {
  const best = others.flatMap(({ name, windows, at }) => {
    // What holds its chats back first, whatever their model. One that has reset since holds nothing back.
    const held = windows.filter((w) => !w.ofModels && (w.resetsAt ?? Infinity) > now);
    const tightest = held.sort((a, b) => b.usedFraction - a.usedFraction)[0];
    if (!tightest || now < at - CLOCK_SLIP_MS || now - at > IDLE_MAX_AGE_MS || held.some((w) => runOut(w, at) !== null)) return [];
    const isFresh = held.every((w) => now < at + freshFor(w));
    // Of old numbers with no reset given, nobody can say they are this period's.
    if (!isFresh && held.some((w) => w.resetsAt === undefined)) return [];
    const has = Math.floor((1 - tightest.usedFraction) * 100 + 1e-9);
    return has >= PLENTY_LEFT && has - left >= CLEARLY_MORE ? [{ name, has, tightest, at, isFresh }] : [];
  }).sort((a, b) => b.has - a.has)[0];
  if (!best) return undefined;
  return best.isFresh ? `${best.name} has ${best.has}% left${span(best.tightest)}.` : `${best.name} had ${best.has}% left${ofLimit(best.tightest)} ${days.at(best.at)}.`;
}

function span(window: UsageWindow): string {
  return thisPeriod(window.label) || ofLimit(window);
}

/** " this week" of a weekly limit; '' of one that is no calendar period. */
function thisPeriod(label: string): string {
  return label === "weekly" ? " this week" : label === "monthly" ? " this month" : "";
}

/** The limit by its name, where it is not the whole period's. */
function ofLimit({ label, lengthMs }: UsageWindow): string {
  return lengthMs && !thisPeriod(label) ? ` of its ${label} limit` : "";
}

/** In place of numbers, while a provider says its period runs and no use of it. */
export function noUsageYet({ label, resetsAt }: { label: string; resetsAt: number }, now: number, timeZone: string | undefined): string {
  return `No usage reported yet${thisPeriod(label)}. Resets ${new LocalDays(now, timeZone).full(resetsAt)}.`;
}

interface When {
  /** "tonight", "tomorrow morning", "on Sunday", "on January 20". */
  phrase: string;
  /** "tonight's", "tomorrow's", "Sunday's", "the January 20". */
  whose: string;
  /** The day it names, the same for two times said alike. */
  day: string;
}

/** Times as the viewer's calendar has them, so a day that is 23 or 25 hours long is still one day. */
class LocalDays {
  private readonly format: Intl.DateTimeFormat;
  private readonly today: number;

  constructor(private readonly now: number, timeZone: string | undefined) {
    this.format = calendarOf(timeZone);
    this.today = this.read(now).day;
  }

  when(at: number): When {
    const { day, hour, weekday, date } = this.read(at);
    const ahead = day - this.today;
    // The small hours belong to the night before them.
    if ((ahead === 0 && (hour >= 18 || hour < 5)) || (ahead === 1 && hour < 5)) return { phrase: "tonight", whose: "tonight's", day: "tonight" };
    if (ahead <= 0) return { phrase: "today", whose: "today's", day: "today" };
    if (ahead === 1) return { phrase: `tomorrow ${hour < 12 ? "morning" : hour < 18 ? "afternoon" : "night"}`, whose: "tomorrow's", day: "tomorrow" };
    return ahead < 7 ? { phrase: `on ${weekday}`, whose: `${weekday}'s`, day: weekday } : { phrase: `on ${date}`, whose: `the ${date}`, day: date };
  }

  /** A time gone by, of the last day: "at 2:10 PM", "at 2:10 PM yesterday". */
  at(past: number): string {
    return `at ${this.read(past).time}${this.read(past).day < this.today ? " yesterday" : ""}`;
  }

  /** "Sunday, January 3 at 3:00 AM": right whenever it is read. */
  full(at: number): string {
    const { weekday, date, time } = this.read(at);
    return `${weekday}, ${date} at ${time}`;
  }

  /** `limit`, or the midnight before it. Every zone's midnight is on a quarter of an hour. */
  endOfToday(limit: number): number {
    const quarter = HOUR_MS / 4;
    for (let t = (Math.floor(this.now / quarter) + 1) * quarter; t < limit; t += quarter) {
      if (this.read(t).day !== this.today) return t;
    }
    return limit;
  }

  private read(at: number): { day: number; hour: number; weekday: string; date: string; time: string } {
    const part = Object.fromEntries(this.format.formatToParts(at).map((p) => [p.type, p.value]));
    const day = Date.parse(`${part.month} ${part.day}, ${part.year} UTC`) / DAY_MS;
    const hour = Number(part.hour);
    return { day, hour, weekday: part.weekday, date: `${part.month} ${part.day}`, time: `${hour % 12 || 12}:${part.minute} ${hour < 12 ? "AM" : "PM"}` };
  }
}

/** In the viewer's zone; in this computer's when it is not said or is none. */
function calendarOf(timeZone: string | undefined): Intl.DateTimeFormat {
  const fields = { year: "numeric", month: "long", day: "numeric", weekday: "long", hour: "numeric", minute: "2-digit", hourCycle: "h23" } as const;
  try { return new Intl.DateTimeFormat("en-US", { ...fields, timeZone }); } catch { return new Intl.DateTimeFormat("en-US", fields); }
}
