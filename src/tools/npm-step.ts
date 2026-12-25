/**
 * Runs one npm/npx step of an app to completion: a scaffold install
 * (framework-scaffold-run.ts) or the production build (static-build-run.ts).
 * The caller says what the step is called, how long it may take and which tool
 * its progress belongs to; how it runs and what a failure reports are the same
 * for all of them.
 */
import { runCaged, type CagedRunOutcome } from "./caged-spawn.js";
import { cagedFailureNotice } from "./caged-failure-notice.js";
import { npmCommandArgv } from "./program-argv.js";

export interface NpmStepOptions {
  /** What a failure calls the step ("static build exited 1: ..."). */
  label: string;
  /** What its progress lines start with ("build: ..."). */
  progressLabel: string;
  timeoutMs: number;
  /** The tool whose card shows the progress. */
  toolName: string;
  signal?: AbortSignal;
  onEvent?: (e: { type: string; [k: string]: unknown }) => void;
}

/**
 * Resolves when `command` exits 0. Any other ending throws an error naming the
 * step and the command; one that ran carries the end of its stderr, and one
 * the deadline ended is marked `timedOut`.
 */
export async function runNpmStep(command: string, cwd: string, step: NpmStepOptions): Promise<void> {
  let seen = 0;
  let outcome: CagedRunOutcome;
  try {
    // npm runs every installed package's lifecycle scripts and honours a
    // .npmrc already sitting in the app dir, and a build executes the app's
    // agent-written vite config and plugins: it runs in the shell cage on the
    // scrubbed env, reaching the registry through the cage's egress proxy. A
    // POSIX group kill takes the processes it starts down with it.
    outcome = await runCaged(npmCommandArgv(command), {
      cwd,
      env: { NO_COLOR: "1" },
      detached: process.platform !== "win32",
      signal: step.signal,
      timeoutMs: step.timeoutMs,
      onOutput: ({ stdout }) => {
        const last = stdout.slice(seen).split(/\r?\n/).filter((l) => l.trim()).pop();
        seen = stdout.length;
        if (last) step.onEvent?.({ type: "tool_progress", toolName: step.toolName, message: `${step.progressLabel}: ${last.slice(0, 120)}` });
      },
    });
  } catch (e) {
    throw new Error(`${step.label} failed to start (${command}): ${(e as Error).message}`);
  }
  if (outcome.kind === "abort") throw new Error(`${step.label} was stopped: ${command}`);
  const stderr = outcome.stderr.trim();
  const tail = stderr ? `\n${stderr.slice(-800)}` : "";
  if (outcome.kind === "timeout") {
    throw Object.assign(new Error(`${step.label} timed out after ${Math.round(step.timeoutMs / 1000)}s: ${command}${tail}`), { timedOut: true });
  }
  if (outcome.code !== 0) throw new Error(`${step.label} exited ${outcome.code}: ${command}${tail}${cagedFailureNotice(outcome)}`);
}
