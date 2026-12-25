import { execFile, execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { join } from "node:path";

/** The OS's record of when `pid` started, or null when it can't be read (gone,
 *  denied, or the lookup timed out). The same text for the same process every
 *  time, different for a later process that reuses the pid. */
function queryProcessStart(pid: number): string | null {
  try {
    process.kill(pid, 0);
    const [file, args] = startTimeCommand(pid);
    return execFileSync(file, args, START_TIME_OPTIONS).trim() || null;
  } catch {
    return null;
  }
}

/** queryProcessStart without blocking the event loop. */
function queryProcessStartInBackground(pid: number): Promise<string | null> {
  return new Promise(resolve => {
    try {
      process.kill(pid, 0);
      const [file, args] = startTimeCommand(pid);
      execFile(file, args, START_TIME_OPTIONS, (err, out) => resolve(err ? null : out.trim() || null));
    } catch {
      resolve(null);
    }
  });
}

const START_TIME_OPTIONS = { encoding: "utf-8", timeout: 5_000, windowsHide: true } as const;

function startTimeCommand(pid: number): [file: string, args: string[]] {
  if (process.platform !== "win32") return ["ps", ["-o", "lstart=", "-p", String(pid)]];
  return ["powershell.exe", [
    "-NoProfile", "-NonInteractive", "-Command",
    `(Get-Process -Id ${pid} -ErrorAction Stop).StartTime.ToUniversalTime().Ticks`,
  ]];
}

// This process's own start, read once. Read in the background as the module
// loads, so the first caller rarely waits on the lookup (a synchronous one held
// the event loop ~0.6 s, longer under load); a caller before it lands reads it
// synchronously once.
let selfStart: string | undefined;
function readSelfStartInBackground(): void {
  void queryProcessStartInBackground(process.pid)
    .then(start => { if (selfStart === undefined) selfStart = start ?? fallbackSelfStart(); });
}
readSelfStartInBackground();

const FALLBACK_START = "fallback-";

/** This process's start by its own clock, for when the OS's record of it could
 *  not be read. Another process can never match it against that record. */
function fallbackSelfStart(): string {
  return `${FALLBACK_START}${Math.round(Date.now() - process.uptime() * 1000)}`;
}

function processStart(pid: number): string | null {
  if (pid !== process.pid) return queryProcessStart(pid);
  if (selfStart === undefined) selfStart = queryProcessStart(process.pid) ?? fallbackSelfStart();
  return selfStart;
}

export function currentProcessIncarnation(): string {
  return `${process.pid}:${processStart(process.pid)}`;
}

/**
 * Whether the process at `pid` is the one `incarnation` names: true when its
 * start time matches, false when the pid is gone or now belongs to a later
 * process (Windows reuses pids quickly), null when its start time can't be
 * read, or when the process could not read its own as it recorded itself (its
 * incarnation then holds its own clock's start, which the OS's never equals).
 * A caller that must never let two runs act at once treats null as
 * alive; a caller cleaning up after the dead may treat it as gone.
 */
export function processIncarnationMatches(pid: number, incarnation: string): boolean | null {
  try { process.kill(pid, 0); }
  catch (e) { if ((e as NodeJS.ErrnoException).code === "ESRCH") return false; }
  if (pid !== process.pid && incarnation.startsWith(`${pid}:${FALLBACK_START}`)) return null;
  const started = processStart(pid);
  if (started === null) return null;
  return incarnation === `${pid}:${started}`;
}

export function processIncarnationIsLive(pid: number, incarnation: string): boolean {
  return processIncarnationMatches(pid, incarnation) === true;
}

/**
 * Whether the process that wrote an owner record still runs: the one check
 * every lock and claim makes before taking over from a holder. With the
 * incarnation the record kept, a pid Windows has since given to another
 * process reads as gone, and one whose start time cannot be read reads as
 * alive, so two owners never act at once. Without one (a record written
 * before incarnations were kept), the pid alone answers.
 */
export function processAlive(pid: number, incarnation?: string): boolean {
  if (!Number.isSafeInteger(pid) || pid <= 0) return false;
  if (incarnation) return processIncarnationMatches(pid, incarnation) !== false;
  try { process.kill(pid, 0); return true; }
  catch (e) { return (e as NodeJS.ErrnoException).code === "EPERM"; }
}

// What was read of an owner's start time, by the incarnation it was compared
// with: whether they matched, and when the read began. A match holds while the
// pid exists; a mismatch is final; a start time that could not be read is asked
// for again after a while (the lookup may only have timed out).
const startReads = new Map<string, { same: boolean | null; at: number }>();
const startReadsUnderway = new Map<string, Promise<void>>();
const UNREADABLE_RETRY_MS = 60_000;

/** processIncarnationMatches from what has been read so far, never asking the
 *  OS for another process's start time; undefined when that has to be read. */
function matchAsRead(pid: number, incarnation: string, readSince: number): boolean | null | undefined {
  if (processGone(pid)) {
    startReads.delete(incarnation);
    return false;
  }
  if (pid === process.pid || incarnation.startsWith(`${pid}:${FALLBACK_START}`)) return processIncarnationMatches(pid, incarnation);
  const read = startReads.get(incarnation);
  if (!read || (read.same === true && read.at < readSince)
    || (read.same === null && Date.now() - read.at >= UNREADABLE_RETRY_MS)) return undefined;
  return read.same;
}

/**
 * Read, without blocking the event loop, what processAliveAsRead needs to judge
 * this owner. Spawns nothing when that is already known. `readSince` asks for a
 * match read no earlier than that: a pid can be reused between two looks, so a
 * caller with a new reason to doubt its owner (it went silent) has it read again.
 */
export function readProcessStart(pid: number, incarnation: string, readSince = 0): Promise<void> {
  if (matchAsRead(pid, incarnation, readSince) !== undefined) return Promise.resolve();
  const underway = startReadsUnderway.get(incarnation);
  if (underway) return underway;
  const at = Date.now();
  const reading = queryProcessStartInBackground(pid).then(start => {
    startReadsUnderway.delete(incarnation);
    startReads.set(incarnation, { same: start === null ? null : incarnation === `${pid}:${start}`, at });
  });
  startReadsUnderway.set(incarnation, reading);
  return reading;
}

/**
 * processAlive for a caller on the server's event loop that asks again and
 * again: it never blocks on the start-time lookup (0.6 s, up to 5 s on a busy
 * Windows machine). An owner whose start time has not been read yet reads as
 * alive, and the read is started for the next time it is asked.
 */
export function processAliveAsRead(pid: number, incarnation?: string, readSince = 0): boolean {
  if (!incarnation) return processAlive(pid);
  const match = matchAsRead(pid, incarnation, readSince);
  if (match === undefined) void readProcessStart(pid, incarnation, readSince);
  return match !== false;
}

/**
 * Whether no process has `pid` at all. The one proof of a dead owner that costs
 * nothing and cannot be wrong: a pid that still exists may be the owner or a
 * later process that reused it, and telling those apart reads the start time
 * (a process spawn on Windows), which is processAlive's question, not this one.
 */
export function processGone(pid: number): boolean {
  if (!Number.isSafeInteger(pid) || pid <= 0) return false;
  try { process.kill(pid, 0); return false; }
  catch (e) { return (e as NodeJS.ErrnoException).code === "ESRCH"; }
}

/**
 * Whether every owner record in a lock directory names a process that is gone:
 * the lock was left by a crash or a kill, and nothing is coming back for it, so
 * a taker need not wait out the age that covers a holder it cannot judge. False
 * for an empty directory, a record that does not parse (its writer may be
 * between creating the file and filling it) and any pid that still exists.
 */
export function lockOwnersGone(lockDir: string, tokens: readonly string[]): boolean {
  if (tokens.length === 0) return false;
  for (const token of tokens) {
    try {
      const owner = JSON.parse(readFileSync(join(lockDir, token), "utf-8")) as { pid?: unknown };
      if (typeof owner.pid !== "number" || !processGone(owner.pid)) return false;
    } catch { return false; }
  }
  return true;
}
