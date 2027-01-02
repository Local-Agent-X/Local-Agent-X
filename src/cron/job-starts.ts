/**
 * What starts a job on its own: its schedule's timer, a missed run caught up, a
 * failed run tried again, and a run waiting for others to finish. Every such
 * timer is made and dropped here and nowhere else, so a job has one of each at
 * most, and each asks at the moment it fires whether the job may start
 * (mayStart), by the job as it is then: one paused, deleted or changed in
 * between is not the one the timer was made for.
 *
 * It decides when a start is tried. Whether there is room for it, and the run
 * itself, are cron-service-execute.ts's.
 */
import { createLogger } from "../logger.js";
import { getIntervalMs, msSinceLastCronOccurrence, msUntilNextCron } from "./cron-parser.js";
import type { CronJob } from "./cron-service-types.js";
import { msUntilIntervalDue } from "./interval-count.js";

const logger = createLogger("cron-service");

/** The longest one Node timer is asked to wait: past 2^31-1 ms (~24.8 days) it fires at once, and again and again. */
export const MAX_TIMER_WAIT_MS = 20 * 24 * 3600_000;
/** How long a run waits for others to finish before it is tried again. */
const WAIT_MS = 60_000;
/** How long after the app starts, or the job is found overdue, a missed run is caught up. */
export const CATCH_UP_MS = 60_000;

/** The one place a timer is made. It waits `ms`, however long, in steps no Node
 *  timer overflows; one that repeats waits as long again each time, until stopped. */
class Timer {
  private handle: ReturnType<typeof setTimeout> | undefined;
  /** When this wait began, on the clock timers run on. */
  private since = performance.now();

  constructor(private readonly ms: number, private readonly fire: () => void, private readonly repeats = false) {
    if (repeats && ms <= MAX_TIMER_WAIT_MS) this.handle = setInterval(() => this.end(), ms);
    else this.wait(ms);
  }

  private wait(ms: number): void {
    const step = Math.min(ms, MAX_TIMER_WAIT_MS);
    this.handle = setTimeout(() => {
      if (ms > step) { this.wait(ms - step); return; }
      if (this.repeats) this.wait(this.ms);
      this.end();
    }, step);
  }

  private end(): void {
    this.since = performance.now(); // the next wait begins here, late or not
    this.fire();
  }

  left(): number { return Math.max(0, this.ms - (performance.now() - this.since)); }

  stop(): void { clearTimeout(this.handle); } // an interval's too
}

export interface StartOptions {
  /** Run now, not the schedule. */
  manual: boolean;
  isCatchUp?: boolean;
  /** How many times this start has already waited for others to finish. */
  waited?: number;
}

/** What the starts are for: the service that holds the jobs. */
export interface StartsHost {
  job(id: string): CronJob | undefined;
  /** False while the user has scheduled jobs switched off. */
  isOn(): boolean;
  isRunning(id: string): boolean;
  run(job: CronJob, opts: StartOptions): Promise<void>;
}

interface ScheduleTimer {
  timer: Timer;
  schedule: string;
  tz: string | undefined;
  isInterval: boolean;
}
interface DelayedStart {
  timer: Timer;
  opts: StartOptions;
}
type DelayKind = "catch-up" | "retry" | "wait";

export class JobStarts {
  private readonly schedules = new Map<string, ScheduleTimer>();
  private readonly delayed: Record<DelayKind, Map<string, DelayedStart>> = { "catch-up": new Map(), retry: new Map(), wait: new Map() };

  constructor(private readonly host: StartsHost) {}

  /** A start by hand needs only the job; any other, the job on and scheduled jobs on,
   *  and a run caught up, that it is still missed. */
  private mayStart(job: CronJob | undefined, opts: StartOptions): job is CronJob {
    if (job === undefined || opts.manual) return job !== undefined;
    return job.enabled && this.host.isOn() && (!opts.isCatchUp || this.msSinceMissed(job) !== null);
  }

  /** How long ago the job should have run and has not since; null when it is owed no run. */
  msSinceMissed(job: CronJob): number | null {
    const every = getIntervalMs(job.schedule);
    if (every === null) return msSinceLastCronOccurrence(job.schedule, job.lastRun, job.tz);
    const ms = msUntilIntervalDue(job, every);
    return ms <= 0 ? -ms : null;
  }

  private async start(id: string, opts: StartOptions): Promise<void> {
    const job = this.host.job(id);
    if (this.mayStart(job, opts)) await this.host.run(job, opts);
  }

  /** Put the job on its schedule as it is now, in place of any timer it has. An
   *  interval that is overdue is caught up after `overdueIn`. */
  arm(id: string, overdueIn = CATCH_UP_MS): void {
    this.disarm(id);
    const job = this.host.job(id);
    if (!this.mayStart(job, { manual: false })) return;
    const every = getIntervalMs(job.schedule);
    if (every === null) { this.armCron(job); return; }
    const left = msUntilIntervalDue(job, every);
    if (left <= 0) this.catchUp(id, overdueIn);
    else this.drop("catch-up", id);
    this.armInterval(job, every, left > 0 ? left : every);
  }

  private disarm(id: string): void {
    this.schedules.get(id)?.timer.stop();
    this.schedules.delete(id);
  }

