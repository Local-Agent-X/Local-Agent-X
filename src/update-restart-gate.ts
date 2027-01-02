/**
 * A restart the agent asks for waits until no work is running.
 *
 * apply_update and restart used to end the app four seconds after they
 * returned, whatever else was going on: another chat's turn, an app build, an
 * agent, a download that had moved to the background. Ops resume after a
 * restart from their last saved turn, but the turn in flight, and any command
 * running, was cut off. So the restart now waits for the first moment nothing
 * is running, the asking chat's own reply included, and never ends work on a
 * timer: it notes in the log every 30 minutes that it is still waiting. The
 * Restart button in the app asks the same question (GET /api/updates/running-work)
 * and offers to restart now instead. An update started from the phone waits here
 * too (update-from-phone.ts), with the same two ways out: restartNow, cancelRestart.
 *
 * An update being installed, whoever started it, holds every restart, and even
 * "Restart now" is refused over one: cut off, it is undone.
 *
 * Running work is an op still queued or running (an op paused on an approval
 * holds nothing that a restart loses), a command that ends by itself
 * (process-session.ts `endsBy`), and a scheduled job's run that is going or waits
 * for room (cron/runs-under-way.ts). A dev server runs until stopped, and a job
 * is always due some day, so neither holds a restart up.
 */
import { createHash } from "node:crypto";

import { listActiveCanonicalOps, type ActiveCanonicalOp } from "./canonical-loop/index.js";
import { commandsStillRunning, runningCommandIds } from "./tools/process-session.js";
import { scheduledRunsUnderWay, type RunUnderWay } from "./cron/runs-under-way.js";
import { isInstallingUpdate } from "./update-progress.js";
import { createLogger } from "./logger.js";

const logger = createLogger("update-restart-gate");

export interface RunningWork {
  /** Chat turns, builds, agents and scheduled jobs still queued or running. */
  tasks: number;
  /** Commands moved to the background that have not ended. */
  commands: number;
  /** An update is being installed: no restart, not even one over running work. */
  installing?: true;
}

export interface RunningWorkSources {
  ops: () => Array<Pick<ActiveCanonicalOp, "opId" | "state"> & { sessionId?: string | null }>;
  commands: () => number;
  scheduled: () => RunUnderWay[];
}

const LIVE_SOURCES: RunningWorkSources = { ops: listActiveCanonicalOps, commands: commandsStillRunning, scheduled: scheduledRunsUnderWay };
const WORKING = new Set(["queued", "running"]);

/** The scheduled runs no op stands for: one that waits, prepares or files its report.
 *  Of any other, its op says whether it is running. */
function runsWithNoOp(runs: RunUnderWay[], ops: ReturnType<RunningWorkSources["ops"]>): RunUnderWay[] {
  const sessions = new Set(ops.map((op) => op.sessionId));
  return runs.filter((run) => run.sessionId === undefined || !sessions.has(run.sessionId));
}

/** What a restart now would cut off. `exceptOpId` leaves out the asking op,
 *  for a count that tells the user about the OTHER work. */
export function runningWork(exceptOpId?: string, sources: RunningWorkSources = LIVE_SOURCES): RunningWork {
  const ops = sources.ops();
  const tasks = ops.filter((op) => WORKING.has(op.state) && op.opId !== exceptOpId).length + runsWithNoOp(sources.scheduled(), ops).length;
  return { tasks, commands: sources.commands(), ...(isInstallingUpdate() ? { installing: true as const } : {}) };
}

export function isIdle(work: RunningWork): boolean {
  return work.tasks === 0 && work.commands === 0 && !work.installing;
}

/** "2 tasks and 1 command": the work a restart is waiting for, in words. */
export function describeRunningWork(work: RunningWork): string {
  const parts: string[] = [];
  if (work.tasks) parts.push(`${work.tasks} running task${work.tasks === 1 ? "" : "s"}`);
  if (work.commands) parts.push(`${work.commands} background command${work.commands === 1 ? "" : "s"}`);
  if (work.installing) parts.push("an update being installed");
  return parts.join(" and ");
}

const markOf = (kind: string, id: string): string => createHash("sha256").update(`${kind}:${id}`).digest("hex").slice(0, 12);

/** Which work is running, as a stamp to hand out with the count and get back
 *  with "Restart now": it says what the user was shown, and names nothing. */
export function workStamp(): string {
  const ops = listActiveCanonicalOps();
  const runs = scheduledRunsUnderWay();
  // A scheduled run is the same work before its op exists and after.
  const runOf = new Map(runs.map((run) => [run.sessionId, run]));
  const markOfOp = ({ opId, sessionId }: ActiveCanonicalOp): string => {
    const run = sessionId ? runOf.get(sessionId) : undefined;
    return run ? markOf("scheduled", run.key) : markOf("op", opId);
  };
  const tasks = [...ops.filter((op) => WORKING.has(op.state)).map(markOfOp), ...runsWithNoOp(runs, ops).map((run) => markOf("scheduled", run.key))];
  return [...tasks, ...runningCommandIds().map((id) => markOf("command", id))].join(",");
}

