/**
 * A scheduled job as the phone's Scheduled screen gets it: what it is called,
 * whose it is, when it runs and how its runs went. Never its prompt, the keys
 * it may send, its tools, its model, a session or a path: the phone shows none
 * of them, so none leaves this computer. How a run went is what its record
 * says (agents/result-guard.ts decided it), never read from its words.
 */
import type { ServerContext } from "../../../server-context.js";
import type { AgentTemplate } from "../../../agent-store/index.js";
import type { CronJob } from "../../../cron/cron-service-types.js";
import type { CronRunRecord, CronRunStatus } from "../../../cron/run-history.js";
import { utcOffsetMinutes } from "../../../cron/cron-parser.js";
import { isPersonalAgent } from "../../../agents/personal.js";
import { inboxStore } from "../../../inbox/index.js";
import { isPinned } from "../../../inbox/store.js";

/** The user's own job, or an agent's. `agentId` only for an agent with a page of its own. */
export type ScheduledOwner = { kind: "you" } | { kind: "agent"; name: string; agentId?: string; jobId?: string };

export interface ScheduledJobView {
  id: string;
  name: string;
  owner: ScheduledOwner;
  /** A cron expression or an interval ("30m"), as the schedule is kept. */
  schedule: string;
  /** How far the clock the schedule is read on is ahead of UTC, in minutes, at the next run (now without one). */
  utcOffsetMin: number;
  once?: true;
  /** A one-time job whose run has been: it is off for good. */
  finished?: true;
  paused: boolean;
  /** Paused by the app after this many failures in a row. */
  pausedAfterFailures?: number;
  running: boolean;
  /** It was to start and waits for other jobs to finish (cron/job-starts.ts). */
  queued?: true;
  /** Its latest start, when that was skipped and no run has begun since. */
  skipped?: { at: string; why?: string };
  nextRunAt: string | null;
  /** The last run that ran. No status: the user has dismissed how it went. */
  last: { at: string; status?: CronRunStatus; why?: string } | null;
  /** Calls of this job's that wait in the inbox for the user's yes. */
  waiting: number;
}

export interface ScheduledRunView {
  id: string;
  at: string;
  status: CronRunStatus;
  manual: boolean;
  durationMs?: number;
  why?: string;
  summary?: string;
  hasReport: boolean;
  /** Calls the run had refused. */
  refused?: number;
}

type Sources = Pick<ServerContext, "cronService" | "agentTemplateStore">;

/** What an error names on this computer's disk, left out: the phone needs why, not where. */
const LOCAL_PATH = /\bfile:\/\/[^\s"'<>]+|(?:\b[A-Za-z]:[\\/]|\\\\[^\s\\/]+[\\/]|(?<![\w/:.~-])(?:~|\/(?:Users|home|root|tmp|var|private|opt|etc|mnt|media|srv|usr|Volumes|Library|Applications))[\\/])(?:[^\\/:*?"'<>|\r\n]+[\\/]+)*[^\\/:*?"'<>|\s]*/g;
const withoutPaths = (why: string): string => why.replace(LOCAL_PATH, "(a file on your desktop)");

/** Enough history to find the run behind a string of skipped ones. */
const LOOK_BACK = 50;

const HEARTBEAT_NAME = /^heartbeat:[^:]+:(.+)$/;

/** The agent a job runs as: by its link, or by name for a heartbeat made before jobs had one. */
function agentIdOf(job: CronJob): string | undefined {
  return job.agent?.agentId ?? HEARTBEAT_NAME.exec(job.name)?.[1];
}

function nameAndOwner(job: CronJob, agent: AgentTemplate | null): Pick<ScheduledJobView, "name" | "owner"> {
  const agentId = agentIdOf(job);
  if (agentId === undefined) return { name: job.name, owner: { kind: "you" } };
  const jobId = job.agent?.jobId;
  const personal = isPersonalAgent(agent);
  const ownName = personal ? agent.personal.jobs.find((candidate) => candidate.id === jobId)?.name : undefined;
  return {
    name: jobId === undefined ? "Check-in" : ownName ?? job.name,
    owner: { kind: "agent", name: agent?.name ?? "An agent", ...(personal ? { agentId } : {}), ...(jobId === undefined ? {} : { jobId }) },
  };
}

