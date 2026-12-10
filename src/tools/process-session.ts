/**
 * Long-running process session registry + bookkeeping.
 *
 * The in-memory session map and the helpers that spawn, kill, garbage-collect,
 * and inspect sessions. The process_* tool definitions (process-tools-defs.ts)
 * are thin wrappers over these helpers — this module owns all the state.
 *
 * Sessions live in-memory only — a server restart wipes them. Completed
 * sessions are kept for ~5 minutes after exit so the agent can poll one
 * last time, then evicted. Stdout/stderr buffer is capped per session
 * to bound memory.
 */
import { execFileSync, type ChildProcess } from "node:child_process";
import { randomBytes } from "node:crypto";
import { dirname, basename, resolve, sep } from "node:path";
import { killProcessGroup, killProcessGroupSync } from "../process-tree-kill.js";
import { evaluateShellCommand, registerTrackedShellSessions } from "../security/layer/index.js";
import { getSandboxMode, getSandboxStatus } from "../sandbox/index.js";
import { spawnCagedSync } from "./caged-spawn.js";
import { linuxListeningPids, registerOwnedProcess, unregisterOwnedProcess } from "./owned-listeners.js";
import { workspaceRoot } from "../config.js";
import { resolveAgentPath } from "../workspace/paths.js";
import { secretEnvProgram, withheldOutputNote, type ResolvedSecretEnv, type SecretEnv } from "./shell-secret-env.js";
import { inboxWithheldOutput } from "../inbox/producers.js";

import { createLogger } from "../logger.js";
const logger = createLogger("tools.process");

export interface ProcessSession {
  sessionId: string;
  command: string;
  /** cwd/env the session was started with, so process_restart can reuse them. */
  cwdHint?: string;
  envHint?: Record<string, string>;
  /** The chat or agent run whose call started it (killSessionsStartedBy). */
  startedBy?: string;
  /** The secret_env it was started with: names only, never values — those
   *  live in the child's environment and are re-read from the vault on restart. */
  secretEnv?: SecretEnv;
  pid: number | null;
  child: ChildProcess | null;
  startedAt: number;
  /** Set on a command that ends by itself (a bash call moved to the
   *  background, adoptSession): when its timeout ends it. A program
   *  process_start runs (a dev server) has none, as it runs until stopped. */
  endsBy?: number;
  exitedAt: number | null;
  exitCode: number | null;
  /** The POSIX signal that terminated the process, when it exited via a signal
   *  rather than a normal code (Node reports code=null, signal="SIGKILL" etc.).
   *  Load-bearing for diagnosing "code null" dev-server deaths: SIGKILL means our
   *  own killProcessGroup did it; anything else (SIGTERM/SIGSEGV/…) is external. */
  exitSignal: NodeJS.Signals | null;
  /** Settles once the child exits or fails to spawn, after the exit fields are
   *  recorded — so a waiter reacts to the death itself instead of finding it on
   *  its next poll, which a blocking port probe can delay by seconds. */
  exited: Promise<void>;
  /** What the process printed, any secret_env value already replaced by
   *  `[secret NAME]`: every reader gets the scrubbed text, whoever it is. */
  readonly stdout: string;
  readonly stderr: string;
  truncated: boolean;
  /** Bytes read past the per-session cap. Reported in metadata so the
   *  model knows output is being clipped. */
  totalBytes: number;
}

export const SESSIONS = new Map<string, ProcessSession>();

/**
 * Every background program an agent started is ended with LAX. A session
 * outlives nothing it can still be reached from: after a restart no tool knows
 * it, and on 2026-11-29 a build worker's `npm run dev:all`, started minutes
 * before LAX was restarted, kept port 5173 and the next chunk's judge was
 * refused. The app server's own dev servers were already ended on exit
 * (dev-server.ts); this covers process_start's. Synchronous, as an exit
 * handler runs after the event loop has drained.
 */
export function endAllSessionsNow(): void {
  for (const s of SESSIONS.values()) {
    if (s.exitedAt !== null || !s.pid) continue;
    try { killProcessGroupSync(s.pid, s.child ?? undefined); } catch { /* exiting: what could not be ended is left */ }
  }
}
process.on("exit", endAllSessionsNow);
// A process_restart that names no command re-runs the tracked session's; the
// security layer vets that command and cwd through this lookup.
registerTrackedShellSessions((id) => {
  const s = SESSIONS.get(id);
  return s && { command: s.command, cwd: s.cwdHint };
});

