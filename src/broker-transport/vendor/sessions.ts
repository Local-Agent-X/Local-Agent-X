// Conversations: how the desktop lists them to the phone (GET /api/sessions over the
// tunnel) and what a session id may look like. The desktop's list rows carry more than
// this; these are the fields the phone shows, so a rename on the desktop fails its
// compile against this type instead of emptying the phone's drawer.

import { asNumber, asRecord, asString } from "./guards.js";

/** One conversation in the list. `projectId` is set when it is filed under a project,
 *  `mode` when it is a code session (a chat leaves it out), so each side of a client's
 *  list shows its own. `agentId` is set on a personal agent's standing chat
 *  (personal-agents.ts), so a client files it under that agent. `roomId` is set on a
 *  room: a chat where the user talks with several of their agents, each answering
 *  when @mentioned, so a client lists it with the agents, not with the user's chats. */
export type SessionSummary = {
  id: string;
  title: string;
  updatedAt: number;
  messageCount: number;
  projectId?: string;
  mode?: "code";
  agentId?: string;
  roomId?: string;
};

/** The desktop's chat list changed: a chat was started (on any device), renamed,
 *  moved, got a new message, or was deleted. Sent on the chat channel to every device;
 *  a device that shows the list reads GET /api/sessions again. */
export type ChatListChangedFrame = { type: "chat_list_changed"; at: number };

export function isChatListChangedFrame(raw: unknown): raw is ChatListChangedFrame {
  const r = asRecord(raw);
  return r !== null && r.type === "chat_list_changed" && asNumber(r.at) !== null;
}

/** Session ids are path and file-name safe on both devices: alphanumeric, dash and
 *  underscore, at most 64 characters. A client mints ids within this. */
export const SESSION_ID_PATTERN = /^[a-zA-Z0-9_-]{1,64}$/;

export function isValidSessionId(id: string): boolean {
  return SESSION_ID_PATTERN.test(id);
}

/** Narrow the list body to summaries; a row without a usable id is dropped, and a row
 *  without a title reads as a new chat. */
export function parseSessionSummaries(raw: unknown): SessionSummary[] {
  if (!Array.isArray(raw)) return [];
  const out: SessionSummary[] = [];
  for (const row of raw) {
    const r = asRecord(row);
    const id = r ? asString(r.id) : null;
    if (!r || id === null || !isValidSessionId(id)) continue;
    const title = asString(r.title);
    const projectId = asString(r.projectId);
    const agentId = asString(r.agentId);
    const roomId = asString(r.roomId);
    out.push({
      id,
      title: title !== null && title.trim() !== "" ? title : "New chat",
      updatedAt: asNumber(r.updatedAt) ?? 0,
      messageCount: asNumber(r.messageCount) ?? 0,
      ...(projectId !== null && projectId !== "" ? { projectId } : {}),
      ...(r.mode === "code" ? { mode: "code" as const } : {}),
      ...(agentId !== null && agentId !== "" ? { agentId } : {}),
      ...(roomId !== null && roomId !== "" ? { roomId } : {}),
    });
  }
  return out;
}

/** A chat the desktop's search across chats found (GET /api/sessions/search?q=, at
 *  least two characters): which chat, the words around the first place the text was
 *  found, and how many of its messages hold it (the desktop counts up to five). */
export type SessionSearchHit = { sessionId: string; title: string; snippet: string; matches: number };

/** The minimum query the desktop searches for; a shorter one is refused. */
export const SESSION_SEARCH_MIN_CHARS = 2;

/** Narrow the search body to hits; a hit without a usable id or any match is dropped. */
export function parseSessionSearch(raw: unknown): SessionSearchHit[] {
  const results = asRecord(raw)?.results;
  if (!Array.isArray(results)) return [];
  const out: SessionSearchHit[] = [];
  for (const row of results) {
    const r = asRecord(row);
    const sessionId = r ? asString(r.sessionId) : null;
    const matches = r && Array.isArray(r.matches) ? r.matches : [];
    const first = asRecord(matches[0]);
    const snippet = first ? asString(first.snippet) : null;
    if (r === null || sessionId === null || !isValidSessionId(sessionId) || snippet === null) continue;
    const title = asString(r.title);
    out.push({
      sessionId,
      title: title !== null && title.trim() !== "" ? title : "New chat",
      snippet: snippet.replace(/\s+/g, " ").trim(),
      matches: matches.length,
    });
  }
  return out;
}
