/**
 * Cron service — types, constants, pure helpers.
 *
 * Split out of cron-service.ts, which stays the orchestrator. Execution +
 * retry state machine lives in cron-service-execute.ts.
 */

import type { CronRunStatus } from "./run-history.js";
import type { ProfileName } from "../autonomy/profiles.js";
import type { ImageEngine } from "../tools/image-tools/image-engine.js";
import type { SecretPlanPair } from "./job-secret-plan.js";
import { redactCredentials } from "../security/secrets/index.js";

export interface CronJob {
  id: string;
  name: string;
  schedule: string; // cron expression or interval like "5m", "1h"
  /** IANA timezone (e.g. "America/New_York") the cron expression is evaluated
   *  in. Undefined/empty = server OS local time (legacy behavior). Ignored for
   *  fixed intervals, which are timezone-independent. */
  tz?: string;
  prompt: string;
  enabled: boolean;
  systemJob?: boolean;
  /** Per-job model selection. When both `provider` and `model` are set,
   *  the executor uses them as overrides instead of the system defaults.
   *  Empty string or undefined means "system default" (resolved at run
   *  time from settings.json + the legacy anthropic→sonnet-4-6 pin). */
  provider?: string;
  model?: string;
  /** The engine the job's runs make images with (generate_image / edit_image),
   *  pinned to the run's session by the cron runner. Undefined = the Settings →
   *  Media default. Cost stays with the paid-API switch either way. */
  imageEngine?: ImageEngine;
  /** The job's runs browse on the user's own signed-in agent profile instead of
   *  the job's own profile. Authority the user grants (job-authority.ts), like
   *  `profile`: the agent may not set it, and sync never carries it in. */
  useSignedInBrowser?: boolean;
  /** The saved keys this job's runs may send, each to one site: the ladder's
   *  "planned" rung for this job's sessions only (job-secret-plan.ts). Authority
   *  the user grants (job-authority.ts), like `profile`: the agent may not set
   *  it, and sync never carries it in. Undefined or empty = no plan. */
  secretPlan?: SecretPlanPair[];
  /** Per-job autonomy profile. Overrides the global profile for this job's
   *  unattended run only (see setSessionProfile). Undefined = inherit the
   *  global profile — under which ask-tier actions block unattended. */
  profile?: ProfileName;
  /** Runs one time only (a reminder or a report for a date). A date cron
   *  ("39 12 8 11 *") matches again every year, so the scheduler switches the
   *  mission off after its scheduled run (cron-service-execute.ts
   *  finishOneTime), keeping it with its history and report. Undefined = recurring. */
  once?: boolean;
  /** The only tools this job's runs may use, by exact name (job-tool-limit.ts):
   *  the run is offered only these, and its session refuses any other at
   *  dispatch. The agent may set or shorten it; adding a tool or removing it
   *  is the user's. A helper the run starts (if agent_spawn or delegate is in
   *  the list) is not limited by it. Not applied to a job that runs as an
   *  agent, whose agent's own tools decide. Undefined = no limit. */
  allowedTools?: string[];
  /** The agent this job runs as: its run goes through the agent spawn door
   *  with that agent's tools, model and rules, not the mission runner
   *  (cron/agent-jobs.ts). `jobId` names a personal agent's job; `projectId` a
   *  project teammate's heartbeat. Authority the user grants
   *  (job-authority.ts): the agent may not set or change it, and sync never
   *  carries it in. */
  agent?: AgentJobLink;
  /** The project of the chat this job was scheduled from: its runs carry that
   *  project's instructions, and the agents they start are the project's. */
  projectId?: string;
  lastRun?: string;
  lastResult?: string;
  lastReportPath?: string;
  lastStatus?: CronRunStatus;
  lastErrorMessage?: string;
  consecutiveFailures?: number;
  /** Switched off by the app after this many failures in a row; gone once it is
   *  switched on again or the user dismisses the failure. */
  pausedAfterFailures?: number;
  /** Whether a one-time job's scheduled run has been (finishOneTime); false again once
   *  it is switched on or given another time. Absent only on a job from before this
   *  was recorded, until it is loaded (one-time-run.ts). */
  finished?: boolean;
  lastSuccessAt?: string;
  /** On a fixed interval: from when its next run is counted (interval-count.ts). */
  intervalSince?: string;
  /** Its run began then and has not ended: still here at a start of the app, the
   *  run was cut off (cut-off-run.ts). This computer's own: sync never carries it in. */
  runningSince?: string;
  createdAt: string;
}

export interface AgentJobLink {
  agentId: string;
  jobId?: string;
  projectId?: string;
}

/** Runs a job that belongs to an agent, to its end. Registered by the server
 *  (server/background-jobs/cron-runner.ts). */
export type AgentJobHandler = (job: CronJob & { agent: AgentJobLink }, ctx: ExecuteContext) => Promise<ExecuteResult>;

export interface CronSettings {
  enabled: boolean;
  maxConcurrent: number;
  /** Auto-pause job after this many consecutive failures (0 = never auto-pause). */
  maxConsecutiveFailures: number;
  /** Bounded retries on transient (thrown) failures, per scheduled tick. */
  maxTransientRetries: number;
}

export interface ExecuteResult {
  output: string;
  reportPath?: string;
  /** Optional explicit status hint from the executor. */
  status?: CronRunStatus;
  errorMessage?: string;
  provider?: string;
  model?: string;
  /** Session this run's transcript landed in — recorded on the run record so
   *  the cron detail view can link back to it (see CronRunRecord.sessionId). */
  sessionId?: string;
}

export interface ExecuteContext {
  scheduledAt: string;
  manual: boolean;
  /** Says which session the run's op is in, so the two count as one (runs-under-way.ts). */
  runsIn: (sessionId: string) => void;
}

export type ExecuteHandler = (
  jobId: string,
  prompt: string,
  ctx: ExecuteContext,
) => Promise<string | ExecuteResult>;

export const DEFAULT_SETTINGS: CronSettings = {
  enabled: true,
  maxConcurrent: 3,
  maxConsecutiveFailures: 5,
  maxTransientRetries: 2,
};

export const TRANSIENT_BACKOFF_MS = [60_000, 180_000];

export function classifyStatus(result: ExecuteResult): CronRunStatus {
  if (result.status) return result.status;
  const head = (result.output || "").trim().slice(0, 16).toUpperCase();
  if (head.startsWith("FAILED:")) return "failed";
  if (head.startsWith("ERROR:")) return "error";
  return "success";
}

export function extractErrorMessage(output: string): string | undefined {
  const trimmed = (output || "").trim();
  if (!trimmed) return undefined;
  const firstLine = redactCredentials(trimmed).split("\n")[0].trim();
  return firstLine.length > 240 ? firstLine.slice(0, 240) + "…" : firstLine;
}
