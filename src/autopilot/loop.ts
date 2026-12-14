/**
 * runAutopilotLoop — orchestrates rounds for an autopilot Operation.
 *
 * Owns its own loop. Does NOT call startExecutor (the conductor's executor
 * is for pre-decomposed phase work, not dynamic round-style autopilot).
 * Reuses Operation only for persistence + events + status.
 */

import { writeFileSync, existsSync } from "node:fs";
import { join } from "node:path";
import { autopilotRecord, type Operation } from "./operation-types.js";
import { writeOperationRecord } from "../ops/operation-record-file.js";
import { AUTOPILOT_DONE_MARKER, type AutopilotConfig, type AutopilotState, type BootProof, type RoundResult } from "./types.js";
import { runAutopilotRound } from "./round-agent.js";
import { validateRound, partitionByScope } from "./validate.js";
import { commitRound } from "./commit.js";
import { buildRunSummary, renderSummaryMarkdown } from "./summary.js";
import { runEndOfShiftBootProof } from "./boot-proof.js";
import { gateDetailTail } from "../self-edit/gate-detail-tail.js";
import { releaseLock } from "./lock.js";
import { broadcastStarted, broadcastProgress, broadcastCompleted } from "./sidebar-broadcast.js";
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

  let round = 0;
  let noopRoundsInARow = 0;
  let totalSelfEditCalls = 0;
  let lastRound: { outcome: string; summary: string; buildError?: string } | undefined;

  let finalState: AutopilotState = "running";
  const shiftAbort = new AbortController();
  shiftAborts.set(op.id, shiftAbort);

  try {
    while (true) {
      // Top-of-loop exit checks
      if (developerModeOff()) {
        finalState = haltedByDeveloperMode(op, "no further round was started");
        break;
      }
      if (isStopRequested(op.id)) {
        logger.info(`[autopilot.loop] op ${op.id} interrupted by user`);
        finalState = "interrupted";
        break;
      }
      if (Date.now() >= deadline) {
        logger.info(`[autopilot.loop] op ${op.id} hit time deadline`);
        finalState = "deadline";
        break;
      }
      if (round >= config.maxRounds) {
        logger.info(`[autopilot.loop] op ${op.id} hit max-rounds (${config.maxRounds})`);
        finalState = "max-rounds";
        break;
      }
      if (noopRoundsInARow >= config.maxNoopRounds) {
        logger.info(`[autopilot.loop] op ${op.id} hit max-noop-rounds (${config.maxNoopRounds})`);
        finalState = "no-progress";
        break;
      }

      round++;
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
            selfEditUsed: totalSelfEditCalls,
            lastRound,
            wallClockMs: roundBudgetMs,
            signal: shiftAbort.signal,
          },
        );
      } catch (e) {
        const errMsg = (e as Error).message;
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
        appendRound(op, result, deps.workspaceDir);
        lastRound = { outcome: "agent-error", summary: result.summary };
        // Don't increment noop counter — agent error is a different failure mode.
        // Just continue to next round; if it keeps failing, max-rounds will stop it.
        continue;
      }

      totalSelfEditCalls += agentResult.selfEditCallsThisRound;

      if (developerModeOff()) {
        finalState = haltedByDeveloperMode(op, `round ${round} was stopped; nothing from it was validated or committed`);
        break;
      }

      // Validate (the AUTOPILOT_DONE round too: its final changes still land)
      const validation = await validateRound(config.worktreeName, config, shiftAbort.signal);
      if (validation.outcome === "stopped") {
        finalState = haltedByDeveloperMode(op, `round ${round}'s ${validation.detail}; nothing from it was committed`);
        break;
      }
      const partitioned = partitionByScope(validation.filesChanged, config.scope);
      const agentSummary = extractAgentSummary(agentResult.output);

      if (validation.outcome === "passed" && developerModeOff()) {
        finalState = haltedByDeveloperMode(op, `round ${round} passed validation but was not committed`);
        break;
      }
      const commitSha = validation.outcome === "passed"
        ? await commitRound({ worktreeName: config.worktreeName, round, topic: config.topic, agentSummary })
        : null;

      // AUTOPILOT_DONE check — clean exit
      if (agentResult.autopilotDone) {
        logger.info(`[autopilot.loop] op ${op.id} agent self-terminated: ${agentResult.doneReason}`);
        const result: RoundResult = {
          round,
          outcome: validation.outcome,
          summary: agentResult.doneReason || agentSummary,
          filesChanged: validation.filesChanged,
          filesInScope: partitioned.inScope,
          filesOutOfScope: partitioned.outOfScope,
          commitSha,
          durationMs: Date.now() - roundStartMs,
          startedAt: roundStartIso,
        };
        appendRound(op, result, deps.workspaceDir);
        finalState = "completed";
        break;
      }

      if (validation.outcome === "passed") {
        noopRoundsInARow = 0;
        addOpEvent(op, "progress", `Round ${round} passed (${commitSha?.slice(0, 8) || "no-sha"}, ${validation.filesChanged.length} files)`);
        void broadcastProgress(op.id, `✓ Round ${round} passed — ${validation.filesChanged.length} file${validation.filesChanged.length === 1 ? "" : "s"}, commit ${commitSha?.slice(0, 8) || "no-sha"}`);
      } else if (validation.outcome === "noop") {
        noopRoundsInARow++;
        addOpEvent(op, "info", `Round ${round} no-op (${noopRoundsInARow}/${config.maxNoopRounds})`);
        void broadcastProgress(op.id, `⏭ Round ${round} no-op (${noopRoundsInARow}/${config.maxNoopRounds})`);
      } else {
        // failed-build / failed-size / failed-test — already reverted
        addOpEvent(op, "error", `Round ${round} ${validation.outcome}: ${gateDetailTail(validation.detail, 200)}`);
        void broadcastProgress(op.id, `✗ Round ${round} ${validation.outcome}: ${gateDetailTail(validation.detail, 100)}`);
      }

      const result: RoundResult = {
        round,
        outcome: validation.outcome,
        summary: agentSummary || `(no summary; outcome=${validation.outcome})`,
        filesChanged: validation.filesChanged,
        filesInScope: partitioned.inScope,
        filesOutOfScope: partitioned.outOfScope,
        commitSha,
        durationMs: Date.now() - roundStartMs,
        startedAt: roundStartIso,
      };
      appendRound(op, result, deps.workspaceDir);

      lastRound = {
        outcome: validation.outcome,
        summary: agentSummary,
        buildError: validation.outcome === "failed-build" ? validation.detail : undefined,
      };
    }
  } catch (e) {
    logger.error(`[autopilot.loop] op ${op.id} fatal: ${(e as Error).message}`);
    finalState = "error";
    addOpEvent(op, "error", `Loop crashed: ${(e as Error).message}`);
  } finally {
    const bootProof = await proveShiftBoots(op, config, finalState, shiftAbort.signal);

    // Build summary, persist, update Operation status
    const summary = buildRunSummary({
      opId: op.id,
      state: finalState,
      config,
      rounds: op.autopilotRounds || [],
      startedAt: startedAtIso,
      selfEditCalls: totalSelfEditCalls,
      bootProof,
    });

    op.status = finalState === "error" ? "failed"
      : finalState === "interrupted" || finalState === "developer-mode-off" ? "cancelled"
      : "completed";
    op.completedAt = Date.now();
    addOpEvent(op, "done", renderSummaryMarkdown(summary));
    persistOp(op, deps.workspaceDir);

    // Sidebar: surface the final state. The card flips from "working" to
    // completed/failed/cancelled and shows the one-line summary so the user
    // can see at a glance how the run ended without opening the report.
    const completedRounds = (op.autopilotRounds || []).length;
    const passedRounds = (op.autopilotRounds || []).filter(r => r.outcome === "passed").length;
    void broadcastCompleted(
      op.id,
      `${finalState} — ${completedRounds} rounds, ${passedRounds} passed${totalSelfEditCalls > 0 ? `, ${totalSelfEditCalls} self_edit calls` : ""}`,
      op.status === "completed",
    );

    // Persist a summary file alongside operation.json for easy review
    try {
      const opDir = join(deps.workspaceDir, op.id);
      writeFileSync(join(opDir, "summary.json"), JSON.stringify(summary, null, 2), "utf-8");
      writeFileSync(join(opDir, "summary.md"), renderSummaryMarkdown(summary), "utf-8");
    } catch (e) {
      logger.warn(`[autopilot.loop] failed to write summary files: ${(e as Error).message}`);
    }

    activeOps.delete(op.id);
    shiftAborts.delete(op.id);
    clearStopRequest(op.id);
    releaseLock(op.id);

    logger.info(`[autopilot.loop] op ${op.id} done: state=${finalState}, rounds=${(op.autopilotRounds || []).length}`);
  }
}

