/**
 * The end of a turn that had its place in the chat and never ran
 * (session/turn-order.ts). Its sender is told on the transport it is live on.
 *
 * One the owner stopped while it was being prepared was theirs and said in this
 * chat: it is saved as a stopped turn's message is, and the chat shows it. One
 * that still waited, and one that could not be prepared, is said to have failed:
 * it is not in the chat, and can be sent again.
 */
import type { ServerEvent } from "../../../types.js";
import { parseSentMessageIds } from "../../../broker-transport/vendor/message-ids.js";
import { TROUBLE_TO_OTHERS } from "../../../canonical-loop/public/others-words.js";
import { createLogger } from "../../../logger.js";
import { settleCompaction } from "../../../session/compaction-hold.js";
import { titleFromFirstMessage } from "../../../session/chat-title.js";
import { sentByStarter } from "../../../session/sent-by-starter.js";
import { releaseTurn } from "../../../session/turn-lock.js";
import type { TurnNotStarted } from "../../../session/turn-order.js";
import { acceptanceOnce } from "./acceptance.js";
import { persistTurnState } from "./canonical-run.js";
import { userMessageEvent } from "./event-wiring.js";
import { sayToChat } from "./say-to-chat.js";
import { takeTurnSlot, type RefusedTurn } from "./turn-slot.js";
import type { RunChatTurnArgs } from "./types.js";

const logger = createLogger("routes.chat.run-turn");

/** How long the turn before may take over its last save. */
const FLUSH_MAX_MS = 5_000;

export async function endUnstartedTurn(args: RunChatTurnArgs, end: TurnNotStarted): Promise<void> {
  if (end.why !== "stopped") return sayRefused(args, { message: end.message, othersMessage: TROUBLE_TO_OTHERS });
  if (!end.wasItsMove || args.turnAbort) return sayRefused(args, { message: end.message, othersMessage: end.message });
  const refused = await saveStopped(args);
  sayRefused(args, refused ?? { message: "Stopped by user", othersMessage: "Stopped by user" });
}

/** Say on whatever transport is live that the turn ended without an answer. */
export function sayRefused(args: RunChatTurnArgs, { message, othersMessage }: RefusedTurn): void {
  say(args, { type: "error", message, othersMessage });
  say(args, { type: "done", usage: { promptTokens: 0, completionTokens: 0, totalTokens: 0 } });
}

function say(args: RunChatTurnArgs, event: ServerEvent): void {
  if (args.sseSink) args.sseSink(event);
  else sayToChat(args, event);
}

/** The message goes into the chat as a turn's does: behind what the turn before
 *  saves, not under a compact, and holding the slot while it is saved. */
async function saveStopped(args: RunChatTurnArgs): Promise<RefusedTurn | null> {
  const { sessionId, message, ctx } = args;
  await settleCompaction(sessionId);
  const slot = new AbortController();
  const decision = await takeTurnSlot(sessionId, slot, false, "chat:stopped");
  if ("message" in decision) return decision;
  try {
    await Promise.race([ctx.flushSession(sessionId), new Promise((resolve) => { setTimeout(resolve, FLUSH_MAX_MS).unref?.(); })]);
    const session = ctx.getOrCreateSession(sessionId);
    if (session.messages.length === 0 && !session.startedFrom) session.title = args.sessionTitle ?? titleFromFirstMessage(message);
    const images = args.attachments.filter((a) => a.isImage && a.url?.startsWith("/uploads/")).map(({ name, url }) => ({ name, url }));
    await persistTurnState({
      canonicalOpId: "", message, sentIds: parseSentMessageIds(args), sentBy: sentByStarter(args.startedBy, message),
      assistantText: "", session, ctx, sessionId, images, interrupted: true, abortSignal: slot.signal,
    });
    acceptanceOnce(args.clientMessageId, [args.sseSink, (event) => ctx.chatWs.emit(sessionId, event)])();
    ctx.chatWs.emit(sessionId, userMessageEvent(message, images, args));
    return null;
  } catch (e) {
    logger.warn(`[chat] a stopped message could not be saved sess=${sessionId.slice(0, 16)}: ${(e as Error).message}`);
    return { message: "Stopped by user. The message could not be saved.", othersMessage: "Stopped by user" };
  } finally {
    releaseTurn(sessionId, slot.signal);
  }
}
