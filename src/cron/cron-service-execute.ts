/**
 * Cron service — execution + retry state machine.
 *
 * Standalone helpers that operate on a CronService instance. Kept out of
 * the main cron-service.ts so the class file stays focused on lifecycle +
 * persistence + CRUD. CronService re-exposes `runJob` via its public
 * `executeJob` method so external callers still go through the class.
 *
 * Accesses CronService internals (running, history, settings, jobs, …)
 * through public fields marked `@internal` in cron-service.ts.
 */

import { asUsersTry } from "../auth/renewal-outcome.js";
import { createLogger } from "../logger.js";
import { newRunId, summarize } from "./run-history.js";
import { blockedCallsOfRun } from "./run-blocks.js";
import {
  classifyStatus,
  extractErrorMessage,
  TRANSIENT_BACKOFF_MS,
  type AgentJobLink,
  type CronJob,
  type ExecuteContext,
  type ExecuteHandler,
  type ExecuteResult,
} from "./cron-service-types.js";
import type { CronService } from "./cron-service.js";
import type { RunUnderWay } from "./runs-under-way.js";
import { countIntervalFrom } from "./interval-count.js";
import { getIntervalMs } from "./cron-parser.js";
import type { StartOptions } from "./job-starts.js";
import { AgentTemplateStore } from "../agent-store/index.js";
import { inboxJobPaused, inboxJobResult } from "../inbox/producers.js";
import { holdUnlessRan, mayRunWhileHeld, noteRunByHand, wasScheduledRun } from "./held-jobs.js";

const logger = createLogger("cron-service");

/** How many times a run waits for others to finish, a minute each, before it is skipped. */
const MAX_WAITS = 3;

export async function runJob(
  svc: CronService,
  toRun: CronJob,
  asked: StartOptions = { manual: false },
): Promise<void> {
  let job = toRun;
  const { schedule, tz } = toRun;
  // Given another time while it ran: this was not that run (finishOneTime).
  const isMoved = (): boolean => job.schedule !== schedule || (job.tz || "") !== (tz || "");
  if (!svc.executeHandler || !mayRunWhileHeld(svc, job, asked)) return;
  const scheduledAt = new Date().toISOString();

  if (!admitRun(svc, job, asked, scheduledAt)) return;
  // One that waited starts with this one: both are this run, and it is the schedule's if either was.
  const waiting = svc.starts.takeWaiting(job.id);
  const opts: StartOptions = { ...asked, manual: asked.manual && waiting?.manual !== false };

  if (opts.manual) noteRunByHand(svc, job);
  const underWay: RunUnderWay = { key: waiting?.runKey ?? opts.runKey ?? newRunId() };
  svc.running.set(job.id, underWay);
  svc.changes.raise();
  const startedAt = new Date().toISOString();
  let retryPending = false;
  let didRun = true;
  const startMs = Date.now();
  markRunning(svc, job, opts, startedAt);
  const ctx: ExecuteContext = { scheduledAt, manual: opts.manual, runsIn: (sessionId) => { underWay.sessionId = sessionId; } };
  try {
    logger.info(`[cron] Running job: ${job.name} (${job.id})${opts.manual ? " [manual]" : ""}`);
    const result = await resultOf(svc, svc.executeHandler, job, ctx, asked.manual);
    job = asItIsNow(svc, job);
    const finishedAt = new Date().toISOString();
    const durationMs = Date.now() - startMs;
    const status = classifyStatus(result);

    job.lastRun = finishedAt;
    if (!opts.manual) countIntervalFrom(job, startedAt);
    job.lastResult = summarize(result.output);
    if (result.reportPath) job.lastReportPath = result.reportPath;
    job.lastStatus = status;
    job.lastErrorMessage = status === "success" ? undefined : (result.errorMessage || extractErrorMessage(result.output));

    if (status === "success") {
      job.consecutiveFailures = 0;
      job.lastSuccessAt = finishedAt;
      svc.transientRetryCount.delete(job.id);
    } else {
      job.consecutiveFailures = (job.consecutiveFailures || 0) + 1;
    }
    svc.saveJobs();

    svc.history.append({
      id: newRunId(),
      jobId: job.id,
      jobName: job.name,
      scheduledAt,
      startedAt,
      finishedAt,
      durationMs,
      status,
      manual: opts.manual,
      outputSummary: summarize(result.output),
      reportPath: result.reportPath,
      // Discovery hook for the run's transcript. Cron sessions are hidden
      // from the sidebar and from search, so recording the id here is the
      // only way the cron detail view can link back to it.
      sessionId: result.sessionId,
      errorMessage: status === "success" ? undefined : (result.errorMessage || extractErrorMessage(result.output)),
      provider: result.provider,
      model: result.model,
      blocked: blockedCallsOfRun(result.sessionId),
    });

    // An agent's run posts its own result, under the agent's name, to the inbox and its chat.
    if (!job.agent) postCronOutcome(job, status === "success" ? summarize(result.output) : (job.lastErrorMessage || status), status === "success", result.sessionId);
    maybeAutoPause(svc, job);
  } catch (e) {
    job = asItIsNow(svc, job);
    didRun = !holdUnlessRan(svc, job, e, { manual: opts.manual, scheduledAt, isMoved: isMoved() });
    if (!didRun) return;
    const finishedAt = new Date().toISOString();
    const durationMs = Date.now() - startMs;
    const errorMessage = (e as Error).message || String(e);
    logger.error(`[cron] Job failed: ${job.name}:`, errorMessage);

    job.lastRun = finishedAt;
    if (!opts.manual) countIntervalFrom(job, startedAt);
    job.lastResult = `ERROR: ${errorMessage}`;
    job.lastStatus = "error";
    job.lastErrorMessage = errorMessage;
    job.consecutiveFailures = (job.consecutiveFailures || 0) + 1;
    svc.saveJobs();

    svc.history.append({
      id: newRunId(),
      jobId: job.id,
      jobName: job.name,
      scheduledAt,
      startedAt,
      finishedAt,
      durationMs,
      status: "error",
      manual: opts.manual,
      errorMessage,
    });

    postCronOutcome(job, errorMessage, false);
    retryPending = !(job.once && isMoved()) && scheduleTransientRetry(svc, job, opts);
    maybeAutoPause(svc, job);
  } finally {
    endRun(svc, job, { didRun, manual: opts.manual, startedAt, isMoved: isMoved(), retryPending });
  }
}

