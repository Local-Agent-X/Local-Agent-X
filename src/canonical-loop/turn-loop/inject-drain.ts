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
import { drainInjects } from "../../agent-loop/inject-queue.js";
import { getSessionForOp } from "../../ops/session-bridge.js";
import { recordInjectRun } from "../../chat-ws/state.js";
import { broadcastToSession } from "../../chat-ws/broadcast.js";
import { createLogger } from "../../logger.js";
import { MID_TURN_MESSAGE_PREFIX, MID_TURN_TEXT_PREFIX } from "../public/message-ids.js";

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

/** The row that hands a cut-off reply's reasoning back, framed as the app's
 *  note rather than the user's words (`kind: "nudge"` keeps it out of the
 *  chat as a user bubble; nudges.ts). */
function cutOffThinkingRow(op: Op, turnIdx: number, seqInTurn: number, thinking: string, now: string): OpMessageRow {
  const kept = thinking.length > CUT_OFF_THINKING_MAX_CHARS
    ? `[…the start is left out]\n${thinking.slice(-CUT_OFF_THINKING_MAX_CHARS)}`
    : thinking;
  const text = "[Sent by the app, not typed by the user.] Your reply was stopped when the user's message below arrived, "
    + "so it was never sent. This is your reasoning up to that point. Continue from it rather than working it out again, "
    + "and if the user asks for something you can do right away, do that first.\n<cut_off_reasoning>\n"
    + `${kept}\n</cut_off_reasoning>`;
  return {
    // A nudge's id, not an inject's: readers of the user's mid-turn words
    // (isMidTurnMessageRow) must not take this for something the user typed.
    messageId: `nudge-cutoff-${op.id}-${turnIdx}-${seqInTurn}-${randomUUID().slice(0, 6)}`,
    opId: op.id,
    turnIdx,
    seqInTurn,
    role: "user",
    content: { text, kind: "nudge" },
    createdAt: now,
  };
}

export function drainInjectsIntoTurn(op: Op, turnIdx: number): void {
  const sessionId = getSessionForOp(op.id);
  const thinking = cutOffThinking.get(op.id);
  cutOffThinking.delete(op.id);
  if (!sessionId) return;
  const injects = drainInjects(sessionId);
  if (injects.length === 0) return;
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
    const row: OpMessageRow = {
      messageId: `${MID_TURN_MESSAGE_PREFIX}${op.id}-${turnIdx}-${seqInTurn}-${randomUUID().slice(0, 6)}`,
      opId: op.id,
      turnIdx,
      seqInTurn,
      role: "user",
      content: { text: framed },
      createdAt: now,
    };
    appendOpMessage(row);
    emit(op.id, "message_appended", { turnIdx, role: row.role, messageId: row.messageId });
    // Tell the client this specific inject was consumed so its "queued"
    // bubble styling can drop. `message` carries the raw (unframed) text so
    // a client whose local echo died can materialize the inline bubble on
    // replay. Best-effort: a broadcast failure here doesn't affect the
    // turn's correctness, the UI just stays "queued" visually until the
    // next render pass. recordInjectRun pins the inject's position in the
    // turn's replay timeline for late subscribers.
    try {
      recordInjectRun(sessionId, item.id, item.text);
      broadcastToSession(sessionId, { type: "inject_consumed", injectId: item.id, message: item.text });
    } catch {}
    seqInTurn += 1;
  }
}
