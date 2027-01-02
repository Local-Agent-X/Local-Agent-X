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
import { getIntervalMs, msUntilNextCron } from "./cron-parser.js";
import type { CronJob } from "./cron-service-types.js";

const logger = createLogger("cron-service");

/** The longest one cron timer waits before recomputing (setTimeout's ceiling is ~24.8 days). */
export const MAX_TIMER_WAIT_MS = 20 * 24 * 3600_000;
/** How long a run waits for others to finish before it is tried again. */
const WAIT_MS = 60_000;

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
  run(job: CronJob, opts: StartOptions): Promise<void>;
}

interface ScheduleTimer {
  handle: ReturnType<typeof setTimeout>;
  schedule: string;
  tz: string | undefined;
  /** A fixed interval, and when its wait began on the clock timers run on. */
  every?: number;
  since: number;
}
interface DelayedStart {
  handle: ReturnType<typeof setTimeout>;
  opts: StartOptions;
}
type DelayKind = "catch-up" | "retry" | "wait";

export class JobStarts {
  private readonly schedules = new Map<string, ScheduleTimer>();
  private readonly delayed: Record<DelayKind, Map<string, DelayedStart>> = { "catch-up": new Map(), retry: new Map(), wait: new Map() };

  constructor(private readonly host: StartsHost) {}

  /** A start by hand needs only the job; any other, the job on and scheduled jobs on. */
  private mayStart(job: CronJob | undefined, opts: StartOptions): job is CronJob {
    return job !== undefined && (opts.manual || (job.enabled && this.host.isOn()));
  }

  private async start(id: string, opts: StartOptions): Promise<void> {
    const job = this.host.job(id);
    if (this.mayStart(job, opts)) await this.host.run(job, opts);
  }

  /** Put the job on its schedule as it is now, in place of any timer it has. */
  arm(id: string): void {
    this.disarm(id);
    const job = this.host.job(id);
    if (!this.mayStart(job, { manual: false })) return;
    const every = getIntervalMs(job.schedule);
    if (every) this.armInterval(job, every);
    else this.armCron(job);
  }

  private disarm(id: string): void {
    clearTimeout(this.schedules.get(id)?.handle);
    this.schedules.delete(id);
  }

  private armInterval({ id, schedule, tz }: CronJob, every: number): void {
    const handle = setInterval(() => {
      timer.since = performance.now(); // Node waits the next interval from here, late or not
      void this.start(id, { manual: false });
    }, every);
    const timer: ScheduleTimer = { handle, schedule, tz, every, since: performance.now() };
    this.schedules.set(id, timer);
  }

  private armCron({ id, name, schedule, tz }: CronJob): void {
    const ms = msUntilNextCron(schedule, tz);
    if (!ms) return;
    // A run further out than one timer can wait wakes partway, recomputes and
    // waits again: setTimeout fires at once for a delay past 2^31-1 ms (~24.8
    // days), and a date schedule's next run can be a year away.
    const handle = ms > MAX_TIMER_WAIT_MS
      ? setTimeout(() => this.arm(id), MAX_TIMER_WAIT_MS)
      : setTimeout(async () => {
        await this.start(id, { manual: false });
        // Paused, or put on a schedule again, while it ran: this timer is no longer the job's.
        if (this.schedules.get(id) === timer) this.arm(id);
      }, ms);
    const timer: ScheduleTimer = { handle, schedule, tz, since: performance.now() };
    this.schedules.set(id, timer);
    logger.info(`[cron] ${name}: next run at ${new Date(Date.now() + ms).toLocaleString()} (${Math.round(ms / 60000)}m from now)`);
  }

  /** When a fixed interval's timer fires next, read off the timer's own clock;
   *  undefined for any other schedule, whose next run is its next matching time. */
  nextIntervalAt(id: string): number | undefined {
    const timer = this.schedules.get(id);
    if (timer?.every === undefined) return undefined;
    return Math.round(Date.now() + Math.max(0, timer.every - (performance.now() - timer.since)));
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
    const handle = setTimeout(() => {
      const { opts: now } = starts.get(id)!; // dropping it clears this timer
      starts.delete(id);
      void this.start(id, now);
    }, ms);
    starts.set(id, { handle, opts });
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
    clearTimeout(waiting?.handle);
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
    for (const kind of ["catch-up", "retry"] as const) {
      clearTimeout(this.delayed[kind].get(id)?.handle);
      this.delayed[kind].delete(id);
    }
    return this.delayed.wait.get(id)?.opts.manual === false ? this.takeWaiting(id) : undefined;
  }

  cancelAll(): void {
    for (const id of new Set([...this.schedules.keys(), ...Object.values(this.delayed).flatMap((starts) => [...starts.keys()])])) this.cancel(id);
  }
}
