/**
 * A delegated worker's session lineage: its tool runtime runs under its OWN
 * session (the op id — the key for allowed paths, the work root, approvals,
 * taint, trash scope), while the conversation that submitted it stays the
 * owner of its browser tabs, its progress cards and the trust marks its
 * result carries back. These two functions are the whole seam between the
 * two ids; nothing else maps one to the other.
 *
 *   bind     at install/recovery: the worker drives the parent chat's browser
 *            (session-owner registry — the same flattening agent runs get in
 *            server/handler-events.ts), and the browser egress scan merges the
 *            worker's lineage into that bucket before any page request.
 *   release  at terminal: whatever the worker read or ingested follows its
 *            result into the parent — the agency precedent
 *            (agency/handler-completion.ts pushCompletionToParent) — and the
 *            owner record is dropped.
 */
import { unlinkChatWorker } from "../autonomy/chat-profile.js";
import { propagateTaint } from "../data-lineage/index.js";
import { propagateExternalIngestion } from "../data-lineage/external.js";
import { propagateTaskArtifacts } from "../data-lineage/task-artifacts.js";
import { propagateCommandNumbers } from "../data-lineage/command-numbers.js";
import { passOnPaymentSites } from "../browser/payment-memory.js";
import { clearSessionOwner, registerChildSessionOwner, resolveBrowserSessionId } from "../browser/session-owner-registry.js";
import { getSessionProject, setSessionProject } from "../session/project.js";
import { passOnLimits, passOnReads } from "../session/passed-on-protections.js";
import { endWorkerToolLimit } from "../session/policy.js";
import { processLocalStateOf } from "../session/process-local-state.js";
import { readOp } from "../ops/op-store.js";
import type { Op, TaskDelegation } from "../ops/types.js";
import { createLogger } from "../logger.js";

const logger = createLogger("canonical-loop.delegated-session-lineage");

export function bindDelegatedSessionLineage(runtimeSessionId: string, parentSessionId: string | undefined): void {
  if (!parentSessionId || parentSessionId === runtimeSessionId) return;
  registerChildSessionOwner(runtimeSessionId, parentSessionId);
  passOnLimits(parentSessionId, runtimeSessionId, "worker");
  inheritSessionLineage(runtimeSessionId, parentSessionId);
}

/**
 * What the parent has read or ingested is the child's too, from the start:
 * a worker or agent spawned from a tainted session carries the taint (its
 * fingerprints included, so the child's egress clears what the parent's
 * would) and the parent's external-ingestion mark. Without this a session
 * whose own write was refused could hand the same bytes to a fresh child
 * session and have it sent from there (red team 2026-10-13, A4). The
 * agency run driver (server/handler-events.ts) calls this for agent runs;
 * `bind` above does for delegated ops. What is carried, and how a chat that
 * lasts (`kind` "linked chat") differs, is session/passed-on-protections.ts;
 * the limits the parent is under go once, at the start (passOnLimits).
 */
export function inheritSessionLineage(childSessionId: string, parentSessionId: string | undefined, kind: "linked chat" | "worker" = "worker"): void {
  if (!parentSessionId || parentSessionId === childSessionId) return;
  passOnReads(parentSessionId, childSessionId, kind);
  inheritSessionProject(childSessionId, parentSessionId);
  const held = processLocalStateOf(childSessionId);
  if (held.length > 0) logger.info(`[lineage] ${parentSessionId} → ${childSessionId}: child holds ${held.join(", ")}`);
}

/** How an agent run was started, as far as its limits go. */
export interface RunStart {
  /** The chat it reports to. */
  parentSessionId?: string;
  /** The app wrote its task: a schedule, a job's trigger, a build's loop. */
  harnessAuthoredTask?: boolean;
  /** The call that started it (ops/delegation.ts delegationFrom). */
  delegation?: Pick<TaskDelegation, "parentOpId">;
}

/**
 * The session whose limits an agent run is under: the one whose call started
 * it, wherever it reports (an agent woken or escalated to reports to no chat, a
 * personal agent asked reports to its own). With no such call, the chat it
 * reports to, when the user started it there. A run the app starts of itself is
 * under none: a build's worker goes on with what was started before the chat
 * was put in plan mode, and an agent's nightly job is not its chat's work.
 */
export function limitingSessionOf(run: RunStart): string | undefined {
  const callingOp = run.delegation?.parentOpId;
  if (callingOp) {
    const op = readOp(callingOp);
    return op ? executionSessionOf(op) : run.parentSessionId;
  }
  return run.harnessAuthoredTask ? undefined : run.parentSessionId;
}

/** An agent run's session, before its first step: what the chat it reports to
 *  has read, and the limits of the session that started it. Call what comes back
 *  when the run ends: a job's tool limit is on its work, not on the session. */
export function adoptAgentRun(runSessionId: string, run: RunStart): () => void {
  const limiting = limitingSessionOf(run);
  if (limiting) passOnLimits(limiting, runSessionId, "worker");
  if (limiting && limiting !== run.parentSessionId) passOnReads(limiting, runSessionId, "worker");
  inheritSessionLineage(runSessionId, run.parentSessionId);
  return () => { if (limiting) endWorkerToolLimit(limiting, runSessionId); };
}

