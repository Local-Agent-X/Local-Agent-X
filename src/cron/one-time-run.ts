/**
 * Whether a one-time job from before the scheduler recorded it (CronJob.finished)
 * has had its run, read from its history. Asked once per job, as it is loaded:
 * from then on the record says it, so a job given another day later is not
 * mistaken for one that is over.
 */
import { getIntervalMs, msSinceLastCronOccurrence } from "./cron-parser.js";
import type { CronJob } from "./cron-service-types.js";
import type { CronRunRecord } from "./run-history.js";

/** Off, after a scheduled run on the day its schedule names: a run on another
 *  day was for a time it no longer has. A run that waited, was caught up or was
 *  tried again came within the two days msSinceLastCronOccurrence looks back. */
export function hasHadItsRun(job: CronJob, runs: readonly CronRunRecord[]): boolean {
  if (job.enabled) return false;
  return runs.some((run) => !run.manual && run.status !== "skipped"
    && (getIntervalMs(job.schedule) !== null
      || msSinceLastCronOccurrence(job.schedule, undefined, job.tz, new Date(Date.parse(run.scheduledAt) + 60_000)) !== null));
}