/** Do the job's work. One that belongs to an agent runs as that agent, through the agent
 *  spawn door, never as a mission (agent-jobs.ts). */
async function resultOf(svc: CronService, execute: ExecuteHandler, job: CronJob, ctx: ExecuteContext, isUsersTry: boolean): Promise<ExecuteResult> {
  const run = async () => job.agent
    ? runAsAgent(svc, job as CronJob & { agent: AgentJobLink }, ctx)
    : execute(job.id, job.prompt, ctx);
  const raw = await (isUsersTry ? asUsersTry(run) : run());
  return typeof raw === "string" ? { output: raw } : raw;
}

/** Mark a run that begins, on disk before it does anything. A time of day's own run
 *  is not: cut off, it is caught up, once. */
function markRunning(svc: CronService, job: CronJob, opts: StartOptions, startedAt: string): void {
  if (opts.manual || (!opts.isCatchUp && getIntervalMs(job.schedule) === null)) return;
  countIntervalFrom(job, startedAt);
  if (!opts.isHeldStart) job.runningSince = startedAt; // a held job's is on its hold (held-jobs.ts)
  svc.saveJobs();
}

/** The run ended, however it did. Where it was the one the job was owed, nothing is any more. */
function endRun(svc: CronService, job: CronJob, run: { didRun: boolean; manual: boolean; startedAt: string; isMoved: boolean; retryPending: boolean }): void {
  svc.running.delete(job.id);
  if (job.runningSince !== undefined) {
    delete job.runningSince;
    svc.saveJobs();
  }
  if (!run.didRun || !wasScheduledRun(svc, job, run.manual)) return;
  if (run.manual) { // a held job's: its interval counts from it, as from a run of its schedule
    countIntervalFrom(job, run.startedAt);
    svc.saveJobs();
  }
  if (!run.isMoved) finishOneTime(svc, job, run.retryPending);
}

/** The job a run that began as `ran` ends on: a sync that replaced jobs.json
 *  meanwhile replaced the job too, and what is written on the old one is lost.
 *  The failures counted are this computer's, which the synced copy may lack. */
function asItIsNow(svc: CronService, ran: CronJob): CronJob {
  const job = svc.get(ran.id) ?? ran;
  if (job !== ran) job.consecutiveFailures = ran.consecutiveFailures;
  return job;
}

/** Run a job that belongs to an agent. With no agent runner registered the
 *  job fails: it is never handed to the mission runner, which would run its
 *  text with the main chat's tools. */
function runAsAgent(svc: CronService, job: CronJob & { agent: AgentJobLink }, ctx: ExecuteContext): Promise<ExecuteResult> {
  if (!svc.agentJobHandler) throw new Error(`Job "${job.name}" belongs to an agent, and no agent runner is registered`);
  return svc.agentJobHandler(job, ctx);
}

/**
 * Is there room for this run now? Not while the job's previous run is still
 * going (skipped, recorded). Not while the concurrency limit is full: it waits
 * a minute at a time (job-starts.ts), once however often it is asked for, and
 * is skipped after the third.
 */
