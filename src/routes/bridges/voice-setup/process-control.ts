import { spawn, execFile } from "node:child_process";
import { mkdirSync, openSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { promisify } from "node:util";
import { createLogger } from "../../../logger.js";
import { getLaxDir } from "../../../lax-data-dir.js";
import { IS_WIN } from "../../../voice/paths.js";
import { TIERS, startupBudgetMs, tierById, type VoiceTier } from "./tiers.js";
import { probeHealth } from "./detection.js";
import { running } from "./state.js";

const execFileAsync = promisify(execFile);

const logger = createLogger("routes.bridges.voice-setup");

/** Sidecar logs are state, so they live in the data dir (LAX_DATA_DIR honoured);
 *  the venvs they run from are install locations under ~/.lax (tiers.ts). */
function sidecarLogDir(): string {
  return join(getLaxDir(), "sidecars");
}

export function sidecarLogPath(tierId: string): string {
  return join(sidecarLogDir(), `${tierId}.log`);
}

/**
 * Last few lines of a sidecar's log — the crash reason, in other words. The
 * start API surfaces this to the UI so a sidecar that dies on boot explains
 * itself in the dialog instead of sending the user hunting through log files
 * for a traceback that was written the whole time.
 */
export function sidecarLogTail(tierId: string, maxLines = 12): string {
  try {
    const lines = readFileSync(sidecarLogPath(tierId), "utf8").split(/\r?\n/).filter(l => l.trim() !== "");
    return lines.slice(-maxLines).join("\n");
  } catch {
    return "";
  }
}

/**
 * Open (append) the sidecar's log file and return its fd. Used as the
 * stdio target for spawn so that:
 *   1. The child's stdout/stderr aren't piped through the parent (a piped
 *      stream keeps the parent process tethered, so a tsx hot-reload would
 *      kill the child along with the parent).
 *   2. Logs survive across LAX restarts — admin can `tail -f` the file
 *      to debug a sidecar without needing the LAX server log.
 */
function openSidecarLogFd(tierId: string): number {
  mkdirSync(sidecarLogDir(), { recursive: true });
  return openSync(sidecarLogPath(tierId), "a");
}

/**
 * The listener on a TCP port and its parent pid (Windows-only — uses
 * Get-NetTCPConnection). How Stop and a fresh start find an orphan sidecar
 * from a previous LAX run that isn't tracked in the running map, and what the
 * reaper keeps.
 *
 * Never run synchronously. The PowerShell spawn takes 0.6-0.9s, and run sync
 * it froze the whole server that long: once a minute from the reaper timer (a
 * phone voice reply playing through it lost 0.7s of audio and then got the
 * backlog in a burst, 2026-11-03), and at every start from killTier, where it
 * was one of the jobs behind the freeze that followed a launch (2026-12-25).
 */
async function portOwnerAsync(port: number): Promise<SidecarProc | null> {
  if (!IS_WIN) return null;
  try {
    const { stdout } = await execFileAsync("powershell", portOwnerArgs(port), { encoding: "utf-8", timeout: 5000, windowsHide: true });
    return parsePortOwner(stdout);
  } catch {
    return null;
  }
}

function portOwnerArgs(port: number): string[] {
  return [
    "-NoProfile", "-Command",
    `$p = (Get-NetTCPConnection -LocalPort ${port} -State Listen -ErrorAction SilentlyContinue | Select-Object -First 1 -ExpandProperty OwningProcess); ` +
    `if ($p) { "$p," + (Get-CimInstance Win32_Process -Filter "ProcessId=$p" -ErrorAction SilentlyContinue).ParentProcessId }`,
  ];
}

function parsePortOwner(out: string): SidecarProc | null {
  const [pid, ppid] = out.trim().split(",").map(Number);
  return Number.isInteger(pid) && pid > 0 ? { pid, ppid: Number.isInteger(ppid) ? ppid : 0 } : null;
}

async function killPid(pid: number): Promise<boolean> {
  try {
    if (IS_WIN) {
      await execFileAsync("taskkill", ["/F", "/T", "/PID", String(pid)], { timeout: 5000, windowsHide: true });
    } else {
      process.kill(pid, "SIGTERM");
    }
    return true;
  } catch {
    return false;
  }
}

/**
 * Find every process matching a tier's command signature, regardless of
 * whether it's still listening on its port. This is what catches a sidecar
 * that crashed its HTTP server but didn't exit (CUDA OOM / driver deadlock) —
 * the port lookup can't see it because it's no longer bound, but the python process
 * is still alive eating GPU. Matches on `tier.procMatch` (all substrings must
 * be present in the command line).
 */
export interface SidecarProc { pid: number; ppid: number; }

async function findSidecarPids(tier: VoiceTier): Promise<SidecarProc[]> {
  const markers = tier.procMatch;
  if (!markers || markers.length === 0) return [];
  if (IS_WIN) {
    const conds = markers
      .map(m => `$_.CommandLine.ToLower().Contains('${m.toLowerCase().replace(/'/g, "''")}')`)
      .join(" -and ");
    // pythonw.exe is what a sidecar runs under now (tiers.ts SIDECAR_PYTHON_EXE);
    // python.exe is what earlier builds started, still found after an update.
    const script =
      `Get-CimInstance Win32_Process -Filter "Name='python.exe' OR Name='pythonw.exe'" -ErrorAction SilentlyContinue | ` +
      `Where-Object { $_.CommandLine -and ${conds} } | ` +
      `ForEach-Object { "$($_.ProcessId),$($_.ParentProcessId)" }`;
    try {
      const { stdout } = await execFileAsync(
        "powershell.exe",
        ["-NoProfile", "-NonInteractive", "-Command", script],
        { timeout: 10_000, windowsHide: true },
      );
      return parseProcLines(stdout);
    } catch {
      return [];
    }
  }
  // Unix: pgrep -f the most specific marker, then keep only PIDs whose full
  // command line contains every marker.
  try {
    const { stdout } = await execFileAsync("pgrep", ["-f", markers[markers.length - 1]], { timeout: 5000 });
    const pids = stdout.split(/\s+/).filter(s => /^\d+$/.test(s)).map(s => parseInt(s, 10));
    const out: SidecarProc[] = [];
    for (const pid of pids) {
      try {
        const { stdout: info } = await execFileAsync("ps", ["-p", String(pid), "-o", "ppid=,command="], { timeout: 3000 });
        const m = info.trim().match(/^(\d+)\s+(.*)$/);
        if (m && markers.every(k => m[2].toLowerCase().includes(k.toLowerCase()))) out.push({ pid, ppid: parseInt(m[1], 10) });
      } catch { /* gone */ }
    }
    return out;
  } catch {
    return [];
  }
}

function parseProcLines(stdout: string): SidecarProc[] {
  const out: SidecarProc[] = [];
  for (const line of stdout.split(/\r?\n/)) {
    const m = line.trim().match(/^(\d+),(\d+)$/);
    if (m) out.push({ pid: parseInt(m[1], 10), ppid: parseInt(m[2], 10) });
  }
  return out;
}

/**
 * Expand a set of root pids to include their descendants WITHIN `procs`. The
 * venv launcher LAX tracks (`running` pid) spawns the real python worker as a
 * child; launcher and worker can match the same signature when the tier name
 * is in the script path, so a naive keep-the-tracked-pid kills the worker.
 * Keeping the tracked pid's subtree spares the worker the launcher owns.
 */
function withDescendants(procs: SidecarProc[], roots: Iterable<number>): Set<number> {
  const keep = new Set<number>();
  for (const r of roots) if (r) keep.add(r);
  let grew = true;
  while (grew) {
    grew = false;
    for (const p of procs) {
      if (!keep.has(p.pid) && keep.has(p.ppid)) { keep.add(p.pid); grew = true; }
    }
  }
  return keep;
}

/**
 * The pids the reaper spares for one tier: the process this LAX owns, the
 * port's listener, the listener's parent when that parent is one of the tier's
 * own processes, and their subtrees. The parent case is a Windows venv: the
 * venv's python.exe (the one carrying the tier's signature) is a launcher that
 * runs the base interpreter as a child, and that child, whose command line
 * lacks the venv path, holds the port. Sparing only the listener killed the
 * launcher, and the tree kill took the healthy worker with it on every LAX
 * restart.
 */
export function reaperKeepSet(procs: SidecarProc[], mine: number | null, owner: SidecarProc | null): Set<number> {
  const launcher = owner && procs.some((p) => p.pid === owner.ppid) ? owner.ppid : 0;
  return withDescendants(procs, [mine ?? 0, owner?.pid ?? 0, launcher]);
}

/**
 * Sweep every sidecar tier for orphan processes and kill them. Safe to run
 * on a timer: it never touches a sidecar THIS instance is tracking (the
 * `running` map — populated the instant we spawn, so a 90-120s cold-starting
 * sidecar is protected). For each tier it keeps either the process we own or
 * the single healthy one currently bound to the port (adopt-across-restart),
 * and tree-kills everything else. Returns the number reaped.
 */
export async function reapOrphanSidecars(): Promise<number> {
  let killed = 0;
  for (const tier of TIERS) {
    if (tier.kind === "native" || !tier.procMatch || tier.port <= 0) continue;
    const procs = await findSidecarPids(tier);
    if (procs.length === 0) continue;
    const mine = running.get(tier.id)?.pid ?? null;
    const owner = await portOwnerAsync(tier.port);
    const onPort = owner?.pid ?? null;
    const healthy = (await probeHealth(tier.healthUrl)).ok;
    // A responding /healthz means a working server is serving this port — the
    // reaper is for hung/orphan processes, not live ones. If we can't pin the
    // listener's pid (the port lookup is racy: a transient PowerShell failure returns
    // null) and we don't own it, skip the tier entirely rather than blind-kill
    // every matching pid — that blind kill was taking down healthy sidecars.
    if (healthy && !onPort && !mine) continue;
    const keep = reaperKeepSet(procs, mine, owner);
    for (const { pid } of procs) {
      if (keep.has(pid)) continue;
      if (await killPid(pid)) {
        killed++;
        logger.info(`[voice-setup] reaped orphan ${tier.id} pid=${pid} (port ${tier.port}, healthy=${healthy})`);
      }
    }
  }
  return killed;
}

/**
 * Outcome of a start attempt. The distinction matters to the user: "exited"
 * means the process is dead and retrying changes nothing until the cause in
 * `logTail` is fixed, while "timeout" means it's still alive and may just be
 * cold-starting. Collapsing both into `false` is what produced the
 * "didn't report healthy within 3 min — but pid ? is still running" dialog
 * for a sidecar that had already crashed 0.7s in.
 */
export type StartOutcome =
  | { ok: true; adopted?: boolean }
  | { ok: false; reason: "exited"; exitCode: number | null; logTail: string }
  | { ok: false; reason: "timeout"; pid: number | undefined; logTail: string };

/**
 * Start one tier's sidecar and block until /healthz reports OK, the process
 * exits, or the 3-min deadline passes.
 *
 * If a sidecar is already responding on the tier's port (left over from a
 * previous LAX run because we now spawn detached), adopt it — skip the spawn
 * and return ok. This prevents starting two sidecars on the same port and
 * makes the picker resilient to LAX hot-reloads.
 *
 * A start already under way for the tier is joined, not repeated: a second
 * start begins by killing the tier, so it would kill a sidecar that is still
 * cold-starting. Two starts at once happen once the paired phone can start the
 * voice system too (call-system.ts) while the desktop's Settings can.
 */
export function startTierAndWait(tier: VoiceTier): Promise<StartOutcome> {
  const pending = startsInFlight.get(tier.id);
  if (pending) return pending;
  const start = spawnTierAndWait(tier).finally(() => startsInFlight.delete(tier.id));
  startsInFlight.set(tier.id, start);
  void start.then((outcome) => {
    if (!outcome.ok) return;
    for (const listener of upListeners) {
      try { listener(tier.id); } catch (e) { logger.warn(`[voice-setup] sidecar-up listener failed: ${(e as Error).message}`); }
    }
  });
  return start;
}

const upListeners = new Set<(tierId: string) => void>();

/** Called with a tier's id each time its sidecar comes up, started or adopted:
 *  "keep voice ready" (src/voice/keep-ready.ts) loads Lite's listening model
 *  then, not at the first call. Returns the unsubscribe. */
export function onSidecarUp(listener: (tierId: string) => void): () => void {
  upListeners.add(listener);
  return () => { upListeners.delete(listener); };
}

const startsInFlight = new Map<string, Promise<StartOutcome>>();

async function spawnTierAndWait(tier: VoiceTier): Promise<StartOutcome> {
  // Adopt an existing healthy sidecar instead of double-spawning.
  const existing = await probeHealth(tier.healthUrl);
  if (existing.ok) {
    logger.info(`[voice-setup] ${tier.id}: already running on ${tier.port}, adopting`);
    return { ok: true, adopted: true };
  }
  // Awaited: whatever holds the port must be gone before the new one binds it.
  await killTier(tier.id);
  const cmd = tier.startCmd();
  logger.info(`[voice-setup] Starting ${tier.id}: ${cmd.command} ${cmd.args.join(" ")}`);
  // Detach + log-file stdio: the child must outlive a tsx hot-reload of the
  // parent, so we (a) inherit no pipes (would tether parent), (b) detached:true
  // so the child becomes its own process group, and (c) unref() so the parent
  // event loop doesn't wait on it during shutdown.
  const logFd = openSidecarLogFd(tier.id);
  const proc = spawn(cmd.command, cmd.args, {
    cwd: cmd.cwd,
    env: cmd.env,
    stdio: ["ignore", logFd, logFd],
    detached: true,
    windowsHide: true,
  });
  proc.unref();
  running.set(tier.id, proc);
  proc.on("exit", code => { logger.info(`[voice-setup] ${tier.id} exited (${code}) — see ${sidecarLogPath(tier.id)}`); if (running.get(tier.id) === proc) running.delete(tier.id); });
  // Cold-start is heavy: faster-whisper large-v3-turbo + Kokoro + Silero
  // VAD on first CUDA load can take 90-120s, VoxCPM over 3 min. Subsequent
  // starts after OS file cache is warm are <20s. Each tier sets its budget.
  const deadline = Date.now() + startupBudgetMs(tier);
  while (Date.now() < deadline) {
    // Death beats the deadline: report it immediately, with the traceback the
    // child just wrote to its log, rather than blaming a cold-start timeout.
    if (proc.exitCode !== null) {
      return { ok: false, reason: "exited", exitCode: proc.exitCode, logTail: sidecarLogTail(tier.id) };
    }
    const h = await probeHealth(tier.healthUrl);
    if (h.ok) return { ok: true };
    await new Promise(r => setTimeout(r, 1000));
  }
  return { ok: false, reason: "timeout", pid: proc.pid, logTail: sidecarLogTail(tier.id) };
}

/** Stop a tier: the tracked process at once, then whatever else holds its port. */
export async function killTier(tierId: string): Promise<void> {
  const proc = running.get(tierId);
  if (proc && proc.exitCode === null) {
    try { proc.kill(); } catch {}
  }
  running.delete(tierId);
  // Detached children from a previous LAX run aren't in the map. Find them
  // by port and kill so Stop is reliable across restarts.
  const tier = tierById(tierId);
  if (tier && tier.kind !== "native" && tier.port > 0) {
    const orphan = (await portOwnerAsync(tier.port))?.pid ?? null;
    // Not a replacement someone started while the lookup ran.
    if (orphan && orphan !== running.get(tierId)?.pid) {
      logger.info(`[voice-setup] killing orphan ${tierId} pid=${orphan} on port ${tier.port}`);
      await killPid(orphan);
    }
    // Also sweep by command signature: a sidecar that crashed its HTTP server
    // but didn't exit is no longer on the port, so the lookup above missed it.
    // Fire-and-forget (callers don't wait for those to die). Skip
    // whatever's in the running map at resolution time so a replacement that
    // startTierAndWait spawns right after this call isn't killed.
    if (tier.procMatch) {
      void findSidecarPids(tier).then(procs => {
        // Spare the tracked launcher AND its worker subtree (see withDescendants).
        const keep = withDescendants(procs, [running.get(tierId)?.pid ?? 0]);
        const victims = procs.map(p => p.pid).filter(pid => !keep.has(pid));
        if (victims.length) logger.info(`[voice-setup] killTier ${tierId} sweep: keep=[${[...keep].join(",")}] killing=[${victims.join(",")}]`);
        for (const pid of victims) void killPid(pid);
      }).catch(() => {});
    }
  }
}

// NOTE: deliberately no kill-children-on-parent-exit handler. Sidecars are
// detached so they survive a tsx hot-reload — if we killed them on parent
// exit, every src/ edit during dev would tear down the user's GPU sidecars
// (which take 30-90s to cold-start). Sidecars are stopped explicitly via the
// Stop button; orphans from a crash are reaped two ways: killTier's port +
// signature sweep when the user clicks Start/Stop, and reapOrphanSidecars()
// running at boot and on a 60s timer (wired in src/index.ts) so hung
// processes get cleaned automatically without any user action.
