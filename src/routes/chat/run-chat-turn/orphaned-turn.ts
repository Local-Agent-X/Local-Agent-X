/**
 * A chat turn whose server stopped under it still reaches its chat.
 *
 * A chat is written to disk when its turn ends (persistTurnState, called by
 * runCanonicalChat). A restart or crash kills that caller with the process, so
 * the turn's work, committed turn by turn to its op, never reached the chat: a
 * phone chat cut off on its first turn left no chat at all, and the phone's list
 * lost it (2026-11-18). On restart the op is recovered and ends (resumed and
 * done, or failed); when no live request in this process owns it, its committed
 * rows are folded into the chat here, through the same persistTurnState, with
 * the interrupted boundary when it did not finish.
 *
 * Until then it holds its chat in the turn lock like any turn, so a message sent
 * meanwhile joins it, or replaces it, and never runs beside it. That hold ends
 * by itself (checkHolds) when nothing carries the turn on after all. A turn that
 * ended, with the process gone before its chat was written (ops/unsaved-turns.ts),
 * holds it for as long as that save takes.
 *
 * A turn cut off before its op was submitted is carried on by nothing: its
 * message is saved into its chat as not answered (saveUnansweredTurns).
 */
import { join } from "node:path";
import type { ServerContext } from "../../../server-context.js";
import type { Op } from "../../../ops/types.js";
import { failUnsubmittedOp, isHeldByScheduler, isLeaseExpired, isTerminalState, opCancel, registerTerminalObserver, sweepRecovers } from "../../../canonical-loop/index.js";
import { interruptedTurnGone, interruptedTurnSaving, resumingChatTurns, unsubmittedChatTurns } from "../../../canonical-loop/public/interrupted-messages.js";
import { isSeededHistoryRow } from "../../../canonical-loop/public/message-ids.js";
import { readOp } from "../../../ops/op-store.js";
import { opGaveChatBack } from "../../../ops/session-bridge.js";
import { OP_TYPE } from "../../../ops/op-types.js";
import { isTurnUnsaved, noteTurnSaved } from "../../../ops/unsaved-turns.js";
import { onceChatWritten } from "../../../memory/chat-writes.js";
import { messageIdsOf } from "../../../broker-transport/vendor/message-ids.js";
import { settleCompaction } from "../../../session/compaction-hold.js";
import { erasedSessions } from "../../../sync/session-tombstones.js";
import { acquireTurn, RECOVERED_TURN, releaseTurn } from "../../../session/turn-lock.js";
import { createLogger } from "../../../logger.js";

const logger = createLogger("routes.chat.orphaned-turn");

/** Chat-turn ops a live runCanonicalChat in this process will save itself. */
const owned = new Set<string>();

export function claimChatTurn(opId: string): void { owned.add(opId); }
export function releaseChatTurn(opId: string): void { owned.delete(opId); }

/** Whether the chat already holds this op's rows (saved before, or by its owner). */
async function alreadySaved(op: Op, ctx: ServerContext): Promise<"saved" | "nothing committed" | false> {
  const { readOpMessages } = await import("../../../canonical-loop/index.js");
  const { messageProvenance } = await import("../../../memory/session-message-provenance.js");
  const ids = new Set(readOpMessages(op.id).filter((r) => !isSeededHistoryRow(r.messageId)).map((r) => r.messageId));
  if (ids.size === 0) return "nothing committed";
  const session = ctx.getOrCreateSession(op.sessionId!);
  return session.messages.some((m) => {
    const id = messageProvenance(m as object)?.id;
    return id !== undefined && ids.has(id);
  }) && "saved";
}

/** Whether the owner erased the chat, or deleted it from their lists, after this
 *  turn began. An id is used again (a WhatsApp chat): a later turn is the new chat's. */
function removedSince(op: Op, ctx: ServerContext): boolean {
  const removedAt = Math.max(
    erasedSessions(join(ctx.dataDir, "sync-repo")).get(op.sessionId!) ?? -Infinity,
    ctx.getOrCreateSession(op.sessionId!).removedAt ?? -Infinity,
  );
  return removedAt > -Infinity && !(Date.parse(op.createdAt) > removedAt);
}

/** Fold an ended chat turn nobody here owns into its chat. */
export async function saveOrphanedChatTurn(op: Op, finished: boolean, ctx: ServerContext): Promise<boolean> {
  if (op.type !== OP_TYPE.chatTurn || !op.sessionId || owned.has(op.id)) return false;
  if (op.savedIsNoted && !isTurnUnsaved(op.id)) return false; // what the chat no longer has was taken back
  if (await alreadySaved(op, ctx)) return false;
  if (removedSince(op, ctx)) return false;
  const { persistTurnState } = await import("./canonical-run.js");
  const session = ctx.getOrCreateSession(op.sessionId);
  if (session.messages.length === 0) {
    // Named in memory when the turn started, which died with the process.
    const { titleFromFirstMessage } = await import("../../../session/chat-title.js");
    session.title = titleFromFirstMessage(op.task);
  }
  await persistTurnState({
    canonicalOpId: op.id, message: op.task, assistantText: "",
    session, ctx, sessionId: op.sessionId,
    images: [], interrupted: !finished,
  });
  logger.info(`[orphaned-turn] saved ${op.id} into ${op.sessionId} (${finished ? "finished" : "cut off"})`);
  return true;
}

