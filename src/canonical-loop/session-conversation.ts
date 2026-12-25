/**
 * The conversation a tool call belongs to, as the gates that judge it by what
 * the user said read it: an op's own message log, projected to chat messages.
 *
 * A call the loop dispatches knows its op (chat-tool-dispatcher.ts). A call the
 * Claude CLI makes comes back over HTTP with only a session id
 * (routes/mcp.ts), so the op is looked up here, on the server. The caller can
 * name a session; it can never supply the words said in it.
 */
import type { ChatCompletionMessageParam } from "openai/resources/chat/completions.js";
import { isInteractiveHostOpType, readOp } from "../ops/op-store.js";
import { listOpsForSession } from "../ops/session-bridge.js";
import type { Op } from "../ops/types.js";
import { opMessageRowToChatParam } from "./chat-runner/message-convert.js";
import { executionSessionOf } from "./delegated-session-lineage.js";
import { readOpMessages } from "./store.js";
import { isTerminalState } from "./terminal-states.js";

/** The op's conversation as of now, its newest message last. */
export function opConversation(opId: string): ChatCompletionMessageParam[] {
  return readOpMessages(opId)
    .map(opMessageRowToChatParam)
    .filter((m): m is ChatCompletionMessageParam => m !== null);
}

/**
 * The conversation of the one op now running tools as `sessionId`: a chat's
 * turn, an agent's run, or a delegated worker, whose session is its op id.
 * Undefined when none is running, or when it cannot be told which: a gate that
 * needs the user's words then has none, and never someone else's.
 */
export function liveConversationOf(sessionId: string): ChatCompletionMessageParam[] | undefined {
  const running = [...new Set([sessionId, ...listOpsForSession(sessionId)])]
    .map((id) => readOp(id))
    .filter((op): op is Op => op !== null && !isTerminalState(op.canonical?.state) && executionSessionOf(op) === sessionId);
  // A chat's turn may have the harness's own checks running beside it.
  const turns = running.filter((op) => isInteractiveHostOpType(op.type));
  const speaking = turns.length > 0 ? turns : running;
  return speaking.length === 1 ? opConversation(speaking[0]!.id) : undefined;
}
