// Schedule expression helpers for the cron service.
//
// Supports two forms:
//   - simple intervals: "5m", "1h", "30s", "1d"
//   - 5-field cron expressions: "minute hour dom month dow"
//     with star, "*\/N", "N-M", and "N,M,..." per field.
//
// Cron expressions match against wall-clock time in an OPTIONAL IANA timezone
// (e.g. "America/New_York"). When no tz is given the match uses the server's OS
// local time — the historical behavior, kept identical for backward compat.
// Intervals ("5m", "1h") are timezone-independent and ignore the tz entirely.

/** The five calendar fields a cron expression matches against. */
interface CronFields {
  minute: number;
  hour: number;
  day: number;
  month: number; // 1-12
  dow: number; // 0-6, Sunday=0
}

/** True if `tz` is a valid IANA timezone identifier this runtime can resolve. */
export function isValidTimeZone(tz: string): boolean {
  if (!tz) return false;
  try {
    // Intl throws RangeError on an unknown zone; a valid one constructs cleanly.
    new Intl.DateTimeFormat("en-US", { timeZone: tz });
    return true;
  } catch {
    return false;
  }
}

/**
 * Extract the cron-relevant calendar fields of `date` as observed in `tz`.
 * With no tz (or an unresolvable one) falls back to server-local time so the
 * scheduler can never crash on a bad zone — it just reverts to legacy behavior.
 */
export function getCronFields(date: Date, tz?: string): CronFields {
  if (!tz || !isValidTimeZone(tz)) {
    return {
      minute: date.getMinutes(),
      hour: date.getHours(),
      day: date.getDate(),
      month: date.getMonth() + 1,
      dow: date.getDay(),
    };
  }
  const parts = new Intl.DateTimeFormat("en-US", {
    timeZone: tz,
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
    hour: "2-digit",
    minute: "2-digit",
    hour12: false,
  }).formatToParts(date);
  const f: Record<string, number> = {};
  for (const p of parts) if (p.type !== "literal") f[p.type] = parseInt(p.value, 10);
  // Some engines emit hour "24" for midnight under hour12:false — normalize.
  const hour = f.hour === 24 ? 0 : f.hour;
  // Day-of-week is unambiguous once we have the y/m/d in the target zone:
  // build that calendar date in UTC and read its weekday (no DST edge cases —
  // the date itself, not a wall-clock instant, determines the weekday).
  const dow = new Date(Date.UTC(f.year, f.month - 1, f.day)).getUTCDay();
  return { minute: f.minute, hour, day: f.day, month: f.month, dow };
}

/** How far `tz`'s clock (the server's own without one) is ahead of UTC at `date`, in minutes. */
export function utcOffsetMinutes(date: Date, tz?: string): number {
  const there = getCronFields(date, tz);
  const minutes = there.hour * 60 + there.minute - (date.getUTCHours() * 60 + date.getUTCMinutes());
  if (there.dow === date.getUTCDay()) return minutes;
  return there.dow === (date.getUTCDay() + 1) % 7 ? minutes + 1440 : minutes - 1440;
}

/** Parse simple interval strings like "5m", "1h", "30s". Returns ms or null. */
export function parseInterval(schedule: string): number | null {
  const match = schedule.match(/^(\d+)(s|m|h|d)$/);
  if (!match) return null;
  const [, num, unit] = match;
  const multipliers: Record<string, number> = { s: 1000, m: 60000, h: 3600000, d: 86400000 };
  return parseInt(num) * (multipliers[unit] || 60000);
}

/**
 * Structural validity of one cron field against its [min,max] range. Accepts
 * `*`, `*\/N`, `N-M` ranges, `N,M` lists, and bare `N` — every numeric token
 * must sit in range. This is SEPARATE from "does it match soon": a monthly cron
 * is structurally valid even though its next run is weeks away (past the
 * next-run search window), so validation must not lean on msUntilNextCron.
 */
function isValidCronField(field: string, min: number, max: number): boolean {
  if (!field) return false;
  for (const raw of field.split(",")) {
    const part = raw.trim();
    if (part === "*") continue;
    if (part.startsWith("*/")) {
      const step = part.slice(2);
      if (!/^\d+$/.test(step) || parseInt(step) <= 0) return false;
      continue;
    }
    const range = part.match(/^(\d+)-(\d+)$/);
    if (range) {
      const lo = +range[1], hi = +range[2];
      if (lo < min || hi > max || lo > hi) return false;
      continue;
    }
    if (/^\d+$/.test(part)) {
      const v = +part;
      if (v < min || v > max) return false;
      continue;
    }
    return false;
  }
  return true;
}

/** True if `schedule` is a structurally-valid 5-field cron expression. */
export function isValidCronExpression(schedule: string): boolean {
  const parts = schedule.trim().split(/\s+/);
  if (parts.length !== 5) return false;
  return (
    isValidCronField(parts[0], 0, 59) && // minute
    isValidCronField(parts[1], 0, 23) && // hour
    isValidCronField(parts[2], 1, 31) && // day-of-month
    isValidCronField(parts[3], 1, 12) && // month
    isValidCronField(parts[4], 0, 6) //    day-of-week (Sun=0)
  );
}

/**
 * Single source of truth for "the cron service can run this schedule": a fixed
 * interval ("5m") OR a structurally-valid cron expression. Used by create()
 * validation, the NL short-circuit/gate, and the form preview. Does NOT use
 * msUntilNextCron — its 24h no-match fallback would green-light garbage like
 * "every other tuesday at 3pm" (5 non-numeric tokens that match nothing).
 */
