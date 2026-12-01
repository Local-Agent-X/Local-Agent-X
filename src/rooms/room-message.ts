/**
 * A message the user sends in a room. Every chat message, from the desktop,
 * the phone or a bridge, comes through runChatTurn; a room's is taken here
 * instead of starting the main agent's turn: it is written to the room, the
 * sending window's turn is closed at once, and the room's agents answer in the
 * background (room-turn.ts), each reply posted to the room as it comes.
 */
import type { ServerContext } from "../server-context.js";
import { listPersonalAgents } from "../agents/personal.js";
import { runSessionOf, startPersonalAgentRun } from "../agents/personal-runs.js";
import { ASK_WAIT_MS, awaitRunOutcome } from "../agents/personal-tools.js";
import { carryAnswerLineage, carryRequestLineage } from "../agents/personal-ask-lineage.js";
import { announceHandOff } from "../agents/personal-asks.js";
import { readRecentSessionMessages } from "../ops/session-bridge.js";
import { roomStore } from "./room-store.js";
import { enqueueRoomMessage, type RoomDeps } from "./room-turn.js";

type SessionCtx = Pick<ServerContext, "getOrCreateSession" | "saveSession" | "flushSession" | "broadcastAll">;

const textOf = (content: unknown): string =>
  typeof content === "string" ? content : Array.isArray(content) ? content.map((part) => (part && typeof part === "object" && "text" in part ? String(part.text) : "")).join("") : "";

/** Write one row to a chat and tell its open windows to read it again. */
async function appendRow(ctx: SessionCtx, chatId: string, role: "user" | "assistant", content: string): Promise<void> {
  await ctx.flushSession(chatId);
  const session = ctx.getOrCreateSession(chatId);
  session.messages.push({ role, content });
  session.updatedAt = Date.now();
  await ctx.saveSession(session);
  ctx.broadcastAll({ type: "history_changed", sessionId: chatId });
}

/** The room's agents, runs and posting, as the server has them. */
export function roomDeps(ctx: SessionCtx): RoomDeps {
  return {
    rooms: roomStore(),
    agents: () => listPersonalAgents().map(({ id, name }) => ({ id, name })),
    // A task another agent's words started is the harness's, never mined for the user's constraints.
    start: (agentId, task, fromAgent) => startPersonalAgentRun({ agentId, task, appAuthored: fromAgent }),
    runSession: runSessionOf,
    outcome: (runId) => awaitRunOutcome(runId, ASK_WAIT_MS),
    carry: (from, to, direction) => { if (direction === "request") carryRequestLineage(from, to); else carryAnswerLineage(from, to); },
    history: (chatId) => readRecentSessionMessages(chatId).map((m) => ({ role: String(m.role), content: textOf(m.content) })),
    post: (chatId, content) => appendRow(ctx, chatId, "assistant", content),
    handOff: announceHandOff,
  };
}

/**
 * If `sessionId` is a room, take the user's message: write it, end the
 * sender's turn (`taken`), and hand it to the room's agents. True when it was a room's.
 */
export async function takeRoomMessage(ctx: SessionCtx, sessionId: string, message: string, taken: () => void): Promise<boolean> {
  const room = roomStore().ofChat(sessionId);
  if (!room) return false;
  await appendRow(ctx, sessionId, "user", message);
  taken();
  void enqueueRoomMessage(roomDeps(ctx), room.id, { speaker: { kind: "user" }, text: message });
  return true;
}
