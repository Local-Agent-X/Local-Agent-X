/**
 * A worker (agent_spawn) the app was running when it stopped or crashed.
 *
 * On the next start the canonical loop resumes the worker's op from its saved
 * conversation, in its own worktree, on its own model, so it keeps working.
 * What died with the old process is the driver that would have merged its
 * work and told the chat that started it (server/handler-events.ts). Before
 * this, a resumed worker finished into nothing: its files sat in a quarantined
 * worktree, unmerged, and nobody heard (2026-12-13).
 *
 * This supplies that ending. When the resumed op ends, however it ends, its
 * files are committed onto its branch, which is kept, and the chat that
 * started it hears where the work is and how a new worker carries it on:
 * agent_spawn with continue_branch, whose finish goes through the usual merge
 * checks. Nothing merges here. The merge gate's review sends its findings back
 * to a live worker, and there is none.
 */
import { readOpMessages } from "../canonical-loop/index.js";
import { createLogger } from "../logger.js";
import { OP_TYPE } from "../ops/op-types.js";
import { opCameFromPhone } from "../ops/op-starter.js";
import type { Op } from "../ops/types.js";
import { notePhoneTookPart } from "../session/turn-starter.js";
import { pushCompletionToParent } from "./handler-completion.js";
import { pendingRecoveredWorktrees } from "./worktree-core.js";
import { claimRecoveredWorktree } from "./worktree-recovery.js";
import { cleanupWorktree } from "./worktree-lifecycle.js";

const logger = createLogger("agency.interrupted-workers");

/** What boot knows about a recovered worker op: its id, and the sessions its
 *  runtime descriptor names. */
export interface InterruptedWorker {
  opId: string;
  /** The worker's own session, `agent-<agentId>` for a chat's worker. */
  sessionId: string;
  /** The chat that started it. */
  parentSessionId: string;
  /** The task it was given, for the chat's notice. */
  task?: string;
}

/** The worker a recovered op is, or null: only a chat's agent_spawn worker,
 *  whose runtime names the chat that started it. */
export function interruptedWorkerOf(op: Op): InterruptedWorker | null {
  if (op.type !== OP_TYPE.agentSpawn) return null;
  const d = op.runtimeDescriptor;
  if (d?.kind !== "delegated-op" || d.adapter !== "provider-exact" || !d.sessionId || !d.parentSessionId) return null;
  return { opId: op.id, sessionId: d.sessionId, parentSessionId: d.parentSessionId, task: op.task };
}

export interface InterruptedWorkerDeps {
  /** Calls back once with the op's terminal state; returns an unsubscribe. */
  onEnd(opId: string, ended: (state: string) => void): () => void;
}

/** The worker's agent id, read from its session: only a worker started as
 *  `agent-<id>` has a worktree and branch of that name. */
export function interruptedAgentId(sessionId: string): string | null {
  const m = /^agent-(field-agent-[\w-]+)$/.exec(sessionId);
  return m ? m[1] : null;
}

/** Wait for each resumed worker to end, then keep its work and tell its chat. */
export function followInterruptedWorkers(workers: readonly InterruptedWorker[], deps: InterruptedWorkerDeps): void {
  for (const worker of workers) {
    // Whose message a chat last answered died with the process too. The turn its
    // worker's end starts is for the person who sent the worker off from the phone.
    if (opCameFromPhone(worker.opId)) notePhoneTookPart(worker.parentSessionId);
    const agentId = interruptedAgentId(worker.sessionId);
    if (!agentId) continue;
    logger.info(`[interrupted] ${agentId} was running when the app stopped; it resumed, and its work is kept when it ends`);
    let done = false;
    let stop: (() => void) | undefined;
    stop = deps.onEnd(worker.opId, (state) => {
      if (done) return;
      done = true;
      stop?.();
      void finishInterruptedWorker(worker, agentId, state).catch((e: Error) => logger.warn(`[interrupted] ${agentId}: keeping its work failed: ${e.message}`));
    });
    if (done) stop();
  }
}

/** The resumed worker ended: its files go onto its branch, and its chat hears. */
export async function finishInterruptedWorker(worker: InterruptedWorker, agentId: string, state: string): Promise<void> {
  const kept = await keepWorktreeWork(agentId);
  const branch = `agent/${agentId}`;
  const how = state === "succeeded" ? "finished" : `ended (${state})`;
  const where = kept
    ? `Its work is committed on branch ${branch}, not merged.`
    : `Its work, if it changed anything, is on branch ${branch} or in its worktree, not merged.`;
  const note = `[This worker was interrupted when Local Agent X stopped, resumed on its own after the restart and ${how}. ${where} To check it and merge it, agent_spawn a code worker with continue_branch "${branch}" and the same work_dir: its finish runs the usual merge checks.]`;
  // Its own report too: the chat heard only the note above, and what the
  // worker found was lost (worker parity audit, gap 31).
  const report = workerReport(worker.opId);
  const result = report ? `${note}\n\nIts report:\n${report}` : note;
  pushCompletionToParent(
    { id: agentId, name: worker.task ? `Worker: ${worker.task.slice(0, 60)}` : agentId, parentSessionId: worker.parentSessionId, runSessionId: worker.sessionId },
    state === "succeeded" ? "succeeded" : "failed",
    result,
  );
}

/** The report a run ended on: its last answer, as long as a report may be. */
const REPORT_LIMIT = 8_000;
export function workerReport(opId: string): string {
  let rows: ReturnType<typeof readOpMessages>;
  try { rows = readOpMessages(opId); } catch { return ""; }
  for (let i = rows.length - 1; i >= 0; i--) {
    const row = rows[i]!;
    const text = row.role === "assistant" ? (row.content as { text?: unknown } | null)?.text : undefined;
    if (typeof text === "string" && text.trim()) return text.trim().slice(0, REPORT_LIMIT);
  }
  return "";
}

/** Commit what the worker left in its worktree onto its branch and remove the
 *  folder, branch kept. False when there was no worktree of its to take. */
async function keepWorktreeWork(agentId: string): Promise<boolean> {
  const entry = pendingRecoveredWorktrees.get(agentId);
  if (!entry) return false;
  const claimed = claimRecoveredWorktree({
    name: agentId, branch: entry.branch, runId: entry.runId ?? agentId, repoRoot: entry.repoRoot, baseBranch: entry.baseBranch,
  });
  if (!claimed) return false;
  await cleanupWorktree(agentId);
  return true;
}
