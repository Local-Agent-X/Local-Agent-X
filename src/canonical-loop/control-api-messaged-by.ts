// Someone other than the owner put words into a running op: work a person on
// a bridge, another Agent X or an app on this computer started sent a message
// or a new instruction to a run the owner started (agent_message,
// agent_redirect: agency/handler.ts; op_redirect). The op is theirs from then
// on, as if they had started it: who-asked reads it (ops/op-starter.ts
// rootStarterOf), so a call only the owner's work may make (another Agent X's
// tool, a change to the app) is refused in it and in every op below it, as in
// work they started themselves.
//
// A signal column like a pause or a redirect: written from outside the loop
// on the latest disk state under the op's lock, and kept by every write of
// the loop (op-persist.ts). The first sender stays.
import { isInteractiveHostOpType, readOp } from "../ops/op-store.js";
import { LINEAGE_UNREADABLE, opStarterStamp, type RootStarter } from "../ops/op-starter.js";
import type { OpStartedByOther } from "../ops/types.js";
import { writeSignalColumn } from "./control-api.js";
import { createLogger } from "../logger.js";

const logger = createLogger("canonical-loop.messaged-by");

/** Record that `sender` put words into op `opId`, with the whole stamp: an
 *  approved caller's id and task too, so a card in the run names the caller
 *  (tool-execution/who-asked.ts peerAsker) and what the run hands on from
 *  then on counts against the caller's day and stops with it
 *  (mcp-serve/handed-on-admission.ts, handed-on-work.ts). False when it is
 *  not on record. */
function noteMessagedBy(opId: string, sender: OpStartedByOther): boolean {
  const op = readOp(opId);
  if (!op) return false;
  try {
    writeSignalColumn(opId, op, (c) => { c.messagedBy ??= opStarterStamp(sender); });
  } catch (e) {
    logger.warn(`[who-asked] op ${opId}: who sent it words could not be recorded: ${(e as Error).message}`);
    return false;
  }
  return !!readOp(opId)?.canonical?.messagedBy;
}

/**
 * Before words reach op `opId` from work `from` started (as
 * ops/delegation.ts delegatingStarter answers it): the owner's work passes
 * as it is; someone else's marks the op as theirs first. Null when the words
 * may pass, else why not: a sender whose lineage could not be read, or a mark
 * that could not be recorded, never passes words on unmarked.
 *
 * A chat or voice turn (isInteractiveHostOpType) takes no words from anyone
 * else's work at all: who-asked reads such a turn by the person who started
 * it (session/turn-starter.ts), never by its op, so a mark there would not
 * hold, and the words would reach the owner's live turn as an instruction.
 */
export function opTakeWordsFrom(opId: string, from: RootStarter): string | null {
  if (from === null) return null;
  if (isInteractiveHostOpType(readOp(opId)?.type ?? "")) return `${opId} is a chat or voice turn, which answers only the person who started it, so this is not passed into it`;
  if (from === LINEAGE_UNREADABLE) return "who asked for this could not be read, so it is not passed to another run";
  return noteMessagedBy(opId, from) ? null : `who sent ${opId} this could not be put on record, so it is not passed on`;
}
