/**
 * A worker whose model account refused the request: out of credits, or not
 * signed in. Nothing the build does can change that, and every other chunk
 * would fail the same way, so the build stops once and says what to fix.
 *
 * Shop Helper's Grok account ran out of credits mid-build (2026-11-27): the
 * failure read as "agent failed before producing a report", chunks 2 and 3
 * went through retries and were set aside, and the owner learned of it from
 * the halt history.
 */
import { normalizeRuntimeFailure } from "../../canonical-loop/public/runtime-failure.js";
import type { ChunkReviewOutcome } from "../chunk-review/index.js";

const ACCOUNT_FAILURES: ReadonlySet<string> = new Set(["billing", "auth"]);

/** Why the model account cannot run a worker, from the worker's error; null when the error is something else. */
export function modelAccountProblem(error: string | undefined): string | null {
  const text = (error ?? "").trim();
  if (!text) return null;
  const kind = normalizeRuntimeFailure("", text);
  if (!kind || !ACCOUNT_FAILURES.has(kind)) return null;
  const what = kind === "billing" ? "is out of credits or has no active plan" : "is not signed in, or its sign-in was refused";
  return `The model account this build runs on ${what}, so no worker can run. Fix the account, then Resume: the build goes on from where it stopped. What the provider said: ${text.replace(/\s+/g, " ").slice(0, 300)}`;
}

/** The outcome's model-account stop, in its own words; null when it has none. */
export function modelAccountStop(outcome: Pick<ChunkReviewOutcome, "findings">): string | null {
  return outcome.findings.find((f) => f.gate === "model-account")?.reasoning ?? null;
}

/**
 * A model provider that turned a worker away for now: rate-limited, overloaded,
 * or erroring on its side. That is nobody's fault in the build, and it passes:
 * 22 runs spent their fix rounds on 429s while parallel waves shared one
 * account (worker parity audit, 2026-12-13), each read as "failed before a
 * report". The harness waits and runs the worker again, and the round is not
 * spent; only a provider still busy after every wait stops the build, like an
 * account problem, for Resume to go on from.
 */
const BUSY_FAILURES: ReadonlySet<string> = new Set(["rate_limit", "overloaded", "server_error"]);
let busyWaitsMs: readonly number[] = [1, 2, 4, 8, 15, 15, 15, 15, 15, 15].map((m) => m * 60_000);

export function _setBusyModelWaitsForTests(waits: readonly number[] | null): void {
  busyWaitsMs = waits ?? [1, 2, 4, 8, 15, 15, 15, 15, 15, 15].map((m) => m * 60_000);
}

/** Whether a worker's error says its model provider is busy, from the error alone. */
export function modelBusy(error: string | undefined): boolean {
  const kind = normalizeRuntimeFailure("", (error ?? "").trim());
  return kind !== null && BUSY_FAILURES.has(kind);
}

/** A wait a stop (the owner's Pause, the server closing) ends at once. */
function waitOrStop(ms: number, signal?: AbortSignal): Promise<void> {
  return new Promise((resolve) => {
    if (signal?.aborted) return resolve();
    const timer = setTimeout(resolve, ms);
    signal?.addEventListener("abort", () => { clearTimeout(timer); resolve(); }, { once: true });
  });
}

interface WorkerRun { exitCode: number; error?: string; chunkReport?: unknown }

/** Run the worker, and again after each wait while the provider turns it away
 *  before it reported. `again` gets the run that was turned away, to go on
 *  from. Returns the last run, and why the build must stop when the provider
 *  was still busy after every wait. */
export async function runThroughBusyModel<T extends WorkerRun>(
  first: () => Promise<T>,
  again: (turnedAway: T, waitedMs: number) => Promise<T>,
  signal?: AbortSignal,
  onWait?: (ms: number, error: string) => void,
): Promise<{ run: T; stillBusy: string | null }> {
  let run = await first();
  const busy = (r: T) => r.exitCode !== 0 && r.chunkReport === undefined && !signal?.aborted && modelBusy(r.error);
  let waited = 0;
  for (const ms of busyWaitsMs) {
    if (!busy(run)) return { run, stillBusy: null };
    onWait?.(ms, run.error ?? "");
    await waitOrStop(ms, signal);
    if (signal?.aborted) return { run, stillBusy: null };
    waited += ms;
    run = await again(run, waited);
  }
  if (!busy(run)) return { run, stillBusy: null };
  return {
    run,
    stillBusy: `The model provider this build runs on kept turning the worker away for ${Math.round(waited / 60_000)} minutes ` +
      `(rate-limited or overloaded), so the build stopped; no fix round was spent on it. Resume goes on from where it stopped. ` +
      `What the provider said: ${(run.error ?? "").replace(/\s+/g, " ").slice(0, 300)}`,
  };
}
