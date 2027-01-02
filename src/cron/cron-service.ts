/**
 * Cron Service for Local Agent X
 *
 * Runs scheduled jobs (prompts) at defined intervals. Jobs persist to disk so
 * they survive restarts. Each run is recorded in a per-job history file (see
 * `src/cron/run-history.ts`) regardless of whether it succeeded, failed,
 * errored, or was skipped due to overlap with a still-running prior execution.
 *
 * Types / pure helpers: src/cron/cron-service-types.ts
 * Execution + retry machine: src/cron/cron-service-execute.ts
 * When a job starts, and every timer that starts one: src/cron/job-starts.ts
 */

import { randomBytes } from "node:crypto";
import { existsSync, readFileSync, writeFileSync, mkdirSync, statSync, renameSync, unlinkSync } from "node:fs";
import { join } from "node:path";

import { createLogger } from "../logger.js";
import {
  getIntervalMs,
  msUntilNextRun,
  isValidTimeZone,
  isValidSchedule,
} from "./cron-parser.js";
import {
  RunHistoryStore,
  type CronRunRecord,
} from "./run-history.js";
import {
  DEFAULT_SETTINGS,
  type AgentJobHandler,
  type AgentJobLink,
  type CronJob,
  type CronSettings,
  type ExecuteHandler,
} from "./cron-service-types.js";
import { inboxJobPauseOver } from "../inbox/producers.js";
import { hasHadItsRun } from "./one-time-run.js";
import { recordSkip, runJob } from "./cron-service-execute.js";
import { countIntervalFrom, settleIntervalCount } from "./interval-count.js";
import { settleCutOffRuns } from "./cut-off-run.js";
import { JobStarts, type StartOptions } from "./job-starts.js";
import type { RunUnderWay } from "./runs-under-way.js";
import { dropHold, isHeld } from "./held-jobs.js";
import { MissionChangeNotice } from "./mission-changes.js";
import type { ProfileName } from "../autonomy/profiles.js";
import type { ImageEngine } from "../tools/image-tools/image-engine.js";
import type { SecretPlanPair } from "./job-secret-plan.js";

export type { AgentJobHandler, AgentJobLink, CronJob, CronSettings, ExecuteResult, ExecuteContext, ExecuteHandler } from "./cron-service-types.js";

/** An agent's own job, and whether its schedule is paused. */
export interface AgentJobPause { agentId: string; jobId: string; paused: boolean }

/** The optional fields a job is created with, beyond name, schedule and prompt. */
export interface CronJobOptions {
  provider?: string;
  model?: string;
  profile?: ProfileName;
  tz?: string;
  imageEngine?: ImageEngine;
  useSignedInBrowser?: boolean;
  /** Already parsed (job-secret-plan.ts parseSecretPlan). */
  secretPlan?: SecretPlanPair[];
  /** Run one time only (CronJob.once). */
  once?: boolean;
  /** Already parsed (job-tool-limit.ts parseAllowedTools); CronJob.allowedTools. */
  allowedTools?: string[];
  /** false creates the mission switched off: one brought over from another
   *  app, which the user turns on once that app has stopped running it. */
  enabled?: boolean;
  /** The agent the job runs as (cron/agent-jobs.ts is the only caller that sets it). */
  agent?: AgentJobLink;
  /** CronJob.projectId. */
  projectId?: string;
}

const logger = createLogger("cron-service");

export class CronService {
  private jobs_internal: Map<string, CronJob> = new Map();
  /** @internal accessed by cron-service-execute.ts: every timer that starts a job */
  readonly starts = new JobStarts({
    job: (id) => this.jobs_internal.get(id),
    isOn: () => this.settings.enabled,
    isRunning: (id) => this.running.has(id),
    hasRoom: () => this.running.size < this.settings.maxConcurrent,
    run: (job, opts) => this.executeJob(job, opts),
  });
  private dataDir: string;
  private jobsFile: string;
  private settingsFile: string;
  /** @internal accessed by cron-service-execute.ts */
  settings: CronSettings = { ...DEFAULT_SETTINGS };
  /** @internal accessed by cron-service-execute.ts */
  executeHandler: ExecuteHandler | null = null;
  /** @internal accessed by cron-service-execute.ts: runs a job that belongs to an agent */
  agentJobHandler: AgentJobHandler | null = null;
  private agentJobPausedHandler: ((job: AgentJobPause) => void) | null = null;
  /** @internal accessed by cron-service-execute.ts */
  running = new Map<string, RunUnderWay>();
  /** Loading settled an interval's count (interval-count.ts): kept from the start on. */
  private hasUnsavedCounts = false;
  private runAborts = new Map<string, AbortController>();
  /** @internal accessed by cron-service-execute.ts */
  transientRetryCount = new Map<string, number>();
  private lastFileMtime = 0;
  /** @internal accessed by cron-service-execute.ts */
  history: RunHistoryStore;
  /** @internal raised by cron-service-execute.ts too: a change open tabs show (mission-changes.ts) */
  readonly changes = new MissionChangeNotice();

