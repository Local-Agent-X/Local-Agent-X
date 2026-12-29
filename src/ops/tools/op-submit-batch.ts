/**
 * op_submit_batch — the fan-out launcher.
 *
 * Takes a list of DISTINCT tasks, runs each as its own parallel op with a
 * bounded worker pool (default concurrency 4 — the locked "start fan-out at 4"
 * policy; clamped to [1,12], where 12 is the global scheduler ceiling), blocks
 * until ALL of them finish, and returns one AGGREGATED result: per-task
 * {task, status, finalSummary, filesChanged, error?} plus an n-completed /
 * n-partial / n-failed / n-total roll-up. `partial` (a task that stopped at
 * an iteration checkpoint — canonical-loop/checkpoint-stop.ts) is counted on
 * its own: it is neither done nor failed, and its finalSummary is the PARTIAL
 * line the caller must relay.
 *
 * Each task reuses the SAME lower-level primitives the sync single-op path
 * (op-submit.ts) uses — buildOpFromArgs → registerAdapterForOp → canonicalLoopEntry
 * → awaitCanonicalOp — called DIRECTLY. This deliberately bypasses
 * op_submit_async's near-dup / live-peer dedup, which would wrongly reject
 * intentional parallel tasks. Every worker's op nests under the same chat-turn
 * parent because buildOpFromArgs stamps parentOpId from the calling session's
 * host op (chunk C1) — we never override that.
 */

import { filesChangedList } from "../files-changed-list.js";
import type { ToolDefinition } from "../../types.js";
import {
  awaitCanonicalOp,
  admitDependencyBatch,
  canonicalLoopEntry,
  validateDependencyBatch,
} from "../../canonical-loop/index.js";
import type { Op } from "../types.js";
import { resourceLocksForProvider } from "../provider-matrix.js";
import { trackOpForSession } from "../session-bridge.js";
import { waitUnlessSentNow } from "../../tool-execution/cut-short.js";
import { asyncSessionStarted } from "../../tools/result-helpers.js";
import { operationIdOf, sessionIdOf, withoutInternalArgs } from "../../tool-execution/internal-args.js";
import {
  buildOpFromArgs,
  configureDelegatedRuntime,
  delegatedOwnerSessionId,
  submitParameters,
} from "./shared.js";

const DEFAULT_CONCURRENCY = 4;
const MAX_CONCURRENCY = 12; // global scheduler ceiling (canonical-loop C2)
const PER_OP_TIMEOUT_MS = 30 * 60 * 1000;

interface BatchTaskResult {
  task: string;
  opId: string | null;
  status: string; // "completed" | "partial" | "failed" | "cancelled" | "needs-input" | "paused" | "timeout" | "invalid"
  finalSummary: string;
  filesChanged: string[];
  error?: string;
  wallMs?: number;
}

function hasDependencyMetadata(task: Record<string, unknown>): boolean {
  return Object.hasOwn(task, "task_key") || Object.hasOwn(task, "depends_on");
}

// A task is an object the model wrote, so it loses its `_` keys before it
// becomes submit args, and the trusted session goes on after: a task cannot
// file its op under another conversation's session.
function taskArgs(rawTask: Record<string, unknown>, sessionId: string, operationId?: string): Record<string, unknown> {
  return {
    ...withoutInternalArgs(rawTask),
    ...(sessionId ? { _sessionId: sessionId } : {}),
    ...(operationId ? { _operationId: operationId } : {}),
  };
}

