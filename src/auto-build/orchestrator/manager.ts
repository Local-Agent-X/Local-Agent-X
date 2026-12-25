/**
 * Build orchestrator manager — runs the build loop as a background op
 * with full sidebar visibility and restart-resumability.
 *
 * Lifecycle:
 *   1. `startOrchestration` registers a new orchestrator run, kicks off
 *      the loop in the main process (NOT the worker pool — orchestrators
 *      run hours, workers are short-lived). Returns the opId immediately.
 *   2. The loop runs; on every chunk event we (a) persist state to disk
 *      so a restart can resume, and (b) broadcast a `bg_op_progress`
 *      event into the originating chat session for sidebar visibility.
 *   3. On halt or complete, a structured BuildRunSummary lands as a
 *      `bg_op_completed` event with `metadata.kind = "build-run-summary"`
 *      so the client renders the summary card instead of a text dump.
 *
 * Why a separate "manager" instead of folding into the worker pool: the
 * pool is designed for one-shot delegated work — submit a task, get a
 * result. An orchestrator runs for hours, supervises sub-processes, and
 * holds state across many gate decisions. Different shape, different
 * lifecycle. They share the same UI surface (bg_op_* events) but
 * different control plane.
 */

import { runAsModelCaller } from "../../local-runtimes/gpu-slots.js";
import { bossJudgmentProvider, bossUnreachable, runInBuildOf } from "../build-models.js";
import { runWithJudgmentProvider } from "../../classifiers/judgment-provider-scope.js";
import { beginBuildHold, endBuildHold } from "../../local-runtimes/residency.js";
import { nameFinishFixes } from "../finish-gates/fix-chunk.js";
import { randomBytes } from "node:crypto";
import { basename } from "node:path";
import { buildBeside, buildOfFolder, buildScopeOf, refusalBeside } from "./build-scope.js";
import type { ParsedPlan } from "../plan-parser.js";
import { runBuildLoop, type LoopEvent, type LoopResult } from "../loop.js";
import type { JudgmentHook } from "../chunk-review/judgment-hook.js";
import type { ChunkJudge } from "../chunk-review/chunk-verdict.js";
import { buildSummaryMetadata, buildSummaryText, collectChangedFiles } from "./run-summary.js";
import { reportBuildToChat } from "./report-to-chat.js";
import { writeLeadLedger } from "./lead-ledger.js";
import * as state from "./state.js";
import { canHaveLead } from "../advisor/lead-chat.js";
import { noteLeadProgress } from "../advisor/lead-channel.js";
import type { OrchestratorState } from "./state.js";
import * as registry from "./registry.js";
import { createLogger } from "../../logger.js";
import { broadcastToSession } from "../../ops/session-bridge.js";
import { forgetWorkStarter, noteWorkStarter } from "../../ops/op-starter.js";
import type { OpStartedByOther } from "../../ops/types.js";
import { updateAppBuildWorkflow } from "../workflow-state.js";
import { OP_TYPE } from "../../ops/op-types.js";
import { runForSession } from "../../session/private-session.js";
import type { FinishProgress } from "../finish-gates/fix-chunk.js";
import { endStoppedRun, type BuildStop } from "./stopped-run.js";
import { keepBuildStarter } from "./build-starters.js";
import { git } from "../../agency/worktree-core.js";

const logger = createLogger("auto-build.orchestrator");

function syncWorkflowPhase(
  orch: Pick<ActiveOrchestration, "sessionId" | "projectDir" | "opId">,
  phase: "running" | "halted" | "complete",
): void {
  updateAppBuildWorkflow(orch.sessionId, {
    phase,
    projectDir: orch.projectDir,
    opId: orch.opId,
  });
}

/**
 * The commit this build started from. A run that goes on with the plan an
 * unfinished run left keeps that run's start: a resume must not shrink what the
 * build changed to what was left. One saved before starts were kept has none,
 * and neither has a project with no commit yet: the whole app is attacked.
 */
export function buildStartSha(projectDir: string, planPath: string, previous: OrchestratorState | null): string | undefined {
  if (previous && previous.planPath === planPath && previous.phase !== "complete") return previous.startSha;
  try {
    return git(["rev-parse", "HEAD"], projectDir);
  } catch {
    return undefined; // no commit yet: nothing came before this build
  }
}

/** In-memory registry of active orchestrations. Key = opId. */
const active = new Map<string, ActiveOrchestration>();