  constructor(dataDir: string) {
    this.dataDir = dataDir;
    const cronDir = join(dataDir, "cron");
    if (!existsSync(cronDir)) mkdirSync(cronDir, { recursive: true, mode: 0o700 });
    this.jobsFile = join(cronDir, "jobs.json");
    this.settingsFile = join(cronDir, "settings.json");
    this.history = new RunHistoryStore(dataDir);
    this.loadJobs();
    this.loadSettings();
  }

  /** @internal exposed for cron-service-execute.ts */
  get jobs(): Map<string, CronJob> { return this.jobs_internal; }

  getDataDir(): string { return this.dataDir; }
  getHistory(): RunHistoryStore { return this.history; }
  listHistory(jobId: string, limit = 50): CronRunRecord[] { return this.history.list(jobId, limit); }

  private loadJobs(): void {
    if (!existsSync(this.jobsFile)) return;
    try {
      const data = JSON.parse(readFileSync(this.jobsFile, "utf-8"));
      const before = new Map(this.jobs_internal);
      this.jobs_internal.clear();
      for (const job of data as CronJob[]) {
        const { intervalSince } = job;
        settleIntervalCount(job, before.get(job.id), () => this.history.list(job.id, Infinity));
        if (job.intervalSince !== intervalSince) this.hasUnsavedCounts = true;
        if (job.once && job.finished === undefined) job.finished = hasHadItsRun(job, this.history.list(job.id, Infinity));
        this.jobs_internal.set(job.id, job);
      }
      this.lastFileMtime = statSync(this.jobsFile).mtimeMs;
    } catch (e) {
      // Log loudly — silent corruption used to silently swallow jobs.json
      // and leave the user wondering why scheduled missions never fired.
      logger.error(`[cron] FAILED to load ${this.jobsFile}: ${(e as Error).message} — existing in-memory jobs preserved, new writes will overwrite the file`);
    }
  }

  private reloadIfChanged(): void {
    if (!existsSync(this.jobsFile)) return;
    try {
      const mtime = statSync(this.jobsFile).mtimeMs;
      if (mtime > this.lastFileMtime) {
        logger.info(`[cron] jobs.json changed externally — reloading`);
        this.loadJobs();
        if (this.settings.enabled) this.starts.follow([...this.jobs_internal.values()]);
      }
    } catch (e) {
      logger.warn(`[cron] reloadIfChanged check failed: ${(e as Error).message}`);
    }
  }

  /** @internal called by cron-service-execute.ts */
  saveJobs(): void {
    this.changes.raise();
    // Atomic write: write to .tmp, fsync via close, then rename. Avoids
    // half-written jobs.json being readable by a concurrent reloadIfChanged
    // that would crash on JSON.parse mid-write. Mirrors POSIX-safe save
    // patterns. The temp file is cleaned up if rename fails so we don't
    // leak .tmp files on disk.
    const tmpPath = `${this.jobsFile}.tmp`;
    try {
      writeFileSync(tmpPath, JSON.stringify([...this.jobs_internal.values()], null, 2), "utf-8");
      renameSync(tmpPath, this.jobsFile);
      this.hasUnsavedCounts = false;
    } catch (e) {
      try { if (existsSync(tmpPath)) unlinkSync(tmpPath); } catch { /* tmp cleanup is best-effort */ }
      logger.error(`[cron] FAILED to persist ${this.jobsFile}: ${(e as Error).message} — in-memory state diverges from disk until next successful save`);
      return;
    }
    try { this.lastFileMtime = statSync(this.jobsFile).mtimeMs; } catch (e) {
      logger.warn(`[cron] stat after save failed: ${(e as Error).message}`);
    }
  }

  private loadSettings(): void {
    if (!existsSync(this.settingsFile)) return;
    try {
      this.settings = { ...DEFAULT_SETTINGS, ...JSON.parse(readFileSync(this.settingsFile, "utf-8")) };
    } catch { /* keep defaults */ }
  }

