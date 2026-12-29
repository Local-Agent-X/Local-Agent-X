// The `inject` frame: a user message typed while a turn is — or might still
// be — running. Split out of message-router.ts, whose header notes each
// handler is "small enough to keep inline". This one stopped being: routing
// reads three independent liveness signals, and it now has a DEFERRED half
// (promote-on-release) that outlives the frame that armed it. Inline, that
// second half would have sat 200 lines from the branch that arms it.
//
// Two outcomes, and the client must be told which:
//   - Something holds the session → queue it; the running turn drains it.
//   - Nothing holds it            → the message BECOMES a fresh turn.

import { randomUUID } from "node:crypto";
import { createLogger } from "../logger.js";
import { recordUserLinks } from "../browser/site-provenance.js";
import { getApprovalManager } from "../approval-manager.js";
import { broadcastToSession } from "./broadcast.js";
import { messageIdsOf } from "../broker-transport/vendor/message-ids.js";
import { forgetMessage, messageAnswered, messageIsCopy } from "./received-messages.js";
import { sendNow } from "../tools/shell-handoff.js";
import { getChatHandler } from "./chat-handler.js";
// Static imports for the inject hot path. Previously these were `await
// import(...)` inside the handler, but every `await` yields the event loop
// and the worker's continuation guard (worker.ts:178) could run in between —
// observing an empty queue, exiting op1, and then the resumed handler would
// route the inject through getChatHandler() as a fresh op2, racing op1's
// persistTurnState and writing the inject to session.messages BEFORE the
// original question. Keeping the inject path fully synchronous closes the
// race: enqueue happens in one event-loop turn, the guard sees it.
import { listOpsForSession, hasChatHandlerPending, onChatHandlersDone } from "../ops/session-bridge.js";
import { readOp } from "../ops/op-store.js";
import { hasActiveTurn, onTurnRelease } from "../session/turn-lock.js";
import { pushInject, drainInjects, hasInjectToStart, queuedInjectWithText, opConsumesInjects, sentIdsOfInject, sentIdsOfJoined } from "../agent-loop/inject-queue.js";
import { isDriveSession, newestMessageFromOrb } from "../drive-mode/turn-surface.js";
import { spokenYes } from "../drive-mode/confirm.js";
import { learnedPieces } from "../session/learned-pieces.js";
import type { RawAttachment } from "../agent-request/attachments.js";

const logger = createLogger("chat-ws");

/** In Handler mode, a plain spoken "yes" while one card waits is the answer
 *  to it (drive-mode/confirm.ts): approved, and not sent to the turn as words.
 *  From the orb it answers only the question the orb says was on show when the
 *  words began, all of it when it holds a reason only a person shown it can
 *  answer (`askedOnOrb`, public/js/drive-orb.js): that only the orb knows.
 *  Anything else said goes on below, where a waiting card is dismissed by the
 *  reply as in any chat. */
function answeredByVoice(sessionId: string, text: string, clientInjectId?: string, askedOnOrb?: string): boolean {
  const fromOrb = newestMessageFromOrb(sessionId);
  if (!(isDriveSession(sessionId) || fromOrb) || !spokenYes(text)) return false;
  const manager = getApprovalManager();
  const card = manager.soleCardForSession(sessionId);
  if (!card) return false;
  // Typed in Agent X's window, the yes is to the card there. From the orb, it
  // is to the question on show when they began to speak, so one that names
  // another card, or none, is an answer to nothing (the rule a call keeps in
  // voice-session/spoken-question.ts).
  const shown = fromOrb ? manager.pendingCard(card)?.spoken : undefined;
  if ((!fromOrb || askedOnOrb === card) && manager.resolveApproval(card, true, false, shown)) logger.info(`[ws-chat] spoken yes approved ${card} sess=${sessionId}`);
  // The orb said to answer in the app: this yes is not the answer, and not
  // words that dismiss the card either. It goes on waiting there.
  else if (!fromOrb) return false;
  if (clientInjectId) broadcastToSession(sessionId, { type: "inject_consumed", injectId: clientInjectId });
  return true;
}

