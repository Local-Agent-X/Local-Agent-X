/**
 * runAutopilotLoop — orchestrates rounds for an autopilot Operation.
 *
 * Owns its own loop. Does NOT call startExecutor (the conductor's executor
 * is for pre-decomposed phase work, not dynamic round-style autopilot).
 * Reuses Operation only for persistence + events + status.
 */

import type { Operation } from "./operation-types.js";
import { addOpEvent, persistOp } from "./operation-log.js";
import { AUTOPILOT_DONE_MARKER, type AutopilotConfig, type AutopilotState, type RoundOutcome, type RoundResult } from "./types.js";
import { runAutopilotRound, type RoundAgentOptions } from "./round-agent.js";
import { validateRound, partitionByScope } from "./validate.js";
import { commitRound } from "./commit.js";
import { reportShiftEnd } from "./shift-end.js";
import { gateDetailTail } from "../self-edit/gate-detail-tail.js";
import { releaseLock } from "./lock.js";
import { broadcastStarted, broadcastProgress } from "./sidebar-broadcast.js";
import { getSetting, onSettingsSaved } from "../settings.js";
import type { StartAutopilotDeps } from "./start.js";

import { createLogger } from "../logger.js";
const logger = createLogger("autopilot.loop");

// ── Stop signal registry ──────────────────────────────────────────────────
//
// POST /api/autopilot/stop/:id sets the flag. Loop checks at top of each
// round. v1 = "finish current round, then stop". v2 will add Kill (immediate
// AbortSignal + subprocess teardown).

const stopRequested = new Set<string>();

export function requestStop(opId: string): boolean {
  if (!stopRequested.has(opId)) {
    stopRequested.add(opId);
    logger.info(`[autopilot.loop] stop requested for ${opId}`);
    return true;
  }
  return false;
}

export function isStopRequested(opId: string): boolean {
  return stopRequested.has(opId);
}

function clearStopRequest(opId: string): void {
  stopRequested.delete(opId);
}

// ── Active operations registry (for status endpoint) ──────────────────────

const activeOps = new Map<string, Operation>();

export function getActiveAutopilotOp(opId: string): Operation | null {
  return activeOps.get(opId) || null;
}

export function listActiveAutopilotOps(): Operation[] {
  return [...activeOps.values()];
}

// ── Developer-mode halt ───────────────────────────────────────────────────
//
// Rounds edit and build this install's own source, which needs developer_mode.
// The loop re-reads the setting before each round, before validating (the
// build runs the round's code) and before committing. Turning the setting off
// also aborts the shift's signal, which the round in flight (through its
// canonical op), a validation build or test, and the end-of-shift boot proof
// all run under, so whatever is running stops now rather than when it would
// have ended.

const shiftAborts = new Map<string, AbortController>();

function developerModeOff(): boolean {
  return getSetting("developer_mode") !== true;
}

/** Stops every running shift when developer_mode is off. Runs after every
 *  settings write (the one seam both Settings and the `setting` tool use). */
export function haltAutopilotsIfDeveloperModeOff(): void {
  if (!developerModeOff()) return;
  for (const [opId, controller] of shiftAborts) {
    if (controller.signal.aborted) continue;
    logger.info(`[autopilot.loop] developer_mode off — stopping the shift of ${opId}`);
    controller.abort();
  }
}
onSettingsSaved(() => haltAutopilotsIfDeveloperModeOff());

// ── Main loop ─────────────────────────────────────────────────────────────

/** What one round leaves for the next, and for the end of the shift. */
interface ShiftProgress {
  round: number;
  noopRoundsInARow: number;
  totalSelfEditCalls: number;
  lastRound: RoundAgentOptions["lastRound"];
}

