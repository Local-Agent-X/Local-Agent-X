/**
 * A run that ends on its reply to a message it was interrupted by.
 *
 * A message sent while a run is working is read at the run's next step
 * (inject-drain.ts), and the model's answer to it looks to the loop like any
 * reply that ends a run: text and no tool call. A model that answers and goes
 * back to work in the same reply never gets here. One that answers and stops
 * leaves the work it was interrupted in where it stood. Live 2026-12-30:
 * gpt-6.2-sol was two minutes into a website redesign, was asked whether a
 * loading screen could draw a legal claim, answered, and the run ended with
 * all three of its plan steps open until the user wrote "ok well keep working".
 *
 * Nothing here reads the message or the reply. The note goes out on what the
 * loop itself recorded:
 *   1. the run was still going when the message was read: the step before
 *      called a tool, or its reply was stopped for the message. A reply that
 *      ran to its end with no tool call is the model stopping by its own
 *      account, whatever kept the run open after it, and a message read next
 *      follows that reply rather than interrupting work;
 *   2. it was doing something before the message: it had landed a change or
 *      holds open steps it laid out itself, or it had called a tool at all;
 *   3. it has not gone on since, so it neither went back to that work nor took
 *      the message as new work. After a change or with open steps, going on is
 *      a change: a lookup made to answer the message is part of the answer.
 *      After calls that changed nothing, going on is any call: a run that was
 *      looking things up and looks up more is still at it;
 *   4. the app has sent it no note since, and this is the first reply that
 *      would end the run.
 * Whether the message asked for the work to stop is the model's to read: the
 * note says what happened and leaves both ways open.
 *
 * (2) once asked for a landed change or open steps, so that a question the
 * user sharpened while the answer was being looked up drew no note. Live
 * 2026-12-31: gpt-6.2-sol was setting up a Google sign-in through the browser,
 * six page actions in and none of them a change by the committing rule, was
 * asked why it had switched routes, answered, and the run ended. Work done
 * through calls that land nothing (a browser, a search, a read-through) is
 * work, and the sharpened question now draws the note when the answer follows
 * with no call in between.
 *
 * Kept in memory per op (middlewares/state.ts, dropped when the op ends), and
 * read back from the op's stored steps the first time a process asks: a run
 * resumed after a restart knows what the one before it knew.
 */
import type { Op } from "../../ops/types.js";
import type { ToolCallSummary } from "../types.js";
import { readCanonicalEvents, readOpMessages, readOpTurns } from "../store.js";
import { isMidTurnMessageRow } from "../public/message-ids.js";
import { getMiddlewareState } from "../middlewares/state.js";
import { isLedgerTool, rowCommittedSubstantiveWork, type OpTurnToolSummary } from "../../committing-tool-check.js";
import { isMemoryWrite } from "../../tool-registry.js";

interface StepRecord {
  /** The step whose reply was stopped for a waiting message. */
  cutOffAt: number;
  /** The step whose reply the model ended itself. */
  replyEndedAt: number;
  /** The step a message was read on while the run was still going; null once
   *  a reply after it has been judged, or when none was. */
  readAt: number | null;
}

const NONE = -1;

/**
 * The record as the op's stored steps give it, for a process that has none: a
 * new op (nothing stored, nothing found) or one resumed after a restart. The
 * same three facts the notes below set, read from where each is kept: a
 * stopped reply on its turn row, a reply that ended as a turn with no tool
 * call or a `reopen` fire, a message as its row. The latest message that
 * interrupted work is pending again; judging it twice sends nothing twice,
 * because the note it drew the first time is itself a note sent since.
 */
function storedRecord(opId: string): StepRecord {
  const turns = new Map(readOpTurns(opId).map((turn) => [turn.turnIdx, turn]));
  if (turns.size === 0) return { cutOffAt: NONE, replyEndedAt: NONE, readAt: null };
  const messageSteps = [...new Set(readOpMessages(opId).filter((row) => isMidTurnMessageRow(row.messageId)).map((row) => row.turnIdx))];
  const reopened = new Set(messageSteps.length === 0 ? [] : readCanonicalEvents(opId)
    .filter((event) => event.type === "middleware_fired" && (event.body as { outcome?: unknown }).outcome === "reopen")
    .map((event) => (event.body as { turnIdx?: unknown }).turnIdx));
  const cutOff = (turnIdx: number): boolean => turns.get(turnIdx)?.cutOffByUser === true;
  const replyEnded = (turnIdx: number): boolean => {
    const turn = turns.get(turnIdx);
    return !!turn && ((turn.toolCallSummary ?? []).length === 0 || reopened.has(turnIdx));
  };
  const last = Math.max(...turns.keys());
  const interrupted = messageSteps.filter((step) => step > 0 && (cutOff(step - 1) || !replyEnded(step - 1)));
  return {
    cutOffAt: cutOff(last) ? last : NONE,
    replyEndedAt: replyEnded(last) ? last : NONE,
    readAt: interrupted.length > 0 ? Math.max(...interrupted) : null,
  };
}