/** The command a call will run: its own, or the tracked session's that a
 *  process_restart naming none re-runs. Empty when there is neither. */
export function spawnCommandOf(args: Record<string, unknown>): string {
  const own = typeof args.command === "string" ? args.command.trim() : "";
  if (own) return own;
  const id = typeof args.session_id === "string" ? args.session_id.trim() : "";
  return (id && SESSIONS.get(id)?.command) || "";
}
const MAX_BUFFER_BYTES = 1 * 1024 * 1024;   // per session
const COMPLETED_TTL_MS = 5 * 60_000;        // keep finished sessions 5 min
const MAX_SESSIONS = 32;                     // hard cap, evict oldest finished

export function gcSessions(): void {
  const now = Date.now();
  let finishedCount = 0;
  for (const s of SESSIONS.values()) if (s.exitedAt !== null) finishedCount++;

  // TTL eviction
  for (const [id, s] of SESSIONS) {
    if (s.exitedAt !== null && now - s.exitedAt > COMPLETED_TTL_MS) {
      SESSIONS.delete(id);
    }
  }

  // Hard cap — drop oldest finished if we're still over.
  if (SESSIONS.size > MAX_SESSIONS) {
    const finished = [...SESSIONS.values()]
      .filter(s => s.exitedAt !== null)
      .sort((a, b) => (a.exitedAt || 0) - (b.exitedAt || 0));
    while (SESSIONS.size > MAX_SESSIONS && finished.length > 0) {
      const victim = finished.shift();
      if (victim) SESSIONS.delete(victim.sessionId);
    }
  }
  void finishedCount; // suppress unused warning if logging is added later
}

function newSessionId(): string {
  return `px-${randomBytes(4).toString("hex")}`;
}

/**
 * Build a session, spawn the command in a detached process group (so a
 * later `process.kill(-pid)` tree-kills any grandchild like a node server),
 * and wire up stdout/stderr/exit capture. Shared by process_start and
 * process_restart so there's exactly one spawn path. Returns the live
 * session, or an error string if spawn threw synchronously. `secrets`, a
 * resolved secret_env, is laid over `env` for the spawn and nowhere else.
 */