/** A recovered turn that holds its chat. */
interface RecoveredHold {
  op: Pick<Op, "id" | "sessionId">;
  slot: AbortSignal;
  /** When something was last seen carrying it on. */
  carriedAt: number;
  /** It ended, and is being saved since then; `saved` ends that. */
  saving?: { since: number; saved: () => void };
}
const holding = new Map<string, RecoveredHold>();

/** The restart sweep, and the janitor after it, take an op up within seconds of
 *  its lease running out. One that nothing drives for this long is not coming back. */
export const NOT_CARRIED_ON_MS = 3 * 60_000;
/** A save that takes longer hangs, and the chat goes on without it. */
export const SAVE_HANGS_MS = 60_000;
const HOLD_CHECK_MS = 10_000;
let serverCtx: (() => ServerContext) | undefined;
let holdChecks: ReturnType<typeof setInterval> | undefined;

/** The turns a restart cut off carry on: each takes its chat's slot. Before the
 *  sweep that resumes them. In a chat where a newer turn already runs, the old
 *  one is replaced, as that turn's message would have had it been running. */
export function holdInterruptedChats(): void {
  for (const { opId, sessionId } of resumingChatTurns()) {
    if (owned.has(opId)) continue;
    const slot = new AbortController();
    if (!acquireTurn(sessionId, slot, RECOVERED_TURN)) {
      cancel(opId, "newer-turn");
      saveIfOver(opId);
      continue;
    }
    holding.set(opId, { op: { id: opId, sessionId }, slot: slot.signal, carriedAt: Date.now() });
    slot.signal.addEventListener("abort", () => { cancel(opId, "turn-lock"); }, { once: true });
    saveIfOver(opId);
  }
  if (holding.size === 0 || holdChecks) return;
  holdChecks = setInterval(checkHolds, HOLD_CHECK_MS);
  holdChecks.unref?.();
}

/** A turn that ended before this process started: no end of it will be told. */
function saveIfOver(opId: string): void {
  let op: Op | null = null;
  try { op = readOp(opId); } catch { return; } // the checks on its hold see to it
  if (op && isTerminalState(op.canonical?.state)) saveRecoveredTurn(op, op.canonical?.state === "succeeded");
}

/** One op that cannot be written to must not keep the other chats from theirs. */
function cancel(opId: string, why: string): void {
  try { opCancel(opId, why); } catch (e) { logger.warn(`[orphaned-turn] could not cancel ${opId}: ${(e as Error).message}`); }
}

/** Every hold ends, whoever fails to do their part: the op's end may never be
 *  told of, its save may hang, and nothing may be driving it. */
function checkHolds(): void {
  for (const hold of [...holding.values()]) {
    const over = holdIsOver(hold);
    if (!over) continue;
    logger.warn(`[orphaned-turn] ${hold.op.id} gives ${hold.op.sessionId} back: ${over}`);
    letGo(hold);
  }
  if (holding.size > 0 || !holdChecks) return;
  clearInterval(holdChecks);
  holdChecks = undefined;
}

/** Why the hold must end now, or null while it stands. */
function holdIsOver(hold: RecoveredHold): string | null {
  if (hold.saving) return Date.now() - hold.saving.since > SAVE_HANGS_MS ? "its save hangs" : null;
  let op: Op | null = null;
  try { op = readOp(hold.op.id); } catch { /* unreadable: gone */ }
  if (!op) return "its op is gone";
  const state = op.canonical?.state;
  if (isTerminalState(state)) { saveRecoveredTurn(op, state === "succeeded"); return null; }
  if (!sweepRecovers(op)) return `its op is ${state ?? "unsubmitted"}`;
  if (isHeldByScheduler(op.id) || (op.canonical?.leaseOwner && !isLeaseExpired(op))) hold.carriedAt = Date.now();
  if (Date.now() - hold.carriedAt <= NOT_CARRIED_ON_MS) return null;
  cancel(op.id, "not-carried-on");
  return "nothing carries it on";
}

function letGo(hold: RecoveredHold): void {
  holding.delete(hold.op.id);
  hold.saving?.saved();
  opGaveChatBack(hold.op.id);
  releaseTurn(hold.op.sessionId, hold.slot);
}

