// Per-turn chat orchestrator. Thin barrel — each phase delegates to a
// focused module under ./run-chat-turn/*. See ./run-chat-turn/orchestrator.ts
// for the entrypoint and ./run-chat-turn/types.ts for the public surface.

export type { SseSink, RunChatTurnArgs } from "./run-chat-turn/types.js";
import { runChatTurnBody } from "./run-chat-turn/orchestrator.js";
import type { RunChatTurnArgs } from "./run-chat-turn/types.js";
import { runForSession } from "../../session/private-session.js";

/** A chat turn, run as its session's work: in a private chat every model call
 *  it makes, its classifiers and side work included, stays on this machine
 *  (session/private-session.ts). */
export function runChatTurn(args: RunChatTurnArgs): Promise<void> {
  return runForSession(args.sessionId, () => runChatTurnBody(args));
}
