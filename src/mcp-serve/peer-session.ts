// A peer's threads and how this machine names the peer: the session ids its
// `ask` turns run in, and the words every surface uses for who started them
// (the turn's starter, the agent's context, the chat's title, the usage view).
// A leaf: no turn, no socket, no disk, so a reader of session ids (usage
// report, memory filters) can take it without pulling the turn runner in.
//
// Both kinds of peer are named from the stored row (config.ts): the name the
// user confirmed when approving it, never one the caller sent.
import { createHash } from "node:crypto";
import type { ServePeer } from "./config.js";

/** Every peer thread's session id starts with this (memory/synthetic-sessions.ts mirrors it). */
export const PEER_SESSION_PREFIX = "peer-";

const PEER_HASH_CHARS = 12;

/** The part of a session id that is one peer's: its threads all start with it. */
export function peerSessionPrefix(peer: Pick<ServePeer, "id">): string {
  return `${PEER_SESSION_PREFIX}${createHash("sha256").update(peer.id).digest("hex").slice(0, PEER_HASH_CHARS)}-`;
}

/** The chat session that is this peer's thread. The peer's id is hashed so the
 *  session id says nothing about it; the thread stays readable. */
export function peerSessionId(peer: Pick<ServePeer, "id">, thread: string): string {
  return `${peerSessionPrefix(peer)}${thread}`;
}

/** The thread a peer session id holds, or null for any other session id. */
export function peerThreadOf(sessionId: string | undefined): string | null {
  if (!sessionId?.startsWith(PEER_SESSION_PREFIX)) return null;
  const rest = sessionId.slice(PEER_SESSION_PREFIX.length);
  return /^[0-9a-f]{12}-/.test(rest) ? rest.slice(PEER_HASH_CHARS + 1) : null;
}

/** Who the peer is, as a refusal, a card or the agent's context says it:
 *  "Agent X on Office PC", or "Staff Hub on this computer". */
export function peerLabel(peer: Pick<ServePeer, "kind" | "name">): string {
  return peer.kind === "machine" ? `Agent X on ${peer.name}` : `${peer.name} on this computer`;
}
