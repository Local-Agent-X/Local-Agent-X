/**
 * Spin up a project's dev server and wait for the ready URL to answer
 * a 2xx-or-similar. Returns a cleanup function that kills the server
 * process tree.
 *
 * The start line is the agent's own (`.lax-launch.json`: `pnpm dev`,
 * `vite --port $PORT`), so it runs the way process_start runs one: vetted by
 * the shell policy, then through the platform shell in the shell cage, on the
 * scrubbed env, leading its own process group on POSIX so teardown reaches
 * the server npm starts.
 *
 * Readiness check: poll the URL every 500ms until a connection succeeds
 * (status doesn't matter — many dev servers serve 200 or 304 once ready,
 * SPA shells often 200 with empty body during boot; any TCP-level reply
 * counts as "alive"). Hard timeout: launch.readyTimeoutMs.
 */

import { endLeftoverProcessesIn } from "../../agency/worktree-leftovers.js";
import type { ChildProcess } from "node:child_process";
import { dirname, resolve } from "node:path";
import { composeGitArgs, execGit } from "../../git-safety.js";
import { killProcessGroup, killProcessGroupSync } from "../../process-tree-kill.js";
import { getSandboxStatus } from "../../sandbox/index.js";
import { evaluateShellCommand } from "../../security/layer/index.js";
import { spawnCaged } from "../../tools/caged-spawn.js";
import { registerOwnedProcess, unregisterOwnedProcess } from "../../tools/owned-listeners.js";
import { allocatePort } from "./port-alloc.js";
import type { ProjectLaunchSpec } from "./types.js";

/** How long a stop waits for the app to be gone before giving up. */
const STOP_WAIT_MS = 10_000;

export interface LaunchedApp {
  proc: ChildProcess;
  stop: () => Promise<void>;
  stdout: string[];
  stderr: string[];
  /** The url the server was actually pointed at (allocated port). Poll/score THIS. */
  url: string;
}

/**
 * @param workerIndex 0 (default) is the serial single-build path and is
 *   byte-identical to before: base port, no PORT injected, base url polled.
 *   A parallel worker N>0 gets a distinct port (base + N): the port is
 *   injected as `PORT` into the child env and the rewritten url is polled.
 */
/**
 * The judge could not start the app for a reason that is this machine's or the
 * judge's own, not the app's: the shell policy refused the start command,
 * something else already holds the app's address, the cage would not spawn it.
 * Thrown as its own type so the caller does not read it off the message: the
 * regex that did (`/sandbox|cage/`) also matched an app's own error output.
 */
export class LaunchRefused extends Error {}

/** The apps the judge started that are still running, by the pid it spawned. */
const runningApps = new Set<number>();
let exitHookSet = false;

/**
 * An app the judge started is ended with LAX. A worker's dev server is
 * (tools/dev-server.ts); the judge's was not, so LAX quitting mid-scoring left
 * the app, its Firebase emulators and the port the next judge run needed held
 * by nobody's process (Shop Helper, 2026-11-29). Synchronous: an exit handler
 * runs after the event loop has drained, where an async kill never starts.
 */
function stopAppsWhenLaxExits(): void {
  if (exitHookSet) return;
  exitHookSet = true;
  process.on("exit", stopRunningAppsNow);
}

/** What LAX's exit runs: every app the judge started and has not stopped, ended now. */
export function stopRunningAppsNow(): void {
  for (const pid of runningApps) killProcessGroupSync(pid);
}