interface ActiveOrchestration {
  opId: string;
  sessionId: string;
  projectDir: string;
  /** The repository (or folder) no second build may share (build-scope.ts). */
  scope: string;
  startedAt: number;
  abortController: AbortController;
  /** Snapshot of latest state — written to disk on every event. */
  liveState: OrchestratorState;
  /** Logical completions already applied; guards duplicate landed events. */
  landedChunks: Set<number>;
  /** How many plan chunks come before the run's scope: they landed earlier. */
  scopeStartIdx: number;
  /** Ordered run scope; durable counts may advance only across its landed prefix. */
  scopeChunks: number[];
  /** The owner stopped it (run-control.ts): the loop's end is a pause or a cancel, not a halt. */
  stop?: BuildStop;
  /** A pause the build made itself, in its words (a cloud boss down). */
  stopWhy?: string;
  /** A boss check is running: one at a time. */
  checkingBoss?: boolean;
}

export interface StartOrchestrationOptions {
  sessionId: string;
  projectDir: string;
  planPath: string;
  plan: ParsedPlan;
  startingChunk: number;
  maxChunks?: number;
  /** Chunks in scope that an earlier run of this build landed: a resume
   *  passes them, so they are skipped and count as landed. A fresh start
   *  passes none. */
  landedChunks?: number[];
  judgmentHook?: JudgmentHook;
  chunkJudge?: ChunkJudge;
  /** Run the finish gates once the plan's last chunk lands (loop/types.ts). */
  finishGates?: boolean;
  subprocessTimeoutMs?: number;
  /** A paused build resumed keeps its id, so its card in the AGENTS panel goes on. */
  opId?: string;
  /** Where an earlier run of this build left its finish checks. */
  finishProgress?: FinishProgress;
  /** Who started the build, when someone other than the owner did: every
   *  worker it starts is theirs (agents/chunk-runner.ts). */
  startedBy?: OpStartedByOther;
}

export interface StartOrchestrationResult {
  opId: string;
  /** Synchronous initial event the tool result includes so the agent has something to surface. */
  initialMessage: string;
}

/**
 * Kick off a build orchestration. Returns immediately with the opId.
 * The loop runs in the background; the chat session receives
 * bg_op_progress and bg_op_completed events.
 */
