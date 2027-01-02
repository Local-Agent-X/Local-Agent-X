/**
 * The warning above a plan's limits: one will be used up before it resets if
 * the use goes on as it did, or already is; and which other connected plan has
 * clearly more left. Worked out from what the provider said only (the share
 * used, the limit's length, its reset) and said here in full, so the desktop
 * and the phone say the same. Advice: nothing acts on it.
 *
 * Silent whenever the numbers do not carry it: a limit of unknown length or
 * reset, one that has just begun or is barely used, numbers that are old, a run
 * out so near the reset that rounding alone could make it, a limit for models
 * the chat is not on.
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
/** Numbers say how it goes now for this long, and no longer than a tenth of the limit's length. */
const MAX_AGE_MS = HOUR_MS;
/** A clock set back a little since the numbers came. */
const CLOCK_SLIP_MS = 60_000;
/** What another plan must have left to be named, in percent, and how much more than this one. */
const PLENTY_LEFT = 50;
const CLEARLY_MORE = 30;

interface Trouble {
  window: UsageWindow;
  resetsAt: number;
  /** Absent: it is used up. */
  runsOutAt?: number;
  /** From when on the numbers are too old to go by. */
  oldAt: number;
}

/** What to warn of on a chat on `model`, whose plan said `plan`; `others`: the other connected plans. */
export function planWarning(plan: PlanNumbers, model: string, others: readonly PlanNumbers[], now: number, timeZone: string | undefined): PlanWarning | undefined {
  const mine = plan.windows.filter((w) => !w.ofModels || model.toLowerCase().includes(w.ofModels));
  // The one that stops the chat for longest: used up before about to be, then the latest reset.
  const worst = mine.flatMap((w) => troubleOf(w, plan.at, now))
    .sort((a, b) => Number(a.runsOutAt !== undefined) - Number(b.runsOutAt !== undefined) || b.resetsAt - a.resetsAt)[0];
  if (!worst) return undefined;
  const days = new LocalDays(now, timeZone);
  const suggestion = suggested(others, (1 - worst.window.usedFraction) * 100, now);
  return {
    text: words(worst, plan.windows.length > 1, days),
    ...(suggestion ? { suggestion } : {}),
    until: days.endOfToday(Math.min(worst.oldAt, worst.runsOutAt ?? Infinity, worst.resetsAt)),
  };
}

function troubleOf(window: UsageWindow, at: number, now: number): Trouble[] {
  const { usedFraction: used, lengthMs: length, resetsAt } = window;
  const oldAt = freshUntil(window, at, now);
  if (oldAt === null || !length || resetsAt === undefined || resetsAt <= now) return [];
  if (used >= 1) return [{ window, resetsAt, oldAt }];
  // Below 0 the provider's clock and this one disagree. One that runs out early
  // is used more than it is gone, so this is the least it is used as well.
  const gone = (at - (resetsAt - length)) / length;
  if (gone < MIN_SAMPLE) return [];
  const runsOutAt = at + (gone * length * (1 - used)) / used;
  return runsOutAt > now && resetsAt - runsOutAt >= MIN_GAP * length ? [{ window, resetsAt, runsOutAt, oldAt }] : [];
}

/** Until when numbers that came at `at` say how it goes now; null when they no longer do. */
function freshUntil(window: UsageWindow, at: number, now: number): number | null {
  const until = at + Math.min(MAX_AGE_MS, MIN_SAMPLE * (window.lengthMs ?? Infinity));
  return now >= at - CLOCK_SLIP_MS && now < until ? until : null;
}

function words({ window, runsOutAt, resetsAt }: Trouble, isOneOfMany: boolean, days: LocalDays): string {
  const name = `${window.label} limit`.replace(/( \(.*\)) limit$/, " limit$1");
  const reset = days.when(resetsAt);
  if (runsOutAt === undefined) return `You've used all of your ${name}. It resets ${reset.phrase}.`;
  const out = days.when(runsOutAt);
  return `At this pace you'll run out${isOneOfMany ? ` of your ${name}` : ""} ${out.phrase}, before ${out.day === reset.day ? "the limit resets" : `${reset.whose} reset`}.`;
}

function suggested(others: readonly PlanNumbers[], left: number, now: number): string | undefined {
  const best = others.flatMap((plan) => {
    // What holds its chats back first, whatever their model.
    const tightest = plan.windows.filter((w) => !w.ofModels).sort((a, b) => b.usedFraction - a.usedFraction)[0];
    if (!tightest || plan.windows.some((w) => freshUntil(w, plan.at, now) === null || (w.resetsAt ?? Infinity) <= now || troubleOf(w, plan.at, now).length > 0)) return [];
    const has = Math.floor((1 - tightest.usedFraction) * 100 + 1e-9);
    return has >= PLENTY_LEFT && has - left >= CLEARLY_MORE ? [{ name: plan.name, has, tightest }] : [];
  }).sort((a, b) => b.has - a.has)[0];
  return best && `${best.name} has ${best.has}% left${span(best.tightest)}.`;
}

function span({ label, lengthMs }: UsageWindow): string {
  if (label === "weekly") return " this week";
  if (label === "monthly") return " this month";
  return lengthMs ? ` of its ${label} limit` : "";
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

  /** `limit`, or the midnight before it. Every zone's midnight is on a quarter of an hour. */
  endOfToday(limit: number): number {
    const quarter = HOUR_MS / 4;
    for (let t = (Math.floor(this.now / quarter) + 1) * quarter; t < limit; t += quarter) {
      if (this.read(t).day !== this.today) return t;
    }
    return limit;
  }

  private read(at: number): { day: number; hour: number; weekday: string; date: string } {
    const part = Object.fromEntries(this.format.formatToParts(at).map((p) => [p.type, p.value]));
    const day = Date.parse(`${part.month} ${part.day}, ${part.year} UTC`) / DAY_MS;
    return { day, hour: Number(part.hour), weekday: part.weekday, date: `${part.month} ${part.day}` };
  }
}

/** In the viewer's zone; in this computer's when it is not said or is none. */
function calendarOf(timeZone: string | undefined): Intl.DateTimeFormat {
  const fields = { year: "numeric", month: "long", day: "numeric", weekday: "long", hour: "numeric", hourCycle: "h23" } as const;
  try { return new Intl.DateTimeFormat("en-US", { ...fields, timeZone }); } catch { return new Intl.DateTimeFormat("en-US", fields); }
}
