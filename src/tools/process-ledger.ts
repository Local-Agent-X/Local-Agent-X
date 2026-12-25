/**
 * A record on disk of the background commands the app ran and how each ended.
 *
 * Process sessions (process-session.ts) live in memory: a finished one is
 * forgotten five minutes after it ends, and all of them end with the app. So
 * a session id answered for only as long as memory held it. After a restart
 * process_status said `no such session … evicted ~5 minutes after exit`, a
 * guess at the cause that was wrong whenever the restart was the cause, and
 * the chat that had started a half-hour check had to work out from lock files
 * that it had died (2026-12-24).
 *
 * The ledger is the fact behind that answer. A session is written here when
 * it starts and again when it ends, with its last lines of output. One with no
 * ending that belongs to an earlier run of the app was cut off when that run
 * stopped, however it stopped: a quit, an update, a crash, a forced kill.
 * "Earlier" is checked, not assumed: each record names the app process that
 * held it, and a second app running over the same data dir is a run still
 * going, whose sessions are not cut off.
 *
 * How far such a session got is written while it runs, every
 * LEDGER_EVERY_MS: the time and its output so far. The app's own exit notes
 * the same, when it gets the chance, but it seldom does: on Windows a quit
 * ends the server outright and no handler of its runs.
 *
 * The store and its reading only. process-session.ts writes it as sessions
 * start and end, process-tools-defs.ts answers a status call from it, and
 * cut-off-commands.ts tells the chats that started the commands.
 */
import { randomBytes } from "node:crypto";
import { existsSync, mkdirSync, readFileSync } from "node:fs";
import { join } from "node:path";

import { getLaxDir } from "../lax-data-dir.js";
import { createLogger } from "../logger.js";
import { currentProcessIncarnation, processAlive } from "../persistence/process-incarnation.js";
import { atomicWriteFileSync } from "../util/json-store.js";

const logger = createLogger("tools.process-ledger");

export interface ProcessRecord {
  sessionId: string;
  /** The run of the app that held it. */
  run: string;
  /** That run's process and its start, to tell a run that is over from one
   *  still going beside this one (persistence/process-incarnation.ts). */
  appPid?: number;
  appIncarnation?: string;
  command: string;
  cwd?: string;
  /** The chat or agent run whose call started it. */
  startedBy?: string;
  /** A kept program (kept-processes.ts): the app starts it again itself. */
  kept?: boolean;
  startedAt: number;
  /** Set once it ended while its run of the app was alive. */
  exitedAt?: number;
  exitCode?: number | null;
  exitSignal?: string | null;
  /** Set by the app's own exit for a session still running then. */
  stoppedWithApp?: number;
  /** When it was last written here as still running. */
  lastSeenAt?: number;
  /** Its last lines of output, as of its end, the app's exit or `lastSeenAt`. */
  tail?: string;
  /** The chat that started it has been told it was cut off. */
  told?: boolean;
}

/** How a session that is no longer in memory ended. */
export interface PastSession {
  record: ProcessRecord;
  outcome: "exited" | "cut-off";
}

const RUN = randomBytes(6).toString("hex");
const MAX_RECORDS = 300;
const KEEP_MS = 7 * 24 * 60 * 60 * 1000;
export const LEDGER_TAIL_LINES = 60;
const TAIL_CHARS = 6_000;
export const LEDGER_EVERY_MS = 20_000;

let records: ProcessRecord[] | null = null;
/** The sessions running in this process, each with how to read its output now. */
const running = new Map<string, () => string>();
let progressTimer: ReturnType<typeof setInterval> | null = null;

function storePath(): string {
  return join(getLaxDir(), "process-sessions.json");
}

function isRecord(value: unknown): value is ProcessRecord {
  const r = value as Partial<ProcessRecord> | null;
  return !!r && typeof r === "object" && typeof r.sessionId === "string" && typeof r.run === "string"
    && typeof r.command === "string" && typeof r.startedAt === "number";
}

function load(): ProcessRecord[] {
  if (records) return records;
  records = [];
  try {
    if (existsSync(storePath())) {
      const raw: unknown = JSON.parse(readFileSync(storePath(), "utf-8"));
      if (Array.isArray(raw)) records = raw.filter(isRecord);
    }
  } catch (e) {
    logger.warn(`the record of background commands could not be read: ${(e as Error).message}`);
  }
  return records;
}

const endedRuns = new Set<string>();

/** Whether the run of the app that held a record is over. Its process being
 *  gone is the proof; one whose start cannot be read counts as still going,
 *  so a command is never called cut off on a guess. */
function runIsOver(record: ProcessRecord): boolean {
  if (record.run === RUN) return false;
  if (endedRuns.has(record.run)) return true;
  const over = record.appPid === undefined || !processAlive(record.appPid, record.appIncarnation);
  if (over) endedRuns.add(record.run);
  return over;
}

/** Still held by this run of the app: never pruned, whatever its age. */
const liveHere = (r: ProcessRecord): boolean => r.run === RUN && r.exitedAt === undefined && r.stoppedWithApp === undefined;