// ── Helpers ───────────────────────────────────────────────────────────────

/**
 * End-of-shift boot proof. Per-round validation only proves the code BUILDS;
 * this proves it BOOTS. Run once, only when there's committed work to boot
 * (passed rounds), a build gate is configured, and the run ended naturally —
 * skipped on interrupt (user wants out fast), on developer_mode off (the proof
 * boots the branch's code) and on error (loop state is unreliable). Autopilot
 * never auto-merges to main, so a failed boot proof is a human-merge warning,
 * not a brick. The shift's signal stops a proof in flight.
 */
async function proveShiftBoots(
  op: Operation,
  config: AutopilotConfig,
  finalState: AutopilotState,
  signal: AbortSignal,
): Promise<BootProof | undefined> {
  const passedCount = (op.autopilotRounds || []).filter(r => r.outcome === "passed").length;
  const naturalEnd = finalState !== "interrupted" && finalState !== "error" && finalState !== "developer-mode-off";
  if (passedCount === 0 || config.buildCommand === null || !naturalEnd) return undefined;
  try {
    void broadcastProgress(op.id, "🔌 Boot proof: launching server + smoke check…");
    let bootProof = await runEndOfShiftBootProof(config, signal);
    if (signal.aborted) bootProof = { ...bootProof, status: "failed", detail: "Boot proof stopped: developer_mode was turned off." };
    logger.info(`[autopilot.loop] boot proof: ${bootProof.status} (${bootProof.durationMs}ms)`);
    addOpEvent(op, bootProof.status === "passed" ? "info" : "error",
      `Boot proof ${bootProof.status}: ${gateDetailTail(bootProof.detail, 200)}`);
    return bootProof;
  } catch (e) {
    logger.warn(`[autopilot.loop] boot proof threw: ${(e as Error).message}`);
    return { status: "failed", detail: `Boot proof error: ${(e as Error).message}`, durationMs: 0 };
  }
}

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

function addOpEvent(op: Operation, level: Operation["events"][number]["level"], message: string): void {
  op.events.push({ ts: Date.now(), level, message });
  // Cap event log to last 200 to bound memory.
  if (op.events.length > 200) op.events = op.events.slice(-200);
}

function persistOp(op: Operation, workspaceDir: string): void {
  try {
    const opDir = join(workspaceDir, op.id);
    if (!existsSync(opDir)) return;
    writeOperationRecord(opDir, JSON.stringify(autopilotRecord(op), null, 2));
  } catch (e) {
    logger.warn(`[autopilot.loop] persist failed: ${(e as Error).message}`);
  }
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