export function startOrchestration(opts: StartOrchestrationOptions): StartOrchestrationResult {
  // Idempotency guard (AB-2): at most one live orchestration per project_dir,
  // and per git repository (build-scope.ts).
  // Two loops on the same directory interleave chunk agents and clobber each
  // other's `.lax-build-run.json`. Callers that legitimately continue a run
  // (build_plan_resume, auto-resume) must let the prior loop reach a terminal
  // state first — the in-memory entry is deleted only when the loop ends.
  const existing = buildBeside(active.values(), opts.projectDir);
  if (existing) throw new Error(refusalBeside(existing, opts.projectDir));

  const previousState = state.read(opts.projectDir);
  const opId = opts.opId ?? "op_" + randomBytes(8).toString("hex");
  const initialState = state.makeInitial({
    opId,
    sessionId: opts.sessionId,
    projectDir: opts.projectDir,
    planPath: opts.planPath,
    totalChunks: opts.plan.chunks.length,
    startingChunk: opts.startingChunk,
    maxChunks: opts.maxChunks,
    landedChunks: opts.landedChunks,
    finish: opts.finishProgress,
    planChunks: opts.plan.chunks.map((chunk) => chunk.number),
    startSha: buildStartSha(opts.projectDir, opts.planPath, previousState),
  });
  // Who started it is kept in the data dir, never in the state file the
  // agent's file tools can write (build-starters.ts).
  if (!keepBuildStarter(opts.projectDir, opId, opts.startedBy)) {
    throw new Error("Build orchestration did not start: failed to keep who started it.");
  }
  if (!state.write(initialState)) {
    throw new Error(
      `Build orchestration did not start: failed to persist ${state.ORCHESTRATOR_STATE_FILENAME}.`,
    );
  }

  // Add to the cross-restart registry so the boot scanner can auto-
  // resume if LAX dies mid-build.
  const registered = registry.register({
    projectDir: opts.projectDir,
    opId,
    sessionId: opts.sessionId,
    registeredAt: new Date().toISOString(),
  });
  if (!registered) {
    const restored = previousState
      ? state.write(previousState)
      : state.clear(opts.projectDir);
    if (!restored) state.clear(opts.projectDir);
    throw new Error(
      "Build orchestration did not start: failed to persist the active-orchestrator registry." +
      (restored ? "" : " The previous project state could not be restored."),
    );
  }

  const ac = new AbortController();
  const scopeStartIdx = opts.plan.chunks.findIndex(chunk => chunk.number === opts.startingChunk);
  const scopeChunks = state.runScopeOf(opts.plan.chunks.map((chunk) => chunk.number), opts.startingChunk, opts.maxChunks);
  const orch: ActiveOrchestration = {
    opId,
    sessionId: opts.sessionId,
    projectDir: opts.projectDir,
    scope: buildScopeOf(opts.projectDir),
    startedAt: Date.now(),
    abortController: ac,
    liveState: initialState,
    landedChunks: new Set((opts.landedChunks ?? []).filter((n) => scopeChunks.includes(n))),
    scopeChunks,
    scopeStartIdx: Math.max(0, scopeStartIdx),
  };
  try {
    syncWorkflowPhase(orch, "running");
  } catch (error) {
    const unregistered = registry.unregister(opts.projectDir);
    const restored = previousState
      ? state.write(previousState)
      : state.clear(opts.projectDir);
    throw new Error(
      `Build orchestration did not start: failed to persist Product Build running state: ${(error as Error).message}` +
      (unregistered ? "" : " The active-orchestrator registry could not be rolled back.") +
      (restored ? "" : " The previous project state could not be restored."),
    );
  }

  active.set(opId, orch);
  // The orchestration has an op id and no op record: its workers read who
  // started it from this note while it runs (ops/op-starter.ts).
  if (opts.startedBy) noteWorkStarter(opId, opts.startedBy);

  broadcastToSession(opts.sessionId, {
    type: "bg_op_started",
    opId,
    // The project's name, not its path: the card read "Worker: Build orchestrator:
    // C:\Users\...\label-check-sol" (2026-11-25). workers-snapshot.ts names it the same way.
    task: `Build ${basename(opts.projectDir)} (chunks ${opts.startingChunk}-${opts.maxChunks ? opts.startingChunk + opts.maxChunks - 1 : opts.plan.chunks.length})`,
    provider: "build-orchestrator",
    // Mark this card as the SUPERVISOR / tree root — the agents panel keys a
    // distinct hub glyph (◈) + a persistent accent border off this opType so
    // the orchestrator never reads as just another worker card.
    opType: OP_TYPE.orchestrator,
  });

  // Run the loop async. Errors caught and emitted as halts; never throw
  // out of this function (it returned immediately).
  // Run as its chat's work: a restart resumes it with no chat turn around it.
  void runForSession(opts.sessionId, () => runOrchestrationLoop(orch, opts));

  return {
    opId,
    initialMessage:
      `Build orchestrator started.\n` +
      `op_id: ${opId}\n` +
      `project_dir: ${opts.projectDir}\n` +
      `chunks: ${opts.startingChunk} → ${opts.maxChunks ? opts.startingChunk + opts.maxChunks - 1 : opts.plan.chunks.length} of ${opts.plan.chunks.length}\n` +
      `Lead it from here: call build_next. It waits for the build and returns each batch's reports and reviews, ` +
      `each decision that needs you, and the end; call it again after each. Do not poll any other way (no sleep, no git log loops). ` +
      `If this turn ends first, the build goes on by its own rules and this chat is woken when it needs a decision or ends.`,
  };
}

async function runOrchestrationLoop(orch: ActiveOrchestration, opts: StartOrchestrationOptions): Promise<void> {
  // The local models this build calls stay loaded until it ends, pauses,
  // halts or crashes, and then go back to their runtime's timer (residency.ts).
  beginBuildHold(orch.opId);
  try {
    // The build's judgments run on its boss, read at each one (build-models.ts).
    const result: LoopResult = await runWithJudgmentProvider(() => bossJudgmentProvider(opts.projectDir), () => runInBuildOf(opts.projectDir, () => runAsModelCaller("work", () => runBuildLoop({
      projectDir: opts.projectDir,
      planPath: opts.planPath,
      plan: opts.plan,
      startingChunk: opts.startingChunk,
      maxChunks: opts.maxChunks,
      landedChunks: [...orch.landedChunks],
      signal: orch.abortController.signal,
      judgmentHook: opts.judgmentHook,
      chunkJudge: opts.chunkJudge,
      finishGates: opts.finishGates,
      // A build started from a chat is led by that chat (advisor/lead-chat.ts).
      ...(canHaveLead(opts.sessionId) ? { buildLead: { projectDir: opts.projectDir, originSessionId: opts.sessionId } } : {}),
      subprocessTimeoutMs: opts.subprocessTimeoutMs,
      parentSessionId: opts.sessionId,
      // The orchestrator card's id in the AGENTS panel IS orch.opId (it's the
      // bg_op_started.opId — see broadcastToSession above). Thread it down as
      // the chunk workers' spawn parent so their cards nest under this card.
      parentOpId: orch.opId,
      onEvent: (event) => onLoopEvent(orch, event),
      // Where the build is, kept for a pause or a restart to go on from (run-control.ts).
      ...(opts.finishProgress ? { finishProgress: opts.finishProgress } : {}),
      ...(orch.liveState.startSha ? { buildFrom: orch.liveState.startSha } : {}),
      onChunkInTree: (inTreeChunk) => persist(orch, { ...orch.liveState, inTreeChunk }),
      onChunkSettled: (n) => persist(orch, state.settleChunk(orch.liveState, n)),
      onFinishProgress: (finish) => persist(orch, { ...orch.liveState, finish }),
    }))), () => void checkBoss(orch));

    if (orch.stop) await endStoppedRun(orch, orch.stop, orch.stopWhy);
    else await onLoopComplete(orch, result);
  } catch (e) {
    if (orch.stop) await endStoppedRun(orch, orch.stop, orch.stopWhy);
    else onLoopCrash(orch, e as Error);
  } finally {
    endBuildHold(orch.opId);
    active.delete(orch.opId);
    forgetWorkStarter(orch.opId);
  }
}

