// Mid-turn inject draining: messages the user typed during a previous turn
// or tool call, queued by chat-ws via pushInject(). Drained into
// op_messages BEFORE buildTurnInput so the adapter sees them inline as
// user messages on this turn. Mirrors agent-loop's interjectDrainMiddleware.
// The caller (turn-loop.ts) gates this on opConsumesInjects(op.type), so only
// inject-consuming ops reach it: a background/delegated worker sharing the
// user's session never drains the user's chat-bound injects, and agent_spawn
// drains only its own private session.

import { randomUUID } from "node:crypto";
import type { Op } from "../../ops/types.js";
import type { OpMessageRow } from "../types.js";
import { appendOpMessage, readOpMessages } from "../store.js";
import { emit } from "../event-emitter.js";
import { persistOpKeepingSignals } from "../op-persist.js";
import { inTurnOrder } from "../turn-order.js";
import { drainInjects, sentIdsOfInject } from "../../agent-loop/inject-queue.js";
import { getSessionForOp, hasGivenChatBack } from "../../ops/session-bridge.js";
import { OP_TYPE } from "../../ops/op-types.js";
import { sentByStarter } from "../../session/sent-by-starter.js";
import { APP_TURN, notePhoneTookPart, noteTypedMidTurn, ownerTurn } from "../../session/turn-starter.js";
import { recordInjectRun } from "../../chat-ws/state.js";
import { broadcastToSession } from "../../chat-ws/broadcast.js";
import { createLogger } from "../../logger.js";
import { MID_TURN_MESSAGE_PREFIX, MID_TURN_TEXT_PREFIX } from "../public/message-ids.js";
import { noteMessageRead } from "./interrupted-work.js";
import { processAttachments } from "../../agent-request/attachments.js";
import { uploadsDir } from "../../config.js";

const logger = createLogger("canonical-loop.turn-loop.inject-drain");

/** The most of a cut-off reply's reasoning handed back, from its end: the
 *  conclusions come last. 32k characters is about 8k tokens. */
const CUT_OFF_THINKING_MAX_CHARS = 32_000;

/** Reasoning of a reply the user's message cut off, per op, waiting for the
 *  drain that delivers that message. One per op: a newer cut replaces it. */
const cutOffThinking = new Map<string, string>();
const CUT_OFF_HELD_OPS_MAX = 64;

/**
 * Keep what the model had reasoned when a mid-turn message stopped its reply
 * (TurnResult.cutOffByUser). The stream is stopped so the message is read at
 * once, and no provider can resume a half-finished reasoning block, so the
 * next call would otherwise plan from nothing. Live 2026-12-12: two messages
 * asking for a server each threw away minutes of reasoning that had already
 * decided to start it, and the server came up nine minutes later.
 */
export function holdCutOffThinking(opId: string, thinking: string): void {
  cutOffThinking.delete(opId);
  cutOffThinking.set(opId, thinking);
  // An op that ends before its next drain (cancelled, or one that does not
  // consume injects) never takes its entry; the oldest such go first.
  while (cutOffThinking.size > CUT_OFF_HELD_OPS_MAX) {
    const oldest = cutOffThinking.keys().next().value;
    if (oldest === undefined) break;
    cutOffThinking.delete(oldest);
  }
}

/** The row that hands a cut-off reply's reasoning back. `kind: "cutoff"`
 *  keeps it out of the chat, and sends it to the model as its own unfinished
 *  turn, never as a user message (harness-rows.ts modelRoleOfRow): in a user
 *  message, framed as a note from the app or not, Anthropic refused it, and
 *  the chat with it (2026-12-14). The user's mid-turn message after it carries
 *  its own marker, so the model can tell the reply was never sent. */
function cutOffThinkingRow(op: Op, turnIdx: number, seqInTurn: number, thinking: string, now: string): OpMessageRow {
  const text = thinking.length > CUT_OFF_THINKING_MAX_CHARS
    ? `[…the start is left out]\n${thinking.slice(-CUT_OFF_THINKING_MAX_CHARS)}`
    : thinking;
  return {
    // A nudge's id, not an inject's: readers of the user's mid-turn words
    // (isMidTurnMessageRow) must not take this for something the user typed.
    messageId: `nudge-cutoff-${op.id}-${turnIdx}-${seqInTurn}-${randomUUID().slice(0, 6)}`,
    opId: op.id,
    turnIdx,
    seqInTurn,
    // Stored as user, like every harness row; sent as assistant (build-input.ts).
    role: "user",
    content: { text, kind: "cutoff" },
    createdAt: now,
  };
}

