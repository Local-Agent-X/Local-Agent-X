/**
 * From when a job on a fixed interval counts to its next run: its last scheduled
 * run, or when it was created, switched on or put on this interval, whichever is
 * latest. Kept on the job (CronJob.intervalSince), so the count goes on across a
 * restart: counted from the app's start, a "1d" job on a computer restarted
 * every day never ran.
 */
import { getIntervalMs } from "./cron-parser.js";
import type { CronJob } from "./cron-service-types.js";
import type { CronRunRecord } from "./run-history.js";

const time = (iso: string | undefined): number => Date.parse(iso ?? "");

/** Count from `at`, now unless given, if nothing later counts already. A time yet
 *  to come is not later: the clock was set back, and waiting for it would stall. */
export function countIntervalFrom(job: CronJob, at: string = new Date().toISOString()): void {
  if (getIntervalMs(job.schedule) === null) { delete job.intervalSince; return; }
  const counted = time(job.intervalSince);
  if (!(counted > time(at) && counted <= Date.now())) job.intervalSince = at;
}

/** Settle the count of a job read from disk. `before` is the job as it was until
 *  then: a sync may have switched it on or changed its interval without saying
 *  when, or carry a count older than this computer's own runs (`runs`). */
export function settleIntervalCount(job: CronJob, before: CronJob | undefined, runs: () => readonly CronRunRecord[]): void {
  const now = Date.now();
  const isChanged = before !== undefined && (before.schedule !== job.schedule || (job.enabled && !before.enabled));
  if (getIntervalMs(job.schedule) === null || (isChanged && job.intervalSince === undefined)) { countIntervalFrom(job); return; }
  const ran = runs().filter((run) => !run.manual && run.status !== "skipped").map((run) => run.startedAt);
  const past = [job.intervalSince, job.createdAt, ...ran].map(time).filter((at) => at <= now);
  job.intervalSince = new Date(past.length > 0 ? Math.max(...past) : now).toISOString();
}

/** How long until an interval job's next run is due: none or less once it is overdue. */
export function msUntilIntervalDue(job: CronJob, every: number): number {
  const now = Date.now();
  const since = time(job.intervalSince ?? job.createdAt);
  return since <= now ? since + every - now : every;
}