function recordOf(opId: string): StepRecord {
  return getMiddlewareState<StepRecord>(opId, "interrupted-work", () => storedRecord(opId));
}

/** This step's reply was stopped so a waiting message could be read
 *  (TurnResult.cutOffByUser). Whatever it had written, it had not finished. */
export function noteStepCutOff(opId: string, turnIdx: number): void {
  recordOf(opId).cutOffAt = turnIdx;
}

/** The model ended its reply on this step: it called no tool, or it said it
 *  was done and only a waiting message kept the run open (after-commit.ts). */
export function noteReplyEnded(opId: string, turnIdx: number): void {
  recordOf(opId).replyEndedAt = turnIdx;
}

/**
 * A message is being read at the top of this step. The run was still going
 * unless nothing had run yet, or the model had ended its reply on the step
 * before. A message that follows a finished reply interrupts nothing, and
 * leaves an earlier interruption as it stood. A reply stopped for the message
 * had not finished, whatever it had written.
 */
export function noteMessageRead(opId: string, turnIdx: number): void {
  if (turnIdx === 0) return;
  const record = recordOf(opId);
  const before = turnIdx - 1;
  const replyHadEnded = record.replyEndedAt === before && record.cutOffAt !== before;
  if (!replyHadEnded) record.readAt = turnIdx;
}

export const INTERRUPTED_WORK_NOTE =
  "A message arrived while this run was still working, and the reply you just wrote would end the run. " +
  "Nothing has been changed since that message was read, so the work it interrupted stands where it was. " +
  "If the message asked you to stop, wait or change direction, do as it says and end here. " +
  "If it did not, that work is still yours to finish: carry on with it now, and do not repeat your reply.";

/** A change to the user's work. The agent's own memory is not: an answer often
 *  saves something it learned, and that is not going back to work. */
const landed = (call: OpTurnToolSummary): boolean => rowCommittedSubstantiveWork(call) && !isMemoryWrite(call.tool);

/** A call that ran on the request, whether or not it changed anything: not the
 *  run's own step list, not its memory, and not one that was refused. */
const ran = (call: OpTurnToolSummary): boolean =>
  call.resultStatus === "ok" && !isLedgerTool(call.tool) && !isMemoryWrite(call.tool);

/**
 * The note for a reply that would end the run, or null. Asked once per
 * interruption: the first such reply after the message settles it either way,
 * so a model told once is not told again. `holdsOpenSteps` is the step list's
 * answer (middlewares/open-steps.ts endsWithOpenSteps), asked only when the
 * run had landed nothing before the message. Without either, the run's calls
 * are what it was doing, and any call since the message is it going on.
 */
export function interruptedWorkNote(
  op: Pick<Op, "id">,
  toolSummary: readonly ToolCallSummary[],
  holdsOpenSteps: () => boolean,
): string | null {
  const record = recordOf(op.id);
  const readAt = record.readAt;
  if (readAt === null) return null;
  record.readAt = null;

  const turns = readOpTurns(op.id);
  const within = (from: number, to: number, did: (call: OpTurnToolSummary) => boolean): boolean =>
    turns.some((turn) => turn.turnIdx >= from && turn.turnIdx < to && (turn.toolCallSummary ?? []).some(did));
  if (within(readAt, Infinity, landed) || toolSummary.some(landed)) return null;
  if (!within(0, readAt, landed) && !holdsOpenSteps()) {
    if (!within(0, readAt, ran) || within(readAt, Infinity, ran) || toolSummary.some(ran)) return null;
  }
  const notedSince = readOpMessages(op.id).some((row) =>
    row.turnIdx > readAt && (row.content as { kind?: unknown } | null)?.kind === "nudge");
  return notedSince ? null : INTERRUPTED_WORK_NOTE;
}
