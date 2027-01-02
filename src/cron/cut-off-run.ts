/**
 * A run the app stopped in the middle of. It is marked on the job as it begins
 * (CronJob.runningSince, set by markRunning in cron-service-execute.ts) where
 * starting it again would be owed otherwise: a run that takes the app down with
 * it would do so at every start. It counts as the run that was due, a failed
 * one, and the user is told.
 */
import { finishOneTime, postCronOutcome } from "./cron-service-execute.js";
import type { CronJob } from "./cron-service-types.js";
import type { CronService } from "./cron-service.js";
import { newRunId } from "./run-history.js";

/** Record the runs cut off when the app last stopped. */
export function settleCutOffRuns(svc: CronService, jobs: readonly CronJob[]): void {
  for (const job of jobs) {
    const startedAt = job.runningSince;
    if (startedAt === undefined || svc.running.has(job.id)) continue;
    const errorMessage = `Local Agent X stopped while it ran. It is not started again for that time${job.once ? "; use Run now if you still want it" : ", and runs next when it is due"}.`;
    delete job.runningSince;
    Object.assign(job, { lastRun: startedAt, lastStatus: "error", lastResult: `ERROR: ${errorMessage}`, lastErrorMessage: errorMessage });
    svc.saveJobs();
    svc.history.append({
      id: newRunId(), jobId: job.id, jobName: job.name, scheduledAt: startedAt, startedAt,
      finishedAt: new Date().toISOString(), status: "error", manual: false, errorMessage,
    });
    postCronOutcome(job, errorMessage, false);
    finishOneTime(svc, job, false);
  }
}