function admitRun(svc: CronService, job: CronJob, opts: StartOptions, scheduledAt: string): boolean {
  if (svc.running.has(job.id)) {
    recordSkip(svc, job, scheduledAt, opts.manual, "previous run still active");
    logger.warn(`[cron] Job ${job.name} (${job.id}) skipped — prior run still active`);
    return false;
  }
  const { maxConcurrent } = svc.settings;
  if (svc.running.size < maxConcurrent) return true;
  const waited = opts.waited ?? 0;
  if (waited >= MAX_WAITS) {
    recordSkip(svc, job, scheduledAt, opts.manual, `other jobs were still running after ${MAX_WAITS} minutes, and ${maxConcurrent} may run at once`);
    logger.error(`[cron] Job ${job.name} (${job.id}) skipped — concurrency limit ${maxConcurrent} still full after ${MAX_WAITS} retries`);
    return false;
  }
  svc.starts.wait(job.id, opts);
  svc.changes.raise();
  logger.warn(`[cron] Job ${job.name} (${job.id}) waits — concurrency limit ${maxConcurrent} reached, ${waited}/${MAX_WAITS} waits done`);
  return false;
}

/**
 * The user's inbox line for a finished scheduled run. One item per job and
 * outcome: each run updates its job's "finished" notice, and a failing job
 * keeps one needs-you item (refreshed by each further failure) until the user
 * deals with it. Posted here, not from the op observer, because only this
 * executor knows the run's verdict after the report quality gate.
 */
export function postCronOutcome(job: CronJob, summary: string, succeeded: boolean, sessionId?: string): void {
  inboxJobResult({
    label: `Scheduled job "${job.name}"`,
    outcome: succeeded ? "completed" : "failed",
    summary,
    key: `${succeeded ? "cron-done" : "cron-failed"}:${job.id}`,
    // A finished run's report is the deliverable: the job's latest-report
    // page (routes/bridges/cron.ts), the same link the AGENTS card gets.
    link: { ...(sessionId ? { sessionId } : {}), ...(succeeded ? { url: `/api/cron/${job.id}/reports/latest` } : {}) },
  });
}

/** A run that never started, in the job's history with why. */
export function recordSkip(svc: CronService, job: CronJob, scheduledAt: string, manual: boolean, reason: string): void {
  const now = new Date().toISOString();
  job.lastStatus = "skipped";
  job.lastErrorMessage = reason;
  svc.saveJobs();
  svc.history.append({
    id: newRunId(),
    jobId: job.id,
    jobName: job.name,
    scheduledAt,
    startedAt: now,
    finishedAt: now,
    durationMs: 0,
    status: "skipped",
    manual,
    errorMessage: reason,
  });
}

/**
 * A one-time mission (job.once) is switched off after its scheduled run, so it
 * never fires again next year. Peter, 2026-11-08: a run had to find the
 * off-switch itself, and a "call mom on Nov 3" reminder was still set for every
 * Nov 3. It is kept, not deleted: a one-time "semiconductor report 30 minutes
 * before Monday's open" is a report he needs afterwards, and a delete purges
 * the run history and report with the mission. A failed run waits for its
 * retry first. One given another time while it ran has that one to come. A manual "Run now" ends nothing: the date has not come yet.
 */
export function finishOneTime(svc: CronService, job: CronJob, retryPending: boolean): void {
  if (!job.once || job.systemJob) return;
  if (job.lastStatus !== "success" && retryPending) return;
  logger.info(`[cron] One-time mission "${job.name}" ran (${job.lastStatus}); switched off, kept with its history and report`);
  job.finished = true;
  if (job.enabled) svc.toggle(job.id);
  else svc.saveJobs(); // paused while it ran: it has had its run all the same
}

/** Schedule a transient-failure retry. True when one is coming. */
function scheduleTransientRetry(svc: CronService, job: CronJob, opts: StartOptions): boolean {
  if (opts.manual || !job.enabled) return false; // manual runs surface failure to the caller; a paused job does not start
  const attempt = (svc.transientRetryCount.get(job.id) || 0);
  if (attempt >= svc.settings.maxTransientRetries) {
    svc.transientRetryCount.delete(job.id);
    return false;
  }
  const delay = TRANSIENT_BACKOFF_MS[Math.min(attempt, TRANSIENT_BACKOFF_MS.length - 1)];
  svc.transientRetryCount.set(job.id, attempt + 1);
  logger.warn(`[cron] Job ${job.name}: scheduling transient retry ${attempt + 1}/${svc.settings.maxTransientRetries} in ${Math.round(delay / 1000)}s`);
  svc.starts.retry(job.id, delay);
  return true;
}

function maybeAutoPause(svc: CronService, job: CronJob): void {
  const cap = svc.settings.maxConsecutiveFailures;
  if (cap <= 0) return;
  if ((job.consecutiveFailures || 0) < cap) return;
  if (!job.enabled) return;
  if (!svc.pauseAfterFailures(job)) return;
  logger.error(`[cron] Auto-paused job ${job.name} (${job.id}) after ${job.consecutiveFailures} consecutive failures`);
  const agent = job.agent?.jobId === undefined ? null : AgentTemplateStore.getInstance().get(job.agent.agentId);
  inboxJobPaused({
    jobId: job.id, jobName: job.name, failures: job.consecutiveFailures || cap, why: job.lastErrorMessage || "it gave no reason",
    ...(agent ? { from: { agentId: agent.id, name: agent.name, job: job.name } } : {}),
  });
}