async function runDependencyBatch(
  tasks: Record<string, unknown>[],
  sessionId: string,
  concurrency: number,
  operationId: string | undefined,
  started: string[],
): Promise<BatchTaskResult[]> {
  const keys = new Map<string, Op>();
  const ops: Op[] = [];
  for (const rawTask of tasks) {
    const op = await buildOpFromArgs(taskArgs(rawTask, sessionId, operationId));
    const rawKey = rawTask.task_key;
    if (rawKey !== undefined) {
      const key = typeof rawKey === "string" ? rawKey.trim() : "";
      if (!key) throw new Error("batch task_key must be a non-empty string");
      if (keys.has(key)) throw new Error(`duplicate batch task_key: ${key}`);
      keys.set(key, op);
    }
    ops.push(op);
  }

  for (let index = 0; index < ops.length; index++) {
    const rawDependencies = tasks[index].depends_on;
    if (rawDependencies === undefined) continue;
    if (!Array.isArray(rawDependencies)) throw new Error("batch depends_on must be an array");
    ops[index].dependsOn = rawDependencies.map((value) => {
      const reference = typeof value === "string" ? value.trim() : "";
      if (!reference) throw new Error("batch depends_on contains an empty reference");
      return keys.get(reference)?.id ?? reference;
    });
  }
  validateDependencyBatch(ops);

  const batchLockPrefix = `batch:${ops[0].id}`;
  for (let index = 0; index < ops.length; index++) {
    const providerLocks = resourceLocksForProvider(ops[index].contextPack.routing.preferredProvider);
    ops[index].resourceLocks = Array.from(new Set([
      ...(ops[index].resourceLocks ?? []),
      ...providerLocks,
      `${batchLockPrefix}:slot:${index % concurrency}`,
    ]));
  }

  for (const op of ops) {
    await configureDelegatedRuntime(op, sessionId);
  }

  const localIds = new Set(ops.map((op) => op.id));
  const remaining = new Set(ops.map((op) => op.id));
  const ordered: Op[] = [];
  while (remaining.size > 0) {
    const ready = ops.filter((op) => remaining.has(op.id)
      && (op.dependsOn ?? []).every((id) => !localIds.has(id) || !remaining.has(id)));
    if (ready.length === 0) throw new Error("batch dependency graph contains a cycle");
    for (const op of ready) {
      remaining.delete(op.id);
      ordered.push(op);
    }
  }

  const startedAt = new Map<string, number>();
  const ownerSessionIds = ordered.map(op => delegatedOwnerSessionId(op.id, sessionId));
  const admissionStartedAt = Date.now();
  admitDependencyBatch(ordered, ownerSessionIds);
  for (const op of ordered) {
    startedAt.set(op.id, admissionStartedAt);
    started.push(op.id);
    if (sessionId) trackOpForSession(op.id, sessionId, op.task);
  }

  return Promise.all(ops.map(async (op): Promise<BatchTaskResult> => {
    const result = await awaitCanonicalOp(op.id, PER_OP_TIMEOUT_MS);
    const wallMs = Date.now() - (startedAt.get(op.id) ?? Date.now());
    if (!result) {
      return { task: op.task, opId: op.id, status: "timeout", finalSummary: `op ${op.id} did not complete within 30 min`, filesChanged: [], error: "timed out", wallMs };
    }
    return {
      task: op.task,
      opId: op.id,
      status: result.status,
      finalSummary: result.finalSummary,
      filesChanged: result.filesChanged,
      ...(result.error ? { error: result.error.message } : {}),
      wallMs,
    };
  }));
}

/** Clamp the requested concurrency into [1,12], defaulting to 4. */
function clampConcurrency(raw: unknown): number {
  const n = typeof raw === "number" && Number.isFinite(raw) ? Math.floor(raw) : DEFAULT_CONCURRENCY;
  return Math.max(1, Math.min(MAX_CONCURRENCY, n));
}

/**
 * Run ONE task to terminal via the same primitives as op_submit.ts. Never
 * throws — a task-level failure is captured as a BatchTaskResult so a single
 * bad task can't sink the batch.
 */