export async function runAutopilotLoop(op: Operation, deps: StartAutopilotDeps): Promise<void> {
  const config = op.autopilot;
  if (!config) {
    logger.error(`[autopilot.loop] op ${op.id} has no autopilot config — refusing to run`);
    return;
  }

  activeOps.set(op.id, op);
  const startedAtIso = new Date().toISOString();
  const startMs = Date.now();
  const deadline = startMs + config.durationMs;

  // Surface the autopilot card in the AGENTS sidebar immediately. Any
  // connected browser tab gets a live "Autopilot: <topic>" tile to watch.
  void broadcastStarted(op.id, config.topic);

  const progress: ShiftProgress = { round: 0, noopRoundsInARow: 0, totalSelfEditCalls: 0, lastRound: undefined };

  let finalState: AutopilotState = "running";
  const shiftAbort = new AbortController();
  shiftAborts.set(op.id, shiftAbort);

  try {
    while (finalState === "running") {
      // Top-of-loop exit checks
      finalState = stateBeforeNextRound(op, config, deadline, progress);
      if (finalState !== "running") break;
      finalState = await runShiftRound(op, config, deps, deadline, progress, shiftAbort.signal);
    }
  } catch (e) {
    logger.error(`[autopilot.loop] op ${op.id} fatal: ${(e as Error).message}`);
    finalState = "error";
    addOpEvent(op, "error", `Loop crashed: ${(e as Error).message}`);
  } finally {
    await reportShiftEnd(op, config, {
      finalState,
      startedAtIso,
      selfEditCalls: progress.totalSelfEditCalls,
      workspaceDir: deps.workspaceDir,
      signal: shiftAbort.signal,
    });

    activeOps.delete(op.id);
    shiftAborts.delete(op.id);
    clearStopRequest(op.id);
    releaseLock(op.id);

    logger.info(`[autopilot.loop] op ${op.id} done: state=${finalState}, rounds=${(op.autopilotRounds || []).length}`);
  }
}

/** The state that ends the shift before another round starts, or "running". */
function stateBeforeNextRound(
  op: Operation,
  config: AutopilotConfig,
  deadline: number,
  progress: ShiftProgress,
): AutopilotState {
  if (developerModeOff()) {
    return haltedByDeveloperMode(op, "no further round was started");
  }
  if (isStopRequested(op.id)) {
    logger.info(`[autopilot.loop] op ${op.id} interrupted by user`);
    return "interrupted";
  }
  if (Date.now() >= deadline) {
    logger.info(`[autopilot.loop] op ${op.id} hit time deadline`);
    return "deadline";
  }
  if (progress.round >= config.maxRounds) {
    logger.info(`[autopilot.loop] op ${op.id} hit max-rounds (${config.maxRounds})`);
    return "max-rounds";
  }
  if (progress.noopRoundsInARow >= config.maxNoopRounds) {
    logger.info(`[autopilot.loop] op ${op.id} hit max-noop-rounds (${config.maxNoopRounds})`);
    return "no-progress";
  }
  return "running";
}

/** Runs, validates, commits and records one round. Returns "running" when the
 *  shift goes on to the next round, or the state that ended it. */