function lastRunOf(job: CronJob, sources: Sources): ScheduledJobView["last"] {
  if (job.lastStatus !== "skipped") {
    if (!job.lastRun) return null;
    return { at: job.lastRun, ...(job.lastStatus ? { status: job.lastStatus } : {}), ...(job.lastErrorMessage ? { why: withoutPaths(job.lastErrorMessage) } : {}) };
  }
  // A skip overwrites how the run before it went, and is not a run.
  const ran = sources.cronService.listHistory(job.id, LOOK_BACK).find((run) => run.status !== "skipped");
  return ran ? { at: ran.finishedAt ?? ran.startedAt, status: ran.status, ...(ran.errorMessage ? { why: withoutPaths(ran.errorMessage) } : {}) } : null;
}

/** Calls waiting for the user's yes, by the job whose run asked. */
function waitingByJob(): (job: CronJob) => number {
  const calls = inboxStore().list().filter(isPinned).flatMap((item) => (item.deferredCall ? [item.deferredCall] : []));
  return (job) => calls.filter((call) => call.cronJobId === job.id
    || (job.agent?.jobId !== undefined && call.agentJob === `${job.agent.agentId}:${job.agent.jobId}`)).length;
}

function skippedOf(job: CronJob, sources: Sources): ScheduledJobView["skipped"] {
  if (job.lastStatus !== "skipped" || sources.cronService.isRunning(job.id)) return undefined;
  const [latest] = sources.cronService.listHistory(job.id, 1);
  return latest?.status === "skipped" ? { at: latest.startedAt, ...(latest.errorMessage ? { why: withoutPaths(latest.errorMessage) } : {}) } : undefined;
}

/** How each of these jobs is shown. */
export function scheduledJobViews(jobs: readonly CronJob[], sources: Sources): ScheduledJobView[] {
  const waiting = waitingByJob();
  return jobs.map((job) => {
    const agentId = agentIdOf(job);
    const nextRunAt = sources.cronService.getNextRunAt(job);
    const skipped = skippedOf(job, sources);
    return {
      id: job.id,
      ...nameAndOwner(job, agentId === undefined ? null : sources.agentTemplateStore.get(agentId)),
      schedule: job.schedule,
      utcOffsetMin: utcOffsetMinutes(nextRunAt ? new Date(nextRunAt) : new Date(), job.tz),
      ...(job.once ? { once: true as const } : {}),
      ...(job.finished && !job.enabled ? { finished: true as const } : {}),
      paused: !job.enabled,
      ...(!job.enabled && job.pausedAfterFailures ? { pausedAfterFailures: job.pausedAfterFailures } : {}),
      running: sources.cronService.isRunning(job.id),
      ...(sources.cronService.isWaiting(job.id) ? { queued: true as const } : {}),
      ...(skipped ? { skipped } : {}),
      nextRunAt,
      last: lastRunOf(job, sources),
      waiting: waiting(job),
    };
  });
}

/** One past run. An agent's run keeps its report with the agent's runs, a mission's in a file. */
export function scheduledRunView(run: CronRunRecord): ScheduledRunView {
  return {
    id: run.id,
    at: run.finishedAt ?? run.startedAt,
    status: run.status,
    manual: run.manual === true,
    ...(run.durationMs === undefined ? {} : { durationMs: run.durationMs }),
    ...(run.errorMessage ? { why: withoutPaths(run.errorMessage) } : {}),
    ...(run.status === "success" && run.outputSummary ? { summary: run.outputSummary } : {}),
    hasReport: run.reportPath !== undefined || agentRunIdOf(run) !== undefined,
    ...(run.blocked?.length ? { refused: run.blocked.length } : {}),
  };
}

/** The agent run a job's run was, from its session (agents/personal-runs.ts runSessionOf). */
export function agentRunIdOf(run: CronRunRecord): string | undefined {
  return /^agent-([\w-]+)$/.exec(run.sessionId ?? "")?.[1];
}
