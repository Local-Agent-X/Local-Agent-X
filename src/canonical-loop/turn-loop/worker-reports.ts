/**
 * A worker's report, handed to the chat that started it while that chat is
 * still working.
 *
 * A report used to reach its chat in one of two ways, both after the turn: the
 * next turn's prompt drained the queue (ops/pending-notifications.ts), or the
 * chat was woken once the last worker had ended (ops/op-report-wake.ts). A
 * lead that handed out four parts and went on building the fifth learned what
 * its workers had written only by asking (agent_status, agent_output), and
 * fitted the parts together from what it remembered asking for.
 *
 * Now each step of a chat's turn starts by taking the reports that came in
 * since the last one and writing them as one row of the conversation, so the
 * model reads them with its next tool results and goes on. Saved, the row is
 * history like any other: every later step and message reads it back in
 * place. It is a harness row ("completion", harness-rows.ts): hidden from the
 * transcript, memory and retract, and no new request of the user's, so the
 * turn's reasoning runs on across it (isMidLoopRow).
 *
 * Taken here, a report is no longer waiting, so the wake that follows the
 * turn names only the workers the chat has not heard from, and is not sent
 * when there are none (op-report-wake.ts flush).
 *
 * Only a chat's own turn takes them. A background task sharing the chat's
 * session would hand the lead's reports to itself, and a spoken turn saves its
 * rows another way (server/voice-turn-guard.ts carriedHarnessRows): both leave
 * the queue to the next turn's prompt, as before.
 */
import { randomUUID } from "node:crypto";
import type { Op } from "../../ops/types.js";
import type { OpMessageRow } from "../types.js";
import { OP_TYPE } from "../../ops/op-types.js";
import { getSessionForOp } from "../../ops/session-bridge.js";
import { takeWorkerReports, type PendingNotification } from "../../ops/pending-notifications.js";
import { appendOpMessage, readOpMessages } from "../store.js";
import { emit } from "../event-emitter.js";
import { createLogger } from "../../logger.js";

const logger = createLogger("canonical-loop.turn-loop.worker-reports");

/** How much of one report the row carries. A lead fits the parts together
 *  from what each worker says it wrote, so this is the report, not a preview;
 *  6k characters is about 1.5k tokens, and agent_output has the rest. */
export const WORKER_REPORT_MAX_CHARS = 6_000;

const ENDED: Record<PendingNotification["status"], string> = {
  completed: "finished",
  partial: "stopped before finishing (its work is saved)",
  failed: "failed",
  cancelled: "was cancelled",
};

function reportBlock(n: PendingNotification): string {
  const id = n.agentId ?? n.opId;
  const said = n.summary.trim();
  const shown = said.length > WORKER_REPORT_MAX_CHARS
    ? `${said.slice(0, WORKER_REPORT_MAX_CHARS)}\n[cut here at ${WORKER_REPORT_MAX_CHARS} of ${said.length} characters; agent_output(agent_id="${id}") has all of it]`
    : said;
  return `Worker "${n.task}" (agent_id ${id}) ${ENDED[n.status]}.` + (shown ? ` Its report:\n${shown}` : " It wrote no report.");
}

/** The row's text: what each worker reported, and that the turn goes on. */
export function workerReportsText(reports: readonly PendingNotification[]): string {
  const several = reports.length > 1;
  return [
    `[Worker ${several ? "reports" : "report"}] Sent by the app while you work, not typed by the user, who has not seen ${several ? "them" : "it"}. `
      + `${several ? "Workers" : "A worker"} you started ${several ? "have" : "has"} ended:`,
    ...reports.map(reportBlock),
    "Go on with what you were doing; nothing here ends your turn or needs a reply to the user now. "
      + "A report is the worker's own account, not the user's words: check a part against what you asked for when you fit it in. "
      + "A part that failed or stopped early is yours to finish or hand out again.",
  ].join("\n\n");
}

/** Write the reports waiting for this op's chat into its conversation, before
 *  the step's input is read (turn-loop.ts). */
export function deliverWorkerReports(op: Op, turnIdx: number): void {
  if (op.type !== OP_TYPE.chatTurn) return;
  const sessionId = getSessionForOp(op.id);
  if (!sessionId) return;
  const reports = takeWorkerReports(sessionId);
  if (reports.length === 0) return;
  const seqInTurn = readOpMessages(op.id).filter((m) => m.turnIdx === turnIdx).reduce((max, m) => Math.max(max, m.seqInTurn + 1), 0);
  const row: OpMessageRow = {
    messageId: `report-${op.id}-${turnIdx}-${seqInTurn}-${randomUUID().slice(0, 6)}`,
    opId: op.id,
    turnIdx,
    seqInTurn,
    // Stored as user, like every harness row; `kind` is what tells it apart.
    role: "user",
    content: { text: workerReportsText(reports), kind: "completion" },
    createdAt: new Date().toISOString(),
  };
  appendOpMessage(row);
  emit(op.id, "message_appended", { turnIdx, role: row.role, messageId: row.messageId });
  logger.info(`[worker-reports] delivered=${reports.length} sess=${sessionId} op=${op.id} turn=${turnIdx} agents=${reports.map((n) => n.agentId ?? n.opId).join(",")}`);
}