async function runShiftRound(
  op: Operation,
  config: AutopilotConfig,
  deps: StartAutopilotDeps,
  deadline: number,
  progress: ShiftProgress,
  signal: AbortSignal,
): Promise<AutopilotState> {
  const round = ++progress.round;
  const roundStartIso = new Date().toISOString();
  const roundStartMs = Date.now();
  const timeRemainingMs = Math.max(0, deadline - roundStartMs);

  addOpEvent(op, "progress", `Round ${round} starting (${Math.round(timeRemainingMs / 60_000)} min left)`);
  persistOp(op, deps.workspaceDir);
  void broadcastProgress(op.id, `▶ Round ${round} starting (${Math.round(timeRemainingMs / 60_000)} min budget left)`);

  // Bound the round agent by the remaining time budget. Without this,
  // a thrashing agent (e.g. tool retry loop) could run far past the
  // deadline because the deadline check only fires at top-of-loop.
  // Add a 30s buffer so the loop's own validation/commit gates don't
  // get cut off when the agent hands back near-instant. Threaded into
  // canonical's per-op wallClockMs — the runner issues opCancel on
  // expiry so canonical's state machine stays consistent.
  const roundBudgetMs = Math.max(60_000, timeRemainingMs - 30_000);

  // Spawn the round agent
  let agentResult;
  try {
    agentResult = await runAutopilotRound(
      {
        config: deps.config,
        apiKey: deps.apiKey,
        model: deps.model,
        provider: deps.provider,
        allTools: deps.allTools,
      },
      {
        opId: op.id,
        autopilot: config,
        round,
        timeRemainingMs,
        roundsCompleted: round - 1,
        selfEditUsed: progress.totalSelfEditCalls,
        lastRound: progress.lastRound,
        wallClockMs: roundBudgetMs,
        signal,
      },
    );
  } catch (e) {
    const crash = recordAgentCrash(op, round, (e as Error).message, roundStartIso, roundStartMs, deps.workspaceDir);
    progress.lastRound = { outcome: "agent-error", summary: crash.summary };
    // Don't increment noop counter — agent error is a different failure mode.
    // Just continue to next round; if it keeps failing, max-rounds will stop it.
    return "running";
  }

  progress.totalSelfEditCalls += agentResult.selfEditCallsThisRound;

  if (developerModeOff()) {
    return haltedByDeveloperMode(op, `round ${round} was stopped; nothing from it was validated or committed`);
  }

  const landing = await validateAndCommitRound(op, config, round, agentResult.output, signal);
  if ("haltedAs" in landing) return landing.haltedAs;
  const { outcome, detail, filesChanged, partitioned, agentSummary, commitSha } = landing;

  // AUTOPILOT_DONE check — clean exit
  if (agentResult.autopilotDone) {
    logger.info(`[autopilot.loop] op ${op.id} agent self-terminated: ${agentResult.doneReason}`);
    const result: RoundResult = {
      round,
      outcome,
      summary: agentResult.doneReason || agentSummary,
      filesChanged,
      filesInScope: partitioned.inScope,
      filesOutOfScope: partitioned.outOfScope,
      commitSha,
      durationMs: Date.now() - roundStartMs,
      startedAt: roundStartIso,
    };
    appendRound(op, result, deps.workspaceDir);
    return "completed";
  }

  progress.noopRoundsInARow = outcome === "passed" ? 0
    : outcome === "noop" ? progress.noopRoundsInARow + 1
    : progress.noopRoundsInARow;
  announceRoundOutcome(op, config, round, landing, progress.noopRoundsInARow);

  const result: RoundResult = {
    round,
    outcome,
    summary: agentSummary || `(no summary; outcome=${outcome})`,
    filesChanged,
    filesInScope: partitioned.inScope,
    filesOutOfScope: partitioned.outOfScope,
    commitSha,
    durationMs: Date.now() - roundStartMs,
    startedAt: roundStartIso,
  };
  appendRound(op, result, deps.workspaceDir);

  progress.lastRound = {
    outcome,
    summary: agentSummary,
    buildError: outcome === "failed-build" ? detail : undefined,
  };
  return "running";
}

/** Logs a round whose agent threw and appends it to the op's rounds. */
function recordAgentCrash(
  op: Operation,
  round: number,
  errMsg: string,
  roundStartIso: string,
  roundStartMs: number,
  workspaceDir: string,
): RoundResult {
  logger.error(`[autopilot.loop] round ${round} agent error: ${errMsg}`);
  const result: RoundResult = {
    round,
    outcome: "agent-error",
    summary: `Agent crashed: ${errMsg}`,
    filesChanged: [],
    filesInScope: [],
    filesOutOfScope: [],
    commitSha: null,
    durationMs: Date.now() - roundStartMs,
    startedAt: roundStartIso,
  };
  appendRound(op, result, workspaceDir);
  return result;
}

