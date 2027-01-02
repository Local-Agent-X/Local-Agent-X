/**
 * A job whose provider is not connected. Nothing ran, so it is no failed run: it counts toward
 * no pause, uses up no one-time job and is not retried on a timer. The job is held
 * (`heldFor`, saved with it), its schedule starts nothing meanwhile, and it runs once when that
 * provider is connected, or when the user picked another one that is, however many runs it missed.
 */
import { ProviderNotConnectedError, providerLabel } from "../agent-request/unattended-provider.js";
import { createLogger } from "../logger.js";
import { tellWorkWaits } from "../providers/waiting-work.js";
import { getSetting } from "../settings.js";
import type { CronJob } from "./cron-service-types.js";
import type { CronService } from "./cron-service.js";
import { newRunId } from "./run-history.js";

const logger = createLogger("cron-held");

/** What the user has chosen for the job: its own provider, else the app's. */
const chosenFor = (job: CronJob): string => job.provider || getSetting<string>("provider") || "";

/** Whether this start may go ahead: a held job waits for startHeldJobs, or for the user's Run now. */
export const mayRunWhileHeld = (job: CronJob, opts: { manual: boolean; isHeldStart?: boolean }): boolean =>
  !job.heldFor || opts.manual || opts.isHeldStart === true;

/**
 * A run that threw `failure` never ran for want of a sign-in: hold the job and return true. False for
 * any other failure, and for a sign-in that is fine but could not be renewed just now (the
 * network), which is a failed run like any other unless the job is held already. A "Run now"
 * is answered with why, and holds nothing.
 */
export function holdUnlessRan(svc: CronService, job: CronJob, failure: unknown, run: { manual: boolean; scheduledAt: string }): boolean {
  if (!(failure instanceof ProviderNotConnectedError) || (failure.isInterrupted && !job.heldFor)) return false;
  const label = providerLabel(failure.provider);
  const isHeldAlready = job.heldFor !== undefined;
  svc.transientRetryCount.delete(job.id);
  if (!run.manual) job.heldFor = { provider: failure.provider, chosen: chosenFor(job) };
  job.lastStatus = run.manual ? "error" : "skipped";
  job.lastErrorMessage = run.manual ? failure.message
    : `Waiting for ${label}, which isn't connected. It runs once when you connect ${label} in Settings → Account, or pick another provider.`;
  svc.saveJobs();
  if (!run.manual && isHeldAlready) return true;
  const now = new Date().toISOString();
  svc.history.append({
    id: newRunId(), jobId: job.id, jobName: job.name, scheduledAt: run.scheduledAt, startedAt: now, finishedAt: now,
    durationMs: 0, status: job.lastStatus, manual: run.manual, errorMessage: job.lastErrorMessage,
  });
  logger.warn(`[cron] Job ${job.name} (${job.id}) did not run: ${failure.message}`);
  if (!run.manual) tellWorkWaits(failure.provider);
  return true;
}

/** The job ran: nothing is owed any more. Returns whether the run was the one the schedule called for. */
export function wasScheduledRun(svc: CronService, job: CronJob, manual: boolean): boolean {
  if (!job.heldFor) return !manual;
  if (manual && job.lastStatus !== "success") return false; // the user's try failed: the job is still owed its run
  delete job.heldFor;
  svc.saveJobs();
  return true;
}

/** Start each held job whose provider can run it now, as far as there is room; the next pass takes the rest. */
export function startHeldJobs(svc: CronService, isConnected: (provider: string) => boolean): void {
  if (!svc.settings.enabled) return;
  for (const job of svc.list()) {
    const { heldFor } = job;
    if (!heldFor || !job.enabled || svc.isRunning(job.id)) continue;
    const chosen = chosenFor(job);
    if (!isConnected(heldFor.provider) && (chosen === heldFor.chosen || !isConnected(chosen))) continue;
    if (svc.running.size >= svc.settings.maxConcurrent) return;
    logger.info(`[cron] Running held job ${job.name} (${job.id}): its provider is connected`);
    svc.executeJob(job, { manual: false, isHeldStart: true }).catch((e: Error) => logger.error(`[cron] Held job ${job.id}: ${e.message}`));
  }
}