/** A judgment on the boss got no answer: if the boss is down, pause (owner,
 *  2026-12-14: a cloud outage pauses the build and says so). */
async function checkBoss(orch: ActiveOrchestration): Promise<void> {
  if (orch.checkingBoss || orch.stop) return;
  orch.checkingBoss = true;
  try {
    const why = await bossUnreachable(orch.projectDir);
    if (why && !orch.stop) stopRun(orch.opId, "paused", why);
  } finally {
    orch.checkingBoss = false;
  }
}

function persist(orch: ActiveOrchestration, next: OrchestratorState): void {
  orch.liveState = next;
  state.write(next);
}

function onLoopEvent(orch: ActiveOrchestration, event: LoopEvent): void {
  // Update in-memory state + persist on chunk-state-changing events.
  if (event.type === "chunk-landed" && orch.scopeChunks.includes(event.chunkNumber)) orch.landedChunks.add(event.chunkNumber);
  const newState = state.applyLoopEvent(orch.liveState, event, orch.scopeChunks);
  orch.liveState = newState;
  state.write(newState);

  // Forward as bg_op_progress so the sidebar shows live status, and mirror
  // into the server log — a halted run's autopsy (which gate, what reasoning)
  // must survive the transient sidebar session.
  const line = `[${(event.elapsedMs / 1000).toFixed(1)}s] [chunk ${event.chunkNumber}/${event.totalChunks}] ${event.type}: ${event.message}`;
  logger.info(`[orchestrator] ${orch.opId} ${line}`);
  // What the owner reads names a finish fix by its title, never by its
  // 1000-range number (fix-chunk.ts nameFinishFixes); the log keeps numbers.
  broadcastToSession(orch.sessionId, {
    type: "bg_op_progress",
    opId: orch.opId,
    line: forOwner(orch, line),
    ...(event.type === "subprocess-spawned" ? { retrying: event.data?.retry === true } : {}),
  });
  noteLeadProgress(orch.sessionId, forOwner(orch, line));
}