  onExecute(handler: ExecuteHandler): void { this.executeHandler = handler; }
  onAgentJob(handler: AgentJobHandler): void { this.agentJobHandler = handler; }
  /** Told when an agent's own job is paused or resumed here, since the agent's record says which it is. */
  onAgentJobPaused(handler: (job: AgentJobPause) => void): void { this.agentJobPausedHandler = handler; }
  /** Have the agent's record say what its job's schedule does now. Never from
   *  update(): that is how the record's own changes arrive (agent-jobs.ts). Nor of
   *  a one-time job off because it ran: it is over, and nobody paused it. */
  tellAgent(job: CronJob): void {
    if (job.agent?.jobId !== undefined && !job.finished) this.agentJobPausedHandler?.({ agentId: job.agent.agentId, jobId: job.agent.jobId, paused: !job.enabled });
  }
  onChange(listener: () => void): void { this.changes.listen(listener); }

  /** Computed next-run time for a job, in ISO. Returns null if disabled / unscheduled. */
  getNextRunAt(job: CronJob): string | null {
    if (!job.enabled || !this.settings.enabled) return null;
    const due = getIntervalMs(job.schedule) ? this.starts.nextIntervalAt(job.id) : undefined;
    if (due !== undefined) return new Date(due).toISOString();
    const ms = msUntilNextRun(job.schedule, job.tz);
    if (ms == null) return null;
    return new Date(Date.now() + ms).toISOString();
  }

  start(): void {
    if (!this.settings.enabled) return;
    settleCutOffRuns(this, [...this.jobs_internal.values()]);
    for (const job of this.jobs_internal.values()) {
      if (!job.enabled) continue;
      this.starts.arm(job.id);
      if (isHeld(this, job)) continue; // its one catch-up is held-jobs.ts's
      const msSince = this.starts.msSinceMissed(job);
      // A time of day missed longer ago is past; an interval's run is owed until it is made.
      if (msSince === null || (msSince > 24 * 3600_000 && getIntervalMs(job.schedule) === null)) continue;

      const missedTime = new Date(Date.now() - msSince).toISOString();
      logger.info(`[cron] Catching up missed run for ${job.name} (last run: ${job.lastRun || "never"}, missed scheduled time: ${missedTime})`);
      this.starts.catchUp(job.id);
    }
    if (this.hasUnsavedCounts) this.saveJobs();
    logger.info(`[cron] Started with ${this.jobs_internal.size} jobs`);
  }

  stop(): void { this.starts.cancelAll(); }

  /** Switch a job on or off. Off, nothing that was to start it still does; on, by
   *  whichever way, it starts afresh: no failures counted, and its one time to come. */
  private setEnabled(job: CronJob, enabled: boolean): void {
    if (job.enabled === enabled) return;
    job.enabled = enabled;
    if (enabled) {
      job.consecutiveFailures = 0;
      delete job.pausedAfterFailures;
      if (job.once) job.finished = false;
      countIntervalFrom(job);
      inboxJobPauseOver(job.id);
      return;
    }
    this.transientRetryCount.delete(job.id);
    this.recordDropped(job, this.starts.cancel(job.id), "paused before it could start");
  }

  /** A start that waited for other jobs and never will: the job's history says so. */
  private recordDropped(job: CronJob, waiting: StartOptions | undefined, why: string): void {
    if (waiting) recordSkip(this, job, new Date().toISOString(), waiting.manual, why);
  }

  /** @internal called by cron-service-execute.ts: too many failures in a row. False when there is no such job any more. */
  pauseAfterFailures(job: CronJob): boolean {
    if (!this.jobs_internal.has(job.id)) return false; // deleted while it ran: nothing to pause, or to resume
    job.pausedAfterFailures = job.consecutiveFailures;
    this.setEnabled(job, false);
    this.saveJobs();
    this.tellAgent(job);
    return true;
  }

  /**
   * Public entrypoint for executing a job (used by the timer, catch-up, and
   * the run-now API). Whatever is not started by hand comes through job-starts.ts,
   * which asks whether the job may start. Records a history entry for every attempt — including
   * skipped runs — and tracks consecutive failures with bounded retries.
   * The body (execution + retry state machine) lives in cron-service-execute.ts.
   */
  executeJob(job: CronJob, opts: StartOptions = { manual: false }): Promise<void> {
    return runJob(this, job, opts);
  }