function save(): void {
  const all = load();
  const cutoff = Date.now() - KEEP_MS;
  const kept = all.filter((r) => liveHere(r) || r.startedAt >= cutoff);
  records = kept.length > MAX_RECORDS ? [...kept.filter(liveHere), ...kept.filter((r) => !liveHere(r)).slice(-MAX_RECORDS)] : kept;
  try {
    mkdirSync(getLaxDir(), { recursive: true });
    atomicWriteFileSync(storePath(), JSON.stringify(records) + "\n");
  } catch (e) {
    logger.warn(`the record of background commands could not be written: ${(e as Error).message}`);
  }
}

/** The last lines of what a session printed, as the ledger keeps them. */
export function ledgerTail(stdout: string, stderr: string): string {
  const text = (stdout + (stderr ? `\n[stderr]\n${stderr}` : "")).trimEnd();
  return text.split("\n").slice(-LEDGER_TAIL_LINES).join("\n").slice(-TAIL_CHARS);
}

/** When a cut-off session was last known to be running: the app's exit, or
 *  the last time it was written as running. Undefined when neither is on record. */
export function lastKnownRunning(record: ProcessRecord): number | undefined {
  return record.stoppedWithApp ?? record.lastSeenAt;
}

/** Write how far each running session has got. Stops itself once none runs. */
export function recordStillRunning(): void {
  const at = Date.now();
  for (const [sessionId, outputNow] of running) {
    const record = load().find((r) => r.sessionId === sessionId);
    if (!record || record.exitedAt !== undefined) { running.delete(sessionId); continue; }
    record.lastSeenAt = at;
    const tail = outputNow();
    if (tail) record.tail = tail;
  }
  if (running.size === 0) {
    if (progressTimer) clearInterval(progressTimer);
    progressTimer = null;
    return;
  }
  save();
}

/** A session started. `outputNow` reads its last lines at any later moment,
 *  for the progress written while it runs. */
export function recordStarted(
  session: { sessionId: string; command: string; cwd?: string; startedBy?: string; startedAt: number },
  outputNow?: () => string,
): void {
  load().push({
    sessionId: session.sessionId, run: RUN, appPid: process.pid, appIncarnation: currentProcessIncarnation(),
    command: session.command, startedAt: session.startedAt,
    ...(session.cwd ? { cwd: session.cwd } : {}), ...(session.startedBy ? { startedBy: session.startedBy } : {}),
  });
  save();
  if (!outputNow) return;
  running.set(session.sessionId, outputNow);
  if (!progressTimer) {
    progressTimer = setInterval(recordStillRunning, LEDGER_EVERY_MS);
    progressTimer.unref();
  }
}

/** A session is now a kept program: the app starts it again at each launch. */
export function recordKept(sessionId: string): void {
  const record = load().find((r) => r.sessionId === sessionId);
  if (!record || record.kept) return;
  record.kept = true;
  save();
}

/** A session ended while the app ran. */
export function recordExited(sessionId: string, end: { exitedAt: number; exitCode: number | null; exitSignal: string | null; tail: string }): void {
  running.delete(sessionId);
  const record = load().find((r) => r.sessionId === sessionId);
  if (!record) return;
  Object.assign(record, { exitedAt: end.exitedAt, exitCode: end.exitCode, exitSignal: end.exitSignal, ...(end.tail ? { tail: end.tail } : {}) });
  save();
}

/** The app is exiting and ending these sessions. One write, and synchronous:
 *  it runs in the exit handler, after the event loop has drained. */
export function recordStoppedWithApp(running: readonly { sessionId: string; tail: string; kept: boolean }[]): void {
  if (running.length === 0) return;
  const at = Date.now();
  for (const session of running) {
    const record = load().find((r) => r.sessionId === session.sessionId);
    if (!record || record.exitedAt !== undefined) continue;
    Object.assign(record, { stoppedWithApp: at, ...(session.tail ? { tail: session.tail } : {}), ...(session.kept ? { kept: true } : {}) });
  }
  save();
}

/** What became of a session this run no longer holds in memory, or null when
 *  there is no record of one by that id (or it is still running here). */
export function pastSession(sessionId: string): PastSession | null {
  const record = load().find((r) => r.sessionId === sessionId);
  if (!record) return null;
  if (record.exitedAt !== undefined) return { record, outcome: "exited" };
  if (record.stoppedWithApp !== undefined || runIsOver(record)) return { record, outcome: "cut-off" };
  return null;
}

/**
 * The commands earlier runs of the app were cut off from, that a chat started
 * and has not been told about. Each is returned once: it is marked told here.
 * A kept program is left out, as the app starts it again itself.
 */
export function takeCutOffToTell(): ProcessRecord[] {
  const untold = load().filter((r) => r.exitedAt === undefined && r.startedBy && !r.kept && !r.told && runIsOver(r));
  if (untold.length === 0) return [];
  for (const r of untold) r.told = true;
  save();
  return untold;
}