/**
 * A child spawned from a project chat works in that project: its memory
 * search reaches the project's documents and its own spawns stay on the
 * project's roster. A session that already names a project (a borrowed one)
 * keeps it. The release paths below clear what this set.
 */
function inheritSessionProject(childSessionId: string, parentSessionId: string): void {
  const projectId = getSessionProject(parentSessionId);
  if (projectId && !getSessionProject(childSessionId)) setSessionProject(childSessionId, projectId);
}

/**
 * The session an op's tool runtime records taint under: the delegated
 * descriptor's `sessionId` (the op id, for a delegated worker), else the
 * op's canonical session. The relay that lands a container's forwarded
 * taint must be keyed by THIS id — the forwarder sends whatever key the
 * container's registry recorded — not by the chat that submitted the op.
 */
export function executionSessionOf(op: Op): string {
  return delegatedRuntimeSessionOf(op) ?? op.canonical?.sessionId ?? op.id;
}

/**
 * A delegated worker's own session, the one its tools are stamped with (the
 * op id): undefined for any op that is not one. What a worker's tools keep
 * per session (its step list) is read under THIS id, not under the chat that
 * submitted it.
 */
export function delegatedRuntimeSessionOf(op: Pick<Op, "runtimeDescriptor">): string | undefined {
  const descriptor = op.runtimeDescriptor as { kind?: string; sessionId?: string } | undefined;
  return descriptor?.kind === "delegated-op" && descriptor.sessionId ? descriptor.sessionId : undefined;
}

/**
 * A container worker's lineage on the host, before its relay opens: its
 * execution session is the submitting chat's child (so taint it forwards
 * aggregates into the chat's browser session, as an in-process worker's
 * does) and starts with the chat's own taint and ingestion. Returns the two
 * ids the relay is opened with: the execution session that owns forwarded
 * lineage, and the chat's browser session that owns the views.
 */
export function bindContainerSessionLineage(op: Op): { executionSessionId: string; browserSessionId: string } {
  const chatSessionId = op.canonical?.sessionId;
  if (!chatSessionId) throw new Error("container projection is missing its owning session");
  const executionSessionId = executionSessionOf(op);
  bindDelegatedSessionLineage(executionSessionId, chatSessionId);
  return { executionSessionId, browserSessionId: resolveBrowserSessionId(chatSessionId) };
}

export function releaseContainerSessionLineage(op: Op): void {
  const executionSessionId = executionSessionOf(op);
  if (executionSessionId !== op.canonical?.sessionId) {
    clearSessionOwner(executionSessionId);
    setSessionProject(executionSessionId, null);
    unlinkChatWorker(executionSessionId);
    if (op.canonical?.sessionId) endWorkerToolLimit(op.canonical.sessionId, executionSessionId);
  }
}

/**
 * What a child session read, ingested or created follows its result back into
 * the session that started it: taint, the external-ingestion mark, task
 * artifacts, the numbers its commands printed and the sites it paid on, each
 * still asked about for as long as it was. Returns what moved, for the caller's log line. Used at a
 * delegated op's terminal (below) and when a chat started from another
 * finishes its turn (session/linked-chat.ts).
 */
export function returnSessionLineage(childSessionId: string, parentSessionId: string): { taints: number; ingested: boolean; artifacts: number } {
  propagateCommandNumbers(childSessionId, parentSessionId);
  passOnPaymentSites(childSessionId, parentSessionId);
  return {
    taints: propagateTaint(childSessionId, parentSessionId),
    ingested: propagateExternalIngestion(childSessionId, parentSessionId),
    artifacts: propagateTaskArtifacts(childSessionId, parentSessionId),
  };
}

/** Terminal cleanup for an op whose descriptor names a parent session. A
 *  no-op for every other op shape (chat turns, app builds, unattended
 *  workers, harness verifiers). Never throws: the op is already terminal. */
export function releaseDelegatedSessionLineage(op: Op): void {
  const descriptor = op.runtimeDescriptor;
  if (descriptor?.kind !== "delegated-op" || descriptor.adapter !== "provider-exact") return;
  const { sessionId, parentSessionId } = descriptor;
  if (!sessionId || !parentSessionId || sessionId === parentSessionId) return;
  try {
    const { taints, ingested, artifacts } = returnSessionLineage(sessionId, parentSessionId);
    if (taints > 0 || ingested || artifacts > 0) {
      logger.info(`[lineage] ${op.id} → ${parentSessionId}: ${taints} taint label(s), ingestion ${ingested ? "marked" : "clean"}, ${artifacts} artifact(s)`);
    }
  } catch (e) {
    logger.error(`[lineage] propagation failed for ${op.id} → ${parentSessionId}: ${(e as Error).message}`);
  }
  clearSessionOwner(sessionId);
  setSessionProject(sessionId, null);
  unlinkChatWorker(sessionId);
  endWorkerToolLimit(parentSessionId, sessionId);
}
