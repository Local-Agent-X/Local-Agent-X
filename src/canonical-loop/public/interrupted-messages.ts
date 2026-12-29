/**
 * Which of a chat's messages a turn cut off by a restart still answers.
 *
 * Such a turn's op is recovered and carries on, and its chat is saved only once
 * it ended (routes/chat/run-chat-turn/orphaned-turn.ts). Until that save is done
 * the message is on the op's rows alone, under the ids its sender gave it. So it
 * is for a turn that ended, when the process died before its chat was saved
 * (ops/unsaved-turns.ts).
 */
import { opIdsOnDisk, opIdsWhere } from "../../ops/op-index.js";
import { readOp } from "../../ops/op-store.js";
import { OP_TYPE } from "../../ops/op-types.js";
import { noteTurnSaved, unsavedTurnIds } from "../../ops/unsaved-turns.js";
import type { Op } from "../../ops/types.js";
import { messageIdsOf } from "../../broker-transport/vendor/message-ids.js";
import { createLogger } from "../../logger.js";
import { readOpMessages } from "../store.js";
import { neverSubmitted, sweepRecovers } from "../recoverable.js";
import { isTerminalState } from "../terminal-states.js";
import { isSeededHistoryRow } from "./message-ids.js";

const logger = createLogger("canonical-loop.interrupted-messages");

interface InterruptedTurn { opId: string; sessionId: string; ids: ReadonlySet<string>; unsaved: boolean }

/** The ops on disk before this process took any message. One written since is
 *  this process's own, however early it came. */
let fromBefore: ReadonlySet<string> | undefined;
/** Read once, at the first question. */
let interrupted: InterruptedTurn[] | undefined;
/** Those that ended and are being saved into their chat. */
const saving = new Set<string>();

/** Called as the server starts, before it listens: from here on, what is new is this process's. */
export function noteTurnsFromBefore(): void {
  fromBefore = new Set(opIdsOnDisk());
  // Noted, and the process died before the op was written: there is nothing to save.
  for (const opId of unsavedTurnIds()) if (!fromBefore.has(opId)) noteTurnSaved(opId);
  interrupted = undefined;
}

function interruptedTurns(): InterruptedTurn[] {
  const unsaved = new Set(unsavedTurnIds());
  const open = opIdsWhere((op) => op.open && op.type === OP_TYPE.chatTurn);
  return [...new Set([...open, ...unsaved])].filter((opId) => fromBefore?.has(opId) ?? true).flatMap((opId) => {
    try {
      const sessionId = readOp(opId)?.sessionId;
      const ids = new Set(readOpMessages(opId).filter((row) => !isSeededHistoryRow(row.messageId)).flatMap((row) => messageIdsOf(row.sentIds)));
      return sessionId ? [{ opId, sessionId, ids, unsaved: unsaved.has(opId) }] : [];
    } catch (e) {
      logger.warn(`could not read the messages of ${opId}: ${(e as Error).message}`);
      return [];
    }
  });
}

/** Whether an unfinished turn from before this process started has a message under one of `ids`. */
export function messageOnInterruptedTurn(sessionId: string, ids: readonly string[]): boolean {
  interrupted ??= interruptedTurns();
  return interrupted.some((turn) => {
    if (turn.sessionId !== sessionId || !ids.some((id) => turn.ids.has(id))) return false;
    return saving.has(turn.opId) || turn.unsaved || isUnfinished(turn.opId);
  });
}

function isUnfinished(opId: string): boolean {
  const op = opNow(opId);
  return op !== null && !isTerminalState(op.canonical?.state);
}

function opNow(opId: string): Op | null {
  try { return readOp(opId); } catch { return null; }
}

/** The turn ended, and its chat is being saved until the returned function is called. */
export function interruptedTurnSaving(opId: string): () => void {
  saving.add(opId);
  return () => { saving.delete(opId); };
}

/** The chat turns from before this process started that the restart sweep will
 *  carry on, or that ended and only have to be saved. The newest first. */
export function resumingChatTurns(): Array<{ opId: string; sessionId: string }> {
  interrupted ??= interruptedTurns();
  return interrupted.map((turn) => ({ ...turn, op: opNow(turn.opId) }))
    .filter(({ op, unsaved }) => sweepRecovers(op) || (unsaved && isTerminalState(op?.canonical?.state)))
    .sort((a, b) => (b.op?.createdAt ?? "").localeCompare(a.op?.createdAt ?? ""))
    .map(({ opId, sessionId }) => ({ opId, sessionId }));
}

/** Those that were written and never submitted: nothing carries them on. */
export function unsubmittedChatTurns(): string[] {
  interrupted ??= interruptedTurns();
  return interrupted.filter(({ opId }) => neverSubmitted(opNow(opId))).map(({ opId }) => opId);
}

/** The turn answers nothing any more: its messages can be sent again. */
export function interruptedTurnGone(opId: string): void {
  interrupted = interrupted?.filter((turn) => turn.opId !== opId);
}