interface LandedRound {
  outcome: RoundOutcome;
  detail: string;
  filesChanged: string[];
  partitioned: ReturnType<typeof partitionByScope>;
  agentSummary: string;
  commitSha: string | null;
}

/** Validates what the round agent left in the worktree and commits it when it
 *  passed, unless developer_mode went off meanwhile. */
async function validateAndCommitRound(
  op: Operation,
  config: AutopilotConfig,
  round: number,
  agentOutput: string,
  signal: AbortSignal,
): Promise<LandedRound | { haltedAs: AutopilotState }> {
  // Validate (the AUTOPILOT_DONE round too: its final changes still land)
  const validation = await validateRound(config.worktreeName, config, signal);
  if (validation.outcome === "stopped") {
    return { haltedAs: haltedByDeveloperMode(op, `round ${round}'s ${validation.detail}; nothing from it was committed`) };
  }
  const partitioned = partitionByScope(validation.filesChanged, config.scope);
  const agentSummary = extractAgentSummary(agentOutput);

  if (validation.outcome === "passed" && developerModeOff()) {
    return { haltedAs: haltedByDeveloperMode(op, `round ${round} passed validation but was not committed`) };
  }
  const commitSha = validation.outcome === "passed"
    ? await commitRound({ worktreeName: config.worktreeName, round, topic: config.topic, agentSummary })
    : null;
  return {
    outcome: validation.outcome,
    detail: validation.detail,
    filesChanged: validation.filesChanged,
    partitioned,
    agentSummary,
    commitSha,
  };
}

/** Puts the round's outcome in the op's event log and on its sidebar card. */
function announceRoundOutcome(
  op: Operation,
  config: AutopilotConfig,
  round: number,
  { outcome, detail, filesChanged, commitSha }: LandedRound,
  noopRoundsInARow: number,
): void {
  if (outcome === "passed") {
    addOpEvent(op, "progress", `Round ${round} passed (${commitSha?.slice(0, 8) || "no-sha"}, ${filesChanged.length} files)`);
    void broadcastProgress(op.id, `✓ Round ${round} passed — ${filesChanged.length} file${filesChanged.length === 1 ? "" : "s"}, commit ${commitSha?.slice(0, 8) || "no-sha"}`);
  } else if (outcome === "noop") {
    addOpEvent(op, "info", `Round ${round} no-op (${noopRoundsInARow}/${config.maxNoopRounds})`);
    void broadcastProgress(op.id, `⏭ Round ${round} no-op (${noopRoundsInARow}/${config.maxNoopRounds})`);
  } else {
    // failed-build / failed-size / failed-test — already reverted
    addOpEvent(op, "error", `Round ${round} ${outcome}: ${gateDetailTail(detail, 200)}`);
    void broadcastProgress(op.id, `✗ Round ${round} ${outcome}: ${gateDetailTail(detail, 100)}`);
  }
}

// ── Helpers ───────────────────────────────────────────────────────────────

function haltedByDeveloperMode(op: Operation, detail: string): AutopilotState {
  logger.info(`[autopilot.loop] op ${op.id} stopped: developer_mode is off — ${detail}`);
  addOpEvent(op, "info", `Stopped: developer_mode is off — ${detail}.`);
  return "developer-mode-off";
}

function appendRound(op: Operation, round: RoundResult, workspaceDir: string): void {
  if (!op.autopilotRounds) op.autopilotRounds = [];
  op.autopilotRounds.push(round);
  persistOp(op, workspaceDir);
}

/** Pull a one-line summary from the agent's output. Skips the AUTOPILOT_DONE line. */
function extractAgentSummary(output: string): string {
  if (!output) return "";
  const lines = output.split("\n").map(l => l.trim()).filter(Boolean);
  // Prefer the first non-AUTOPILOT_DONE line.
  for (const line of lines) {
    if (line.startsWith(AUTOPILOT_DONE_MARKER)) continue;
    return line.slice(0, 280);
  }
  return lines[0]?.slice(0, 280) || "";
}