async function runOneTask(
  rawTask: Record<string, unknown>,
  sessionId: string,
  operationId: string | undefined,
  started: string[],
): Promise<BatchTaskResult> {
  const task = String(rawTask?.task ?? "").trim();
  if (!task) {
    return { task, opId: null, status: "invalid", finalSummary: "empty task description", filesChanged: [], error: "task description is required" };
  }
  try {
    const op = await buildOpFromArgs(taskArgs(rawTask, sessionId, operationId));
    await configureDelegatedRuntime(op, sessionId);

    const startMs = Date.now();
    canonicalLoopEntry(op, { sessionId: delegatedOwnerSessionId(op.id, sessionId) });
    if (sessionId) trackOpForSession(op.id, sessionId, task);
    started.push(op.id);
    const result = await awaitCanonicalOp(op.id, PER_OP_TIMEOUT_MS);
    const wallMs = Date.now() - startMs;

    if (!result) {
      return { task, opId: op.id, status: "timeout", finalSummary: `op ${op.id} did not complete within 30 min`, filesChanged: [], error: "timed out", wallMs };
    }
    return {
      task,
      opId: op.id,
      status: result.status,
      finalSummary: result.finalSummary,
      filesChanged: result.filesChanged,
      ...(result.error ? { error: result.error.message } : {}),
      wallMs,
    };
  } catch (e) {
    return { task, opId: null, status: "failed", finalSummary: "batch worker threw before the op finished", filesChanged: [], error: (e as Error).message };
  }
}

/**
 * Bounded worker pool over a shared index queue: at most `concurrency` tasks
 * in flight at once. Each worker pulls the next index (the synchronous
 * `next++` makes the claim atomic — no two workers can grab the same slot),
 * runs it to terminal, then loops for the next. A settled task (success OR
 * failure) frees the worker to start the next. Results land positionally so
 * the aggregate preserves input order.
 */
async function runPool(
  tasks: Record<string, unknown>[],
  concurrency: number,
  sessionId: string,
  operationId: string | undefined,
  started: string[],
): Promise<BatchTaskResult[]> {
  const results: BatchTaskResult[] = new Array(tasks.length);
  let next = 0;
  const worker = async (): Promise<void> => {
    for (;;) {
      const i = next++;
      if (i >= tasks.length) return;
      results[i] = await runOneTask(tasks[i], sessionId, operationId, started);
    }
  };
  const poolSize = Math.min(concurrency, tasks.length);
  await Promise.all(Array.from({ length: poolSize }, () => worker()));
  return results;
}

