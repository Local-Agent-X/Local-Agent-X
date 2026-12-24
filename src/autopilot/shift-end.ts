/**
 * The end of an autopilot shift: the boot proof, the Operation's final status,
 * the sidebar card's last state and the summary files.
 */

import { writeFileSync } from "node:fs";
import { join } from "node:path";
import type { Operation } from "./operation-types.js";
import type { AutopilotConfig, AutopilotState, BootProof } from "./types.js";
import { addOpEvent, persistOp } from "./operation-log.js";
import { buildRunSummary, renderSummaryMarkdown } from "./summary.js";
import { runEndOfShiftBootProof } from "./boot-proof.js";
import { gateDetailTail } from "../self-edit/gate-detail-tail.js";
import { broadcastProgress, broadcastCompleted } from "./sidebar-broadcast.js";

import { createLogger } from "../logger.js";
const logger = createLogger("autopilot.loop");

export interface EndedShift {
  finalState: AutopilotState;
  startedAtIso: string;
  selfEditCalls: number;
  workspaceDir: string;
  /** Aborted when developer_mode turns off; stops a boot proof in flight. */
  signal: AbortSignal;
}

/** Proves the shift's work boots, then records and announces how the shift ended. */
export async function reportShiftEnd(op: Operation, config: AutopilotConfig, shift: EndedShift): Promise<void> {
  const { finalState, startedAtIso, selfEditCalls, workspaceDir, signal } = shift;
  const bootProof = await proveShiftBoots(op, config, finalState, signal);

  // Build summary, persist, update Operation status
  const summary = buildRunSummary({
    opId: op.id,
    state: finalState,
    config,
    rounds: op.autopilotRounds || [],
    startedAt: startedAtIso,
    selfEditCalls,
    bootProof,
  });

  op.status = finalState === "error" ? "failed"
    : finalState === "interrupted" || finalState === "developer-mode-off" ? "cancelled"
    : "completed";
  op.completedAt = Date.now();
  addOpEvent(op, "done", renderSummaryMarkdown(summary));
  persistOp(op, workspaceDir);

  // Sidebar: surface the final state. The card flips from "working" to
  // completed/failed/cancelled and shows the one-line summary so the user
  // can see at a glance how the run ended without opening the report.
  const completedRounds = (op.autopilotRounds || []).length;
  const passedRounds = (op.autopilotRounds || []).filter(r => r.outcome === "passed").length;
  void broadcastCompleted(
    op.id,
    `${finalState} — ${completedRounds} rounds, ${passedRounds} passed${selfEditCalls > 0 ? `, ${selfEditCalls} self_edit calls` : ""}`,
    op.status === "completed",
  );

  // Persist a summary file alongside operation.json for easy review
  try {
    const opDir = join(workspaceDir, op.id);
    writeFileSync(join(opDir, "summary.json"), JSON.stringify(summary, null, 2), "utf-8");
    writeFileSync(join(opDir, "summary.md"), renderSummaryMarkdown(summary), "utf-8");
  } catch (e) {
    logger.warn(`[autopilot.loop] failed to write summary files: ${(e as Error).message}`);
  }
}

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
