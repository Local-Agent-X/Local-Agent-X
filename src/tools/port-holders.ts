/**
 * Who is listening on a TCP port: the one lookup behind every "is this port
 * free / bound" question (the dev-server lifecycle, process_restart, the cage
 * notices). Cross-platform and self-contained (the voice-setup pidOnPort is
 * Windows-only and lives in a route module — coupling here would be wrong).
 *
 * Three forms, by what the caller can afford:
 *   - pidsOnPort: synchronous, for a caller that must act on the answer before
 *     its next line (reclaimPort frees a port, then a replacement spawns);
 *   - pidsOnPortAsync: the same lookup without holding the server's thread;
 *   - portBoundWithoutWaiting: the last answer, never a lookup on the thread,
 *     for the request hot path (every /apps request asks it).
 *
 * Every form answers null when the OS lookup itself failed (timed out, tool
 * missing): "no answer" is not "nothing listening", and a caller that kills or
 * restarts on an empty answer must not act on a missing one.
 */
import { execFile, execFileSync } from "node:child_process";
import { promisify } from "node:util";
import { linuxListeningPids } from "./owned-listeners.js";
import { createLogger } from "../logger.js";

const logger = createLogger("tools.process");
const execFileAsync = promisify(execFile);

// netstat, not a PowerShell Get-NetTCPConnection probe: PowerShell startup
// costs ~0.5s idle and up to the full timeout on a loaded machine. The whole
// socket table comes back; a busy host can exceed the 1 MiB default buffer,
// which would read as "nothing listening".
const NETSTAT_OPTS = { encoding: "utf-8" as const, timeout: 5000, windowsHide: true, maxBuffer: 32 * 1024 * 1024 };
const LSOF_OPTS = { encoding: "utf-8" as const, timeout: 5000 };
const lsofArgs = (port: number): string[] => ["-ti", `tcp:${port}`, "-sTCP:LISTEN"];

function lookupFailed(port: number, e: unknown): null {
  logger.warn(`port ${port} listener lookup failed; who holds it is unknown: ${(e as Error).message}`);
  return null;
}

/** Every pid listening on `port`, or null when the OS could not say. */
export function pidsOnPort(port: number): number[] | null {
  if (!Number.isInteger(port) || port <= 0) return [];
  try {
    if (process.platform === "win32") return parseNetstatListenerPids(execFileSync("netstat.exe", ["-ano"], NETSTAT_OPTS), port);
    // Linux from /proc: a minimal container has no lsof (owned-listeners.ts).
    const fromProc = linuxListeningPids(port);
    if (fromProc !== null) return fromProc;
    return parseLsofPids(execFileSync("lsof", lsofArgs(port), LSOF_OPTS));
  } catch (e) {
    return lookupFailed(port, e);
  }
}

/** pidsOnPort without holding the server's thread while the OS answers: on a
 *  loaded machine netstat took a second and more, and every poll of it froze
 *  every request for that long. */
export async function pidsOnPortAsync(port: number): Promise<number[] | null> {
  if (!Number.isInteger(port) || port <= 0) return [];
  try {
    if (process.platform === "win32") return parseNetstatListenerPids((await execFileAsync("netstat.exe", ["-ano"], NETSTAT_OPTS)).stdout, port);
    const fromProc = linuxListeningPids(port);
    if (fromProc !== null) return fromProc;
    return parseLsofPids((await execFileAsync("lsof", lsofArgs(port), LSOF_OPTS)).stdout);
  } catch (e) {
    return lookupFailed(port, e);
  }
}

/** Is something listening on `port`? Null when the OS could not say. */
export function isPortBound(port: number): boolean | null {
  const pids = pidsOnPort(port);
  return pids === null ? null : pids.length > 0;
}

// An answer younger than this is used as it is; an older one is still used,
// while a fresh lookup runs, until it is older than PORT_ANSWER_STALE_MS (the
// lookup's own 5 s timeout plus a margin, so one lookup always lands first).
const PORT_ANSWER_FRESH_MS = 1_000;
const PORT_ANSWER_STALE_MS = 8_000;
const answers = new Map<number, { at: number; bound: boolean | null }>();
const looking = new Map<number, Promise<void>>();

/**
 * isPortBound for the request hot path: never runs a lookup on the server's
 * thread. Returns the last answer for `port` and, when that is over a second
 * old, starts a lookup in the background for the next caller. Null when there
 * is no answer recent enough: the caller treats it as "unknown", never "free".
 */
export function portBoundWithoutWaiting(port: number): boolean | null {
  const last = answers.get(port);
  const age = last ? Date.now() - last.at : Infinity;
  if (age >= PORT_ANSWER_FRESH_MS) void portBoundRefresh(port);
  return last && age < PORT_ANSWER_STALE_MS ? last.bound : null;
}

/** Look `port` up now, in the background, and keep the answer for
 *  portBoundWithoutWaiting. Concurrent callers share one lookup; never rejects. */
export function portBoundRefresh(port: number): Promise<void> {
  let pending = looking.get(port);
  if (!pending) {
    const at = Date.now();
    pending = pidsOnPortAsync(port)
      .then((pids) => { answers.set(port, { at, bound: pids === null ? null : pids.length > 0 }); })
      .finally(() => { looking.delete(port); });
    looking.set(port, pending);
  }
  return pending;
}

/** Test seam: forget every kept answer. */
export function _resetPortAnswersForTest(): void {
  answers.clear();
  looking.clear();
}

function parseLsofPids(out: string): number[] {
  const pids = new Set<number>();
  for (const line of out.split(/\r?\n/)) {
    const n = Number(line.trim());
    if (Number.isInteger(n) && n > 0) pids.add(n);
  }
  return [...pids];
}

/**
 * PIDs listening on `port` in `netstat -ano` output. A TCP row is a listener
 * when its foreign address is the unspecified one; the State column is not
 * read because Windows localizes it (LISTENING, ABHÖREN, ...). The port is the
 * text after the local address's last ':', compared whole, so 5180 never
 * matches 51800 and a bracketed IPv6 address parses the same way.
 */
export function parseNetstatListenerPids(out: string, port: number): number[] {
  const pids = new Set<number>();
  for (const line of out.split(/\r?\n/)) {
    const cols = line.trim().split(/\s+/);
    if (cols[0] !== "TCP" || cols.length < 4) continue;
    const [, local, foreign] = cols;
    if (foreign !== "0.0.0.0:0" && foreign !== "[::]:0") continue;
    if (Number(local.slice(local.lastIndexOf(":") + 1)) !== port) continue;
    const pid = Number(cols[cols.length - 1]);
    if (Number.isInteger(pid) && pid > 0) pids.add(pid);
  }
  return [...pids];
}