/** Handle one `inject` frame. Synchronous by contract — see the import note.
 *  `attachments`: files sent with the message; they go wherever its text goes.
 *  `clientMessageId`: its id, when it came in as a `chat` frame.
 *  `composedByApp`: the page wrote its words (ChatFrameMeta.composedByApp).
 *  `askedOnOrb`: the approval whose whole question the orb was showing.
 *  `typedParts`: the pieces the owner typed, checked (ChatFrameMeta.typedParts). */
export function handleInject(sessionId: string, text: string, clientInjectId?: string, attachments: RawAttachment[] = [], clientMessageId?: string, composedByApp?: true, askedOnOrb?: string, typedParts?: string[]): void {
  // A link typed mid-turn vouches for its own ids, like one in a new message.
  recordUserLinks(sessionId, text);
  const sent = sentIdsOfInject({ id: clientInjectId ?? "", clientMessageId });
  try {
    if (attachments.length === 0 && answeredByVoice(sessionId, text, clientInjectId, askedOnOrb)) return messageAnswered(sessionId, sent);
    // Route as fresh turn ONLY when no op that reads the queue is live (a
    // background worker of the chat does not), no chat handler is
    // mid-prep for this session, and the turn lock is free. The pending
    // check closes a start-of-turn race: the user types fast and the inject
    // lands during runChatTurn's ~30-200ms prep — before the canonical op
    // exists, so listOpsForSession still returns [] — where a fresh-turn
    // route would spawn a parallel handler that races the original for the
    // session lock and lose the text. Queued, drainInjectsIntoTurn takes it.
    //
    // hasActiveTurn closes the MIRROR race at the turn's END, on every lane:
    // both ops signals read empty once the op hits terminal, but the lock is
    // held through the handler's salvage while the browser still streams. An
    // inject there took the fresh-turn branch, whose tryAcquireOrReplace
    // ABORTED the still-live turn — a takeover nobody asked for that left the
    // killed turn's partial answer on screen beside the new turn's re-answer
    // (one question rendered twice).
    //
    // What these three do NOT close: the PRE-acquire prep window on lanes
    // that never mark pending. markChatHandlerPending has exactly one
    // non-test caller (server/lifecycle.ts:105, the WS chat handler), and the
    // orchestrator acquires the lock only AFTER prep (run-chat-turn/
    // orchestrator.ts:194). So an inject during an HTTP/SSE, voice, telegram
    // or cron turn's prep still reads idle on all three and still opens a
    // parallel turn. Narrowed, not closed — closing it means moving the mark
    // (or the acquire) to runChatTurn's entry, which is the orchestrator's
    // call to make, not this router's.
    const liveOps = listOpsForSession(sessionId);
    const hasPending = hasChatHandlerPending(sessionId);
    const turnLocked = hasActiveTurn(sessionId);
    if (!liveOps.some(drainsQueue) && !hasPending && !turnLocked) {
      const handler = getChatHandler();
      if (handler) {
        logger.info(`[ws-chat] inject routed to new turn sess=${sessionId} len=${text.length} atts=${attachments.length} (nothing live, lock free)`);
        // Ack it. Nothing DRAINED this message — it became the turn — but
        // `inject_consumed` is the only event the renderer acts on
        // (chat-ws-handler.js → handleInjectConsumed); `inject_queued` is
        // informational and clears nothing. Its client-side contract is "this
        // message is no longer pending, a turn has it", which is exactly true
        // here. Silence is not the honest option, it is the worse lie: the
        // local echo (chat-send.js tags it _queueState:'queued') keeps its
        // dimmed, pulsing "still waiting" hourglass, splitQueuedInjects
        // re-emits it BELOW the very answer it produced, and app-sync skips
        // hydrate for the active chat so a reload doesn't clear it either.
        if (clientInjectId) broadcastToSession(sessionId, { type: "inject_consumed", injectId: clientInjectId });
        handler(sessionId, text, attachments, { typed: true, ...(composedByApp ? { composedByApp } : {}), ...(typedParts ? { typedParts } : {}), ...sent });
        return;
      }
      forgetMessage(sessionId, messageIdsOf(sent));
      logger.warn(`[ws-chat] inject dropped sess=${sessionId} — no live ops and no chat handler`);
      return;
    }
    // A mid-turn user message while approval cards are pending = the user
    // answered in words, not clicks. Deny the cards FIRST (no suppression;
    // model may re-raise after reading) — this also unblocks a tool call
    // parked on the card, so the inject below actually gets drained
    // instead of sitting behind an indefinite approval wait.
    const denied = getApprovalManager().denyPendingForSession(sessionId);
    if (denied > 0) logger.info(`[ws-chat] user message denied ${denied} pending approval(s) sess=${sessionId}`);
    // Identical-text dedup: a literal double-send — the user re-sends because
    // the turn looks hung — must not queue the same message twice and get it
    // answered twice. If an un-drained copy is already waiting, this one is a
    // no-op: ack it as consumed (the client's only un-dim signal, so the
    // duplicate echo doesn't pulse forever) and let the single queued copy be
    // the one the running turn drains. Only the queue — un-drained text — is
    // consulted, so re-asking the same thing across turns is unaffected. A
    // message with files is never a double-send of a text-only one.
    const first = attachments.length === 0 ? queuedInjectWithText(sessionId, text) : undefined;
    if (first) {
      const dupId = clientInjectId || randomUUID();
      logger.info(`[ws-chat] inject deduped sess=${sessionId} len=${text.length} — identical copy already queued`);
      broadcastToSession(sessionId, { type: "inject_consumed", injectId: dupId });
      messageIsCopy(sessionId, sent, sentIdsOfInject(first));
      // Sent again after a Stop, it is wanted after all.
      if (first.stoppedBehind) { delete first.stoppedBehind; armPromotion(sessionId); }
      return;
    }
    const injectId = pushInject(sessionId, text, clientInjectId, attachments, clientMessageId, true, composedByApp, typedParts);
    // A queued message is read at the agent's next step, and a shell command
    // holds that step until it returns. So every command the chat waits on
    // moves to the background now (it keeps running; the agent reaches it with
    // process_status). Live 2026-12-10: a message from the phone sat behind a
    // 25-minute `sleep` until the user stopped the turn.
    const moved = sendNow(sessionId);
    logger.info(`[ws-chat] inject queued sess=${sessionId} len=${text.length} atts=${attachments.length} id=${injectId.slice(0, 8)} liveOps=${liveOps.length} pending=${hasPending} locked=${turnLocked} movedToBackground=${moved}`);
    broadcastToSession(sessionId, { type: "inject_queued", injectId });
    sendParkedTurnsNow(liveOps);
    armPromotion(sessionId);
  } catch (e) {
    logger.warn(`[ws-chat] inject failed: ${(e as Error).message}`);
  }
}