  create(name: string, schedule: string, prompt: string, systemJob?: boolean, opts?: CronJobOptions): CronJob {
    if (prompt.length > 5000) throw new Error("Cron job prompt too long (max 5000 characters)");
    if (!schedule || schedule.trim().length === 0) throw new Error("Schedule is required");
    if (opts?.tz && !isValidTimeZone(opts.tz)) {
      throw new Error(`Invalid timezone "${opts.tz}" — use an IANA name like "America/New_York" or leave blank for server local time`);
    }
    // Validate the schedule STRUCTURALLY. Without this, malformed expressions
    // silently never fire: "* * * *" (4 fields) is rejected, and — the subtler
    // case — a 5-token non-cron like "every other tuesday at 3pm" used to pass
    // because msUntilNextCron returns a 24h fallback when nothing matches. A
    // fixed interval ("5m", "1h") OR a structurally-valid cron is acceptable.
    if (!isValidSchedule(schedule)) {
      throw new Error(`Invalid schedule "${schedule}" — must be a cron expression (e.g. "0 22 * * *") or fixed interval (e.g. "5m", "1h")`);
    }
    const existing = [...this.jobs_internal.values()].find(j => j.name === name);
    if (existing) {
      logger.info(`[cron] Updated existing job ${name} instead of creating duplicate`);
      // A timezone given with the re-create applies like the schedule it
      // qualifies; one not given leaves the job's own in place. So does a key plan.
      return this.update(existing.id, {
        schedule, prompt,
        ...(opts?.tz !== undefined ? { tz: opts.tz } : {}),
        ...(opts?.secretPlan !== undefined ? { secretPlan: opts.secretPlan } : {}),
        ...(opts?.once !== undefined ? { once: opts.once } : {}),
        ...(opts?.allowedTools !== undefined ? { allowedTools: opts.allowedTools } : {}),
        ...(opts?.projectId !== undefined ? { projectId: opts.projectId } : {}),
      }) || existing;
    }
    // The millisecond alone collided: two missions made in one millisecond (a
    // turn's parallel calls) shared an id, and the second replaced the first.
    const id = `cron_${Date.now().toString(36)}${randomBytes(3).toString("hex")}`;
    const job: CronJob = {
      id, name, schedule, prompt,
      enabled: opts?.enabled !== false,
      systemJob: systemJob || false,
      consecutiveFailures: 0,
      createdAt: new Date().toISOString(),
      ...(opts?.provider ? { provider: opts.provider } : {}),
      ...(opts?.model ? { model: opts.model } : {}),
      ...(opts?.profile ? { profile: opts.profile } : {}),
      ...(opts?.tz ? { tz: opts.tz } : {}),
      ...(opts?.imageEngine ? { imageEngine: opts.imageEngine } : {}),
      ...(opts?.useSignedInBrowser ? { useSignedInBrowser: true } : {}),
      ...(opts?.secretPlan?.length ? { secretPlan: opts.secretPlan } : {}),
      ...(opts?.once ? { once: true, finished: false } : {}),
      ...(opts?.allowedTools?.length ? { allowedTools: opts.allowedTools } : {}),
      ...(opts?.agent ? { agent: opts.agent } : {}),
      ...(opts?.projectId ? { projectId: opts.projectId } : {}),
    };
    countIntervalFrom(job);
    this.jobs_internal.set(id, job);
    this.saveJobs();
    this.starts.arm(id);
    return job;
  }

  update(id: string, updates: Partial<CronJob>): CronJob | null {
    const job = this.jobs_internal.get(id);
    if (!job) return null;
    // A non-empty tz must resolve; "" is allowed and clears back to server local.
    if (typeof updates.tz === "string" && updates.tz !== "" && !isValidTimeZone(updates.tz)) {
      throw new Error(`Invalid timezone "${updates.tz}" — use an IANA name like "America/New_York" or leave blank for server local time`);
    }
    const { enabled, ...fields } = updates;
    // Given another time, a one-time job has not had that one.
    const isMoved = (["schedule", "tz", "once"] as const).some((f) => f in fields && fields[f] !== job[f]);
    const isRescheduled = fields.schedule !== undefined && fields.schedule !== job.schedule;
    Object.assign(job, fields, { id });
    if (isMoved) job.finished = job.once ? false : undefined;
    if (isRescheduled) countIntervalFrom(job);
    // What was still to start for the time it had would be taken for the run at its new one.
    if (isMoved && job.once) {
      this.transientRetryCount.delete(id);
      this.recordDropped(job, this.starts.cancelSchedule(id), "given another time before it could start");
    }
    if (enabled !== undefined) this.setEnabled(job, Boolean(enabled));
    isHeld(this, job); // another time for it, or none, ends its hold
    this.saveJobs();
    this.starts.arm(id);
    return job;
  }

