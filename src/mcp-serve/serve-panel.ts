// What the serving panel in Settings shows beside each caller and under its
// activity: the caller's turns today against its day, its threads in the chat
// list against the cap, the asks refused since this server started, and every
// thread the activity log names, those taken off the chat list included, each
// with the session id that opens it. Peer threads are kept out of transcript
// search, so this is where the owner finds them.
//
// Read-only: ids, counts and times from the activity log (activity.ts), the
// chat list's metadata and the in-memory refusal counts. Never a message, a
// reply, a token or its hash.
import type { ServerContext } from "../server-context.js";
import { isListedChat } from "../session/remove.js";
import { peerActivity, peerRefusals, type PeerActivity, type PeerTurnOutcome } from "./activity.js";
import type { ServePeer } from "./config.js";
import { peerSessionId } from "./peer-session.js";
import { peerThreadsHeld } from "./peer-threads.js";
import { PEER_TURN_LIMITS } from "./peer-turn.js";

/** One caller's numbers, as its row in the panel shows them. */
export interface CallerFacts {
  turnsToday: number;
  threads: number;
  threadLimit: number;
  /** Refused asks since this server started, by refusal code. */
  refusals: Record<string, number>;
}

/** One thread the activity log names, newest first in the panel. */
export interface ThreadActivity {
  peerId: string;
  thread: string;
  /** The chat session that holds it; opened by id even when off the chat list. */
  sessionId: string;
  /** Turns started in it in the days the log keeps, handed-on runs included. */
  turns: number;
  lastAt: string;
  /** How its last finished turn ended, when one has. */
  lastOutcome?: PeerTurnOutcome;
  /** Whether it is in the chat list now (a thread past the cap leaves it). */
  listed: boolean;
}

/** The most threads the panel lists, newest first. */
export const PANEL_THREADS_MAX = 200;

type Sessions = Pick<ServerContext, "sessionStore">;

const counts = (r: PeerActivity) => r.event !== "ended";

export function callerFacts(ctx: Sessions, peer: Pick<ServePeer, "id">, today: readonly PeerActivity[]): CallerFacts {
  return {
    turnsToday: today.filter((r) => r.peerId === peer.id && counts(r)).length,
    threads: peerThreadsHeld(ctx, peer).length,
    threadLimit: PEER_TURN_LIMITS.threadsPerPeer,
    refusals: peerRefusals(peer),
  };
}

/** Each caller's numbers, by its id. Today's rows are read once for all of them. */
export function callersFacts(ctx: Sessions, peers: readonly Pick<ServePeer, "id">[]): Record<string, CallerFacts> {
  const today = peerActivity(1);
  return Object.fromEntries(peers.map((p) => [p.id, callerFacts(ctx, p, today)]));
}

/** Every thread the activity log names, newest first, at most PANEL_THREADS_MAX. */
export function threadActivity(ctx: Sessions): ThreadActivity[] {
  const byThread = new Map<string, ThreadActivity>();
  for (const row of peerActivity()) {
    const sessionId = peerSessionId({ id: row.peerId }, row.thread);
    const seen = byThread.get(sessionId) ?? { peerId: row.peerId, thread: row.thread, sessionId, turns: 0, lastAt: row.at, listed: false };
    if (counts(row)) seen.turns += 1;
    if (row.at > seen.lastAt) seen.lastAt = row.at;
    if (row.event === "ended" && row.outcome) seen.lastOutcome = row.outcome;
    byThread.set(sessionId, seen);
  }
  const listed = new Set(ctx.sessionStore.list().filter(isListedChat).map((s) => s.id));
  return [...byThread.values()]
    .map((t) => ({ ...t, listed: listed.has(t.sessionId) }))
    .sort((a, b) => (a.lastAt < b.lastAt ? 1 : a.lastAt > b.lastAt ? -1 : 0))
    .slice(0, PANEL_THREADS_MAX);
}