export async function launchApp(
  projectDir: string, launch: ProjectLaunchSpec, signal?: AbortSignal, workerIndex = 0,
  deps: { endLeftovers: typeof endLeftoverProcessesIn } = { endLeftovers: endLeftoverProcessesIn },
): Promise<LaunchedApp> {
  const stdout: string[] = [];
  const stderr: string[] = [];

  // Which port does THIS worker own? Worker 0 → base port, url unchanged.
  const { port, url } = allocatePort(launch.readyUrl, workerIndex);

  const verdict = evaluateShellCommand(launch.start, undefined, undefined, undefined, undefined, getSandboxStatus().confined);
  if (!verdict.allowed) throw new LaunchRefused(`blocked by shell policy: ${verdict.reason}`);

  // BROWSER=none stops Vite/CRA from launching a tab. The launch file's own
  // settings (its test mode) come first, so they cannot undo either.
  const env: Record<string, string> = { ...launch.env, BROWSER: "none", FORCE_COLOR: "0" };
  // Only a parallel worker overrides the port, so worker 0's env stays
  // byte-identical (no PORT set → the project's own default or an inherited
  // PORT is untouched). PORT is the framework-agnostic lever: Next/CRA/Remix
  // and most Node dev servers honor it. LIMITATION: a dev server that ignores
  // PORT (e.g. Vite without `--port`/config) will NOT move — the project's
  // `.lax-launch.json` `start` command must honor $PORT (e.g. "vite --port
  // $PORT") for parallel scoring to be collision-free. Over-allocating a port
  // the server ignores is a documented gap, not a silent success.
  if (workerIndex > 0) env.PORT = String(port);

  // The judge scores only an app it started. A server already answering here
  // (one an agent left running) passed the ready poll in place of ours, which
  // had failed to bind; then it was stopped mid-suite and every scenario after
  // read "connection refused" against the app (label-check, 2026-11-24).
  // What an agent left running from this folder is ended first: a worker's
  // dev server on the app's port left Shop Helper's chunk 1 unjudged
  // (2026-11-27). Only this server's own leftovers are ended
  // (worktree-leftovers.ts); anything else still answering is refused.
  if (await ping(url)) {
    const swept = await deps.endLeftovers(projectDir);
    const freeBy = Date.now() + STOP_WAIT_MS;
    while (swept.ended.length > 0 && Date.now() < freeBy && await ping(url)) await new Promise((r) => setTimeout(r, 100));
    // A worktree's app shares its port with the project's own. What a run
    // that is gone left in the main folder held the port too: the judge app
    // of a scoring cut off by a restart refused chunk 7's judging (Shop
    // Helper, 2026-11-29). Only orphans there (server pid 0 matches no
    // process): an app this server runs from the main folder is in use.
    const home = await mainCheckoutOf(projectDir);
    if (home && resolve(home) !== resolve(projectDir) && await ping(url)) {
      const orphans = await deps.endLeftovers(home, 0);
      const freeAt = Date.now() + STOP_WAIT_MS;
      while (orphans.ended.length > 0 && Date.now() < freeAt && await ping(url)) await new Promise((r) => setTimeout(r, 100));
    }
    if (await ping(url)) {
      throw new LaunchRefused(`something is already answering at ${url}, so the judge would score it instead of the app it starts. Stop whatever is serving there, then score again.`);
    }
  }

  // spawnCaged rejects only when nothing could be started (the cage refused, its proof is pending).
  const proc = await spawnCaged(launch.start, { cwd: projectDir, env, detached: process.platform !== "win32", signal })
    .catch((e: Error) => { throw new LaunchRefused(`the start command could not be run on this machine: ${e.message}`); });
  // While it runs, the port the app listens on is admitted to the cage and to
  // the agent's HTTP tools, as a process_start dev server's is.
  registerOwnedProcess(proc.pid);
  if (proc.pid) runningApps.add(proc.pid);
  stopAppsWhenLaxExits();
  proc.on("exit", () => { unregisterOwnedProcess(proc.pid); if (proc.pid) runningApps.delete(proc.pid); });

  proc.stdout.on("data", c => { stdout.push(c.toString()); if (stdout.length > 200) stdout.shift(); });
  proc.stderr.on("data", c => { stderr.push(c.toString()); if (stderr.length > 200) stderr.shift(); });

  // Resolves once the app is gone: its process exited and its URL no longer
  // answers. The kill is asynchronous, and a stop that returned at once left
  // the server up for the next start on the same port, which then refused to
  // score a server it had not started (the engine's end-to-end test, 2026-11-25).
  const stop = async (): Promise<void> => {
    if (!proc.killed && proc.exitCode === null && proc.pid) {
      // The whole tree: npm wraps the real node dev server, which killing the
      // shell alone would orphan.
      const exited = new Promise<void>((resolve) => proc.once("exit", () => resolve()));
      killProcessGroup(proc.pid, proc);
      await Promise.race([exited, new Promise((r) => setTimeout(r, STOP_WAIT_MS))]);
    }
    const deadline = Date.now() + STOP_WAIT_MS;
    while (Date.now() < deadline && await ping(url)) await new Promise((r) => setTimeout(r, 100));
  };

  signal?.addEventListener("abort", () => { void stop(); });

  // Poll the ready URL until it answers or we time out.
  const deadline = Date.now() + launch.readyTimeoutMs;
  while (Date.now() < deadline) {
    if (signal?.aborted) { await stop(); throw new Error("app launch aborted"); }
    if (proc.exitCode !== null) {
      await stop();
      throw new Error(`dev server exited before ready (code=${proc.exitCode}): ${stderr.slice(-3).join("").slice(0, 500)}`);
    }
    if (await ping(url)) {
      return { proc, stop, stdout, stderr, url };
    }
    await new Promise(r => setTimeout(r, 500));
  }

  await stop();
  throw new Error(`dev server did not become ready at ${url} within ${launch.readyTimeoutMs}ms`);
}

/** The main checkout a worktree belongs to (the folder itself when it is one); null outside git. */
async function mainCheckoutOf(dir: string): Promise<string | null> {
  try {
    const common = (await execGit(composeGitArgs(["rev-parse", "--path-format=absolute", "--git-common-dir"]), { cwd: dir, timeout: 10_000 })).trim();
    return common ? dirname(common) : null;
  } catch {
    return null; // not a git folder: there is no main checkout to look in
  }
}

async function ping(url: string): Promise<boolean> {
  try {
    const ac = new AbortController();
    const timer = setTimeout(() => ac.abort(), 1500);
    const res = await fetch(url, { signal: ac.signal, redirect: "manual" });
    clearTimeout(timer);
    // Any HTTP response means the port is alive, even 3xx/4xx.
    return res.status > 0;
  } catch {
    return false;
  }
}