export function startSession(
  command: string,
  cwd?: string,
  env?: Record<string, string>,
  callSessionId?: string,
  secrets?: { names: SecretEnv; resolved: ResolvedSecretEnv },
): { session: ProcessSession } | { error: string } {
  // Same command vetting bash gets: denylist + metachar/obfuscation scan.
  // process_start spawns through /bin/bash -c (or powershell -Command), so an
  // unvetted command here is identical RCE to an unvetted bash call. The
  // effective-confinement signal rides along for the same reason it does on
  // the canonical evaluateShellCommandAndPaths path: this session spawns
  // through the cage (spawnCagedSync) below, so under a confined backend the
  // structural string heuristics stand down (docker reports confined but is
  // refused just after — the rules-skip is moot on that branch).
  const verdict = evaluateShellCommand(
    command, undefined, undefined, undefined, undefined, getSandboxStatus().confined,
  );
  if (!verdict.allowed) {
    return { error: `blocked by shell policy: ${verdict.reason}` };
  }

  // Honor sandbox mode. process_* keeps a live ChildProcess handle for
  // polling/kill, which the synchronous docker exec path (execInSandbox)
  // can't provide — so rather than silently host-spawning and defeating the
  // sandbox, refuse and point the caller at bash (which has a real docker
  // path) or at disabling the sandbox.
  if (getSandboxMode() === "docker") {
    return {
      error:
        "Sandbox mode is docker — process_start cannot run a tracked background session inside the container. " +
        "Use bash for one-shot commands (it routes through the sandbox), or set LAX_SANDBOX=host / toggle Sandbox off in Settings to allow host background processes.",
    };
  }

  const sessionId = newSessionId();

  // An explicit caller cwd (build/dev flows) wins, resolved the way the file
  // tools and the security gate resolve a path, with the calling agent session the
  // gate used (a relative cwd anchors at the workspace or that session's work root,
  // never the server's own cwd); otherwise default to the workspace
  // rather than inheriting the server cwd — same anchor as bash and the file
  // tools, so a background command's relative paths resolve where the user's
  // files are. cwdHint reuses it so process_restart respawns there.
  const effectiveCwd = cwd ? resolveAgentPath(cwd, callSessionId) : workspaceRoot();

  let child: ChildProcess;
  try {
    // Synchronous because DevServerDeps.start types this sync. The caller's env
    // wins over the egress-proxy route: the cage is the wall, the proxy env is
    // only a default route, so a caller that sets HTTP_PROXY itself keeps it.
    // detached:true on non-Windows makes the child a process-group leader so
    // process_kill's `process.kill(-pid, "SIGKILL")` reaches grandchildren
    // (e.g. a node server holding a port). On Windows taskkill /T handles the
    // tree, and detached would risk a stray console. Pipes are unaffected.
    // The spawn refuses, retryably, while the Windows cage is still proving its
    // fence; this path cannot wait for it, so that refusal is the error returned.
    const spawnEnv = secrets ? { ...env, ...secrets.resolved.env } : env;
    child = spawnCagedSync(command, { cwd: effectiveCwd, env: spawnEnv, detached: process.platform !== "win32" });
    child.unref();
  } catch (e) {
    return { error: (e as Error).message };
  }

  let markExited!: () => void;
  // The raw buffers stay in this closure. The session hands out only the
  // scrubbed view, which also masks a value the stream has printed part of.
  // A command that works on a secret's value in its own text hands out no
  // output at all: the model reads the note, the user gets the output in
  // their inbox once the process exits (shell-secret-env.ts).
  const raw = { stdout: "", stderr: "" };
  const view = secrets ? secrets.resolved.scrubOpenEnded : (text: string) => text;
  const withheld = secrets?.resolved.withheld ?? null;
  const exitLabel = (): string => session.exitedAt === null ? "running" : `exit ${session.exitCode === null ? "?" : session.exitCode}`;
  const deliverWithheld = (): void => {
    if (!withheld || !secrets) return;
    inboxWithheldOutput({
      key: `withheld:${sessionId}`, program: secretEnvProgram(command), secrets: [...new Set(Object.values(secrets.names))],
      reason: withheld, exit: exitLabel(), output: view(raw.stdout) + (raw.stderr ? `\n[stderr]\n${view(raw.stderr)}` : ""),
    });
  };
  const session: ProcessSession = {
    sessionId,
    command,
    cwdHint: effectiveCwd,
    envHint: env,
    ...(callSessionId ? { startedBy: callSessionId } : {}),
    secretEnv: secrets?.names,
    pid: child.pid ?? null,
    child,
    startedAt: Date.now(),
    exitedAt: null,
    exitCode: null,
    exitSignal: null,
    exited: new Promise<void>((r) => { markExited = r; }),
    get stdout() { return withheld && secrets ? withheldOutputNote(withheld, secrets.names, exitLabel()) : view(raw.stdout); },
    get stderr() { return withheld ? "" : view(raw.stderr); },
    truncated: false,
    totalBytes: 0,
  };
  SESSIONS.set(sessionId, session);
  // A port this session (or a child it forks) listens on is reachable to the
  // agent's HTTP tools for as long as it runs — see owned-listeners.ts.
  registerOwnedProcess(child.pid);

  child.stdout?.setEncoding("utf-8");
  child.stderr?.setEncoding("utf-8");
  const capture = (stream: "stdout" | "stderr") => (chunk: string) => {
    session.totalBytes += chunk.length;
    if (raw[stream].length + chunk.length <= MAX_BUFFER_BYTES) {
      raw[stream] += chunk;
    } else {
      session.truncated = true;
      const room = MAX_BUFFER_BYTES - raw[stream].length;
      if (room > 0) raw[stream] += chunk.slice(0, room);
    }
  };
  child.stdout?.on("data", capture("stdout"));
  child.stderr?.on("data", capture("stderr"));
  child.on("error", (e) => {
    logger.warn(`session ${sessionId} spawn error: ${e.message}`);
    session.exitCode = -1;
    session.exitedAt = Date.now();
    raw.stderr += `\n[spawn error] ${e.message}`;
    unregisterOwnedProcess(child.pid);
    deliverWithheld();
    markExited();
  });
  child.on("exit", (code, signal) => {
    recordExit(session, child.pid, code, signal);
    deliverWithheld();
    markExited();
  });

  return { session };
}

