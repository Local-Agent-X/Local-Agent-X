/**
 * Shared dev-server readiness: bind-probe, port reclaim, and startup-failure
 * capture.
 *
 * ONE implementation of "did the spawned dev server actually bind its port, or
 * did it crash?" used by BOTH entry points so they can't drift:
 *   - the agent-facing app_serve_* tools (dev-server-tools.ts), which block on
 *     it before claiming a backend is ready, and
 *   - the lazy restart in ensureDevServerRunning (dev-server.ts), which fires
 *     verifyDevServerStartup non-blocking to CAPTURE the failure (the
 *     idle-sweep-then-reopen path that previously logged "(re)started" and then
 *     silently 502'd, with the child's stderr lost to session eviction).
 *
 * Leaf module (imports only process-session, port-holders, process-tree-kill,
 * and logging plumbing) so both callers can import it without a cycle.
 */
import { mkdirSync, appendFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { SESSIONS, tailLines } from "./process-session.js";
import { pidsOnPort, pidsOnPortAsync } from "./port-holders.js";
import { sleep } from "../util/time.js";
import { processTable, type Proc } from "./owned-listeners.js";
import { killProcessGroupSync } from "../process-tree-kill.js";
import { getLaxDir } from "../lax-data-dir.js";
import { createLogger } from "../logger.js";

const logger = createLogger("tools.dev-server");

export type BackendOutcome =
  | { status: "listening" }
  | { status: "crashed"; code: number | null; signal: NodeJS.Signals | null; output: string }
  | { status: "timeout"; output: string };

const BACKEND_POLL_MS = 400;
/** After a crash, how long to wait for the child's stdio to close so the tail of
 *  its stderr is captured. Bounded because a grandchild that inherited the pipe
 *  can hold it open long after the shell itself died. */
const CRASH_DRAIN_MS = 300;

/** Is something bound to `port`? The default asks the OS without holding the
 *  server's thread: it is polled every BACKEND_POLL_MS while a server boots. */
export type BindProbe = (port: number) => Promise<boolean>;
const pidBindProbe: BindProbe = async (port) => ((await pidsOnPortAsync(port)) ?? []).length > 0;

/** Human descriptor for how a process died — a signal name when killed by one
 *  (the "code null" case), else the numeric exit code. One formatter so the
 *  tool messages and the persisted diagnostic can't drift. */
export function exitDescriptor(code: number | null, signal: NodeJS.Signals | null): string {
  return signal ? `killed by ${signal}` : `code ${code}`;
}

/** Tail of a session's captured output (stderr preferred), for a failure report. */
function sessionOutput(sessionId: string, lines = 20): string {
  const s = SESSIONS.get(sessionId);
  return s ? tailLines(s.stderr || s.stdout || "", lines).trim() : "";
}

/** Wait until the server binds its port, the process exits, or we time out — so
 *  no caller ever treats a dead/never-bound server as running. Both the crashed
 *  and timeout outcomes carry the child's captured output so the caller can
 *  surface (or persist) the actual cause. The exit is awaited as an event rather
 *  than checked between polls, so a crash is reported as soon as it is observed
 *  instead of after the next sleep and probe; once the child has exited, neither
 *  a probe nor the deadline can pre-empt the crash while its output drains. A
 *  probe that throws rejects the wait, as it did when the probe ran inline. */
export function waitForBackend(
  sessionId: string,
  port: number,
  timeoutMs: number,
  probe: BindProbe = pidBindProbe,
): Promise<BackendOutcome> {
  const s = SESSIONS.get(sessionId);
  // Taken now: the exit handler clears session.child, and node can emit 'close'
  // in the same tick as 'exit', before an exit callback could subscribe to it.
  const child = s?.child ?? null;
  return new Promise((resolve, reject) => {
    let settled = false;
    let stdioClosed = child === null;
    // Set once the child has exited; from then on only the crash may settle.
    let reportCrash: (() => void) | null = null;
    let pollTimer: ReturnType<typeof setTimeout> | undefined;
    let drainTimer: ReturnType<typeof setTimeout> | undefined;
    const finish = (): boolean => {
      if (settled) return false;
      settled = true;
      clearTimeout(pollTimer);
      clearTimeout(deadlineTimer);
      clearTimeout(drainTimer);
      child?.off("close", onClose);
      return true;
    };
    const settle = (outcome: BackendOutcome): void => {
      if (finish()) resolve(outcome);
    };
    const onClose = (): void => {
      stdioClosed = true;
      reportCrash?.();
    };
    child?.once("close", onClose);

    const deadlineTimer = setTimeout(() => settle({ status: "timeout", output: sessionOutput(sessionId) }), timeoutMs);
    const poll = (): void => {
      pollTimer = setTimeout(async () => {
        let bound: boolean;
        try {
          bound = await probe(port);
        } catch (e) {
          if (finish()) reject(e);
          return;
        }
        if (settled || reportCrash) return;
        if (bound) settle({ status: "listening" });
        else poll();
      }, BACKEND_POLL_MS);
    };
    poll();

    if (s) void s.exited.then(() => {
      if (settled) return;
      clearTimeout(pollTimer);
      clearTimeout(deadlineTimer);
      reportCrash = () => settle({
        status: "crashed", code: s.exitCode, signal: s.exitSignal,
        output: tailLines(s.stderr || s.stdout || "", 20).trim(),
      });
      if (stdioClosed) reportCrash();
      else drainTimer = setTimeout(reportCrash, CRASH_DRAIN_MS);
    });
  });
}

/**
 * Which of a port's holders a reclaim may kill. Never this process, never its
 * parent (the desktop app), and never a process that descends from this one
 * without passing through a process_start session — the browser, the voice
 * sidecar, an MCP server: LAX's own machinery, which holds ports the model
 * may well name. A tracked session's tree is the agent's own and stays
 * killable; so does anything the table cannot tie to us, which is the orphan
 * class the reclaim exists for. Pure, so the process table is a fixture.
 */
export function reclaimTargets(
  holders: readonly number[],
  procs: readonly Proc[],
  tracked: ReadonlySet<number>,
  self = process.pid,
  parent = process.ppid,
  othersStarted: ReadonlySet<number> = new Set(),
): number[] {
  const ppidOf = new Map(procs.map((p) => [p.pid, p.ppid]));
  // A process another chat or worker started: a port it holds is its own,
  // and a parallel worker that killed it took a working server out from
  // under its run. The asker is told the port is held and uses another, as a
  // Claude Code worker meeting a busy port does.
  const anothersRun = (pid: number): boolean => {
    const seen = new Set<number>();
    for (let cur: number | undefined = pid; cur !== undefined && cur > 0 && !seen.has(cur); cur = ppidOf.get(cur)) {
      if (othersStarted.has(cur)) return true;
      seen.add(cur);
    }
    return false;
  };
  const ownMachinery = (pid: number): boolean => {
    const seen = new Set<number>();
    for (let cur: number | undefined = pid; cur !== undefined && cur > 0 && !seen.has(cur); cur = ppidOf.get(cur)) {
      if (tracked.has(cur)) return false;
      if (cur === self) return true;
      seen.add(cur);
    }
    return false;
  };
  return holders.filter((pid) => pid !== self && pid !== parent && !ownMachinery(pid) && !anothersRun(pid));
}

/** Root pids of the live sessions a starter other than `caller` started. */
function sessionPidsStartedByOthers(caller: string | undefined): Set<number> {
  const out = new Set<number>();
  if (!caller) return out;
  for (const s of SESSIONS.values()) if (s.exitedAt === null && s.pid && s.startedBy && s.startedBy !== caller) out.add(s.pid);
  return out;
}

/** Root pids of the live process_start sessions. */
function trackedSessionPids(): Set<number> {
  const out = new Set<number>();
  for (const s of SESSIONS.values()) if (s.exitedAt === null && s.pid) out.add(s.pid);
  return out;
}

/**
 * Free a dev port held by processes this LAX server doesn't track — the orphan
 * class: a dev server that outlived the LAX process that spawned it (hard kill,
 * or an exit-time cleanup that couldn't run). Spawning a replacement without
 * reclaiming makes every `--strictPort` respawn die instantly against the
 * orphan while the port probe reads "listening" — one doomed spawn per request,
 * forever (the restart storm). Synchronous, so the caller can spawn immediately
 * after and the new child finds the port free. The ONE port reclaim: the
 * dev-server lifecycle and process_restart both come here, so the exclusions
 * in reclaimTargets hold for both. Returns the pids killed.
 */
export function reclaimPort(port: number, self = process.pid, parent = process.ppid, caller?: string): number[] {
  const holders = pidsOnPort(port) ?? [];
  if (holders.length === 0) return [];
  let procs: Proc[] = [];
  try {
    procs = processTable();
  } catch (e) {
    logger.warn(`[dev-server] process table unavailable while reclaiming port ${port}; only this process and its parent are spared: ${(e as Error).message}`);
  }
  const targets = reclaimTargets(holders, procs, trackedSessionPids(), self, parent, sessionPidsStartedByOthers(caller));
  for (const pid of targets) killProcessGroupSync(pid);
  return targets;
}

/** How long the lazy-restart verifier waits for a re-spawned dev server to bind.
 *  Matches the frontend serve timeout so a slow (but fine) cold `npm install`
 *  isn't falsely reported; a crash returns immediately regardless. */
const LAZY_RESTART_VERIFY_MS = 60_000;

/** A bound port doesn't prove OUR child bound it: a foreign process holding the
 *  port makes a doomed `--strictPort` respawn look "listening" for the ~1s it
 *  takes to die. After a listening verdict, re-check once past this delay:
 *  session dead by then means the verdict was the foreign process's port. */
const LISTENING_FLAP_RECHECK_MS = 3_000;

/** Where a failed lazy restart's diagnostic (the child's captured stderr) is
 *  persisted. Server-side only, NOT under workspace/apps/<id>/. */
function devServerLogPath(appId: string): string {
  return join(getLaxDir(), "logs", "dev-servers", `${appId}.log`);
}

/** Turn a non-listening readiness outcome into a human diagnostic. Pure, so the
 *  format is unit-testable without spawning a real process. */
export function formatStartupFailure(appId: string, sessionId: string, port: number, outcome: BackendOutcome): string {
  const head = `lazy restart of dev server "${appId}" (session ${sessionId}) FAILED`;
  const body =
    outcome.status === "crashed"
      ? `process exited (${exitDescriptor(outcome.code, outcome.signal)}) without binding port ${port}`
      : `process did NOT bind port ${port} within ${LAZY_RESTART_VERIFY_MS / 1000}s`;
  const out = outcome.status === "listening" ? "" : outcome.output;
  return `${head}: ${body}` + (out ? `\n--- output (tail) ---\n${out}` : "\n(no output captured)");
}

/** Diagnostic for the bound-then-died false positive. Pure (see above). */
export function formatBoundThenDied(
  appId: string, sessionId: string, port: number,
  death: { code: number | null; signal: NodeJS.Signals | null; output: string; portStillBound: boolean },
): string {
  const owner = death.portStillBound
    ? `port ${port} is STILL bound — a process this LAX server does not track owns it (an orphaned dev server from a previous run, or an unrelated app)`
    : `port ${port} is no longer bound`;
  return (
    `lazy restart of dev server "${appId}" (session ${sessionId}) looked listening but the session then exited ` +
    `(${exitDescriptor(death.code, death.signal)}); ${owner}.` +
    (death.output ? `\n--- output (tail) ---\n${death.output}` : "\n(no output captured)")
  );
}

/** Persist a startup-failure diagnostic to server.log (via the logger) AND to a
 *  per-app file, so the cause survives the in-memory session eviction that
 *  previously erased it. Best-effort — never throws into the caller. */
export function persistDevServerStartupFailure(appId: string, diagnostic: string): void {
  logger.warn(`[dev-server] ${diagnostic}`);
  try {
    const p = devServerLogPath(appId);
    mkdirSync(dirname(p), { recursive: true });
    appendFileSync(p, `\n===== ${new Date().toISOString()} =====\n${diagnostic}\n`);
  } catch { /* logging must never break the request path */ }
}

/** Real verifyStartup for the lazy-restart path: poll the re-spawned session;
 *  on a crash or never-bind, persist the diagnostic. A "listening" verdict is
 *  re-checked once after a beat so a foreign port holder can't mask the spawned
 *  child's death (see LISTENING_FLAP_RECHECK_MS). Non-blocking (the caller
 *  voids the promise) so the request that triggered the restart isn't stalled —
 *  this exists purely to CAPTURE why a restart didn't bind. */
export async function verifyDevServerStartup(appId: string, sessionId: string, port: number): Promise<void> {
  const outcome = await waitForBackend(sessionId, port, LAZY_RESTART_VERIFY_MS);
  if (outcome.status !== "listening") {
    persistDevServerStartupFailure(appId, formatStartupFailure(appId, sessionId, port, outcome));
    return;
  }
  await sleep(LISTENING_FLAP_RECHECK_MS);
  const s = SESSIONS.get(sessionId);
  if (s?.exitedAt) {
    persistDevServerStartupFailure(appId, formatBoundThenDied(appId, sessionId, port, {
      code: s.exitCode, signal: s.exitSignal,
      output: tailLines(s.stderr || s.stdout || "", 20).trim(),
      portStillBound: ((await pidsOnPortAsync(port)) ?? []).length > 0,
    }));
    return;
  }
  logger.info(`[dev-server] ${appId}: restart confirmed listening on port ${port}`);
}