  /** Run it every `every` ms, the first time after `first`. */
  private armInterval(job: CronJob, every: number, first: number): void {
    const { id, schedule, tz } = job;
    const timer = first < every
      ? new Timer(first, () => { this.armInterval(job, every, every); void this.start(id, { manual: false }); })
      : new Timer(every, () => void this.start(id, { manual: false }), true);
    this.schedules.set(id, { timer, schedule, tz, isInterval: true });
  }

  private armCron({ id, name, schedule, tz }: CronJob): void {
    const ms = msUntilNextCron(schedule, tz);
    if (!ms) return;
    // A run weeks out is worked out again on the way, by the clock as it is then:
    // a date schedule's next run can be a year away.
    const timer = ms > MAX_TIMER_WAIT_MS
      ? new Timer(MAX_TIMER_WAIT_MS, () => this.arm(id))
      : new Timer(ms, () => void this.start(id, { manual: false }).then(() => {
        // Paused, or put on a schedule again, while it ran: this timer is no longer the job's.
        if (this.schedules.get(id) === armed) this.arm(id);
      }));
    const armed: ScheduleTimer = { timer, schedule, tz, isInterval: false };
    this.schedules.set(id, armed);
    logger.info(`[cron] ${name}: next run at ${new Date(Date.now() + ms).toLocaleString()} (${Math.round(ms / 60000)}m from now)`);
  }

  /** When a fixed interval's timer fires next, or the run it is owed is caught up,
   *  read off the timer's own clock; undefined for any other schedule, whose next
   *  run is its next matching time. */
  nextIntervalAt(id: string): number | undefined {
    const armed = this.schedules.get(id);
    if (!armed?.isInterval) return undefined;
    return Math.round(Date.now() + (this.delayed["catch-up"].get(id)?.timer ?? armed.timer).left());
  }

  /** Make the timers match jobs read again from disk; one that did not change keeps its own. */
  follow(jobs: readonly CronJob[]): void {
    const ids = new Set(jobs.map((job) => job.id));
    for (const id of this.schedules.keys()) if (!ids.has(id)) this.cancel(id);
    for (const job of jobs) {
      const timer = this.schedules.get(job.id);
      if (!job.enabled) this.cancel(job.id);
      else if (!timer || timer.schedule !== job.schedule || timer.tz !== job.tz) this.arm(job.id);
    }
  }

  private later(kind: DelayKind, id: string, opts: StartOptions, ms: number): void {
    const starts = this.delayed[kind];
    if (starts.has(id)) return;
    const timer = new Timer(ms, () => {
      const { opts: now } = starts.get(id)!; // dropping it clears this timer
      starts.delete(id);
      if (kind === "catch-up") this.startMissed(id, now);
      else void this.start(id, now);
    });
    starts.set(id, { timer, opts });
  }
  private drop(kind: DelayKind, id: string): void {
    this.delayed[kind].get(id)?.timer.stop();
    this.delayed[kind].delete(id);
  }

  /** While the job runs, that is the run it was owed; an interval's may be one by
   *  hand, which is not, so it is asked again once that has ended. */
  private startMissed(id: string, opts: StartOptions): void {
    const job = this.host.job(id);
    if (!this.mayStart(job, opts)) return;
    const every = getIntervalMs(job.schedule);
    if (this.host.isRunning(id)) {
      if (every !== null) this.catchUp(id, CATCH_UP_MS);
      return;
    }
    if (every !== null) { this.disarm(id); this.armInterval(job, every, every); } // the next is counted from this one
    void this.start(id, opts);
  }

  catchUp(id: string, ms: number): void { this.later("catch-up", id, { manual: false, isCatchUp: true }, ms); }
  retry(id: string, ms: number): void { this.later("retry", id, { manual: false }, ms); }

  /** Wait for other runs to finish. A job waits once however often it is asked
   *  to start, and for its schedule if any of those was its schedule. */
  wait(id: string, opts: StartOptions): void {
    const waiting = this.delayed.wait.get(id);
    if (waiting) waiting.opts = { ...waiting.opts, manual: waiting.opts.manual && opts.manual };
    else this.later("wait", id, { ...opts, waited: (opts.waited ?? 0) + 1 }, WAIT_MS);
  }
  isWaiting(id: string): boolean { return this.delayed.wait.has(id); }

  /** The start that waits for others, which no longer does: it starts now, or never. */
  takeWaiting(id: string): StartOptions | undefined {
    const waiting = this.delayed.wait.get(id);
    waiting?.timer.stop();
    this.delayed.wait.delete(id);
    return waiting?.opts;
  }

  /** Drop the job's timers; the start that was waiting for others, if one was. */
  cancel(id: string): StartOptions | undefined {
    return this.cancelSchedule(id) ?? this.takeWaiting(id);
  }

  /** Drop all its schedule would start. One asked for by hand goes on waiting. */
  cancelSchedule(id: string): StartOptions | undefined {
    this.disarm(id);
    this.drop("catch-up", id);
    this.drop("retry", id);
    return this.delayed.wait.get(id)?.opts.manual === false ? this.takeWaiting(id) : undefined;
  }

  cancelAll(): void {
    for (const id of new Set([...this.schedules.keys(), ...Object.values(this.delayed).flatMap((starts) => [...starts.keys()])])) this.cancel(id);
  }
}