/** A tracked session's process ended: its exit fields, and its port is no
 *  longer the agent's to reach. */
function recordExit(session: ProcessSession, pid: number | undefined, code: number | null, signal: NodeJS.Signals | null): void {
  session.exitCode = code;
  session.exitSignal = signal;
  session.exitedAt = Date.now();
  session.child = null;
  unregisterOwnedProcess(pid);
  // A signal death (code null) is the dev-server "code null" gremlin: log the
  // signal + age so a SIGKILL (our killProcessGroup) is distinguishable from an
  // external SIGTERM/SIGSEGV at the source, not just in the persisted failure.
  if (code === null && signal) {
    logger.warn(`session ${session.sessionId} killed by ${signal} after ${Date.now() - session.startedAt}ms: ${session.command.slice(0, 80)}`);
  }
}

/**
 * Track a command that is already running as a session, so process_status and
 * process_kill reach it: a bash call the user moved to the background to have
 * their message read (shell-handoff.ts). `output` is the run's own capture,
 * which keeps filling. The command keeps the deadline it had: past `killAt`
 * it is ended as its timeout would have ended it.
 */
export function adoptSession(
  child: ChildProcess,
  command: string,
  cwd: string,
  output: { readonly stdout: string; readonly stderr: string },
  startedAt: number,
  killAt: number,
): ProcessSession {
  let markExited!: () => void;
  const session: ProcessSession = {
    sessionId: newSessionId(),
    command,
    cwdHint: cwd,
    pid: child.pid ?? null,
    child,
    startedAt,
    endsBy: killAt,
    exitedAt: null,
    exitCode: null,
    exitSignal: null,
    exited: new Promise<void>((r) => { markExited = r; }),
    get stdout() { return output.stdout; },
    get stderr() { return output.stderr; },
    truncated: false,
    totalBytes: 0,
  };
  SESSIONS.set(session.sessionId, session);
  registerOwnedProcess(child.pid);
  child.unref();
  const deadline = setTimeout(() => killSession(session), Math.max(0, killAt - Date.now()));
  deadline.unref();
  child.on("exit", (code, signal) => {
    clearTimeout(deadline);
    recordExit(session, child.pid, code, signal);
    markExited();
  });
  return session;
}

/**
 * End every background program a run started and left running, and say how
 * many. A build worker's dev server or emulator is its own: left running after
 * the worker, it sat in the worker's folder for days and Windows would not
 * delete the folder (2026-11-26).
 */
export function killSessionsStartedBy(startedBy: string): number {
  return killSessionsWhere((s) => s.startedBy === startedBy);
}

/**
 * End every running background program `match` picks by who started it and
 * when, and say how many: the programs an approved caller's turns started,
 * when this machine stops serving it or it stops a task (mcp-serve/handed-on-work.ts).
 */
export function killSessionsWhere(match: (session: Pick<ProcessSession, "startedBy" | "startedAt">) => boolean): number {
  let ended = 0;
  for (const s of SESSIONS.values()) {
    if (s.exitedAt !== null || !match(s)) continue;
    killSession(s);
    ended++;
  }
  return ended;
}

/**
 * Tree-kill a running session. Mirrors processKillTool's logic: negative-pid
 * group kill on POSIX (works because startSession spawns detached), taskkill
 * /T on Windows. No-op if already exited.
 */
export function killSession(session: ProcessSession): void {
  if (session.exitedAt !== null) return;
  // Trace the caller: dev-server "code null" deaths are a SIGKILL from here, and
  // the stack tells us WHICH path (lazy-restart kill, idle sweep, shutdown, a
  // duplicate-start race) fired it — the missing datum in the persisted failure.
  const caller = (new Error().stack || "").split("\n").slice(2, 5).map((l) => l.trim()).join(" ← ");
  logger.info(`killSession ${session.sessionId} (age ${Date.now() - session.startedAt}ms) from: ${caller}`);
  const pid = session.child?.pid;
  if (pid) killProcessGroup(pid, session.child ?? undefined);
  else session.child?.kill("SIGKILL");
}

/**
 * killSession that has finished when it returns, for a caller about to start a
 * replacement on the same port. killSession's Windows tree-kill is a spawned
 * taskkill: the old tree is still dying, and still holding its port, when the
 * caller's next line runs.
 */
