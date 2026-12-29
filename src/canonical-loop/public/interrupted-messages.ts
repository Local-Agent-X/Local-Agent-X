/**
 * Which of a chat's messages a turn cut off by a restart still answers.
 *
 * Such a turn's op is recovered and carries on, and its chat is saved only once
 * it ended (routes/chat/run-chat-turn/orphaned-turn.ts). Until then the message
 * is on the op's rows alone, under the ids its sender gave it.
 */
import { opIdsWhere } from "../../ops/op-index.js";
import { readOp } from "../../ops/op-store.js";
import { OP_TYPE } from "../../ops/op-types.js";
import { messageIdsOf } from "../../broker-transport/vendor/message-ids.js";
import { createLogger } from "../../logger.js";
import { readOpMessages } from "../store.js";
import { isTerminalState } from "../terminal-states.js";
import { isSeededHistoryRow } from "./message-ids.js";

const logger = createLogger("canonical-loop.interrupted-messages");

interface InterruptedTurn { opId: string; sessionId: string; ids: ReadonlySet<string> }

/** Read once, at the first question: the turns this process starts later are
 *  known to it without their ops. */
let interrupted: InterruptedTurn[] | undefined;

function interruptedTurns(): InterruptedTurn[] {
  return opIdsWhere((op) => op.open && op.type === OP_TYPE.chatTurn).flatMap((opId) => {
    try {
      const sessionId = readOp(opId)?.sessionId;
      const ids = new Set(readOpMessages(opId).filter((row) => !isSeededHistoryRow(row.messageId)).flatMap((row) => messageIdsOf(row.sentIds)));
      return sessionId && ids.size > 0 ? [{ opId, sessionId, ids }] : [];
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
    const op = readOp(turn.opId);
    return op !== null && !isTerminalState(op.canonical?.state);
  });
}
