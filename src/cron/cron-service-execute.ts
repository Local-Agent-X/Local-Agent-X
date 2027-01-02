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
  type ExecuteResult,
} from "./cron-service-types.js";
import type { CronService } from "./cron-service.js";
import { inboxJobResult } from "../inbox/producers.js";
import { holdUnlessRan, mayRunWhileHeld, noteRunByHand, wasScheduledRun } from "./held-jobs.js";

const logger = createLogger("cron-service");

export async function runJob(
  svc: CronService,
  job: CronJob,
  opts: { manual: boolean; isCatchUp?: boolean; isHeldStart?: boolean } = { manual: false },
): Promise<void> {
  if (!svc.executeHandler || !mayRunWhileHeld(svc, job, opts)) return;
  const scheduledAt = new Date().toISOString();

  if (!admitRun(svc, job, opts, scheduledAt)) return;

  if (opts.manual) noteRunByHand(svc, job);
  svc.running.add(job.id);
  svc.changes.raise();
  const startedAt = new Date().toISOString();
  let retryPending = false;
  let didRun = true;
  const startMs = Date.now();
  try {
    logger.info(`[cron] Running job: ${job.name} (${job.id})${opts.manual ? " [manual]" : ""}`);
    // A job that belongs to an agent runs as that agent, through the agent
    // spawn door, never as a mission (agent-jobs.ts).
    const execute = svc.executeHandler;
    const run = async () => job.agent
      ? runAsAgent(svc, job as CronJob & { agent: AgentJobLink }, { scheduledAt, manual: opts.manual })
      : execute(job.id, job.prompt, { scheduledAt, manual: opts.manual });
    const raw = await (opts.manual ? asUsersTry(run) : run());
    const result: ExecuteResult = typeof raw === "string" ? { output: raw } : raw;
    const finishedAt = new Date().toISOString();
    const durationMs = Date.now() - startMs;
    const status = classifyStatus(result);

    job.lastRun = finishedAt;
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
    didRun = !holdUnlessRan(svc, job, e, { manual: opts.manual, scheduledAt });
    if (!didRun) return;
    const finishedAt = new Date().toISOString();
    const durationMs = Date.now() - startMs;
    const errorMessage = (e as Error).message || String(e);
    logger.error(`[cron] Job failed: ${job.name}:`, errorMessage);

    job.lastRun = finishedAt;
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
    retryPending = scheduleTransientRetry(svc, job, opts);
    maybeAutoPause(svc, job);
  } finally {
    svc.running.delete(job.id);
    if (didRun && wasScheduledRun(svc, job, opts.manual)) finishOneTime(svc, job, retryPending);
  }
}

/** Run a job that belongs to an agent. With no agent runner registered the
 *  job fails: it is never handed to the mission runner, which would run its
 *  text with the main chat's tools. */
function runAsAgent(svc: CronService, job: CronJob & { agent: AgentJobLink }, ctx: ExecuteContext): Promise<ExecuteResult> {
  if (!svc.agentJobHandler) throw new Error(`Job "${job.name}" belongs to an agent, and no agent runner is registered`);
  return svc.agentJobHandler(job, ctx);
}

/**
 * May this run start now? Not while the job's previous run is still going
 * (skipped, recorded). Not while the concurrency limit is full: deferred a
 * minute at a time, and skipped after the third deferral.
 */
function admitRun(svc: CronService, job: CronJob, opts: { manual: boolean; isCatchUp?: boolean }, scheduledAt: string): boolean {
  if (svc.running.has(job.id)) {
    recordSkip(svc, job, scheduledAt, opts.manual, "previous run still active");
    logger.warn(`[cron] Job ${job.name} (${job.id}) skipped — prior run still active`);
    return false;
  }
  if (svc.running.size >= svc.settings.maxConcurrent) {
    const count = (svc.concurrencyDeferCount.get(job.id) || 0) + 1;
    if (count > 3) {
      svc.concurrencyDeferCount.delete(job.id);
      recordSkip(svc, job, scheduledAt, opts.manual, `concurrency limit ${svc.settings.maxConcurrent} full after 3 retries`);
      logger.error(`[cron] Job ${job.name} (${job.id}) skipped — concurrency limit ${svc.settings.maxConcurrent} still full after 3 retries`);
      return false;
    }
    svc.concurrencyDeferCount.set(job.id, count);
    logger.warn(`[cron] Job ${job.name} (${job.id}) deferred — concurrency limit ${svc.settings.maxConcurrent} reached, retry ${count}/3 in 60s`);
    setTimeout(() => svc.executeJob(job, opts), 60_000);
    return false;
  }
  svc.concurrencyDeferCount.delete(job.id);
  return true;
}

/**
 * The user's inbox line for a finished scheduled run. One item per job and
 * outcome: each run updates its job's "finished" notice, and a failing job
 * keeps one needs-you item (refreshed by each further failure) until the user
 * deals with it. Posted here, not from the op observer, because only this
 * executor knows the run's verdict after the report quality gate.
 */
function postCronOutcome(job: CronJob, summary: string, succeeded: boolean, sessionId?: string): void {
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

function recordSkip(svc: CronService, job: CronJob, scheduledAt: string, manual: boolean, reason: string): void {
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
 * retry first. A manual "Run now" ends nothing: the date has not come yet.
 */
function finishOneTime(svc: CronService, job: CronJob, retryPending: boolean): void {
  if (!job.once || job.systemJob || !job.enabled) return;
  if (job.lastStatus !== "success" && retryPending) return;
  logger.info(`[cron] One-time mission "${job.name}" ran (${job.lastStatus}); switched off, kept with its history and report`);
  svc.toggle(job.id);
}

/** Schedule a transient-failure retry. True when one is coming. */
function scheduleTransientRetry(svc: CronService, job: CronJob, opts: { manual: boolean; isCatchUp?: boolean }): boolean {
  if (opts.manual) return false; // manual runs surface failure to the caller; no auto-retry
  const attempt = (svc.transientRetryCount.get(job.id) || 0);
  if (attempt >= svc.settings.maxTransientRetries) {
    svc.transientRetryCount.delete(job.id);
    return false;
  }
  const delay = TRANSIENT_BACKOFF_MS[Math.min(attempt, TRANSIENT_BACKOFF_MS.length - 1)];
  svc.transientRetryCount.set(job.id, attempt + 1);
  logger.warn(`[cron] Job ${job.name}: scheduling transient retry ${attempt + 1}/${svc.settings.maxTransientRetries} in ${Math.round(delay / 1000)}s`);
  setTimeout(() => {
    if (!job.enabled) return;
    svc.executeJob(job, { manual: false }).catch(() => { /* logged inside */ });
  }, delay);
  return true;
}

function maybeAutoPause(svc: CronService, job: CronJob): void {
  const cap = svc.settings.maxConsecutiveFailures;
  if (cap <= 0) return;
  if ((job.consecutiveFailures || 0) < cap) return;
  if (!job.enabled) return;
  job.enabled = false;
  svc.saveJobs();
  const timer = svc.timers.get(job.id);
  if (timer) { clearInterval(timer); svc.timers.delete(job.id); }
  logger.error(`[cron] Auto-paused job ${job.name} (${job.id}) after ${job.consecutiveFailures} consecutive failures`);
}