// A turn parked until its provider answers (a rate limit can hold it for
// hours) takes no step, so it would read the queued message only when its wait
// ends. The message sends it again now; if the provider still refuses, it is
// parked again with the message kept. After the queueing above, which stays
// synchronous: the wake needs no place in that ordering.
function sendParkedTurnsNow(opIds: readonly string[]): void {
  if (opIds.length === 0) return;
  void import("../canonical-loop/index.js")
    .then(({ opSendParkedNow }) => { for (const opId of opIds) opSendParkedNow(opId); })
    .catch((e) => logger.warn(`[ws-chat] could not wake a parked turn: ${(e as Error).message}`));
}

// A queued inject has exactly ONE drainer: drainInjectsIntoTurn, at the top of
// a turn iteration. An inject that lands after the running turn's last drain
// gate (decide-outcome-gates lateInjectGate) has nobody left to read it, so
// queuing alone left it in the map until the user sent ANOTHER message — from
// the user's side, a message typed and silently ignored. Queuing is the right
// call at the routing decision (a wait beats a takeover that kills a live
// turn), but the wait has to END. When what made us queue is over with the
// queue still full, whatever is left becomes its own turn. That is the lock's
// release, or, for a turn still being prepared (a compact holds it), its
// handler's end: one that fails there never took the lock.
//
// Not after the owner's Stop: what waited then stays queued until they send
// something more.
//
// With only an op live there is nothing to hook: the turn's own iterations do
// the draining.
function armPromotion(sessionId: string): void {
  // One callback per queued inject; promotion drains the whole queue at once,
  // so the second and later callbacks find it empty and stand down. The list
  // dies with the turn, so nothing accumulates across turns.
  //
  // Deferred one macrotask, because release is exactly when a REPLACEMENT
  // turn acquires: tryAcquireOrReplace awaits the released turn's completion
  // promise, and promise continuations are microtasks — they all run before
  // this setImmediate, so the re-check below sees the replacement and waits
  // for that one rather than starting a turn beside it.
  const promote = () => { setImmediate(() => promoteOrphanedInjects(sessionId)); };
  if (hasActiveTurn(sessionId)) onTurnRelease(sessionId, promote);
  else if (hasChatHandlerPending(sessionId)) onChatHandlersDone(sessionId, promote);
}