export function isValidSchedule(schedule: string): boolean {
  return getIntervalMs(schedule) !== null || isValidCronExpression(schedule);
}

/** Match a single cron field. Supports: *, N, star-slash-N, N-M, comma lists. */
export function cronFieldMatches(field: string, value: number, _max: number): boolean {
  for (const part of field.split(",")) {
    const trimmed = part.trim();
    if (trimmed === "*") return true;
    if (trimmed.startsWith("*/")) {
      const step = parseInt(trimmed.slice(2));
      if (!isNaN(step) && step > 0 && value % step === 0) return true;
    } else if (trimmed.includes("-")) {
      const [lo, hi] = trimmed.split("-").map(Number);
      if (!isNaN(lo) && !isNaN(hi) && value >= lo && value <= hi) return true;
    } else {
      if (parseInt(trimmed) === value) return true;
    }
  }
  return false;
}

/** True if `candidate`'s wall-clock fields (in `tz`) match all five cron fields. */
function cronMatchesAt(
  candidate: Date,
  fields: { min: string; hour: string; dom: string; mon: string; dow: string },
  tz?: string,
): boolean {
  const f = getCronFields(candidate, tz);
  return (
    cronFieldMatches(fields.min, f.minute, 59) &&
    cronFieldMatches(fields.hour, f.hour, 23) &&
    cronFieldMatches(fields.dom, f.day, 31) &&
    cronFieldMatches(fields.mon, f.month, 12) &&
    cronFieldMatches(fields.dow, f.dow, 6)
  );
}

/** Minutes from `now` to the day after the one `offset` is on, as `tz` has it: its
 *  midnight, or its first minute where the clocks skip midnight. A day the
 *  clocks change on is not 24 hours: counting it so passed the next day's first
 *  hour, and a weekly Monday 00:30 after such a Sunday came a week late. */
function nextDayOffset(now: Date, offset: number, tz?: string): number {
  const at = (minutes: number): CronFields => getCronFields(new Date(now.getTime() + minutes * 60_000), tz);
  const today = at(offset);
  const next = offset + 24 * 60 - (today.hour * 60 + today.minute);
  const landed = at(next);
  const midnight = next - (landed.hour * 60 + landed.minute);
  // Still today where the day had 25 hours: the search goes on from there.
  return landed.day !== today.day && at(midnight).day === landed.day ? midnight : next;
}

/** How far ahead the next match is looked for: past every Feb 29 a date can name. */
const NEXT_CRON_HORIZON_MIN = 8 * 366 * 24 * 60;

/**
 * Calculate ms until the next cron match, evaluated in `tz`. Null for a
 * non-cron, and for one that never matches (Feb 30). Candidates stay whole
 * minutes from `now`; a day (or hour) that cannot match is skipped whole, so a
 * date months away costs a few hundred steps. The search used to stop at 48h
 * and answer "24h from now": a date schedule whose day had passed ("0 14 24 10
 * *" after 2pm on Oct 24) then ran again every day (a reminder set for one
 * afternoon, 2026-10-24).
 */
export function msUntilNextCron(schedule: string, tz?: string, now: Date = new Date()): number | null {
  const parts = schedule.trim().split(/\s+/);
  if (parts.length !== 5) return null;
  const [min, hour, dom, mon, dow] = parts;

  let offset = 1;
  while (offset <= NEXT_CRON_HORIZON_MIN) {
    const f = getCronFields(new Date(now.getTime() + offset * 60_000), tz);
    const dayMatches = cronFieldMatches(dom, f.day, 31) && cronFieldMatches(mon, f.month, 12) && cronFieldMatches(dow, f.dow, 6);
    if (!dayMatches) offset = nextDayOffset(now, offset, tz);
    else if (!cronFieldMatches(hour, f.hour, 23)) offset += 60 - f.minute;
    else if (!cronFieldMatches(min, f.minute, 59)) offset += 1;
    else return offset * 60_000;
  }
  return null;
}

/** How long ago the most recent matching cron time was, in `tz`. Null if none. */
export function msSinceLastCronOccurrence(schedule: string, lastRun?: string, tz?: string, now: Date = new Date()): number | null {
  const parts = schedule.trim().split(/\s+/);
  if (parts.length !== 5) return null;
  const [min, hour, dom, mon, dow] = parts;

  for (let offset = 1; offset <= 2880; offset++) {
    const candidate = new Date(now.getTime() - offset * 60_000);
    if (cronMatchesAt(candidate, { min, hour, dom, mon, dow }, tz)) {
      // The minute it was due in: a run that began and ended within it was that one.
      if (lastRun && new Date(lastRun).getTime() >= Math.floor(candidate.getTime() / 60_000) * 60_000) return null;
      return offset * 60_000;
    }
  }
  return null;
}

/** For interval/uniform schedules, return fixed ms. For full cron expressions, null. */
export function getIntervalMs(schedule: string): number | null {
  const interval = parseInterval(schedule);
  if (interval) return Math.max(interval, 60000);
  const parts = schedule.trim().split(/\s+/);
  if (parts.length === 5 && parts[0].startsWith("*/") && parts.slice(1).every(p => p === "*")) {
    const step = parseInt(parts[0].slice(2));
    if (!isNaN(step)) return Math.max(step * 60000, 60000);
  }
  return null;
}

/** Compute the next run time as ms from now for any supported schedule. */
export function msUntilNextRun(schedule: string, tz?: string): number | null {
  const fixed = getIntervalMs(schedule);
  if (fixed) return fixed;
  return msUntilNextCron(schedule, tz);
}
