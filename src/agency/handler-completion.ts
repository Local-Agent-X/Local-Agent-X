import { propagateTaint } from "../data-lineage/index.js";
import { propagateExternalIngestion } from "../data-lineage/external.js";
import { propagateTaskArtifacts } from "../data-lineage/task-artifacts.js";
import { propagateCommandNumbers } from "../data-lineage/command-numbers.js";
import { passOnPaymentSites } from "../browser/payment-memory.js";
import { createLogger } from "../logger.js";
import type { FieldAgent } from "./handler-types.js";

const logger = createLogger("agency.handler-completion");

/** Is another run the same chat spawned still going? An orchestrator's
 *  workers (parentAgentId set) report to the orchestrator, not the chat, so
 *  they neither count nor are counted. */
export function chatHasOtherWorkersRunning(agents: Iterable<FieldAgent>, finished: FieldAgent): boolean {
  if (!finished.parentSessionId) return false;
  for (const a of agents) {
    if (a.id === finished.id || a.parentAgentId || a.parentSessionId !== finished.parentSessionId) continue;
    if (a.status !== "succeeded" && a.status !== "failed") return true;
  }
  return false;
}

/** Push a completion notice onto the parent session's queue so the parent's
 * agent loop sees it on its next turn without needing to poll, and, for a run
 * the chat spawned, wake the chat once the last of its runs has ended.
 *
 * Without the wake the result only waited for the user's next message: four
 * workers a chat had spawned all finished, the chat had told the user it would
 * review their branches when they reported, and it sat idle until the user
 * asked what was happening (2026-12-11). `othersRunning` holds the wake back
 * while a sibling is still going, so the chat reviews them together.
 *
 * A run the chat's own agent started and said it will act on
 * (`reportsToSpawner`) is named to the wake as asked for by the agent, so it
 * wakes the chat when it finished cleanly too: its report is what the agent
 * was waiting on (ops/op-report-wake.ts). */
/** A finished worker as its chat's wake names it: its task's first line. */
const WAKE_TASK_CHARS = 200;
export function wakeTaskOf(agent: Pick<FieldAgent, "name" | "currentTask">): string {
  const line = agent.currentTask?.split("\n").find((l) => l.trim())?.trim();
  if (!line) return agent.name;
  return `${agent.name}: ${line.length > WAKE_TASK_CHARS ? `${line.slice(0, WAKE_TASK_CHARS - 1)}…` : line}`;
}

export function pushCompletionToParent(
  agent: Pick<FieldAgent, "id" | "name" | "parentSessionId" | "runSessionId" | "parentAgentId" | "currentTask" | "reportsToSpawner">,
  status: "succeeded" | "failed",
  result: string,
  othersRunning = false,
): void {
  const parent = agent.parentSessionId;
  if (!parent) return;
  // Taint propagation (parent ← child): if the sub-agent read sensitive data
  // during its run, that taint must follow its result back to the parent so
  // the parent's egress + run-rule gates see it. The child's tool calls record
  // taint under `req.sessionId ?? agent-<id>` (server/handler-events.ts:
  // runSessionId) — for operations-executor phases that's a borrowed id like
  // `agent-op-<opId>`, NOT `agent-<id>`. We stored that exact bucket as
  // runSessionId at spawn time, so propagate FROM it; falling back to
  // `agent-<id>` for the default (auto-minted-session) case. Using the
  // re-derived `agent-<id>` unconditionally orphaned the taint whenever a
  // borrowed session was set (finding H4). Best-effort: a propagation failure
  // must never block the completion notice. (Note: run-sandboxed already
  // redacts raw tool results before the child model sees them — this is the
  // egress-taint floor, defense in depth, not the sole barrier.)
  try {
    const childSession = agent.runSessionId ?? `agent-${agent.id}`;
    const moved = propagateTaint(childSession, parent);
    if (moved > 0) {
      logger.info(`[handler] propagated ${moved} taint label(s) from sub-agent ${agent.id} → parent session ${parent}`);
    }
    // Same seam, other trust axis: if the child ingested off-box content
    // (web/browser/MCP), its result carries that content into the parent's
    // context — the parent's memory auto-promotion gate must see the mark too
    // (data-lineage/external.ts, D6).
    if (propagateExternalIngestion(childSession, parent)) {
      logger.info(`[handler] propagated external-ingestion mark from sub-agent ${agent.id} → parent session ${parent}`);
    }
    // Same seam, third axis: files the child CREATED are deliverables of the
    // parent's task once this completion flows back — the parent's delete
    // guard and verification trigger must see them (data-lineage/
    // task-artifacts.ts).
    const artifacts = propagateTaskArtifacts(childSession, parent);
    // What its commands printed: the figures check skips those numbers in them.
    propagateCommandNumbers(childSession, parent);
    // A page where it began to pay is one for the parent too.
    passOnPaymentSites(childSession, parent);
    if (artifacts > 0) {
      logger.info(`[handler] propagated ${artifacts} task artifact(s) from sub-agent ${agent.id} → parent session ${parent}`);
    }
  } catch (e) {
    logger.error(`[handler] taint propagation failed for sub-agent ${agent.id} → parent ${parent}: ${(e as Error).message}`);
  }
  // Loud-log if completion-queue plumbing fails. Previously the empty
  // catches swallowed import errors and enqueue errors — symptom was
  // the parent's session never learning the sub-agent finished, and
  // the AGENTS sidebar card stuck "running" until manual cleanup. With
  // logging the failure becomes greppable in server.log.
  try {
    Promise.all([import("./completion-queue.js"), import("../ops/op-report-wake.js")]).then(([{ enqueueCompletion }, wake]) => {
      try {
        enqueueCompletion(parent, {
          agentId: agent.id,
          agentName: agent.name,
          status,
          result: typeof result === "string" ? result : String(result),
          timestamp: Date.now(),
        });
        if (!agent.parentAgentId) {
          // The wake names the job by what it was asked, not the worker's
          // name (worker parity audit, gap 31): "Code worker" said nothing of which.
          const ended = {
            opId: `agent-${agent.id}`, task: wakeTaskOf(agent), status: status === "succeeded" ? "completed" as const : "failed" as const,
            ...(agent.reportsToSpawner ? { askedByAgent: true } : {}),
          };
          if (othersRunning) wake.noteEndedOp(parent, ended);
          else wake.wakeChatForEndedOp(parent, ended);
        }
      } catch (e) {
        logger.error(`[handler] enqueueCompletion failed for sub-agent ${agent.id} → parent ${parent}: ${(e as Error).message}`);
      }
    }).catch((e: Error) => {
      logger.error(`[handler] completion-queue import failed for sub-agent ${agent.id} → parent ${parent}: ${e.message}`);
    });
  } catch (e) {
    logger.error(`[handler] pushCompletionToParent threw for sub-agent ${agent.id} → parent ${parent}: ${(e as Error).message}`);
  }
}
