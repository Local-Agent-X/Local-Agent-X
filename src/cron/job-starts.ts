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
import { CatchUpQueue } from "./catch-up-queue.js";
import { getIntervalMs, msSinceLastCronOccurrence, msUntilNextCron } from "./cron-parser.js";
import type { CronJob } from "./cron-service-types.js";
import { msUntilIntervalDue } from "./interval-count.js";
import { newRunId } from "./run-history.js";
import type { RunUnderWay } from "./runs-under-way.js";

const logger = createLogger("cron-service");

/** The longest one Node timer is asked to wait: past 2^31-1 ms (~24.8 days) it fires at once, and again and again. */
export const MAX_TIMER_WAIT_MS = 20 * 24 * 3600_000;
/** How long a run waits for others to finish before it is tried again. */
const WAIT_MS = 60_000;
/** How long after the app starts, or a job is found overdue, the first missed run is caught up. */
const CATCH_UP_MS = 60_000;
/** Between one missed run and the next, and between looks for room for one. */
const CATCH_UP_GAP_MS = 30_000;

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
  /** The one run of a job whose provider was not connected (held-jobs.ts). */
  isHeldStart?: boolean;
  /** How many times this start has already waited for others to finish. */
  waited?: number;
  /** Which run this is, from when it first waited (runs-under-way.ts). */
  runKey?: string;
}

/** What the starts are for: the service that holds the jobs. */
export interface StartsHost {
  job(id: string): CronJob | undefined;
  /** False while the user has scheduled jobs switched off. */
  isOn(): boolean;
  isRunning(id: string): boolean;
  /** Fewer jobs run than may at once. */
  hasRoom(): boolean;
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
type DelayKind = "retry" | "wait";

export class JobStarts {
  private readonly schedules = new Map<string, ScheduleTimer>();
  private readonly delayed: Record<DelayKind, Map<string, DelayedStart>> = { retry: new Map(), wait: new Map() };

  private readonly missed = new CatchUpQueue();
  /** Until the next missed run may start; none while no job is owed one. */
  private nextCatchUp: Timer | undefined;

  constructor(private readonly host: StartsHost) {}

  /** A start by hand needs only the job; any other, the job on and scheduled jobs on,
   *  and a run caught up, that it is still missed. */
  mayStart(job: CronJob | undefined, opts: StartOptions): job is CronJob {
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

  /** Its time has come. A run it missed and still waits for is this one: it starts
   *  now, or with no room keeps the place it has. An interval that finds no room
   *  while others are still owed a run goes behind them: waiting its usual minutes,
   *  the first few jobs caught up would take every gap and the rest never run. */
  private async startDue(id: string): Promise<void> {
    if (this.missed.size > 0 && !this.hasRoom()) {
      if (this.schedules.get(id)?.isInterval) this.missed.add({ id, dueAt: Date.now(), isInterval: true });
      if (this.missed.get(id)) return;
    }
    this.missed.drop(id);
    await this.start(id, { manual: false });
  }

  /** Put the job on its schedule as it is now, in place of any timer it has. An
   *  interval that is overdue is caught up. */
  arm(id: string): void {
    this.disarm(id);
    const job = this.host.job(id);
    if (!this.mayStart(job, { manual: false })) return;
    const every = getIntervalMs(job.schedule);
    if (every === null) { this.armCron(job); return; }
    const left = msUntilIntervalDue(job, every);
    if (left <= 0) this.catchUp(id);
    else this.missed.drop(id);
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
      ? new Timer(first, () => { this.armInterval(job, every, every); void this.startDue(id); })
      : new Timer(every, () => void this.startDue(id), true);
    this.schedules.set(id, { timer, schedule, tz, isInterval: true });
  }

  private armCron({ id, name, schedule, tz }: CronJob): void {
    const ms = msUntilNextCron(schedule, tz);
    if (!ms) return;
    // A run weeks out is worked out again on the way, by the clock as it is then:
    // a date schedule's next run can be a year away.
    const timer = ms > MAX_TIMER_WAIT_MS
      ? new Timer(MAX_TIMER_WAIT_MS, () => this.arm(id))
      : new Timer(ms, () => void this.startDue(id).then(() => {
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
    const left = armed.timer.left();
    const ahead = this.missed.ahead(id);
    return Math.round(Date.now() + (ahead < 0 ? left : Math.min(left, (this.nextCatchUp?.left() ?? 0) + ahead * CATCH_UP_GAP_MS)));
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
      void this.start(id, now);
    });
    starts.set(id, { timer, opts });
  }

  /** The job is owed a run it missed: it has it in its turn. */
  catchUp(id: string): void {
    const job = this.host.job(id);
    const ms = job ? this.msSinceMissed(job) : null;
    if (!job || ms === null) return;
    this.missed.add({ id, dueAt: Date.now() - ms, isInterval: getIntervalMs(job.schedule) !== null });
    this.nextCatchUp ??= new Timer(CATCH_UP_MS, () => this.startMissed());
  }

  /** A run that already waits for others goes before one that was missed. */
  private hasRoom(): boolean { return this.host.hasRoom() && this.delayed.wait.size === 0; }

  private startMissed(): void {
    const next = this.hasRoom() ? this.nextMissed() : undefined;
    if (next) {
      this.missed.drop(next.id);
      const every = getIntervalMs(next.schedule);
      if (every !== null) { this.disarm(next.id); this.armInterval(next, every, every); } // the next is counted from this one
      void this.start(next.id, { manual: false, isCatchUp: true });
    }
    this.nextCatchUp = this.missed.size > 0 ? new Timer(CATCH_UP_GAP_MS, () => this.startMissed()) : undefined;
  }

  /** The first that may have its run now. While the job runs, that is the run it
   *  was owed; an interval's may be one by hand, which is not, so it waits for the end. */
  private nextMissed(): CronJob | undefined {
    for (const { id, isInterval } of this.missed.inOrder()) {
      const job = this.host.job(id);
      const isRunning = this.host.isRunning(id);
      if (isRunning && isInterval) continue;
      if (!isRunning && this.mayStart(job, { manual: false, isCatchUp: true })) return job;
      this.missed.drop(id);
    }
    return undefined;
  }

  retry(id: string, ms: number): void { this.later("retry", id, { manual: false }, ms); }

  /** Wait for other runs to finish. A job waits once however often it is asked
   *  to start, and for its schedule if any of those was its schedule. */
  wait(id: string, opts: StartOptions): void {
    const waiting = this.delayed.wait.get(id);
    if (waiting) waiting.opts = { ...waiting.opts, manual: waiting.opts.manual && opts.manual };
    else this.later("wait", id, { ...opts, waited: (opts.waited ?? 0) + 1, runKey: opts.runKey ?? newRunId() }, WAIT_MS);
  }
  isWaiting(id: string): boolean { return this.delayed.wait.has(id); }
  waitingRuns(): RunUnderWay[] { return [...this.delayed.wait.values()].map(({ opts }) => ({ key: opts.runKey! })); }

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
    this.missed.drop(id);
    this.delayed.retry.get(id)?.timer.stop();
    this.delayed.retry.delete(id);
    return this.delayed.wait.get(id)?.opts.manual === false ? this.takeWaiting(id) : undefined;
  }

  cancelAll(): void {
    for (const id of new Set([...this.schedules.keys(), ...Object.values(this.delayed).flatMap((starts) => [...starts.keys()])])) this.cancel(id);
    this.nextCatchUp?.stop();
    this.nextCatchUp = undefined;
  }
}
