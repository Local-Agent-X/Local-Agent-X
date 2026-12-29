// Per-turn chat orchestrator. Thin barrel — each phase delegates to a
// focused module under ./run-chat-turn/*. See ./run-chat-turn/orchestrator.ts
// for the entrypoint and ./run-chat-turn/types.ts for the public surface.

export type { SseSink, RunChatTurnArgs } from "./run-chat-turn/types.js";
import { runChatTurnBody } from "./run-chat-turn/orchestrator.js";
import type { RunChatTurnArgs } from "./run-chat-turn/types.js";
import { messageTurnEnded, messageWaits, tellFollowers } from "../../chat-ws/received-messages.js";
import type { ServerEvent } from "../../types.js";
import { runForSession } from "../../session/private-session.js";

/** A chat turn, run as its session's work: in a private chat every model call
 *  it makes, its classifiers and side work included, stays on this machine
 *  (session/private-session.ts). */
export async function runChatTurn(args: RunChatTurnArgs): Promise<void> {
  const { sessionId, message: text, ctx } = args;
  // A picture still in the message (a data URL) is shown once its turn stored it.
  const images = args.attachments.filter((a) => a.isImage && a.url?.startsWith("/uploads/")).map(({ name, url }) => ({ name, url }));
  messageWaits(sessionId, { ...args, text, images }, (event) => ctx.chatWs.emit(sessionId, event));
  try {
    // The sender's connection may break and its page post the message again: that one hears the same.
    const sseSink = args.sseSink && ((event: ServerEvent) => { args.sseSink!(event); tellFollowers(sessionId, args, event); });
    await runForSession(sessionId, () => runChatTurnBody({ ...args, sseSink }));
  } finally {
    void messageTurnEnded(sessionId, args, () => ctx.flushSession(sessionId));
  }
}