/** Whether this op reads the chat's queue. A background worker of the chat
 *  does not. One whose record cannot be read is taken to. */
function drainsQueue(opId: string): boolean {
  const type = readOp(opId)?.type;
  return type === undefined || opConsumesInjects(type);
}

function promoteOrphanedInjects(sessionId: string): void {
  // This runs from setImmediate, so it is its own error boundary — an escaping
  // throw here is an uncaught exception, not a failed frame. Same log lane as
  // handleInject's catch; nothing is swallowed silently.
  try {
    // Same three signals as the routing decision, for the same reason: anything
    // live will drain the queue itself on its next iteration, and starting a
    // turn beside it is the takeover this module exists to prevent.
    // A turn that has yet to read it may still fail first: ask again when it ends.
    if (!hasInjectToStart(sessionId)) return;
    if (hasActiveTurn(sessionId) || hasChatHandlerPending(sessionId)) return armPromotion(sessionId);
    if (listOpsForSession(sessionId).some(drainsQueue)) return;
    // Check the handler BEFORE draining: with no way to start a turn, the queue
    // is the only place the text still exists — leave it there for the user's
    // next message rather than dropping it on the floor.
    const handler = getChatHandler();
    if (!handler) {
      logger.warn(`[ws-chat] inject(s) left queued sess=${sessionId} — lock released with no chat handler to promote them`);
      return;
    }
    const items = drainInjects(sessionId);
    if (items.length === 0) return;
    // Everything left from the dead turn's tail, in order, as one message —
    // they were addressed to the same moment, and one turn answering all of
    // them is what a mid-turn drain would have produced. A task another chat
    // handed over waits in the same queue, so the turn is also told which part
    // the user typed.
    const text = items.map(i => i.text).join("\n\n");
    const typedItems = items.filter(i => i.typed && !i.composedByApp);
    const pieces = typedItems.flatMap(i => i.typedParts ?? [i.text]);
    // Where the page wrote around some: the pieces for the gates, so no quote
    // spans its text, and what memory may learn of them, judged with it.
    const typedParts = typedItems.some(i => i.typedParts) ? pieces : undefined;
    const typedText = (typedParts ? learnedPieces(typedItems.map(i => i.text).join("\n\n"), typedParts) : pieces).join("\n\n");
    logger.info(`[ws-chat] promoting ${items.length} undrained inject(s) to a new turn sess=${sessionId} len=${text.length} (lock released, queue not empty)`);
    // Turn first, acks second — the reverse of the fresh-turn branch, because
    // here the text is already OUT of the queue: a throwing broadcast must not
    // be able to strand a message that no longer exists anywhere else. The
    // handler emits nothing before its first await, so the client still sees
    // the acks ahead of any turn output.
    // Several messages joined into one are none of them: it lists theirs instead.
    handler(sessionId, text, items.flatMap(i => i.attachments ?? []), { ...(items.length === 1 ? sentIdsOfInject(items[0]) : sentIdsOfJoined(items)), ...(typedText ? { typedText } : {}), ...(typedParts ? { typedParts } : {}) });
    // Same ack as the fresh-turn branch, and for the same reason: these echoes
    // are dimmed "queued" rows on the client and this is what un-dims them.
    for (const item of items) broadcastToSession(sessionId, { type: "inject_consumed", injectId: item.id });
  } catch (e) {
    logger.warn(`[ws-chat] inject promote-on-release failed sess=${sessionId}: ${(e as Error).message}`);
  }
}