/** An op ended that no request here saves: its chat gets it, then its slot back. */
function saveRecoveredTurn(op: Op, finished: boolean): void {
  const hold = holding.get(op.id);
  if (hold?.saving) return;
  // The chat knows the turn's messages once its file is written.
  const saved = interruptedTurnSaving(op.id);
  if (hold) hold.saving = { since: Date.now(), saved };
  void (async () => {
    try {
      if (!serverCtx) throw new Error("no server to save it with");
      const wrote = await saveOrphanedChatTurn(op, finished, serverCtx());
      if (wrote) await onceOnDisk(op, serverCtx(), () => noteTurnSaved(op.id));
      else noteTurnSaved(op.id);
      interruptedTurnGone(op.id);
    } catch (e) {
      logger.warn(`[orphaned-turn] could not save ${op.id}: ${(e as Error).message}`);
    } finally {
      saved();
      if (hold) letGo(hold);
    }
  })();
}

/** The chat's write is over; `then`, once it landed. A write that failed keeps
 *  the turn for the next start, or until a later one holds it. */
async function onceOnDisk(op: Op, ctx: ServerContext, then: () => void): Promise<void> {
  await ctx.flushSession(op.sessionId!);
  onceChatWritten(op.sessionId!, then);
}

/** Watch every op that ends, from boot on: registered before the restart sweep
 *  recovers anything. Returns the unregister. */
export function watchOrphanedChatTurns(getCtx: () => ServerContext): () => void {
  serverCtx = getCtx;
  return registerTerminalObserver((op, state) => {
    if (op.type === OP_TYPE.chatTurn && !owned.has(op.id)) saveRecoveredTurn(op, state === "succeeded");
  });
}

/** The turns that were cut off, or failed, before their op was submitted: their
 *  message is saved into its chat as not answered, and the op ends. Kept for the
 *  next start when the save fails. One an older version left ends unsaved: it
 *  left every turn that failed so, long told of in the chat, and maybe taken back. */
export async function saveUnansweredTurns(ctx: ServerContext): Promise<void> {
  for (const opId of unsubmittedChatTurns()) {
    if (owned.has(opId)) continue;
    const saved = interruptedTurnSaving(opId);
    try {
      const op = readOp(opId);
      if (op && isTurnUnsaved(opId) && await saveUnanswered(op, ctx)) await onceOnDisk(op, ctx, () => { failUnsubmittedOp(opId); });
      else failUnsubmittedOp(opId);
    } catch (e) {
      logger.warn(`[orphaned-turn] could not save the unanswered ${opId}: ${(e as Error).message}`);
    } finally {
      saved();
      interruptedTurnGone(opId);
    }
  }
}

async function saveUnanswered(op: Op, ctx: ServerContext): Promise<boolean> {
  if (!op.sessionId || removedSince(op, ctx)) return false;
  // A compact would write the chat over it.
  await settleCompaction(op.sessionId);
  if (await isInChat(op, ctx)) return false;
  const { persistTurnState } = await import("./canonical-run.js");
  await persistTurnState({
    canonicalOpId: op.id, message: op.task, assistantText: "",
    session: ctx.getOrCreateSession(op.sessionId), ctx, sessionId: op.sessionId, images: [],
    terminalError: { code: "not_answered", message: `this message, sent ${sentAt(op)}, was not answered: Local Agent X stopped before it could start on it. Send it again if you still want an answer.` },
  });
  logger.info(`[orphaned-turn] saved the unanswered message of ${op.id} into ${op.sessionId}`);
  return true;
}

/** When it was sent, in this computer's time: the chat may have gone on since. */
function sentAt(op: Op): string {
  const at = new Date(op.createdAt);
  return Number.isNaN(at.getTime()) ? "earlier" : at.toLocaleString("en-US", { dateStyle: "medium", timeStyle: "short" });
}

/** Whether the chat shows the op's message already: a turn that failed before it
 *  was submitted saved it itself, without the op's own ids. */
async function isInChat(op: Op, ctx: ServerContext): Promise<boolean> {
  if (await alreadySaved(op, ctx) === "saved") return true;
  const { readOpMessages } = await import("../../../canonical-loop/index.js");
  const { messageProvenance } = await import("../../../memory/session-message-provenance.js");
  const sentIds = new Set(readOpMessages(op.id).filter((r) => !isSeededHistoryRow(r.messageId)).flatMap((r) => messageIdsOf(r.sentIds)));
  return ctx.getOrCreateSession(op.sessionId!).messages.some((m) => {
    const known = messageProvenance(m as object);
    if (m.role !== "user" || !known) return false;
    return messageIdsOf(known.sentIds).some((id) => sentIds.has(id))
      || (m.content === op.task && known.createdAt !== undefined && known.createdAt >= op.createdAt);
  });
}