export function drainInjectsIntoTurn(op: Op, turnIdx: number): void {
  const sessionId = getSessionForOp(op.id);
  const thinking = cutOffThinking.get(op.id);
  cutOffThinking.delete(op.id);
  if (!sessionId || hasGivenChatBack(op.id)) return;
  const injects = drainInjects(sessionId);
  if (injects.length === 0) return;
  noteMessageRead(op.id, turnIdx);
  if (injects.some((item) => item.channel === "mobile")) {
    notePhoneTookPart(sessionId);
    if (!op.fromPhone) {
      op.fromPhone = true;
      persistOpKeepingSignals(op);
    }
  }
  // Pair this with chat-ws's `[ws-chat] inject queued sess=… id=…` enqueue
  // line for end-to-end visibility — until this log existed there was no
  // way to confirm an inject ever made it into an iteration vs sat in the
  // queue past the turn's end. The legacy agent-loop has its own
  // interjectDrainMiddleware that logs separately; chat turns go through
  // the canonical-loop and this function instead, so the message logged
  // there never fired for chats.
  const totalChars = injects.reduce((s, it) => s + it.text.length, 0);
  logger.info(`[interject-drain] consumed=${injects.length} sess=${sessionId} op=${op.id} turn=${turnIdx} totalChars=${totalChars}`);
  // Offset past any pre-existing rows for this turn (e.g. the seeded turn-0
  // user message) so (op_id, turn_idx, seq_in_turn) stays unique.
  let seqInTurn = readOpMessages(op.id).filter(m => m.turnIdx === turnIdx).length;
  const now = new Date().toISOString();
  // Ahead of the user's message, so the model reads its own unfinished plan
  // first and the user's words last, as the newest thing in the turn.
  if (thinking) {
    const row = cutOffThinkingRow(op, turnIdx, seqInTurn, thinking, now);
    appendOpMessage(row);
    emit(op.id, "message_appended", { turnIdx, role: row.role, messageId: row.messageId });
    logger.info(`[interject-drain] handed back ${thinking.length} chars of cut-off reasoning op=${op.id} turn=${turnIdx}`);
    seqInTurn += 1;
  }
  for (const item of injects) {
    // Lightweight temporal-context marker. The model already has the
    // conversation history (so it knows what task is active) — what it
    // doesn't otherwise know is that this message arrived WHILE a turn
    // was running, not after it ended. Marking that fact is real signal:
    // it nudges the model to treat the message as relevant to the
    // current work without prescribing an interpretation. Deliberately
    // does NOT say "this applies to the active task" — the user might
    // be redirecting, and biasing toward continuation would suppress
    // legitimate course corrections.
    const framed = `${MID_TURN_TEXT_PREFIX}${item.text}`;
    // Files sent with it, the way a first message's are (prepare-request.ts):
    // images ride on the row and every provider's converter draws them; other
    // files are named by the path a file tool can open.
    const { images, fileAttachmentNote } = processAttachments(item.attachments, uploadsDir());
    const text = fileAttachmentNote ? `${framed}\n\n${fileAttachmentNote}` : framed;
    const row: OpMessageRow = {
      messageId: `${MID_TURN_MESSAGE_PREFIX}${op.id}-${turnIdx}-${seqInTurn}-${randomUUID().slice(0, 6)}`,
      opId: op.id,
      turnIdx,
      seqInTurn,
      role: "user",
      content: images.length > 0 ? { text, images } : { text },
      createdAt: now,
      sentIds: sentIdsOfInject(item),
      sentBy: sentByStarter(item.typed ? ownerTurn(item) : APP_TURN, item.text, text.slice(MID_TURN_TEXT_PREFIX.length)),
    };
    appendOpMessage(row);
    // Only a chat turn's save reads it back (canonical-run.ts).
    if (item.typed && !item.composedByApp && op.type === OP_TYPE.chatTurn) noteTypedMidTurn(op.id, item.text, item.typedParts, item.ownerMessage);
    emit(op.id, "message_appended", { turnIdx, role: row.role, messageId: row.messageId });
    // Tell the client this specific inject was consumed so its "queued"
    // bubble styling can drop. `message` carries the raw (unframed) text so
    // a client whose local echo died can materialize the inline bubble on
    // replay. Best-effort: a broadcast failure here doesn't affect the
    // turn's correctness, the UI just stays "queued" visually until the
    // next render pass. recordInjectRun pins the inject's position in the
    // turn's replay timeline for late subscribers. Both after the words of
    // the reply this message cut, which may still be on their way there.
    inTurnOrder(op.id, () => {
      try {
        recordInjectRun(sessionId, item.id, item.text);
        broadcastToSession(sessionId, { type: "inject_consumed", injectId: item.id, message: item.text });
      } catch {}
    });
    seqInTurn += 1;
  }
}