  /** Resolves once the job's own browser profile is wiped too; the job itself
   *  is gone before the first await. */
  async delete(id: string): Promise<boolean> {
    this.starts.cancel(id);
    // Abort any in-flight run for this job. Without this, a delete while
    // the mission is mid-execution leaves an orphaned 20-minute run
    // writing a report to a deleted job's directory — confusing state.
    const inFlight = this.runAborts.get(id);
    if (inFlight) {
      logger.info(`[cron] Aborting in-flight run for deleted job ${id}`);
      try { inFlight.abort(); } catch (e) { logger.warn(`[cron] Abort error on delete: ${(e as Error).message}`); }
      this.runAborts.delete(id);
    }
    this.running.delete(id);
    this.transientRetryCount.delete(id);
    const deleted = this.jobs_internal.delete(id);
    if (deleted) {
      inboxJobPauseOver(id);
      dropHold(this, id);
      this.saveJobs();
      this.history.purge(id);
      // Its sign-ins go with it: nothing else would ever remove that profile.
      try {
        const { clearJobBrowserProfile } = await import("../browser/job-browser-profile.js");
        await clearJobBrowserProfile(id);
      } catch (e) { logger.warn(`[cron] Deleted job ${id}: its browser profile was not cleared: ${(e as Error).message}`); }
    }
    return deleted;
  }

  toggle(id: string): CronJob | null {
    const job = this.jobs_internal.get(id);
    if (!job) return null;
    this.setEnabled(job, !job.enabled);
    dropHold(this, id); // on again, it starts at its next time
    this.starts.arm(id);
    this.saveJobs();
    this.tellAgent(job);
    return job;
  }

  list(): CronJob[] {
    this.reloadIfChanged();
    return [...this.jobs_internal.values()];
  }

  get(id: string): CronJob | null {
    this.reloadIfChanged();
    return this.jobs_internal.get(id) || null;
  }

  isRunning(id: string): boolean { return this.running.has(id); }
  /** It was to start and waits for other jobs to finish. */
  isWaiting(id: string): boolean { return this.starts.isWaiting(id); }
  /** Every run going or waiting for others (runs-under-way.ts). */
  runsUnderWay(): RunUnderWay[] { return [...this.running.values(), ...this.starts.waitingRuns()]; }

  /**
   * Lets the executeHandler register the AbortController that owns the
   * agent loop for this run, so external callers (UI Stop button) can
   * cancel an in-flight mission. The handler still controls timeout and
   * abort-on-finally; the cron service just brokers external access.
   */
  registerRunAbort(id: string, ctrl: AbortController): void { this.runAborts.set(id, ctrl); }
  unregisterRunAbort(id: string): void { this.runAborts.delete(id); }

  /** Returns true if there was an in-flight run to cancel. */
  cancelRun(id: string): boolean {
    const ctrl = this.runAborts.get(id);
    if (!ctrl) return false;
    ctrl.abort();
    logger.warn(`[cron] Job ${id}: run cancelled by user`);
    return true;
  }

  /**
   * Acknowledge and dismiss the last failure surface for a job: clears
   * the sticky error message, demotes the status badge from failed/error,
   * and resets the consecutive-failure streak. Useful after the user has
   * read or fixed the underlying problem and wants a clean panel.
   */
  clearLastError(id: string): boolean {
    const job = this.jobs_internal.get(id);
    if (!job) return false;
    job.lastErrorMessage = undefined;
    if (job.lastStatus === "failed" || job.lastStatus === "error") job.lastStatus = undefined;
    job.consecutiveFailures = 0;
    delete job.pausedAfterFailures;
    this.transientRetryCount.delete(id);
    this.saveJobs();
    return true;
  }

  getSettings(): CronSettings { return { ...this.settings }; }

  updateSettings(updates: Partial<CronSettings>): void {
    this.settings = { ...this.settings, ...updates };
    writeFileSync(this.settingsFile, JSON.stringify(this.settings, null, 2), "utf-8");
    this.changes.raise();
    if (this.settings.enabled) this.start();
    else for (const job of this.jobs_internal.values()) this.recordDropped(job, this.starts.cancelSchedule(job.id), "scheduled jobs were switched off before it could start");
  }
}