async function onLoopComplete(orch: ActiveOrchestration, result: LoopResult): Promise<void> {
  const isHalted = result.status === "halted";
  if (isHalted) {
    orch.liveState = state.markHalted(orch.liveState, result.lastChunk, "loop-halt", result.haltReason);
  } else {
    orch.liveState = state.markComplete(orch.liveState);
  }
  state.write(orch.liveState);
  let workflowPersisted = true;
  try {
    syncWorkflowPhase(orch, isHalted ? "halted" : "complete");
  } catch (error) {
    workflowPersisted = false;
    logger.error(
      `[orchestrator] ${orch.opId} failed to persist workflow phase ${isHalted ? "halted" : "complete"}: ${(error as Error).message}`,
    );
  }

  // For clean completions, clear the state file so the next run starts
  // fresh. For halts, leave the file so resume works.
  if (!isHalted && workflowPersisted) {
    state.clear(orch.projectDir);
    registry.unregister(orch.projectDir);
  }
  // Halts stay in the registry so the user can find them via
  // build_plan_resume — registry.unregister fires only on terminal-clean.

  broadcastToSession(orch.sessionId, {
    type: "bg_op_completed",
    opId: orch.opId,
    status: isHalted ? "failed" : "completed",
    summary: forOwner(orch, buildSummaryText(orch.liveState, result)),
    filesChanged: collectChangedFiles(result),
    metadata: buildSummaryMetadata(orch.liveState, result),
  });
  const ledgerWritten = await writeLeadLedger({
    projectDir: orch.projectDir, originSessionId: orch.sessionId, result, landed: [...orch.landedChunks], totalChunks: orch.liveState.totalChunks,
  });
  reportBuildToChat({
    sessionId: orch.sessionId, opId: orch.opId, projectDir: orch.projectDir, ledgerWritten,
    finishFixes: orch.liveState.finish?.fixes ?? [],
    // Every chunk on the base branch: the ones before this run's scope and the
    // ones landed in it, in whatever order (a chunk set aside leaves a gap).
    chunksCommitted: orch.scopeStartIdx + orch.landedChunks.size, totalChunks: orch.liveState.totalChunks,
    ...(isHalted ? { halt: { chunk: orch.liveState.currentChunk, reason: orch.liveState.haltReason || result.haltReason } } : {}),
    filesChanged: collectChangedFiles(result),
    ...(result.openItems?.length ? { openItems: result.openItems } : {}),
  });

  logger.info(`[orchestrator] ${orch.opId} ${result.status}: chunks=${result.chunksCommitted}/${orch.liveState.totalChunks}`);
}

/** Build text as the owner reads it: finish fixes by their titles. */
function forOwner(orch: ActiveOrchestration, text: string): string {
  return nameFinishFixes(text, orch.liveState.finish?.fixes ?? []);
}

function onLoopCrash(orch: ActiveOrchestration, err: Error): void {
  orch.liveState = state.markHalted(orch.liveState, orch.liveState.currentChunk, "crash", err.message);
  state.write(orch.liveState);
  try {
    syncWorkflowPhase(orch, "halted");
  } catch (workflowError) {
    logger.error(
      `[orchestrator] ${orch.opId} failed to persist workflow phase halted: ${(workflowError as Error).message}`,
    );
  }
  broadcastToSession(orch.sessionId, {
    type: "bg_op_completed",
    opId: orch.opId,
    status: "failed",
    summary: `Build orchestrator crashed: ${err.message}\nState preserved at ${orch.projectDir}/${state.ORCHESTRATOR_STATE_FILENAME}. Run build_plan_resume to retry.`,
    filesChanged: [],
    metadata: buildSummaryMetadata(orch.liveState),
  });
  reportBuildToChat({
    sessionId: orch.sessionId, opId: orch.opId, projectDir: orch.projectDir,
    // Every chunk on the base branch: the ones before this run's scope and the
    // ones landed in it, in whatever order (a chunk set aside leaves a gap).
    chunksCommitted: orch.scopeStartIdx + orch.landedChunks.size, totalChunks: orch.liveState.totalChunks,
    halt: { chunk: orch.liveState.currentChunk, reason: `the build orchestrator crashed: ${err.message}` },
    filesChanged: [],
  });
  logger.error(`[orchestrator] ${orch.opId} crashed: ${err.message}`);
}

// ── Public introspection ─────────────────────────────────────────────────

export function getActive(opId: string): ActiveOrchestration | undefined {
  return active.get(opId);
}

/** True when an orchestration for this project folder, however spelled, is
 *  live in THIS process. A build of another folder of its repository is not
 *  this project's; starting beside it is refused by startOrchestration. */
export function isActiveForProject(projectDir: string): boolean {
  return buildOfFolder(active.values(), projectDir) !== undefined;
}

/** `stopping`: the owner has paused or cancelled it and it is still winding down. */
export function listActive(): Array<{ opId: string; projectDir: string; sessionId: string; startedAt: number; stopping?: BuildStop }> {
  return Array.from(active.values()).map(o => ({
    opId: o.opId,
    projectDir: o.projectDir,
    sessionId: o.sessionId,
    startedAt: o.startedAt,
    ...(o.stop ? { stopping: o.stop } : {}),
  }));
}

/** Stop a running build for the owner: a pause keeps it resumable, a cancel
 *  ends it (run-control.ts). False when no build with this id is running. */
export function stopRun(opId: string, stop: BuildStop, why?: string): boolean {
  const o = active.get(opId);
  if (!o) return false;
  if (why && !o.stop) o.stopWhy = why;
  // A cancel overrides a pause still taking effect; a pause never downgrades a cancel.
  o.stop = stop === "cancelled" ? stop : o.stop ?? stop;
  o.abortController.abort();
  return true;
}