export function killSessionSync(session: ProcessSession): void {
  if (session.exitedAt !== null) return;
  logger.info(`killSessionSync ${session.sessionId} (age ${Date.now() - session.startedAt}ms)`);
  const pid = session.child?.pid;
  if (pid) killProcessGroupSync(pid, session.child ?? undefined);
  else session.child?.kill("SIGKILL");
}

/**
 * Find every PID currently listening on a TCP port, cross-platform and
 * self-contained (the voice-setup pidOnPort is Windows-only and lives in a
 * route module — coupling here would be wrong). Returns integer PIDs, or null
 * when the OS lookup itself failed (timed out, tool missing): "no answer" is
 * not "nothing listening", and a caller that kills or restarts on an empty
 * answer must not act on a missing one. Used by reclaimPort
 * (dev-server-readiness.ts) to free a port held by a stale/orphaned process
 * before starting fresh.
 */
export function pidsOnPort(port: number): number[] | null {
  if (!Number.isInteger(port) || port <= 0) return [];
  try {
    if (process.platform === "win32") {
      // netstat, not a PowerShell Get-NetTCPConnection probe: this call is
      // synchronous and blocks the event loop, and PowerShell startup costs
      // ~0.5s idle and up to the full timeout on a loaded machine.
      // The whole socket table comes back; a busy host can exceed the 1 MiB
      // default buffer, which would read as "nothing listening".
      const table = execFileSync("netstat.exe", ["-ano"], {
        encoding: "utf-8", timeout: 5000, windowsHide: true, maxBuffer: 32 * 1024 * 1024,
      });
      return parseNetstatListenerPids(table, port);
    }
    // Linux from /proc: a minimal container has no lsof (owned-listeners.ts).
    const fromProc = linuxListeningPids(port);
    if (fromProc !== null) return fromProc;
    const out = execFileSync("lsof", ["-ti", `tcp:${port}`, "-sTCP:LISTEN"], { encoding: "utf-8", timeout: 5000 });
    const pids = new Set<number>();
    for (const line of out.split(/\r?\n/)) {
      const n = Number(line.trim());
      if (Number.isInteger(n) && n > 0) pids.add(n);
    }
    return [...pids];
  } catch (e) {
    logger.warn(`port ${port} listener lookup failed; who holds it is unknown: ${(e as Error).message}`);
    return null;
  }
}

/** Is something listening on `port`? Null when the OS could not say. */
export function isPortBound(port: number): boolean | null {
  const pids = pidsOnPort(port);
  return pids === null ? null : pids.length > 0;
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

/**
 * Best-effort: which live sessions plausibly serve `absPath` (so a write/edit
 * can warn that the running process still serves the OLD code until restarted).
 * Conservative + side-effect free — only non-exited sessions, heuristic match:
 * the session's cwdHint is an ancestor of absPath, OR the command string
 * mentions the file's directory or basename. False negatives are fine (a missed
 * note); we avoid false positives by not matching on partial substrings.
 */
/** Commands still running that end by themselves (`endsBy`): work a restart
 *  would cut off. A dev server never ends, so it holds nothing up. */
export function commandsStillRunning(): number {
  let n = 0;
  for (const s of SESSIONS.values()) if (s.exitedAt === null && s.endsBy !== undefined) n++;
  return n;
}

export function runningSessionsForPath(absPath: string): { sessionId: string; command: string }[] {
  const target = resolve(absPath);
  const targetDir = dirname(target);
  const base = basename(target);
  const out: { sessionId: string; command: string }[] = [];
  for (const s of SESSIONS.values()) {
    if (s.exitedAt !== null) continue;
    let match = false;
    if (s.cwdHint) {
      const cwd = resolve(s.cwdHint);
      // Ancestor check: target is inside cwd (or equals it). Append sep so
      // "/srv/app" doesn't match "/srv/application".
      if (target === cwd || target.startsWith(cwd + sep)) match = true;
    }
    if (!match && (s.command.includes(targetDir) || s.command.includes(base))) match = true;
    if (match) out.push({ sessionId: s.sessionId, command: s.command });
  }
  return out;
}

export function tailLines(s: string, n: number): string {
  if (!s) return "";
  const lines = s.split("\n");
  if (lines.length <= n) return s;
  return lines.slice(-n).join("\n");
}

