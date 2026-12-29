/**
 * A message the user sends in a room. Every chat message, from the desktop,
 * the phone or a bridge, comes through runChatTurn. One that @mentions the
 * room's agents or helpers is taken here: it is written to the room, the
 * sending window's turn is closed at once, and those agents answer in the
 * background (room-turn.ts), each reply posted to the room as it comes. Any
 * other message is left to the turn: the user's main agent leading the room
 * (room-lead.ts).
 *
 * `roomRunDeps` is how the server runs a room's agents and helpers, shared by
 * this path and the lead's tools.
 */
import type { ServerContext } from "../server-context.js";
import { listPersonalAgents } from "../agents/personal.js";
import { runSessionOf, startPersonalAgentRun } from "../agents/personal-runs.js";
import { ASK_WAIT_MS, awaitRunOutcome } from "../agents/personal-tools.js";
import { carryAnswerLineage, carryRequestLineage } from "../agents/personal-ask-lineage.js";
import { announceHandOff } from "../agents/personal-asks.js";
import { proactiveSpeakToSession, readRecentSessionMessages } from "../ops/session-bridge.js";
import { voiceOfAgent } from "../agents/personal-voice.js";
import { invokeAgent } from "../agents/invoke.js";
import { AgentRunStore } from "../agent-store/index.js";
import { recordMessageProvenance } from "../memory/session-message-provenance.js";
import { markAppWritten } from "../harness-rows.js";
import type { SentMessageIds } from "../broker-transport/vendor/message-ids.js";
import { markSentBy, type SentBy } from "../sent-by.js";
import { roomStore } from "./room-store.js";
import type { TaskDelegation } from "../ops/types.js";
import { enqueueRoomMessage, mentionsIn, targetsOf, type RoomDeps, type SaidInRoom } from "./room-turn.js";

type SessionCtx = Pick<ServerContext, "getOrCreateSession" | "saveSession" | "flushSession" | "broadcastAll">;

const textOf = (content: unknown): string =>
  typeof content === "string" ? content : Array.isArray(content) ? content.map((part) => (part && typeof part === "object" && "text" in part ? String(part.text) : "")).join("") : "";

/** Write one row to a chat and tell its open windows to read it again. */
async function appendRow(ctx: SessionCtx, chatId: string, role: "user" | "assistant", content: string, sentIds?: SentMessageIds, sentBy?: SentBy): Promise<void> {
  await ctx.flushSession(chatId);
  const session = ctx.getOrCreateSession(chatId);
  const row = { role, content };
  recordMessageProvenance(row, { sentIds });
  // Another agent's or a helper's words, never the reply of the agent whose chat this is.
  session.messages.push(role === "assistant" ? markAppWritten(row) : markSentBy(row, sentBy));
  session.updatedAt = Date.now();
  await ctx.saveSession(session);
  ctx.broadcastAll({ type: "history_changed", sessionId: chatId });
}

/** Start one run in the room: one of the user's agents as itself, or a helper as its role. */
function startInRoom(room: Parameters<RoomDeps["start"]>[0], targetId: string, task: string, fromAgent: boolean, delegation?: TaskDelegation): { runId: string } {
  const helper = room.helpers.find((h) => h.id === targetId);
  // A helper's run reports in the room, like any agent a chat spawns.
  if (helper) return { runId: invokeAgent(helper.roleId, task, { parentSessionId: room.chatId, nameOverride: helper.name, ...(delegation ? { delegation } : {}) }).runId };
  // A task another agent's words started is the harness's, never mined for the user's constraints.
  // The run reports to the agent's own chat, so the room's limits are named.
  return startPersonalAgentRun({ agentId: targetId, task, appAuthored: fromAgent, underChat: room.chatId, ...(delegation ? { delegation } : {}) });
}

/** The room's agents and runs as the server has them; posting needs a server context (`roomDeps`). */
export function roomRunDeps(): RoomDeps {
  return {
    rooms: roomStore(),
    agents: () => listPersonalAgents().map(({ id, name }) => ({ id, name })),
    start: startInRoom,
    tokensOf: (runId) => AgentRunStore.getInstance().get(runId)?.tokensUsed ?? 0,
    runSession: runSessionOf,
    outcome: (runId) => awaitRunOutcome(runId, ASK_WAIT_MS),
    carry: (from, to, direction) => { if (direction === "request") carryRequestLineage(from, to); else carryAnswerLineage(from, to); },
    history: (chatId) => readRecentSessionMessages(chatId).map((m) => ({ role: String(m.role), content: textOf(m.content) })),
    post: async () => { throw new Error("posting to a room needs the server's sessions (roomDeps)"); },
    handOff: announceHandOff,
  };
}

/**
 * On a call in the room, an agent's reply is said aloud as it is posted, like
 * someone speaking up in a meeting: in the agent's own voice (agents/personal-voice.ts),
 * or, for a helper or an agent with none, in the call's voice after its name so the
 * user hears who it is. No call, nothing is said. The call queues it behind whatever
 * it is saying (voice/voice-session/turn-runner.ts speakProactive).
 */
export function sayOnRoomCall(chatId: string, said: SaidInRoom, speak = proactiveSpeakToSession, voiceOf: (agentId: string) => string | undefined = voiceOfAgent): boolean {
  const voice = voiceOf(said.agent.id);
  return voice ? speak(chatId, said.text, { voice }) : speak(chatId, `${said.agent.name}: ${said.text}`);
}

/** The room's agents, runs and posting, as the server has them. */
export function roomDeps(ctx: SessionCtx): RoomDeps {
  return {
    ...roomRunDeps(),
    post: async (chatId, content, said) => {
      await appendRow(ctx, chatId, "assistant", content);
      if (said) sayOnRoomCall(chatId, said);
    },
  };
}

/**
 * If `sessionId` is a room and the message @mentions its agents or helpers,
 * take it: write it, end the sender's turn (`taken`), and hand it to them.
 * True when taken; anything else is the lead's turn. `sentIds`: the ids the
 * message was sent under, and `sentBy`, who wrote it: both kept with it.
 */
export async function takeRoomMessage(ctx: SessionCtx, sessionId: string, message: string, taken: () => void, sentIds?: SentMessageIds, sentBy?: SentBy): Promise<boolean> {
  const room = roomStore().ofChat(sessionId);
  if (!room) return false;
  const deps = roomDeps(ctx);
  if (mentionsIn(message, targetsOf(deps, room)).length === 0) return false;
  await appendRow(ctx, sessionId, "user", message, sentIds, sentBy);
  taken();
  void enqueueRoomMessage(deps, room.id, { speaker: { kind: "user" }, text: message });
  return true;
}
