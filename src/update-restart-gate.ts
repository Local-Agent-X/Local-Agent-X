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
 * Running work is an op still queued or running (an op paused on an approval
 * holds nothing that a restart loses) and a command that ends by itself
 * (process-session.ts `endsBy`). A dev server runs until stopped, so it does
 * not hold a restart up.
 */
import { listActiveCanonicalOps, type ActiveCanonicalOp } from "./canonical-loop/index.js";
import { commandsStillRunning } from "./tools/process-session.js";
import { createLogger } from "./logger.js";

const logger = createLogger("update-restart-gate");

export interface RunningWork {
  /** Chat turns, builds and agents still queued or running. */
  tasks: number;
  /** Commands moved to the background that have not ended. */
  commands: number;
}

export interface RunningWorkSources {
  ops: () => Array<Pick<ActiveCanonicalOp, "opId" | "state">>;
  commands: () => number;
}

const LIVE_SOURCES: RunningWorkSources = { ops: listActiveCanonicalOps, commands: commandsStillRunning };
const WORKING = new Set(["queued", "running"]);

/** What a restart now would cut off. `exceptOpId` leaves out the asking op,
 *  for a count that tells the user about the OTHER work. */
export function runningWork(exceptOpId?: string, sources: RunningWorkSources = LIVE_SOURCES): RunningWork {
  const tasks = sources.ops().filter((op) => WORKING.has(op.state) && op.opId !== exceptOpId).length;
  return { tasks, commands: sources.commands() };
}

export function isIdle(work: RunningWork): boolean {
  return work.tasks === 0 && work.commands === 0;
}

/** "2 tasks and 1 command": the work a restart is waiting for, in words. */
export function describeRunningWork(work: RunningWork): string {
  const parts: string[] = [];
  if (work.tasks) parts.push(`${work.tasks} running task${work.tasks === 1 ? "" : "s"}`);
  if (work.commands) parts.push(`${work.commands} background command${work.commands === 1 ? "" : "s"}`);
  return parts.join(" and ");
}

/** A full relaunch also restarts the server, so it outranks a server restart. */
export type RestartKind = "server" | "app";

export interface RestartWhenIdleOptions {
  kind: RestartKind;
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

interface Pending { kind: RestartKind; restart: () => void; since: number; lastLog: number; timer: NodeJS.Timeout; joined: boolean }
let pending: Pending | null = null;
/** When the last restart was handed to the desktop app, and which kind. */
let handedOver: { kind: RestartKind; at: number } | null = null;

/** The waiting restart happens now. */
function carryOut(p: Pending): void {
  clearTimeout(p.timer);
  pending = null;
  handedOver = { kind: p.kind, at: Date.now() };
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
    pending.joined = true;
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
  pending = { kind: opts.kind, restart: opts.restart, since: now, lastLog: now, timer: setTimeout(check, opts.settleMs ?? RESTART_SETTLE_MS), joined: false };
  pending.timer.unref?.();
  return { joined: false };
}

/** Whether a restart is waiting, and which kind. */
export function pendingRestart(): RestartKind | null {
  return pending?.kind ?? null;
}

/** Restart over running work: the owner's "Restart now". False when none waits. */
export function restartNow(): boolean {
  if (!pending) return false;
  logger.info(`restarting now (${pending.kind}), asked for over ${describeRunningWork(runningWork()) || "no running work"}`);
  carryOut(pending);
  return true;
}

/** Whether cancelRestart would take the waiting restart back: not one that
 *  was asked for twice, since the other asker still waits for it. */
export function canCancelRestart(): boolean {
  return pending !== null && !pending.joined;
}

/** Take the waiting restart back. Whether it was. */
export function cancelRestart(): boolean {
  if (!pending || pending.joined) return false;
  clearTimeout(pending.timer);
  pending = null;
  return true;
}

/** Whether an app relaunch was handed to the desktop app less than `withinMs`
 *  ago: this server is about to be stopped. */
export function relaunchUnderWay(withinMs: number): boolean {
  return handedOver?.kind === "app" && Date.now() - handedOver.at < withinMs;
}

/** Test seam: drop a waiting restart without running it. */
export function _cancelPendingRestartForTest(): void {
  if (pending) clearTimeout(pending.timer);
  pending = null;
  handedOver = null;
}
