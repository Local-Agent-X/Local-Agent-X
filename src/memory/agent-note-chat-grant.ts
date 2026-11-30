// A personal agent's notes ask once per chat. After a chat reads outside
// content, a save to memory needs the user's OK (promotion-gate.ts), and a
// personal agent working through a site saved a note per step: 14 cards in one
// evening for one agent, every one approved (the owner, 2026-11-30). The user's
// yes to a save of that agent's notes now covers its later notes in the same
// chat; each later save is stamped with the grant the first answer minted, so
// the record still says whose yes let it in. A new chat, or a restart, asks
// again. Only the agent's own notes: every other memory target keeps asking
// each time.

import { AGENT_NOTES_TARGET } from "./agent-notes.js";

/** chat session id → grant id of the user's yes to a note save in it. */
const grants = new Map<string, string>();

/** Remember the user's yes to a save of an agent's notes in this chat. */
export function grantAgentNotesForChat(sessionId: string, target: string, grantId: string): void {
  if (target === AGENT_NOTES_TARGET) grants.set(sessionId, grantId);
}

/** The grant that covers a save of an agent's notes in this chat, if the user
 *  already said yes to one here. */
export function agentNotesChatGrant(sessionId: string, target: string): string | undefined {
  return target === AGENT_NOTES_TARGET ? grants.get(sessionId) : undefined;
}

/** Test-only. */
export function _resetAgentNoteChatGrantsForTest(): void {
  grants.clear();
}