export const opSubmitBatchTool: ToolDefinition = {
  name: "op_submit_batch",
  description:
    "FAN-OUT LAUNCHER: run a LIST of DISTINCT tasks as parallel ops at once, watch them all, and get back one aggregated result. Use this when you have several INDEPENDENT jobs to do in parallel (e.g. 'research these 5 topics', 'refactor these 4 files', 'check each of these repos') and you want them all done before you answer. Each task is submitted as its own op and driven concurrently with a bounded pool: `concurrency` defaults to 4 and is clamped to [1,12]. The call BLOCKS until every task reaches a terminal state, then returns per-task {task, status, finalSummary, filesChanged, error?} plus a roll-up (n completed / n partial / n failed / total; `partial` = stopped at an iteration checkpoint with its work saved but unfinished — its finalSummary opens with a PARTIAL line you must relay, not a failure). A failing task does NOT abort the batch — its error is captured and the rest keep running. Tasks MUST be genuinely distinct — this is not a retry mechanism; do not pass the same task N times. Each task takes the SAME fields as op_submit (task, success_criteria, constraints, context_files, scope_hint, lane, etc.); CONTEXT-RELAY RULE applies per task — a worker sees only its own task string + fields, never the chat thread or its sibling tasks. Prefer op_submit_async for a SINGLE long job; use this only for real parallel fan-out.",
  parameters: {
    type: "object",
    properties: {
      tasks: {
        type: "array",
        items: {
          ...submitParameters,
          properties: {
            ...submitParameters.properties,
            task_key: { type: "string", description: "Batch-local stable key. Other tasks may name this key in depends_on; only the translated durable op id is persisted." },
          },
        },
        description: "The DISTINCT tasks to run in parallel. Each item takes the same shape as a single op_submit call (task description + optional success_criteria / constraints / context_files / scope_hint / lane / etc.). Must be genuinely different jobs, not repeats.",
      },
      concurrency: {
        type: "number",
        description: "Max ops in flight at once. Default 4 (the standard fan-out width); clamped to [1,12]. The rest queue and start as each running task settles.",
      },
    },
    required: ["tasks"],
  },
  async execute(args) {
    const rawTasks = Array.isArray(args.tasks) ? (args.tasks as Record<string, unknown>[]) : [];
    if (rawTasks.length === 0) {
      return { content: "op_submit_batch requires a non-empty 'tasks' array of distinct tasks.", isError: true };
    }

    const sessionId = sessionIdOf(args) ?? "";
    const operationId = operationIdOf(args);
    const concurrency = clampConcurrency(args.concurrency);

    const startMs = Date.now();
    const started: string[] = [];
    let results: BatchTaskResult[];
    try {
      const waited = await waitUnlessSentNow(rawTasks.some(hasDependencyMetadata)
        ? runDependencyBatch(rawTasks, sessionId, concurrency, operationId, started)
        : runPool(rawTasks, concurrency, sessionId, operationId, started));
      if (!waited) {
        const rest = rawTasks.length - started.length;
        return asyncSessionStarted(started[0] ?? "", `The user wanted their message read now, so this call stopped waiting for the batch. It keeps running: ${started.length} of ${rawTasks.length} tasks submitted (${started.join(", ") || "none yet"})${rest > 0 ? `, the other ${rest} start as those finish` : ""}. Do not submit them again. Read their message first; op_status with an op_id says how far it is, op_wait waits for its result.`);
      }
      results = waited.done;
    } catch (error) {
      return { content: `Dependency batch rejected before launch: ${(error as Error).message}`, isError: true };
    }
    const wallMs = Date.now() - startMs;

    const succeeded = results.filter(r => r.status === "completed").length;
    // Partial is neither: the work is saved but unfinished, and the caller is
    // told so per task (finalSummary opens with the PARTIAL line).
    const partial = results.filter(r => r.status === "partial").length;
    const failed = results.length - succeeded - partial;

    const lines = results.map((r, i) => {
      const secs = r.wallMs !== undefined ? ` (${Math.round(r.wallMs / 1000)}s)` : "";
      const id = r.opId ? ` ${r.opId}` : "";
      const head = `  [${r.status}]${id}${secs} — ${r.task.slice(0, 60)}${r.task.length > 60 ? "…" : ""}`;
      // A partial task's finalSummary opens with the PARTIAL line the caller
      // is told to relay (op-result-summary.ts). It has to be IN the content:
      // the model reads content, and metadata.batch.results is for the UI.
      const partial = r.status === "partial" ? `\n      ${r.finalSummary.split("\n")[0]}` : "";
      const err = r.error ? `\n      error: ${r.error}` : "";
      const files = r.filesChanged.length > 0 ? `\n      files: ${filesChangedList(r.filesChanged)}` : "";
      return `${i + 1}.${head}${partial}${err}${files}`;
    });

    const summary =
      `Batch: ${succeeded}/${results.length} completed, ${partial} partial, ${failed} failed ` +
      `(concurrency=${concurrency}) in ${Math.round(wallMs / 1000)}s\n` +
      lines.join("\n");

    return {
      content: summary,
      // A batch is an error only when nothing landed: a partial task saved
      // real work the caller must act on, which isError would tell it to drop.
      isError: succeeded + partial === 0,
      metadata: {
        batch: {
          total: results.length,
          succeeded,
          partial,
          failed,
          concurrency,
          wallMs,
          results,
        },
      },
    };
  },
};
