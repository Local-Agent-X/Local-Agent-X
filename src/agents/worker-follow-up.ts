/**
 * A follow-up to a worker that has finished.
 *
 * `agent_message` to a finished worker was refused ("spawn a fresh worker
 * with those findings"), so a follow-up started over from a brief and lost
 * everything the worker had read, tried and ruled out (worker parity audit,
 * gap 35). A Claude Code worker sent a message after it finished goes on in
 * the same conversation. So does one here: each worker kind keeps its
 * conversation when it ends (invoke.ts keepTranscript), and a message to it
 * starts a run of the same kind, in the same folder, from that conversation,
 * with the message as its next turn. A code worker whose branch was kept,
 * not merged, goes on from that branch; one whose work merged goes on from
 * the project as it is now, which holds its work.
 *
 * What a follow-up cannot have: the conversations of the last
 * MAX_KEPT_TRANSCRIPTS runs are kept (invoke.ts), so a worker older than
 * those is refused, and told why, as before.
 */
import { gitAsync } from "../agency/worktree-core.js";
import type { InvokeOpts, RunRef } from "./types.js";
import { takeRunTranscript } from "./invoke.js";
import type { WorkerKind } from "../tools/tool-kits.js";

interface FinishedWorker { kind: WorkerKind; opts: InvokeOpts }

/** The worker runs a follow-up can go on from, by run id. */
const workers = new Map<string, FinishedWorker>();
const MAX_REMEMBERED = 32;

/** Whether run `runId` is a worker a follow-up can go on with. */
export function isFollowableWorker(runId: string): boolean {
  return workers.has(runId);
}

export function rememberWorkerRun(runId: string, kind: WorkerKind, opts: InvokeOpts): void {
  const { priorMessages: _prior, continueBranch: _branch, delegation: _who, ...kept } = opts;
  workers.set(runId, { kind, opts: kept });
  while (workers.size > MAX_REMEMBERED) workers.delete(workers.keys().next().value!);
}

/** Whether a kept worker branch of this run is in the repo `workDir` names. */
async function keptBranch(runId: string, workDir: string | undefined): Promise<string | undefined> {
  if (!workDir) return undefined;
  const branch = `agent/${runId}`;
  const found = await gitAsync(["rev-parse", "--verify", "-q", `refs/heads/${branch}`], workDir).catch(() => "");
  return found ? branch : undefined;
}

export type WorkerFollowUp = { ref: RunRef } | { refused: string } | null;

/**
 * Go on with finished worker `runId`, `message` its next turn. Null for a run
 * that is not a worker kind's (an agent the user named keeps the old rule).
 */
export async function followUpFinishedWorker(
  runId: string,
  message: string,
  delegation: InvokeOpts["delegation"],
  start: (kind: WorkerKind, task: string, opts: InvokeOpts) => RunRef,
  refusal?: (kind: WorkerKind, opts: InvokeOpts) => string | null,
): Promise<WorkerFollowUp> {
  const worker = workers.get(runId);
  if (!worker) return null;
  // Asked before the conversation is taken: a run that may not start now (a
  // code worker, from a chat in plan mode) keeps it for when it may.
  const why = refusal?.(worker.kind, worker.opts);
  if (why) return { refused: why };
  const transcript = takeRunTranscript(runId);
  if (!transcript) {
    return { refused: `Run ${runId} has finished and its conversation is no longer kept, so a message would start it from nothing. Read what it found with agent_output, then agent_spawn a fresh worker with those findings in its brief.` };
  }
  workers.delete(runId);
  const branch = worker.kind === "code" ? await keptBranch(runId, worker.opts.workDir) : undefined;
  return {
    ref: start(worker.kind, message, {
      ...worker.opts,
      priorMessages: transcript,
      ...(branch ? { continueBranch: branch } : {}),
      ...(delegation ? { delegation } : {}),
    }),
  };
}

export function _resetFollowUpsForTest(): void {
  workers.clear();
}
