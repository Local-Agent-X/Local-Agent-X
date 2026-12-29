import { tellFollowers } from "../../../chat-ws/received-messages.js";
import type { ServerEvent } from "../../../types.js";
import type { RunChatTurnArgs } from "./types.js";

/** What a turn with no sink of its own says before it has its channel, or when
 *  it fails: to everyone looking at the chat, and, as its own message's, to a
 *  page that posted that message again. */
export function sayToChat(args: RunChatTurnArgs, event: ServerEvent): void {
  args.ctx.chatWs.emit(args.sessionId, event);
  tellFollowers(args.sessionId, args, event);
}