/** Whether work runs that the stamp does not have. */
function isMoreThan(stamp: string): boolean {
  const shown = new Set(stamp.split(","));
  return workStamp().split(",").some((mark) => mark !== "" && !shown.has(mark));
}

/** A full relaunch also restarts the server, so it outranks a server restart. */
export type RestartKind = "server" | "app";

export interface RestartWhenIdleOptions {
  kind: RestartKind;
  /** Started from the phone, which can take it back while nobody else waits for it. */
  fromPhone?: boolean;
  /** Does the restart. Called once, at the first idle moment. */
  restart: () => void;
  /** First look after this long, so the asking chat's reply goes out first. */
  settleMs?: number;
  pollMs?: number;
  sources?: RunningWorkSources;
}

export const RESTART_SETTLE_MS = 4_000;
export const RESTART_POLL_MS = 5_000;
export const STILL_WAITING_LOG_MS = 30 * 60_000;

interface Pending { kind: RestartKind; restart: () => void; since: number; lastLog: number; timer: NodeJS.Timeout; phoneOnly: boolean }
let pending: Pending | null = null;
/** The last restart handed to the desktop app: which kind, and when by a clock that setting the time can't move. */
let handedOver: { kind: RestartKind; at: number } | null = null;

/** The waiting restart happens now. */
function carryOut(p: Pending): void {
  clearTimeout(p.timer);
  pending = null;
  handedOver = { kind: p.kind, at: performance.now() };
  p.restart();
}

/**
 * Restart at the first moment no work is running. One restart waits at a
 * time: asking again while one waits keeps the one waiting, unless the new
 * one is a full relaunch and the waiting one only restarts the server.
 * Returns whether this call joined a restart already waiting.
 */
export function restartWhenIdle(opts: RestartWhenIdleOptions): { joined: boolean } {
  const sources = opts.sources ?? LIVE_SOURCES;
  const pollMs = opts.pollMs ?? RESTART_POLL_MS;
  if (pending) {
    if (!opts.fromPhone) pending.phoneOnly = false;
    if (opts.kind === "app" && pending.kind === "server") {
      pending.kind = "app";
      pending.restart = opts.restart;
    }
    return { joined: true };
  }
  const now = Date.now();
  const check = (): void => {
    const p = pending;
    if (!p) return;
    const work = runningWork(undefined, sources);
    if (isIdle(work)) {
      logger.info(`nothing is running: restarting (${p.kind})`);
      carryOut(p);
      return;
    }
    if (Date.now() - p.lastLog >= STILL_WAITING_LOG_MS) {
      p.lastLog = Date.now();
      logger.warn(`a restart (${p.kind}) is still waiting for ${describeRunningWork(work)}, ${Math.round((Date.now() - p.since) / 60_000)} min so far`);
    }
    p.timer = setTimeout(check, pollMs);
    p.timer.unref?.();
  };
  pending = { kind: opts.kind, restart: opts.restart, since: now, lastLog: now, timer: setTimeout(check, opts.settleMs ?? RESTART_SETTLE_MS), phoneOnly: opts.fromPhone === true };
  pending.timer.unref?.();
  return { joined: false };
}

/** Whether a restart is waiting, and which kind. */
export function pendingRestart(): RestartKind | null {
  return pending?.kind ?? null;
}

/** Restart over running work: the owner's "Restart now". `shown` is the stamp
 *  (workStamp) of the work the owner was told it cuts off; over more than that
 *  it is refused, and so it is over an install. */
export function restartNow(shown: string): "restarting" | "none" | "installing" | "more" {
  if (!pending) return "none";
  if (isInstallingUpdate()) return "installing";
  if (isMoreThan(shown)) return "more";
  logger.info(`restarting now (${pending.kind}), asked for over ${describeRunningWork(runningWork()) || "no running work"}`);
  carryOut(pending);
  return "restarting";
}

/** Whether cancelPhoneRestart would take the waiting restart back: one the phone
 *  started, and nobody else waits for. */
export function canCancelPhoneRestart(): boolean {
  return pending?.phoneOnly === true;
}

/** Take the phone's waiting restart back. Whether it was. */
export function cancelPhoneRestart(): boolean {
  if (!pending?.phoneOnly) return false;
  clearTimeout(pending.timer);
  pending = null;
  return true;
}

/** Which restart was handed to the desktop app less than `withinMs` ago: this
 *  server is about to be stopped. */
export function restartUnderWay(withinMs: number): RestartKind | null {
  return handedOver && performance.now() - handedOver.at < withinMs ? handedOver.kind : null;
}

/** Test seam: drop a waiting restart without running it. */
export function _cancelPendingRestartForTest(): void {
  if (pending) clearTimeout(pending.timer);
  pending = null;
  handedOver = null;
}
